import * as THREE from "three";
import {dent, excavate, restoreTerrain} from './erosion';
import { asset } from "./asset";
import { createSunsetSky, installHazeFog } from "./sky";
import { createOcean, seaReflections, waterNormals, waveHeightGLSL, waveUniform } from "./ocean";
import { fallbackSteps } from "./shaderFallback";
import { createClouds } from "./clouds";
import { Spray } from "./spray";
import { mergeVertices } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { fbm, hash3, noise3, mulberry, smoothstepJS } from "./noise";
import { createIsland, ISLAND_SINK, type Island } from "./island";
import { createArchipelago, type IsleInfo } from "./archipelago";

export type Rock = { pos: THREE.Vector3; radius: number; height: number; damaged?: THREE.Mesh };

export type World = {
  island: Island;
  archipelago: { info: () => IsleInfo[]; built: () => number };
  ocean: ReturnType<typeof createOcean>;
  sky: ReturnType<typeof createSunsetSky>["sky"];
  sun: THREE.Vector3;
  sunLight: THREE.DirectionalLight;
  rocks: Rock[];
  damage:(at:THREE.Vector3,power:number,rock?:Rock)=>void;
  resetDamage:()=>void;
  spray: Spray;
  update: (dt: number, t: number, focus: THREE.Vector3, view: THREE.Frustum) => void;
};

const ROCK_FIELD = 5200;
const ROCK_COUNT = 260;
const ROCK_VARIANTS = 16;
// Far rocks sink below the horizon before they wrap around, so nothing pops in.
const SINK_START = 1700;
const SINK_K = 0.0002;
export const FOG_COLOR = new THREE.Color(0xb9c3c6);
export const FOG_DENSITY = 0.000168;
// rocks closer than this get the detailed mesh
const ROCK_NEAR = 485;

export function createWorld(scene: THREE.Scene, renderer: THREE.WebGLRenderer): World {
  const sunset = createSunsetSky(renderer);
  installHazeFog(sunset.hazeGLSL);
  FOG_COLOR.copy(sunset.horizon);
  const { sky, sun, cubeRT } = sunset;
  scene.add(sky);
  scene.environment = sunset.environment;
  scene.environmentIntensity = .86;

  const ocean = createOcean(cubeRT.texture, sun);
  scene.add(ocean.mesh);

  // low evening sun: warm and strong, with a dusky violet sky fill
  const sunLight = new THREE.DirectionalLight(new THREE.Color(1.0, .645, .375), 3.65);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  const sc = sunLight.shadow.camera;
  sc.left = -15; sc.right = 15; sc.top = 15; sc.bottom = -15; sc.near = 1; sc.far = 220;
  sunLight.shadow.bias = -0.0003;
  sunLight.shadow.normalBias = 0.025;
  scene.add(sunLight, sunLight.target);
  sunLight.layers.enable(2);
  const fill = new THREE.HemisphereLight(0xb6d3ff, 0x836045, .76);
  fill.layers.enable(2);
  scene.add(fill);

  scene.fog = new THREE.FogExp2(FOG_COLOR, FOG_DENSITY);

  // Bake the distant clouds once, rather than render a second world every frame.
  const clouds = createClouds(sun, 12000, sunset.hazeGLSL, () => {
    const panorama = new THREE.Scene();
    const dome = sky.clone();
    dome.position.set(0,0,0);
    const layer = clouds.clone();
    layer.material = clouds.material;
    panorama.add(dome,layer);
    const capture = new THREE.CubeCamera(1, 26000, cubeRT);
    capture.position.copy(home.spot);
    dome.position.copy(home.spot);
    capture.update(renderer, panorama);
  });
  scene.add(clouds);

  const islandSink = sinkCode(ISLAND_SINK.start, ISLAND_SINK.k);
  const home = createIsland(scene, {
    rockMat: rockMaterial(islandSink),
    rockTex: rockTextures(),
    sink: islandSink,
    fog: scene.fog as THREE.FogExp2,
    haze: sunset.hazeGLSL,
  });
  const archipelago = createArchipelago(scene, home, {
    rockTex: rockTextures(),
    rockMat: (appear) => rockMaterial(islandSink, appear),
    sink: islandSink,
    fog: scene.fog as THREE.FogExp2,
    haze: sunset.hazeGLSL,
  });
  const island = archipelago.island;
  const rockField = makeRocks(scene, island);
  const spray = new Spray(scene, sun, FOG_COLOR, FOG_DENSITY);

  const update = (_dt: number, t: number, focus: THREE.Vector3, view: THREE.Frustum) => {
    seaTime.value = t;
    clouds.material.uniforms.uTime.value = t;
    ocean.update(t, focus);
    sky.position.copy(focus);
    sunLight.position.copy(focus).addScaledVector(sun, 90);
    sunLight.target.position.copy(focus);
    island.update(t, focus, view);
    rockField.update(t, focus, view);
    spray.flush();
  };

  return { island, archipelago, ocean, sky, sun, sunLight, rocks: rockField.rocks, damage:rockField.damage,resetDamage:rockField.resetDamage, spray, update };
}

// ---------- sea stacks ----------
type StackShape = { seed: number; height: number; radius: number; top: number; lean: number; leanDir: number; bed: number; warm: number };

const stackRandom = mulberry(2407);
const rand = (a: number, b: number) => a + stackRandom() * (b-a);

function randomStack(): StackShape {
  return {
    seed: Math.floor(stackRandom() * 1e6),
    height: rand(18, 107),
    radius: rand(10, 29),
    top: rand(0.22, 0.78),
    lean: rand(-0.18, 0.18),
    leanDir: rand(0, Math.PI * 2),
    bed: rand(2.2, 5.5),
    warm: stackRandom(),
  };
}

// A weathered column: jointed faces, harder beds standing out as ledges, a notch cut by the waves
// at the waterline, a ragged crown. Base sits 6 m under water. Same shape at any mesh resolution.
function rockGeometry(sh: StackShape, radial: number, rings: number) {
  const { height, radius, seed } = sh;
  let geo: THREE.BufferGeometry = new THREE.CylinderGeometry(radius * sh.top, radius, height, radial, rings, false);
  geo.deleteAttribute("uv");
  geo.deleteAttribute("normal");
  geo = mergeVertices(geo);
  const pos = geo.attributes.position;
  const v = new THREE.Vector3();
  const hAttr = new Float32Array(pos.count);
  const colors = new Float32Array(pos.count * 3);
  const base = new THREE.Color().setHSL(0.07 + sh.warm * 0.03, 0.08 + sh.warm * 0.08, 0.36 + sh.warm * 0.08);
  const col = new THREE.Color();
  for (let k = 0; k < pos.count; k++) {
    v.fromBufferAttribute(pos, k);
    const h = (v.y + height / 2) / height; // 0 bottom .. 1 top
    const y = v.y + height / 2 - 6; // metres above the sea
    const rxz = Math.hypot(v.x, v.z);
    const ang = Math.atan2(v.z, v.x);
    const cx = Math.cos(ang), cz = Math.sin(ang);
    const isCapCentre = rxz < 0.01;

    // big lumps and buttresses
    let f = fbm(cx * 1.4, y / 26, cz * 1.4, seed, 3) * 0.46;
    // vertical joints: sharp creases running down the face
    const j = noise3(cx * 3.2 + 9, y / 55, cz * 3.2, seed + 5);
    f -= Math.pow(1 - Math.abs(j), 6) * 0.14;
    // rock beds: harder layers stand out, softer ones are eaten back
    const layer = y / sh.bed + noise3(cx * 2, y / 30, cz * 2, seed + 7) * 0.6;
    const li = Math.floor(layer);
    const lf = layer - li;
    const hard = hash3(li, 3, 7, seed) - 0.5;
    const hardNext = hash3(li + 1, 3, 7, seed) - 0.5;
    f += (hard + (hardNext - hard) * smoothstepJS(0.82, 1, lf)) * 0.09;
    // chunky detail
    f += fbm(cx * 6 + 3, y / 5, cz * 6, seed + 11, 2) * 0.07;
    // the wave-cut notch and the scree skirt below it
    f -= 0.13 * Math.exp(-(((y - 1.4) / 1.9) ** 2));
    f += (0.28 + j*.12) * smoothstepJS(9, -4, y);
    // the crown rounds off and breaks up
    f -= smoothstepJS(0.9, 1, h) * 0.22;

    if (!isCapCentre) {
      v.x *= 1 + f;
      v.z *= 1 + f;
    }
    if (h > .72) v.y += smoothstepJS(.72, 1, h) * (fbm(v.x / 9, 0, v.z / 9, seed + 13, 3) * height * .16 + v.x * .21 - rxz * .09);
    // lean the whole column a little
    const lean = sh.lean * h * h * height;
    v.x += Math.cos(sh.leanDir) * lean;
    v.z += Math.sin(sh.leanDir) * lean;
    pos.setXYZ(k, v.x, v.y, v.z);
    hAttr[k] = h;

    // weathering tint: bulges paler, hollows darker, beds slightly different
    col.copy(base);
    col.offsetHSL(0, 0, f * 0.18 + hard * 0.06 + noise3(cx * 4, y / 12, cz * 4, seed + 19) * 0.04);
    colors.set([col.r, col.g, col.b], k * 3);
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.setAttribute("aH", new THREE.BufferAttribute(hAttr, 1));
  geo.translate(0, height / 2 - 6, 0);
  geo.computeVertexNormals();
  return geo;
}

// Distant things drop below the horizon, as on a curved sea, so wrapped-around objects never pop in.
export const sinkCode = (start: number, k: number) => /* glsl */ `
  float sinkD = length(rw.xz - cameraPosition.xz);
  rw.y -= pow(max(sinkD - ${start.toFixed(1)}, 0.0), 2.0) * ${k.toExponential(3)};
`;
const sinkGLSL = sinkCode(SINK_START, SINK_K);

// Photo-scanned rock (Poly Haven, CC0) projected from three sides so it never stretches on the steep faces,
// with a wet dark band at the waterline, pale ledges and grass on top.
let rockTex: { tAlb: THREE.IUniform; tNor: THREE.IUniform; tArm: THREE.IUniform } | null = null;
/** The photo rock maps, loaded once and shared by the stacks, the landmarks and the island cliffs. */
export function rockTextures() {
  if (rockTex) return rockTex;
  const tl = new THREE.TextureLoader();
  const tex = (url: string, srgb: boolean) => {
    const t = tl.load(url);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    return t;
  };
  rockTex = {
    tAlb: { value: tex(asset("/textures/rock/rock_diff.jpg"), true) },
    tNor: { value: tex(asset("/textures/rock/rock_nor_gl.jpg"), false) },
    tArm: { value: tex(asset("/textures/rock/rock_arm.jpg"), false) },
  };
  return rockTex;
}

/** the sea's clock for the rock shaders, so the wash at their foot rides the same swell as the water */
const seaTime = { value: 0 };
const seaWaves = waveUniform();

// A 3D noise in world space for the rocks' broad colour variation: unlike the photo maps it never repeats.
export const rockNoiseGLSL = /* glsl */ `
float rkHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float rkNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 e = vec2(1.0, 0.0);
  return mix(
    mix(mix(rkHash(i), rkHash(i + e.xyy), f.x), mix(rkHash(i + e.yxy), rkHash(i + e.xxy), f.x), f.y),
    mix(mix(rkHash(i + e.yyx), rkHash(i + e.xyx), f.x), mix(rkHash(i + e.yxx), rkHash(i + e.xxx), f.x), f.y),
    f.z);
}
// -1..1, patches from about 70 m down to 8 m
float rkBroad(vec3 p) {
  float n = rkNoise(p / 23.0) * 0.5 + rkNoise(mat3(0.0, 0.8, 0.6, -0.8, 0.36, -0.48, -0.6, -0.48, 0.64) * p / 8.5) * 0.3 + rkNoise(p / 67.0 + 11.0) * 0.2;
  return clamp((n - 0.5) * 2.4, -1.0, 1.0);
}
`;

export function rockMaterial(sink = sinkGLSL, appear: THREE.IUniform = { value: 1 }) {
  const uniforms = { ...rockTextures(), uScale: { value: 1 / 7 }, uAppear: appear, uSeaTime: seaTime, uWaves: seaWaves };
  const mat = new THREE.MeshStandardMaterial({ name: "rock", vertexColors: true, roughness: 1, metalness: 0 });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace(
        "#include <common>",
        /* glsl */ `#include <common>
        attribute float aH;
        varying vec3 vTP;
        varying vec3 vTN;
        varying float vH;`,
      )
      .replace(
        "#include <project_vertex>",
        /* glsl */ `
        vec4 rw = vec4(transformed, 1.0);
        mat3 nm = mat3(modelMatrix);
        #ifdef USE_INSTANCING
          rw = instanceMatrix * rw;
          nm = nm * mat3(instanceMatrix);
        #endif
        rw = modelMatrix * rw;
        vTP = rw.xyz;
        vTN = normalize(nm * objectNormal);
        vH = aH;
        ${sink}
        vec4 mvPosition = viewMatrix * rw;
        gl_Position = projectionMatrix * mvPosition;`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        "#include <common>",
        /* glsl */ `#include <common>
        uniform sampler2D tAlb;
        uniform sampler2D tNor;
        uniform sampler2D tArm;
        uniform float uScale;
        uniform float uAppear;
        uniform float uSeaTime;
        varying vec3 vTP;
        varying vec3 vTN;
        varying float vH;
        #if FALLBACK_STEP < 3
        ${waveHeightGLSL}
        #endif
        #if FALLBACK_STEP < 2
        ${rockNoiseGLSL}
        #endif`,
      )
      .replace(
        "#include <color_fragment>",
        /* glsl */ `
        vec3 tN = normalize(vTN);
        vec3 bw = pow(abs(tN), vec3(5.0));
        bw /= bw.x + bw.y + bw.z;
        vec3 sgn = sign(tN + 1e-4);
        vec2 uvX = vTP.zy * uScale; uvX.x *= sgn.x;
        vec2 uvY = vTP.xz * uScale; uvY.x *= sgn.y;
        vec2 uvZ = vTP.xy * uScale; uvZ.x *= -sgn.z;
        // The photo maps repeat every 7 m. From a few dozen metres off, the big blotches and bumps of each tile
        // line up into a grid of dots, so with distance only their fine grain is kept (each map minus its own
        // blurred copy), that grain fades out too, and the broad variation comes from a noise that never repeats.
        float rd = length(vViewPosition);
        float hp = smoothstep(16.0, 80.0, rd);
        float fade = smoothstep(70.0, 280.0, rd);
        vec3 albMean = vec3(0.232, 0.145, 0.084);
        vec3 armMean = vec3(0.915, 0.818, 0.005);
        vec3 alb = albMean, arm = armMean;
        if (fade < 1.) {
        alb = texture2D(tAlb, uvX).rgb * bw.x + texture2D(tAlb, uvY).rgb * bw.y + texture2D(tAlb, uvZ).rgb * bw.z;
        arm = texture2D(tArm, uvX).rgb * bw.x + texture2D(tArm, uvY).rgb * bw.y + texture2D(tArm, uvZ).rgb * bw.z;
        #if FALLBACK_STEP < 1
        if (hp > 0.0 && fade < 1.0) {
          vec3 albLo = textureLod(tAlb, uvX, 6.0).rgb * bw.x + textureLod(tAlb, uvY, 6.0).rgb * bw.y + textureLod(tAlb, uvZ, 6.0).rgb * bw.z;
          vec3 armLo = textureLod(tArm, uvX, 6.0).rgb * bw.x + textureLod(tArm, uvY, 6.0).rgb * bw.y + textureLod(tArm, uvZ, 6.0).rgb * bw.z;
          alb = mix(alb, max(alb - albLo + albMean, 0.0), hp);
          arm = mix(arm, clamp(arm - armLo + armMean, 0.0, 1.0), hp);
        }
        #endif
        alb = mix(alb, albMean, fade);
        arm = mix(arm, armMean, fade);
        }
        #if FALLBACK_STEP < 2
        float bv = rkBroad(vTP);
        #else
        float bv = 0.0;
        #endif
        float lum = dot(alb, vec3(0.299, 0.587, 0.114));
        float mlum = 0.164 + bv * 0.06;
        // keep the stone's detail but pull its colour toward the grey-brown of sea cliffs
        alb = mix(vec3(lum), alb, 0.35) * (0.7 + mlum * 0.9) * (1.0 + bv * 0.3);
        float rockAO = mix(1.0, arm.r, 0.85);
        vec3 stone = alb * vColor.rgb * vec3(2.33,2.68,3.18);
        #if FALLBACK_STEP < 2
          // Uneven strata and cool fissures, independent of the repeating close-up maps.
          float seams = rkNoise(vTP*vec3(.285,.068,.32)+bv*.93);
          vec3 strata = vTP*vec3(.19,.53,.185)+seams*1.37+bv*1.04;
          float grains = rkNoise(strata);
          float crack = smoothstep(.45,.52,abs(seams-.5+grains*.19));
          float grit = .57+grains*.56+seams*.34;
          stone *= mix(1.,grit,1.-smoothstep(.7,2.,fwidth(strata.y)));
          stone += vec3(.071,.079,.086)*smoothstep(.56,.81,grains+.19*bv)*smoothstep(-.22,.6,tN.y);
          rockAO *= 1.-.29*crack;
        #endif
        // salt-bleached, lichen-crusted ledges
        float up = smoothstep(0.45, 0.85, tN.y);
        float ledge = up * smoothstep(0.15, 0.4, vH) * (1.0 - smoothstep(0.85, 0.95, vH));
        stone = mix(stone, vec3(0.42, 0.41, 0.37) * (0.75 + lum * 0.6), ledge * 0.55);
        // grass and moss on the crown
        float grass = up * smoothstep(0.86, 0.96, vH) * smoothstep(0.25, 0.6, mlum + lum * 0.4);
        stone = mix(stone, vec3(0.09, 0.12, 0.045) * (0.7 + lum), grass * 0.9);
        // wet stone where the swell keeps washing it
        float wet = 1.0 - smoothstep(0.4, 3.8 + mlum * 2.0, vTP.y);
        stone *= mix(1.0, 0.42, wet);
        // dark green growth right at the tide line
        stone = mix(stone, vec3(0.03, 0.045, 0.03), (1.0 - smoothstep(-0.2, 1.2, vTP.y)) * 0.6);
        // the swell breaking on the foot of the rock: a ragged wash of foam at the waterline, riding up and down
        float rockFoam = 0.0;
        #if FALLBACK_STEP < 3
        if (vTP.y < 5.0) {
          float above = vTP.y - waveHeight(vTP.xz, uSeaTime);
          float surgeH = 0.5 + 1.5 * (0.5 + 0.5 * sin(uSeaTime * 0.7 + dot(vTP.xz, vec2(0.05, 0.037))));
          float fz = texture2D(tAlb, vec2((vTP.x + vTP.z) * 0.7, vTP.y * 1.6) * 0.09 + vec2(uSeaTime * 0.04, -uSeaTime * 0.12)).g;
          float wash = smoothstep(-0.5, 0.0, above) * (1.0 - smoothstep(surgeH * 0.35, surgeH, above + fz * 0.8));
          rockFoam = wash * smoothstep(0.3, 0.6, fz + (1.0 - abs(tN.y)) * 0.12);
          stone = mix(stone, vec3(0.6, 0.62, 0.62), rockFoam * 0.7);
        }
        #endif
        diffuseColor.rgb = stone;`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        /* glsl */ `
        float roughnessFactor = mix(clamp(arm.g * 1.05, 0.55, 1.0), 0.2, wet * 0.85);
        roughnessFactor = mix(roughnessFactor, 0.95, grass);
        roughnessFactor = mix(roughnessFactor, 0.9, rockFoam);`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
        {
          if (fade < 1.) {
          vec3 nX = texture2D(tNor, uvX).xyz * 2.0 - 1.0;
          vec3 nY = texture2D(tNor, uvY).xyz * 2.0 - 1.0;
          vec3 nZ = texture2D(tNor, uvZ).xyz * 2.0 - 1.0;
          // the relief the same way: further off only the fine bumps, then none
          #if FALLBACK_STEP < 1
          if (hp > 0.0 && fade < 1.0) {
            nX.xy -= (textureLod(tNor, uvX, 6.0).xy * 2.0 - 1.0) * hp;
            nY.xy -= (textureLod(tNor, uvY, 6.0).xy * 2.0 - 1.0) * hp;
            nZ.xy -= (textureLod(tNor, uvZ, 6.0).xy * 2.0 - 1.0) * hp;
          }
          #endif
          float ns = 1.47 * (1.0 - fade);
          nX.xy *= ns; nY.xy *= ns; nZ.xy *= ns;
          nX.x *= sgn.x; nY.x *= sgn.y; nZ.x *= -sgn.z;
          // whiteout blend onto the surface normal, per projection
          nX = vec3(nX.xy + tN.zy, abs(nX.z) * tN.x);
          nY = vec3(nY.xy + tN.xz, abs(nY.z) * tN.y);
          nZ = vec3(nZ.xy + tN.xy, abs(nZ.z) * tN.z);
          vec3 wn = normalize(nX.zyx * bw.x + nY.xzy * bw.y + nZ.xyz * bw.z);
          normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
          }
        }`,
      )
      .replace(
        "#include <aomap_fragment>",
        /* glsl */ `
        reflectedLight.indirectDiffuse *= rockAO;
        reflectedLight.indirectSpecular *= rockAO;
        reflectedLight.directDiffuse *= mix(1.0, rockAO, 0.5);`,
      )
      .replace(
        "#include <fog_fragment>",
        /* glsl */ `#include <fog_fragment>
        #ifdef USE_FOG
          // a newly built island comes out of the haze instead of popping in
          gl_FragColor.rgb = mix(hazeColor(fogDirW), gl_FragColor.rgb, uAppear);
        #endif`,
      );
  };
  // the GLSL differs by the captured sink, which the default cache key (the function text) cannot see
  mat.customProgramCacheKey = () => "rock|" + sink;
  fallbackSteps(mat, 4, (m, step) => {
    if (step >= 4) m.onBeforeCompile = () => {};
  });
  return mat;
}

function makeRocks(scene: THREE.Scene, island: Island) {
  const rockMat = rockMaterial();

  const variants: { near: THREE.BufferGeometry; far: THREE.BufferGeometry; height: number; radius: number }[] = [];
  for (let i = 0; i < ROCK_VARIANTS; i++) {
    const shape = randomStack();
    variants.push({ near: rockGeometry(shape, 72, 64), far: rockGeometry(shape, 22, 18), height: shape.height, radius: shape.radius });
  }

  type Slot = Rock & { variant: number; rotY: number; s: number; sy: number; baseHeight: number; hidden: boolean };
  const rocks: Slot[] = [];
  const perVariant = new Array(ROCK_VARIANTS).fill(0);
  for (let i = 0; i < ROCK_COUNT; i++) {
    const variant = i % ROCK_VARIANTS;
    perVariant[variant]++;
    let x = 0, z = 0;
    do {
      x = rand(-ROCK_FIELD / 2, ROCK_FIELD / 2);
      z = rand(-ROCK_FIELD / 2, ROCK_FIELD / 2);
    } while (Math.hypot(x, z) < 140);
    const s = rand(0.85, 1.2);
    const sy = s * rand(0.85, 1.2);
    const v = variants[variant];
    rocks.push({
      pos: new THREE.Vector3(x, 0, z),
      radius: v.radius * s * 1.05,
      height: (v.height - 6) * sy,
      baseHeight: (v.height - 6) * sy,
      hidden: false,
      variant,
      rotY: rand(0, Math.PI * 2),
      s,
      sy,
    });
  }

  // two meshes per shape: detailed near the player, light far away; rocks move between them as you fly
  const lods = variants.map((v, i) => {
    const mk = (g: THREE.BufferGeometry) => {
      const m = new THREE.InstancedMesh(g, rockMat, perVariant[i]);
      m.receiveShadow = true;
      m.frustumCulled = false;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.count = 0;
      scene.add(m);
      return m;
    };
    return { near: mk(v.near), far: mk(v.far) };
  });
  const rockMatrix = rocks.map(() => new THREE.Matrix4());

  // Foam ring where each stack meets the water, riding the swell
  const noise = waterNormals();
  const foamMat = new THREE.ShaderMaterial({
    name:'seaFoam',
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uWaves: waveUniform(),
      uNoise: { value: noise },
      uColor: { value: new THREE.Color(0.66, 0.69, 0.7) },
      uFogColor: { value: FOG_COLOR.clone() },
      uFogDensity: { value: FOG_DENSITY },
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uFogDensity;
      varying vec2 vUv;
      varying float vFog;
      varying float vSeed;
      ${waveHeightGLSL}
      void main() {
        vUv = uv;
        vSeed = fract(dot(instanceMatrix[3].xz, vec2(0.0137, 0.0071))) * 6.2831;
        vec4 rw = modelMatrix * instanceMatrix * vec4(position, 1.0);
        rw.y = waveHeight(rw.xz, uTime) + 0.12;
        ${sinkGLSL}
        vec4 mv = viewMatrix * rw;
        gl_Position = projectionMatrix * mv;
        vFog = 1.0 - exp(-pow(length(mv.xyz) * uFogDensity, 2.0));
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform sampler2D uNoise;
      uniform vec3 uColor;
      uniform vec3 uFogColor;
      varying vec2 vUv;
      varying float vFog;
      varying float vSeed;
      void main() {
        vec2 c = vUv * 2.0 - 1.0;
        float r = length(c);
        // two drifting layers of the water texture cut it into lace
        float n1 = texture2D(uNoise, vUv * 2.2 + vec2(uTime * 0.02, -uTime * 0.015) + vSeed).r;
        float n2 = texture2D(uNoise, vUv * 5.7 - vec2(uTime * 0.035, uTime * 0.025)).g;
        float n = n1 * 0.6 + n2 * 0.4;
        // now and then the swell surges against the rock and the foam runs out, thinning as it goes
        float surge = 0.5 + 0.5 * sin(uTime * 0.8 + vSeed - r * 6.0);
        float reach = 0.6 + (n - 0.5) * 0.2 + surge * 0.1;
        float band = smoothstep(0.34, 0.5, r) * (1.0 - smoothstep(reach - 0.06, reach + 0.18, r));
        float a = band * smoothstep(0.42, 0.78, n + surge * 0.18 - (r - 0.5) * 0.7) * 0.55;
        if (a < 0.01) discard;
        gl_FragColor = vec4(mix(uColor, uFogColor, clamp(vFog, 0.0, 1.0)), a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const foamGeo = new THREE.PlaneGeometry(1, 1, 10, 10).rotateX(-Math.PI / 2);
  const foam = new THREE.InstancedMesh(foamGeo, foamMat, ROCK_COUNT);
  foam.frustumCulled = false;
  const reflected = seaReflections(ROCK_COUNT,seaTime);
  reflected.instanceMatrix = foam.instanceMatrix;
  scene.add(foam,reflected);

  const foamMatrix = rocks.map(() => new THREE.Matrix4());
  foam.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const q = new THREE.Quaternion();
  const sv = new THREE.Vector3();
  const Y = new THREE.Vector3(0, 1, 0);
  // a stack that would stand on the island or inside a landmark is put away until it wraps elsewhere
  const place = (r: Slot, i: number) => {
    r.hidden = island.excludes(r.pos.x, r.pos.z, r.radius);
    // Leave a clear approach to the arch and some open sea directly beyond the headland.
    const sx = r.pos.x - island.spot.x, sz = r.pos.z - island.spot.z;
    const ahead = sx * island.facing.x + sz * island.facing.z;
    const lateral = sx * island.facing.z - sz * island.facing.x;
    if (ahead > 0 && ahead < 840 && Math.abs(lateral) < ahead * .22 + r.radius) r.hidden = true;
    const dx = sx-170*island.facing.x-20*island.facing.z, dz = sz-170*island.facing.z+20*island.facing.x;
    const ax = Math.sin(island.startHeading), az = Math.cos(island.startHeading);
    if (Math.abs(dx*az-dz*ax) < r.radius+52 && Math.abs(dx*ax+dz*az-220)<312) r.hidden = true;
    r.height = r.hidden ? -1e4 : r.baseHeight;
    const k = r.hidden ? 0 : 1;
    q.setFromAxisAngle(Y, r.rotY);
    rockMatrix[i].compose(r.pos, q, sv.set(r.s * k, r.sy * k, r.s * k));
    if(r.damaged){ r.damaged.visible=!r.hidden; if(!r.hidden) rockMatrix[i].decompose(r.damaged.position,r.damaged.quaternion,r.damaged.scale); }
    const f = r.radius * 3.74 * k;
    foamMatrix[i].compose(r.pos, q, sv.set(f, r.baseHeight, f));
  };
  rocks.forEach(place);

  // A single instanced mesh has a world-sized bound. Test individual stacks instead, then
  // upload new matrices only when membership or level of detail actually changes.
  const bounds = new THREE.Sphere();
  const buckets = new Uint8Array(rocks.length);
  function packVisible() {
    for (const l of lods) l.near.count = l.far.count = 0;
    foam.count = 0;
    for (let i = 0; i < rocks.length; i++) {
      if (!buckets[i]) continue;
      if (buckets[i] & 4) foam.setMatrixAt(foam.count++, foamMatrix[i]);
      if (rocks[i].damaged) continue;
      const l = lods[rocks[i].variant];
      const m = buckets[i] & 2 ? l.near : l.far;
      m.setMatrixAt(m.count++, rockMatrix[i]);
    }
    reflected.count = foam.count;
    reflected.visible = foam.visible = foam.count > 0;
    foam.instanceMatrix.needsUpdate = true;
    for (const l of lods) {
      l.near.visible = l.near.count > 0;
      l.far.visible = l.far.count > 0;
      if (l.near.visible) l.near.instanceMatrix.needsUpdate = true;
      if (l.far.visible) l.far.instanceMatrix.needsUpdate = true;
    }
  }

  const half = ROCK_FIELD / 2;
  let dirty = true;
  const update = (t: number, focus: THREE.Vector3, view: THREE.Frustum) => {
    foamMat.uniforms.uTime.value = t;
    for (let i = 0; i < rocks.length; i++) {
      const r = rocks[i];
      let moved = island.moved;
      const dx = r.pos.x - focus.x;
      const dz = r.pos.z - focus.z;
      if (dx > half) { r.pos.x -= ROCK_FIELD; moved = true; }
      else if (dx < -half) { r.pos.x += ROCK_FIELD; moved = true; }
      if (dz > half) { r.pos.z -= ROCK_FIELD; moved = true; }
      else if (dz < -half) { r.pos.z += ROCK_FIELD; moved = true; }
      if (moved) {
        place(r, i);
        dirty = true;
      }
      let code = 0;
      if (!r.hidden) {
        bounds.center.set(r.pos.x, r.height*.47, r.pos.z);
        bounds.radius = r.height * .66 + r.radius * 1.5;
        if (view.intersectsSphere(bounds)) {
          const d = Math.hypot(r.pos.x-focus.x, r.pos.z-focus.z) - r.radius;
          if (d < 2560) code = (d < ROCK_NEAR + (buckets[i] & 2 ? 40 : 0) ? 2 : 1) | (d < 1550 ? 4 : 0);
        }
      }
      if (buckets[i] !== code) { buckets[i] = code; dirty = true; }
    }
    if (dirty) packVisible();
    dirty = false;
  };

  function damage(at:THREE.Vector3,power:number,rock?:Rock) {
    if(!rock) {excavate(at,power);return;}
    const i=rocks.indexOf(rock as Slot);
    if(i<0) return;
    if(!rock.damaged) {
      const m=new THREE.Mesh(variants[rocks[i].variant].near,rockMat);
      rockMatrix[i].decompose(m.position,m.quaternion,m.scale);
      m.receiveShadow=true;scene.add(m);rock.damaged=m;dirty=true;
    }
    dent(rock.damaged,at,power,true);
  }
  function resetDamage(){
    restoreTerrain();
    for(const r of rocks) {r.damaged?.removeFromParent();delete r.damaged;}
    dirty=true;
  }
  return { rocks: rocks as Rock[], update, damage, resetDamage };
}

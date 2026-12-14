import * as THREE from "three";
import { asset } from "./asset";
import type { Sky } from "three/examples/jsm/objects/Sky.js";
import { createSunsetSky, installHazeFog } from "./sky";
import { createOcean, waveHeightGLSL, waveUniform } from "./ocean";
import { createClouds } from "./clouds";
import { Spray } from "./spray";
import { mergeVertices } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { fbm, hash3, noise3, rand, smoothstepJS } from "./noise";
import { createIsland, ISLAND_SINK, type Island } from "./island";
import { createArchipelago, type IsleInfo } from "./archipelago";

export type Rock = { pos: THREE.Vector3; radius: number; height: number };

export type World = {
  island: Island;
  archipelago: { info: () => IsleInfo[]; built: () => number };
  ocean: ReturnType<typeof createOcean>;
  sky: Sky;
  sun: THREE.Vector3;
  sunLight: THREE.DirectionalLight;
  rocks: Rock[];
  spray: Spray;
  update: (dt: number, t: number, focus: THREE.Vector3) => void;
};

const ROCK_FIELD = 5200;
const ROCK_COUNT = 260;
const ROCK_VARIANTS = 16;
// Far rocks sink below the horizon before they wrap around, so nothing pops in.
const SINK_START = 1700;
const SINK_K = 0.0002;
export const FOG_COLOR = new THREE.Color(0xb9c3c6);
export const FOG_DENSITY = 0.0002;
// rocks closer than this get the detailed mesh
const ROCK_NEAR = 750;

export function createWorld(scene: THREE.Scene, renderer: THREE.WebGLRenderer): World {
  const sunset = createSunsetSky(renderer);
  installHazeFog(sunset.hazeGLSL);
  FOG_COLOR.copy(sunset.horizon);
  const { sky, sun, cubeRT } = sunset;
  scene.add(sky);
  scene.environment = sunset.environment;
  scene.environmentIntensity = 0.6;

  const ocean = createOcean(cubeRT.texture, sun);
  scene.add(ocean.mesh);

  // low evening sun: warm and strong, with a dusky violet sky fill
  const sunLight = new THREE.DirectionalLight(new THREE.Color(1.0, 0.64, 0.4), 2.7);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  const sc = sunLight.shadow.camera;
  sc.left = -15; sc.right = 15; sc.top = 15; sc.bottom = -15; sc.near = 1; sc.far = 220;
  sunLight.shadow.bias = -0.0003;
  sunLight.shadow.normalBias = 0.025;
  scene.add(sunLight, sunLight.target);
  scene.add(new THREE.HemisphereLight(0x9c96c8, 0x2a2026, 0.34));

  scene.fog = new THREE.FogExp2(FOG_COLOR, FOG_DENSITY);

  const clouds = createClouds(sun, 12000, sunset.hazeGLSL);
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

  const update = (_dt: number, t: number, focus: THREE.Vector3) => {
    ocean.update(t, focus);
    sky.position.copy(focus);
    sunLight.position.copy(focus).addScaledVector(sun, 90);
    sunLight.target.position.copy(focus);
    island.update(t, focus);
    rockField.update(t, focus);
    spray.flush();
  };

  return { island, archipelago, ocean, sky, sun, sunLight, rocks: rockField.rocks, spray, update };
}

// ---------- sea stacks ----------
type StackShape = { seed: number; height: number; radius: number; top: number; lean: number; leanDir: number; bed: number; warm: number };

function randomStack(): StackShape {
  return {
    seed: Math.floor(Math.random() * 1e6),
    height: rand(25, 110),
    radius: rand(8, 26),
    top: rand(0.45, 0.8),
    lean: rand(-0.12, 0.12),
    leanDir: rand(0, Math.PI * 2),
    bed: rand(2.2, 5.5),
    warm: Math.random(),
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
    let f = fbm(cx * 1.4, y / 26, cz * 1.4, seed, 3) * 0.34;
    // vertical joints: sharp creases running down the face
    const j = noise3(cx * 3.2 + 9, y / 55, cz * 3.2, seed + 5);
    f -= Math.pow(1 - Math.abs(j), 6) * 0.1;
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
    f += 0.18 * smoothstepJS(-1, -6, y);
    // the crown rounds off and breaks up
    f -= smoothstepJS(0.9, 1, h) * 0.22;

    if (!isCapCentre) {
      v.x *= 1 + f;
      v.z *= 1 + f;
    }
    if (h > 0.999) v.y += fbm(v.x / 9, 0, v.z / 9, seed + 13, 3) * height * 0.07 - rxz * 0.05;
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

export function rockMaterial(sink = sinkGLSL, appear: THREE.IUniform = { value: 1 }) {
  const uniforms = { ...rockTextures(), uScale: { value: 1 / 7 }, uAppear: appear };
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0 });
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
        varying vec3 vTP;
        varying vec3 vTN;
        varying float vH;`,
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
        vec3 alb = texture2D(tAlb, uvX).rgb * bw.x + texture2D(tAlb, uvY).rgb * bw.y + texture2D(tAlb, uvZ).rgb * bw.z;
        // a second, much larger projection breaks up the tiling
        float k2 = 0.17;
        vec3 macro = texture2D(tAlb, uvX * k2 + 0.31).rgb * bw.x + texture2D(tAlb, uvY * k2 + 0.57).rgb * bw.y + texture2D(tAlb, uvZ * k2 + 0.13).rgb * bw.z;
        float lum = dot(alb, vec3(0.299, 0.587, 0.114));
        float mlum = dot(macro, vec3(0.299, 0.587, 0.114));
        // keep the stone's detail but pull its colour toward the grey-brown of sea cliffs
        alb = mix(vec3(lum), alb, 0.35) * (0.7 + mlum * 0.9);
        vec3 arm = texture2D(tArm, uvX).rgb * bw.x + texture2D(tArm, uvY).rgb * bw.y + texture2D(tArm, uvZ).rgb * bw.z;
        float rockAO = mix(1.0, arm.r, 0.85);
        vec3 stone = alb * vColor.rgb * 2.3;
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
        diffuseColor.rgb = stone;`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        /* glsl */ `
        float roughnessFactor = mix(clamp(arm.g * 1.05, 0.55, 1.0), 0.2, wet * 0.85);
        roughnessFactor = mix(roughnessFactor, 0.95, grass);`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
        {
          vec3 nX = texture2D(tNor, uvX).xyz * 2.0 - 1.0;
          vec3 nY = texture2D(tNor, uvY).xyz * 2.0 - 1.0;
          vec3 nZ = texture2D(tNor, uvZ).xyz * 2.0 - 1.0;
          float ns = 1.25;
          nX.xy *= ns; nY.xy *= ns; nZ.xy *= ns;
          nX.x *= sgn.x; nY.x *= sgn.y; nZ.x *= -sgn.z;
          // whiteout blend onto the surface normal, per projection
          nX = vec3(nX.xy + tN.zy, abs(nX.z) * tN.x);
          nY = vec3(nY.xy + tN.xz, abs(nY.z) * tN.y);
          nZ = vec3(nZ.xy + tN.xy, abs(nZ.z) * tN.z);
          vec3 wn = normalize(nX.zyx * bw.x + nY.xzy * bw.y + nZ.xyz * bw.z);
          normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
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
  return mat;
}

function makeRocks(scene: THREE.Scene, island: Island) {
  const rockMat = rockMaterial();

  const variants: { near: THREE.BufferGeometry; far: THREE.BufferGeometry; height: number; radius: number }[] = [];
  for (let i = 0; i < ROCK_VARIANTS; i++) {
    const shape = randomStack();
    variants.push({ near: rockGeometry(shape, 72, 64), far: rockGeometry(shape, 22, 14), height: shape.height, radius: shape.radius });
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
      m.count = 0;
      scene.add(m);
      return m;
    };
    return { near: mk(v.near), far: mk(v.far) };
  });
  const rockMatrix = rocks.map(() => new THREE.Matrix4());

  // Foam ring where each stack meets the water, riding the swell
  const noise = new THREE.TextureLoader().load(asset("/textures/waternormals.jpg"));
  noise.wrapS = noise.wrapT = THREE.RepeatWrapping;
  const foamMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uWaves: waveUniform(),
      uNoise: { value: noise },
      uColor: { value: new THREE.Color(0.86, 0.9, 0.9) },
      uFogColor: { value: FOG_COLOR.clone() },
      uFogDensity: { value: FOG_DENSITY },
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uFogDensity;
      varying vec2 vUv;
      varying float vFog;
      ${waveHeightGLSL}
      void main() {
        vUv = uv;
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
      void main() {
        vec2 c = vUv * 2.0 - 1.0;
        float r = length(c);
        float ring = smoothstep(0.3, 0.5, r) * (1.0 - smoothstep(0.6, 1.0, r));
        float n = texture2D(uNoise, vUv * 3.0 + vec2(uTime * 0.03, -uTime * 0.02)).r;
        float pulse = 0.65 + 0.35 * sin(uTime * 1.3 - r * 9.0);
        float a = ring * smoothstep(0.35, 0.75, n * pulse + 0.25) * 0.8;
        if (a < 0.01) discard;
        gl_FragColor = vec4(mix(uColor, uFogColor, clamp(vFog, 0.0, 1.0)), a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const foamGeo = new THREE.PlaneGeometry(1, 1, 12, 12).rotateX(-Math.PI / 2);
  const foam = new THREE.InstancedMesh(foamGeo, foamMat, ROCK_COUNT);
  foam.frustumCulled = false;
  scene.add(foam);

  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const sv = new THREE.Vector3();
  const Y = new THREE.Vector3(0, 1, 0);
  // a stack that would stand on the island or inside a landmark is put away until it wraps elsewhere
  const place = (r: Slot, i: number) => {
    r.hidden = island.excludes(r.pos.x, r.pos.z, r.radius);
    r.height = r.hidden ? -1e4 : r.baseHeight;
    const k = r.hidden ? 0 : 1;
    q.setFromAxisAngle(Y, r.rotY);
    rockMatrix[i].compose(r.pos, q, sv.set(r.s * k, r.sy * k, r.s * k));
    const f = r.radius * 3.1 * k;
    m4.compose(r.pos, q, sv.set(f, 1, f));
    foam.setMatrixAt(i, m4);
  };
  rocks.forEach(place);
  foam.instanceMatrix.needsUpdate = true;

  let lodTimer = 0;
  const assignLods = (focus: THREE.Vector3) => {
    for (const l of lods) l.near.count = l.far.count = 0;
    for (let i = 0; i < rocks.length; i++) {
      const r = rocks[i];
      const d = Math.hypot(r.pos.x - focus.x, r.pos.z - focus.z) - r.radius;
      if (r.hidden) continue;
      const l = lods[r.variant];
      const m = d < ROCK_NEAR ? l.near : l.far;
      m.setMatrixAt(m.count++, rockMatrix[i]);
    }
    for (const l of lods) {
      l.near.instanceMatrix.needsUpdate = true;
      l.far.instanceMatrix.needsUpdate = true;
    }
  };

  const half = ROCK_FIELD / 2;
  const update = (t: number, focus: THREE.Vector3) => {
    foamMat.uniforms.uTime.value = t;
    let foamDirty = false;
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
        foamDirty = true;
      }
    }
    if (foamDirty) foam.instanceMatrix.needsUpdate = true;
    if (foamDirty || --lodTimer <= 0) {
      lodTimer = 20;
      assignLods(focus);
    }
  };

  return { rocks: rocks as Rock[], update };
}

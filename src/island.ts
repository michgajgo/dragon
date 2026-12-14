import * as THREE from "three";
import { asset } from "./asset";
import { fbm, noise3, smoothstepJS, mulberry } from "./noise";
import { surfaceNets, type MeshData } from "./mesher";
import { angDiff, archSDF, bladeSDF, columnSDF, makeCoast, terrace, type SDF } from "./terrain";

// A Faroe-style island: sheer basalt sea cliffs with grass rolling over the lip, terraced mountains
// inland, a cove with a waterfall dropping straight into the sea, and giant stacks offshore: a jagged
// blade, a sea arch you can fly through, and tall columns. The whole group repeats every ISLAND_FIELD
// metres so there is always land somewhere ahead; far away it sinks below the horizon before it moves.

export const ISLAND_FIELD = 14000;
export const ISLAND_SINK = { start: 2600, k: 5.6e-5 };

const RX = 1250;
const RZ = 820;
const EXT_X = 1650;
const EXT_Z = 1200;
const GX = 550;
const GZ = 400;
const SPOT_TH = -0.2; // where the walker stands, on a headland
const COVE_TH = -0.5; // the cove with the waterfall, to the walker's left

export type RockTextures = { tAlb: THREE.IUniform; tNor: THREE.IUniform; tArm: THREE.IUniform };

export type Island = {
  group: THREE.Group;
  /** Ground height in world coordinates, -60 out at sea. */
  heightAt(x: number, z: number): number;
  /** How deep a sphere at p with radius r is in the island or a landmark; the push-out direction goes to `n`. */
  collide(p: THREE.Vector3, r: number, n: THREE.Vector3): number;
  /** p is inside rock or ground */
  solid(p: THREE.Vector3): boolean;
  /** a stack of the regular rock field would stand on land or inside a landmark here */
  excludes(x: number, z: number, r: number): boolean;
  spot: THREE.Vector3;
  facing: THREE.Vector3;
  /** a new flight heads from the world origin toward the arch */
  startHeading: number;
  update(t: number, focus: THREE.Vector3): void;
  /** the island jumped to its next copy; anything placed relative to it must be checked again */
  moved: boolean;
  /** How far p is from the nearest waterfall; the closest point of its falling water goes to `out`. */
  nearestFall(p: THREE.Vector3, out: THREE.Vector3): number;
};

// ---------- coastline: radius around the island centre as a function of angle ----------
const coast = makeCoast(RX, RZ, 101, { notches: [[COVE_TH, 0.3, 0.1]], capes: [[SPOT_TH, 0.05, 0.06]] });
const coastDist = coast.dist;

// the stream that feeds the waterfall: from the cove's far wall straight inland
let fallTop = new THREE.Vector3();
let fallOut = new THREE.Vector2(1, 0);

function rawHeight(x: number, z: number) {
  const { d, inland } = coastDist(x, z);
  // cliff height changes along the coast: low over the coves, towering on the headlands
  const hN = Math.min(1, Math.max(0, 0.5 + 0.75 * fbm(x / 700, z / 700, 3.3, 103, 3)));
  const top = 38 + 200 * Math.pow(hN, 1.35);
  if (d < 0) {
    let h = Math.max(-48, -5 + d * 0.4);
    // boulders and reefs at the foot of the cliffs
    const b = fbm(x / 11, z / 11, 0.7, 105, 2);
    h = Math.max(h, (-3 + Math.max(0, b + 0.15) * 9) * smoothstepJS(-38, -3, d) - (1 - smoothstepJS(-38, -3, d)) * 40);
    return h;
  }
  const W = 8 + 12 * (0.5 + 0.5 * noise3(x / 110, 0, z / 110, 106));
  // the wall rises straight out of the sea and rounds over at the lip; lava beds step it back in ledges
  const s = Math.min(1, d / W);
  const f = Math.sqrt(s) * (1 - 0.15 * (1 - s));
  const raw = -5 + (top + 5) * f;
  const bedH = 16 + 8 * noise3(x / 300, 1, z / 300, 110);
  let h = raw < top - 4 ? terrace(raw, bedH) * 0.55 + raw * 0.45 : raw;
  // grass rolls over the lip and rises in humps
  h += Math.max(0, d - W) * 0.05 + 22 * (0.5 + 0.5 * fbm(x / 160, z / 160, 1.1, 107, 3)) * smoothstepJS(W, W + 90, d);
  // terraced basalt mountains well inland
  const m = Math.max(0, fbm(x / 1050, z / 1050, 7.7, 104, 4) + 0.22) * 760 * smoothstepJS(0.12, 0.55, inland);
  h += terrace(m, 34) * 0.75 + m * 0.25;
  // the stream valley
  const vx = x - fallTop.x, vz = z - fallTop.z;
  const along = -(vx * fallOut.x + vz * fallOut.y);
  const perp = vx * -fallOut.y + vz * fallOut.x;
  const valley = Math.exp(-((perp / (38 + along * 0.08)) ** 2)) * smoothstepJS(-30, 10, along) * (1 - smoothstepJS(450, 900, along));
  h -= valley * (28 + along * 0.06) * smoothstepJS(0, W + 6, d);
  return h;
}

// ---------- landmarks: signed distance fields meshed with surface nets ----------
type Landmark = { cx: number; cz: number; yaw: number; sdf: SDF; radius: number; top: number; mesh?: THREE.Mesh };

/** A rock mesh from the mesher, with the attributes the rock material reads. */
export function rockGeometry(data: MeshData, seed: number) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(data.position, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(data.normal, 3));
  geo.setIndex(new THREE.BufferAttribute(data.index, 1));
  const P = geo.attributes.position;
  const N = geo.attributes.normal;
  const n = P.count;
  const aH = new Float32Array(n);
  const col = new Float32Array(n * 3);
  const base = new THREE.Color().setHSL(0.075, 0.07, 0.3);
  const c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const y = P.getY(i);
    // aH drives the material: pale ledges below, grass on the up-facing parts high up
    aH[i] = 0.5 + 0.5 * smoothstepJS(28, 75, y + noise3(P.getX(i) / 30, 0, P.getZ(i) / 30, seed) * 20);
    c.copy(base).offsetHSL(0, 0, noise3(P.getX(i) / 14, y / 10, P.getZ(i) / 14, seed + 2) * 0.06 + N.getY(i) * 0.03);
    col.set([c.r, c.g, c.b], i * 3);
  }
  geo.setAttribute("aH", new THREE.BufferAttribute(aH, 1));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
  geo.computeBoundingSphere();
  return geo;
}

function meshLandmark(lm: Landmark, rockMat: THREE.Material, cell: number, bounds: [number, number, number][], seed: number) {
  const geo = rockGeometry(surfaceNets(lm.sdf, bounds[0], bounds[1], cell), seed);
  const mesh = new THREE.Mesh(geo, rockMat);
  mesh.position.set(lm.cx, 0, lm.cz);
  mesh.rotation.y = lm.yaw;
  mesh.receiveShadow = true;
  lm.mesh = mesh;
  return mesh;
}

// ---------- terrain material: basalt cliffs, grass on the slopes, wet rock and foam at the waterline ----------
let groundTex: { tGrass: THREE.IUniform; tGrassN: THREE.IUniform; tFoam: THREE.IUniform } | null = null;
/** `moss` (0..1): how far turf and moss climb the steep faces; the wet green islands get more. */
export function terrainMaterial(rockTex: RockTextures, sink: string, time: { value: number }, moss = 0.15, appear: THREE.IUniform = { value: 1 }) {
  if (!groundTex) {
    const tl = new THREE.TextureLoader();
    const tex = (url: string, srgb: boolean) => {
      const t = tl.load(url);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = 8;
      t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      return t;
    };
    groundTex = {
      tGrass: { value: tex(asset("/textures/grass/grass_diff.jpg"), true) },
      tGrassN: { value: tex(asset("/textures/grass/grass_nor_gl.jpg"), false) },
      tFoam: { value: tex(asset("/textures/waternormals.jpg"), false) },
    };
  }
  const uniforms = { ...rockTex, ...groundTex, uTime: time, uMoss: { value: moss }, uAppear: appear };
  const mat = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", `#include <common>\nvarying vec3 vTP;\nvarying vec3 vTN;`)
      .replace(
        "#include <project_vertex>",
        /* glsl */ `
        vec4 rw = modelMatrix * vec4(transformed, 1.0);
        vTP = transformed;
        vTN = normalize(objectNormal);
        ${sink}
        vec4 mvPosition = viewMatrix * rw;
        gl_Position = projectionMatrix * mvPosition;`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        "#include <common>",
        /* glsl */ `#include <common>
        uniform sampler2D tAlb; uniform sampler2D tNor; uniform sampler2D tArm;
        uniform sampler2D tGrass; uniform sampler2D tGrassN; uniform sampler2D tFoam;
        uniform float uTime; uniform float uMoss; uniform float uAppear;
        varying vec3 vTP; varying vec3 vTN;`,
      )
      .replace(
        "#include <color_fragment>",
        /* glsl */ `
        vec3 tN = normalize(vTN);
        vec3 bw = pow(abs(tN), vec3(4.0));
        bw /= bw.x + bw.y + bw.z;
        vec3 sgn = sign(tN + 1e-4);
        float sc = 1.0 / 11.0;
        vec2 uvX = vTP.zy * sc; uvX.x *= sgn.x;
        vec2 uvY = vTP.xz * sc; uvY.x *= sgn.y;
        vec2 uvZ = vTP.xy * sc; uvZ.x *= -sgn.z;
        vec3 alb = texture2D(tAlb, uvX).rgb * bw.x + texture2D(tAlb, uvY).rgb * bw.y + texture2D(tAlb, uvZ).rgb * bw.z;
        float k2 = 0.11;
        vec3 macro = texture2D(tAlb, uvX * k2 + 0.31).rgb * bw.x + texture2D(tAlb, uvY * k2 + 0.57).rgb * bw.y + texture2D(tAlb, uvZ * k2 + 0.13).rgb * bw.z;
        // a second, larger and turned copy of the photo, blended in patches, so the 11 m tiles stop reading as a grid
        vec3 alb2 = texture2D(tAlb, uvX.yx * 0.43 + 0.71).rgb * bw.x + texture2D(tAlb, uvY.yx * 0.43 + 0.29).rgb * bw.y + texture2D(tAlb, uvZ.yx * 0.43 + 0.83).rgb * bw.z;
        float tileMix = smoothstep(0.3, 0.7, dot(macro, vec3(0.6, 0.3, 0.1)) + (texture2D(tAlb, vTP.xz * 0.0031 + vTP.y * 0.004).g - 0.5));
        alb = mix(alb, alb2, tileMix);
        // far away the photo detail turns into a repeating speckle; fade to the broad pattern instead
        float farK = smoothstep(120.0, 650.0, length(vViewPosition));
        alb = mix(alb, macro * 0.95, farK * 0.75);
        float lum = dot(alb, vec3(0.299, 0.587, 0.114));
        float mlum = dot(macro, vec3(0.299, 0.587, 0.114));
        vec3 arm = texture2D(tArm, uvX).rgb * bw.x + texture2D(tArm, uvY).rgb * bw.y + texture2D(tArm, uvZ).rgb * bw.z;
        float rockAO = mix(1.0, arm.r, 0.8 * (1.0 - farK * 0.85));
        // dark basalt in beds: thin pale partings between thick dark flows
        vec3 rock = mix(vec3(lum), alb, 0.4) * (0.75 + mlum * 0.9) * vec3(1.02, 0.96, 0.88);
        // basalt flows in thick beds, with thin red-brown tuff partings between them
        // beds of uneven thickness that swell, thin and dip gently along the coast
        float warp = (texture2D(tAlb, vTP.xz * 0.0019 + 0.4).r - 0.5) * 34.0 + (texture2D(tAlb, vTP.zx * 0.0007).g - 0.5) * 60.0;
        float by = vTP.y + warp;
        float bed = by / 19.0 + 0.45 * sin(by / 7.3) + mlum * 0.3;
        float bf = fract(bed);
        float parting = 1.0 - smoothstep(0.0, 0.05, bf) * (1.0 - smoothstep(0.93, 1.0, bf));
        parting *= smoothstep(0.25, 0.6, texture2D(tAlb, vTP.xz * 0.004 + vec2(0.0, floor(bed) * 0.37)).r);
        rock *= mix(0.86, 1.04, smoothstep(0.08, 0.7, bf));
        rock = mix(rock, rock * vec3(1.4, 1.08, 0.84) + 0.02, parting * 0.6);
        // green streaks where grass clings to ledges on the cliff
        float ledge = smoothstep(0.28, 0.5, tN.y) * smoothstep(0.45, 0.7, mlum + lum * 0.5) * step(6.0, vTP.y);
        rock = mix(rock, vec3(0.13, 0.17, 0.06) * (0.7 + lum), ledge * 0.85);
        // moss in streaks and cushions down the faces, thickest where water seeps out of the beds
        float mossN = texture2D(tAlb, vTP.xz * 0.011 + vTP.y * 0.009).g + texture2D(tAlb, vec2(vTP.x + vTP.z, vTP.y * 2.6) * 0.006).r * 0.7 - 0.85;
        float mossAmt = uMoss * smoothstep(-0.25, 0.35, tN.y * 0.8 + mossN * 0.9 + parting * 0.25) * smoothstep(7.0, 26.0, vTP.y);
        rock = mix(rock, vec3(0.06, 0.12, 0.025) * (0.55 + lum * 1.3), clamp(mossAmt * 1.15, 0.0, 0.92));

        // grass: photo texture pulled toward Faroe greens, lush to sun-bleached in broad patches
        vec2 gUv = vTP.xz / 4.5;
        vec3 g = texture2D(tGrass, gUv).rgb;
        vec3 gFar = texture2D(tGrass, gUv * 0.093 + 0.37).rgb;
        float glum = dot(g, vec3(0.299, 0.587, 0.114));
        float patchN = texture2D(tAlb, vTP.xz * 0.0009 + 0.2).r + dot(gFar, vec3(0.33)) - 0.75;
        vec3 lush = vec3(0.13, 0.25, 0.035);
        vec3 bleached = vec3(0.34, 0.31, 0.11);
        vec3 grassCol = mix(lush, bleached, smoothstep(-0.18, 0.3, patchN)) * (0.45 + glum * 1.5);
        grassCol = mix(grassCol, g * vec3(0.55, 0.62, 0.32), 0.18);
        float grassAmt = smoothstep(0.6 - uMoss * 0.22, 0.8 - uMoss * 0.18, tN.y + (glum - 0.45) * 0.3) * smoothstep(4.0, 10.0, vTP.y);
        vec3 col = mix(rock, grassCol, grassAmt);

        // wet rock, the tide line, and foam working at the foot of the cliffs
        float wet = 1.0 - smoothstep(0.3, 5.0 + mlum * 3.0, vTP.y);
        col *= mix(1.0, 0.4, wet * (1.0 - grassAmt));
        col = mix(col, vec3(0.03, 0.045, 0.03), (1.0 - smoothstep(-0.3, 1.4, vTP.y)) * 0.6);
        float fn = texture2D(tFoam, vTP.xz * 0.02 + vec2(uTime * 0.012, -uTime * 0.008)).r + texture2D(tFoam, vTP.zx * 0.05 - uTime * 0.02).g * 0.5;
        float surge = 1.6 + 0.9 * sin(uTime * 0.8 + vTP.x * 0.03 + vTP.z * 0.02);
        float foam = smoothstep(-0.8, 0.2, vTP.y) * (1.0 - smoothstep(0.4, surge, vTP.y)) * smoothstep(0.55, 1.0, fn);
        col = mix(col, vec3(0.85, 0.88, 0.88), foam * 0.85);
        diffuseColor.rgb = col;`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        /* glsl */ `
        float roughnessFactor = mix(clamp(arm.g * 1.05, 0.6, 1.0), 0.95, grassAmt);
        roughnessFactor = mix(roughnessFactor, 0.25, wet * (1.0 - grassAmt) * 0.85);`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        /* glsl */ `
        {
          // close up the 11 m photo relief; further out a ten-times larger copy, so the lighting has no grid
          vec3 nX = mix(texture2D(tNor, uvX).xyz, texture2D(tNor, uvX * k2 + 0.31).xyz, farK) * 2.0 - 1.0;
          vec3 nY = mix(texture2D(tNor, uvY).xyz, texture2D(tNor, uvY * k2 + 0.57).xyz, farK) * 2.0 - 1.0;
          vec3 nZ = mix(texture2D(tNor, uvZ).xyz, texture2D(tNor, uvZ * k2 + 0.13).xyz, farK) * 2.0 - 1.0;
          nX.x *= sgn.x; nY.x *= sgn.y; nZ.x *= -sgn.z;
          nX = vec3(nX.xy + tN.zy, abs(nX.z) * tN.x);
          nY = vec3(nY.xy + tN.xz, abs(nY.z) * tN.y);
          nZ = vec3(nZ.xy + tN.xy, abs(nZ.z) * tN.z);
          vec3 wnR = normalize(nX.zyx * bw.x + nY.xzy * bw.y + nZ.xyz * bw.z);
          vec3 gn = texture2D(tGrassN, gUv).xyz * 2.0 - 1.0;
          vec3 wnG = normalize(vec3(gn.x * 0.8 + tN.x, tN.y, -gn.y * 0.8 + tN.z));
          vec3 wn = normalize(mix(wnR, wnG, grassAmt));
          normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
        }`,
      )
      .replace(
        "#include <aomap_fragment>",
        /* glsl */ `
        float ao = mix(rockAO, 1.0, grassAmt);
        reflectedLight.indirectDiffuse *= ao;
        reflectedLight.indirectSpecular *= ao;
        reflectedLight.directDiffuse *= mix(1.0, ao, 0.5);`,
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
  mat.customProgramCacheKey = () => "terrain|" + sink;
  return mat;
}

// ---------- waterfall: a ribbon of falling water with mist where it hits the sea ----------
let fallShared: { mat: THREE.ShaderMaterial; mist: THREE.Texture } | null = null;
function fallMaterial(sink: string, time: { value: number }, fog: THREE.FogExp2, haze: string) {
  if (fallShared) return fallShared;
  const noise = new THREE.TextureLoader().load(asset("/textures/waternormals.jpg"));
  noise.wrapS = noise.wrapT = THREE.RepeatWrapping;
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: { uTime: time, uNoise: { value: noise }, uFogDensity: { value: fog.density } },
    vertexShader: /* glsl */ `
      uniform float uFogDensity;
      varying vec2 vUv;
      varying float vFog;
      varying vec3 vView;
      void main() {
        vUv = uv;
        vec4 rw = modelMatrix * vec4(position, 1.0);
        ${sink}
        vView = rw.xyz - cameraPosition;
        vec4 mv = viewMatrix * rw;
        gl_Position = projectionMatrix * mv;
        vFog = 1.0 - exp(-pow(length(mv.xyz) * uFogDensity, 2.0));
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform sampler2D uNoise;
      varying vec2 vUv;
      varying float vFog;
      varying vec3 vView;
      ${haze}
      void main() {
        float v = 1.0 - vUv.y;
        float edge = smoothstep(0.0, 0.3, vUv.x) * smoothstep(1.0, 0.7, vUv.x);
        float n1 = texture2D(uNoise, vec2(vUv.x * 1.6, v * 2.2 - uTime * 0.55)).r;
        float n2 = texture2D(uNoise, vec2(vUv.x * 4.0 + 0.3, v * 0.9 - uTime * 0.9)).g;
        float streak = smoothstep(0.32, 0.85, n1 * 0.6 + n2 * 0.6);
        float a = edge * (0.25 + streak * 0.6) * smoothstep(0.0, 0.04, v);
        a *= 1.0 - smoothstep(0.85, 1.0, v) * 0.5;
        // white water catching the evening light
        vec3 c = mix(vec3(0.5, 0.5, 0.56), vec3(1.0, 0.86, 0.74), streak);
        gl_FragColor = vec4(mix(c, hazeColor(vView), clamp(vFog, 0.0, 1.0)), a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const cv = document.createElement("canvas");
  cv.width = cv.height = 128;
  const g = cv.getContext("2d")!;
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, "rgba(255,255,255,0.55)");
  grd.addColorStop(0.5, "rgba(255,255,255,0.18)");
  grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  fallShared = { mat, mist: new THREE.CanvasTexture(cv) };
  return fallShared;
}

export function makeWaterfall(
  top: THREE.Vector3,
  out: THREE.Vector2,
  height: number,
  look: { sink: string; time: { value: number }; fog: THREE.FogExp2; haze: string },
  width = 7,
  /** the ground in the same frame as `top`; where the face is not sheer the water slides down it */
  ground?: (x: number, z: number) => number,
) {
  const { mat, mist: mistTex } = fallMaterial(look.sink, look.time, look.fog, look.haze);
  const segs = 48;
  const geo = new THREE.PlaneGeometry(1, 1, 1, segs);
  const P = geo.attributes.position;
  const spread = Math.min(1.6, 0.6 + height / 220);
  // How far out from the lip each row hangs: it shoots out over the edge, then falls just clear of the
  // face. On a slope (a crater's inner wall, the side of a gorge) a free fall would vanish into the rock,
  // so each row also keeps clear of the first point out where the ground has dropped below it.
  const reach = new Float32Array(segs + 1);
  let far = 0;
  for (let r = 0; r <= segs; r++) {
    const v = r / segs;
    const y = height * (1 - v);
    let o = 2 + Math.sqrt(v) * 16 * spread;
    if (ground) {
      let d = 0;
      while (d < 700 && ground(top.x + out.x * d, top.z + out.y * d) > y - 1.5) d += 1.5;
      o = Math.max(o, d + 2.5);
    }
    far = Math.max(far, o);
    reach[r] = far;
  }
  for (let i = 0; i < P.count; i++) {
    const u = P.getX(i) + 0.5; // 0..1 across
    const v = 0.5 - P.getY(i); // 0 top .. 1 bottom
    const w = width + v * width * 1.85 * spread;
    const y = height * (1 - v);
    P.setXYZ(i, (u - 0.5) * w, y, reach[Math.round(v * segs)]);
  }
  geo.computeBoundingSphere();
  const ribbon = new THREE.Mesh(geo, mat);
  ribbon.position.copy(top);
  ribbon.rotation.y = Math.atan2(out.x, out.y);

  // mist at the foot, soft puffs that swell and fade
  const mist = new THREE.Group();
  const puffs: { s: THREE.Sprite; ph: number; base: number }[] = [];
  const big = Math.min(2, 0.7 + height / 300);
  for (let i = 0; i < 5; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: mistTex, color: 0xf0dccf, transparent: true, depthWrite: false, opacity: 0.5 }));
    const base = (18 + i * 6) * big;
    s.scale.setScalar(base);
    s.position.set((Math.random() - 0.5) * 14, (4 + i * 3) * big, reach[segs] - 6 * spread + Math.random() * 10 * spread);
    mist.add(s);
    puffs.push({ s, ph: Math.random() * 6, base });
  }
  mist.position.set(top.x, 0, top.z);
  mist.rotation.y = ribbon.rotation.y;
  const wp = new THREE.Vector3();
  const update = (t: number, focus?: THREE.Vector3) => {
    // sprites do not sink with the land, so far away they would hang in the air
    if (focus) {
      mist.getWorldPosition(wp);
      mist.visible = Math.hypot(wp.x - focus.x, wp.z - focus.z) < 2200;
      if (!mist.visible) return;
    }
    for (const p of puffs) {
      const k = 0.5 + 0.5 * Math.sin(t * 0.5 + p.ph);
      p.s.scale.setScalar(p.base * (0.85 + k * 0.3));
      (p.s.material as THREE.SpriteMaterial).opacity = 0.25 + k * 0.25;
    }
  };
  // where its roar comes from: the nearest point of the falling sheet, which runs from the lip out to the foot
  const lipL = new THREE.Vector3(0, height, reach[0]), footL = new THREE.Vector3(0, 0, reach[segs]);
  const A = new THREE.Vector3(), B = new THREE.Vector3();
  const nearest = (p: THREE.Vector3, out: THREE.Vector3) => {
    A.copy(lipL).applyMatrix4(ribbon.matrixWorld);
    B.copy(footL).applyMatrix4(ribbon.matrixWorld).sub(A);
    const k = THREE.MathUtils.clamp(out.copy(p).sub(A).dot(B) / B.lengthSq(), 0, 1);
    out.copy(A).addScaledVector(B, k);
    return out.distanceTo(p);
  };
  return { ribbon, mist, update, nearest };
}

// ---------- tall grass around the walker ----------
function makeGrass(center: THREE.Vector3, ground: (x: number, z: number) => number, slope: (x: number, z: number) => number, time: { value: number }) {
  // a clump of four curved blades per instance
  const blades = 4;
  const seg = 4;
  const pos: number[] = [];
  const uvs: number[] = [];
  const nrm: number[] = [];
  const idx: number[] = [];
  const rnd = mulberry(77);
  for (let b = 0; b < blades; b++) {
    const a = rnd() * Math.PI * 2;
    const ox = (rnd() - 0.5) * 0.18, oz = (rnd() - 0.5) * 0.18;
    const lean = 0.15 + rnd() * 0.35;
    const h = 0.6 + rnd() * 0.4;
    const w = 0.022 + rnd() * 0.02;
    const ca = Math.cos(a), sa = Math.sin(a);
    const start = pos.length / 3;
    for (let i = 0; i <= seg; i++) {
      const v = i / seg;
      const width = w * (1 - v * 0.92);
      const bend = lean * v * v;
      const cxp = ox + ca * bend, czp = oz + sa * bend;
      // blade faces across its lean direction
      pos.push(cxp - sa * width, v * h, czp + ca * width, cxp + sa * width, v * h, czp - ca * width);
      uvs.push(0, v, 1, v);
      nrm.push(0, 1, 0, 0, 1, 0);
    }
    for (let i = 0; i < seg; i++) {
      const q = start + i * 2;
      idx.push(q, q + 1, q + 2, q + 1, q + 3, q + 2);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(nrm, 3));
  geo.setIndex(idx);

  const mat = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = time;
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", `#include <common>\nuniform float uTime;\nvarying float vV;`)
      .replace(
        "#include <project_vertex>",
        /* glsl */ `
        vV = uv.y;
        vec4 rw = modelMatrix * instanceMatrix * vec4(transformed, 1.0);
        float sway = sin(uTime * 1.9 + rw.x * 0.35 + rw.z * 0.22) * 0.5 + 0.5;
        float gust = sin(uTime * 0.55 + rw.x * 0.03 - rw.z * 0.02) * 0.5 + 0.5;
        float k = uv.y * uv.y * (0.1 + sway * 0.22 * (0.4 + gust));
        rw.xz += vec2(0.62, 0.78) * k;
        rw.y -= k * 0.25;
        vec4 mvPosition = viewMatrix * rw;
        gl_Position = projectionMatrix * mvPosition;`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", `#include <common>\nvarying float vV;`)
      .replace("#include <color_fragment>", `#include <color_fragment>\ndiffuseColor.rgb *= mix(0.28, 1.05, vV);`);
  };

  const count = 12000;
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const p = new THREE.Vector3();
  const Y = new THREE.Vector3(0, 1, 0);
  const col = new THREE.Color();
  const lush = new THREE.Color(0.2, 0.33, 0.07);
  const gold = new THREE.Color(0.5, 0.44, 0.17);
  let n = 0;
  for (let i = 0; i < count * 3 && n < count; i++) {
    const r = 30 * Math.pow(rnd(), 0.7);
    const a = rnd() * Math.PI * 2;
    const x = center.x + Math.cos(a) * r, z = center.z + Math.sin(a) * r;
    if (slope(x, z) < 0.8) continue;
    const y = ground(x, z);
    if (y < 8) continue;
    p.set(x, y - 0.03, z);
    q.setFromAxisAngle(Y, rnd() * Math.PI * 2);
    const sc = 0.45 + rnd() * 0.75;
    s.set(sc, sc * (0.7 + rnd() * 0.6), sc);
    m4.compose(p, q, s);
    mesh.setMatrixAt(n, m4);
    col.copy(lush).lerp(gold, Math.pow(rnd(), 1.5) * 0.9).multiplyScalar(0.8 + rnd() * 0.4);
    mesh.setColorAt(n, col);
    n++;
  }
  mesh.count = n;
  mesh.computeBoundingSphere();
  mesh.receiveShadow = true;
  return mesh;
}

export function createIsland(
  scene: THREE.Scene,
  opts: { rockMat: THREE.MeshStandardMaterial; rockTex: RockTextures; sink: string; fog: THREE.FogExp2; haze: string },
): Island {
  const group = new THREE.Group();
  scene.add(group);
  const time = { value: 0 };

  // the walker's headland and the waterfall on the far wall of the cove
  const coastPoint = coast.point;
  const wf = coastPoint(COVE_TH - 0.085, 0);
  fallOut = new THREE.Vector2(wf.nx, wf.nz).normalize();
  fallTop = new THREE.Vector3(wf.x, 0, wf.z);

  // ---------- terrain grid ----------
  const vx = GX + 1, vz = GZ + 1;
  const heights = new Float32Array(vx * vz);
  const dx = (EXT_X * 2) / GX, dz = (EXT_Z * 2) / GZ;
  for (let j = 0; j < vz; j++)
    for (let i = 0; i < vx; i++) heights[i + j * vx] = rawHeight(-EXT_X + i * dx, -EXT_Z + j * dz);

  const localHeight = (x: number, z: number) => {
    const fx = (x + EXT_X) / dx, fz = (z + EXT_Z) / dz;
    if (fx < 0 || fz < 0 || fx >= GX || fz >= GZ) return -60;
    const i = Math.floor(fx), j = Math.floor(fz);
    const tx = fx - i, tz = fz - j;
    const h00 = heights[i + j * vx], h10 = heights[i + 1 + j * vx];
    const h01 = heights[i + (j + 1) * vx], h11 = heights[i + 1 + (j + 1) * vx];
    // same split as the mesh triangles, so the ground under your feet matches what you see
    if (tx + tz <= 1) return h00 + (h10 - h00) * tx + (h01 - h00) * tz;
    return h11 + (h01 - h11) * (1 - tx) + (h10 - h11) * (1 - tz);
  };
  const localNormalY = (x: number, z: number) => {
    const e = 2;
    const gx = (localHeight(x + e, z) - localHeight(x - e, z)) / (2 * e);
    const gz = (localHeight(x, z + e) - localHeight(x, z - e)) / (2 * e);
    return 1 / Math.hypot(gx, 1, gz);
  };

  const tgeo = new THREE.BufferGeometry();
  const tp = new Float32Array(vx * vz * 3);
  for (let j = 0; j < vz; j++)
    for (let i = 0; i < vx; i++) {
      const k = (i + j * vx) * 3;
      tp[k] = -EXT_X + i * dx;
      tp[k + 1] = heights[i + j * vx];
      tp[k + 2] = -EXT_Z + j * dz;
    }
  const tidx: number[] = [];
  for (let j = 0; j < GZ; j++)
    for (let i = 0; i < GX; i++) {
      const a = i + j * vx, b = a + 1, c = a + vx, d = c + 1;
      // skip cells that are entirely deep under water
      if (heights[a] < -20 && heights[b] < -20 && heights[c] < -20 && heights[d] < -20) continue;
      tidx.push(a, c, b, b, c, d);
    }
  tgeo.setAttribute("position", new THREE.BufferAttribute(tp, 3));
  tgeo.setIndex(tidx);
  tgeo.computeVertexNormals();
  const terrain = new THREE.Mesh(tgeo, terrainMaterial(opts.rockTex, opts.sink, time, 0.15));
  terrain.receiveShadow = true;
  group.add(terrain);

  // ---------- the walker's spot and the view out to sea ----------
  const sp = coastPoint(SPOT_TH, 26);
  const spotLocal = new THREE.Vector3(sp.x, 0, sp.z);
  spotLocal.y = localHeight(sp.x, sp.z);
  const F = new THREE.Vector3(sp.nx, 0, sp.nz).normalize();
  const R = new THREE.Vector3().crossVectors(F, new THREE.Vector3(0, 1, 0)).normalize();
  const at = (fwd: number, right: number) => spotLocal.clone().addScaledVector(F, fwd).addScaledVector(R, right);
  const yawAlong = (fwd: number, right: number) => Math.atan2(-(F.z * fwd + R.z * right), F.x * fwd + R.x * right);

  // ---------- landmarks ----------
  const landmarks: Landmark[] = [];
  const add = (p: THREE.Vector3, yaw: number, sdf: SDF, radius: number, top: number, cell: number, bounds: [number, number, number][], seed: number) => {
    const lm: Landmark = { cx: p.x, cz: p.z, yaw, sdf, radius, top };
    landmarks.push(lm);
    group.add(meshLandmark(lm, opts.rockMat, cell, bounds, seed));
  };
  const V = (x: number, y: number, z: number): [number, number, number] => [x, y, z];
  // the sea arch, side-on to the headland so you look through it
  add(at(560, -300), yawAlong(0.35, 1), archSDF(190, 105, 46, 310), 120, 125, 3.2, [V(-115, -14, -50), V(115, 135, 50)], 310);
  // its sharp little neighbour
  add(at(660, -150), 0.4, columnSDF(20, 120, 0.12, 320), 40, 130, 3, [V(-48, -12, -48), V(60, 140, 48)], 320);
  // the great blade, its sheer face toward you
  add(at(1250, 160), yawAlong(0.25, 1), bladeSDF(420, 300, 120, 330), 230, 330, 4.2, [V(-235, -14, -80), V(235, 345, 140)], 330);
  // tall columns further along the coast
  add(at(860, 520), 1.2, columnSDF(42, 205, -0.06, 340), 80, 215, 4, [V(-90, -12, -90), V(90, 225, 90)], 340);
  add(at(1900, -820), 2.1, columnSDF(55, 250, 0.08, 350), 100, 265, 4.5, [V(-110, -12, -110), V(130, 275, 110)], 350);
  add(at(300, 760), 0.7, columnSDF(28, 130, 0.1, 360), 55, 140, 3.2, [V(-60, -12, -60), V(70, 150, 60)], 360);

  // ---------- waterfall ----------
  const wfTopH = localHeight(wf.x - wf.nx * 14, wf.z - wf.nz * 14);
  const waterfall = makeWaterfall(
    new THREE.Vector3(wf.x - wf.nx * 14, 0, wf.z - wf.nz * 14),
    fallOut,
    wfTopH - 0.5,
    { sink: opts.sink, time, fog: opts.fog, haze: opts.haze },
    7,
    localHeight,
  );
  group.add(waterfall.ribbon, waterfall.mist);

  // ---------- grass around the walker ----------
  group.add(makeGrass(spotLocal, localHeight, localNormalY, time));

  // ---------- placement and wrapping ----------
  // the world origin, where a new flight starts, lies out at sea in front of the walker
  const start = at(170, -20);
  const origin = start.clone().multiplyScalar(-1).setY(0);
  group.position.copy(origin);
  const toArch = at(560, -300).sub(start);
  const startHeading = Math.atan2(toArch.x, toArch.z);
  const spot = new THREE.Vector3();
  const updateSpot = () => spot.copy(spotLocal).add(group.position);
  updateSpot();

  const _l = new THREE.Vector3();
  const toLm = (lm: Landmark, x: number, y: number, z: number) => {
    const lx = x - group.position.x - lm.cx, lz = z - group.position.z - lm.cz;
    const c = Math.cos(lm.yaw), s = Math.sin(lm.yaw);
    // inverse of the mesh's rotation about Y
    return _l.set(c * lx - s * lz, y, s * lx + c * lz);
  };

  const island: Island = {
    group,
    spot,
    facing: F,
    startHeading,
    moved: false,
    heightAt(x, z) {
      return localHeight(x - group.position.x, z - group.position.z);
    },
    nearestFall: waterfall.nearest,
    collide(p, r, n) {
      let best = 0;
      // ground and cliffs
      const lx = p.x - group.position.x, lz = p.z - group.position.z;
      const h = localHeight(lx, lz);
      if (h > -40 && p.y - r < h + 30) {
        const e = 3;
        const gx = (localHeight(lx + e, lz) - localHeight(lx - e, lz)) / (2 * e);
        const gz = (localHeight(lx, lz + e) - localHeight(lx, lz - e)) / (2 * e);
        const inv = 1 / Math.hypot(gx, 1, gz);
        const dist = (p.y - h) * inv;
        if (dist < r) {
          best = r - dist;
          n.set(-gx * inv, inv, -gz * inv);
        }
      }
      // the stacks and the arch
      for (const lm of landmarks) {
        const wx = group.position.x + lm.cx, wz = group.position.z + lm.cz;
        if (Math.abs(p.x - wx) > lm.radius + r || Math.abs(p.z - wz) > lm.radius + r || p.y > lm.top + r) continue;
        const q = toLm(lm, p.x, p.y, p.z);
        const qx = q.x, qy = q.y, qz = q.z;
        const d = lm.sdf(qx, qy, qz) - 1;
        if (d >= r || r - d <= best) continue;
        const e = 1.5;
        let gx = lm.sdf(qx + e, qy, qz) - lm.sdf(qx - e, qy, qz);
        const gy = lm.sdf(qx, qy + e, qz) - lm.sdf(qx, qy - e, qz);
        let gz = lm.sdf(qx, qy, qz + e) - lm.sdf(qx, qy, qz - e);
        // back to world orientation
        const c = Math.cos(lm.yaw), s = Math.sin(lm.yaw);
        const wgx = c * gx + s * gz;
        gz = -s * gx + c * gz;
        gx = wgx;
        const l = Math.hypot(gx, gy, gz) || 1;
        best = r - d;
        n.set(gx / l, gy / l, gz / l);
      }
      return best;
    },
    solid(p) {
      if (p.y < island.heightAt(p.x, p.z)) return true;
      for (const lm of landmarks) {
        const wx = group.position.x + lm.cx, wz = group.position.z + lm.cz;
        if (Math.abs(p.x - wx) > lm.radius || Math.abs(p.z - wz) > lm.radius || p.y > lm.top) continue;
        const q = toLm(lm, p.x, p.y, p.z);
        if (lm.sdf(q.x, q.y, q.z) < 1.5) return true;
      }
      return false;
    },
    excludes(x, z, r) {
      const lx = x - group.position.x, lz = z - group.position.z;
      if (Math.abs(lx) < EXT_X + r && Math.abs(lz) < EXT_Z + r) {
        const ex = lx / RX, ez = lz / RZ;
        if (Math.hypot(ex, ez) < 1.45) return true;
      }
      for (const lm of landmarks) if (Math.hypot(lx - lm.cx, lz - lm.cz) < lm.radius + r + 30) return true;
      return false;
    },
    update(t, focus) {
      time.value = t;
      waterfall.update(t, focus);
      const half = ISLAND_FIELD / 2;
      let moved = false;
      for (const k of ["x", "z"] as const) {
        const d = focus[k] - group.position[k];
        if (d > half) {
          group.position[k] += ISLAND_FIELD;
          moved = true;
        } else if (d < -half) {
          group.position[k] -= ISLAND_FIELD;
          moved = true;
        }
      }
      if (moved) updateSpot();
      island.moved = moved;
    },
  };
  return island;
}

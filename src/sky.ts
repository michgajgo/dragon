import * as THREE from "three";
import { Sky } from "three/examples/jsm/objects/Sky.js";

// Sunset: the sun a few degrees above the sea, an orange glow round it fading to violet overhead.
// Distant land and clouds fade into the colour of the sky right behind them (bright toward the sun,
// dusky away from it), so islands sink into the haze instead of into a flat grey.

export const SUNSET = {
  elevation: 5.8,
  azimuth: 86,
  turbidity: 5.3,
  rayleigh: 2.56,
  mieCoefficient: 0.0058,
  mieDirectionalG: 0.88,
  /** the low sun is dim in the sky model; brighten the whole sky */
  boost: 1.08,
};

function patchSky(sky: Sky) {
  const m = sky.material as THREE.ShaderMaterial;
  // The stock sky is a box pinned to the far plane (z = w). Its triangles that reach behind the camera
  // are then clipped at w = 0, and Apple GPUs leave a hairline crack along the box's corners: a dark
  // vertical line in the sky. A sphere at its true depth, drawn before everything else, has none.
  sky.geometry.dispose();
  (sky as THREE.Mesh).geometry = new THREE.SphereGeometry(1, 48, 24);
  sky.renderOrder = -1;
  m.vertexShader = m.vertexShader
    .replace("gl_Position.z = gl_Position.w;", "")
    .replace("const float EE = 1000.0;", `const float EE = ${(1000 * SUNSET.boost).toFixed(1)};`);
  // a bigger, softer sun disc than the real half degree, so it reads on a small screen
  m.fragmentShader = m.fragmentShader.replace(
    "float sundisk = smoothstep( sunAngularDiameterCos, sunAngularDiameterCos + 0.00002, cosTheta );",
    "float sundisk = smoothstep( 0.99968, 0.99988, cosTheta );",
  ).replace('gl_FragColor = vec4( retColor, 1.0 );', `
    vec3 air = mix(vec3(1.,.811,.695), vec3(.48,.69,.96), smoothstep(.035,.49,direction.y));
    gl_FragColor = vec4(retColor*air,1.);`);
  const u = m.uniforms;
  u.turbidity.value = SUNSET.turbidity;
  u.rayleigh.value = SUNSET.rayleigh;
  u.mieCoefficient.value = SUNSET.mieCoefficient;
  u.mieDirectionalG.value = SUNSET.mieDirectionalG;
}

/** The sky shader's colour for a direction, worked out on the CPU (without the sun disc). Linear. */
export function skyRadiance(d: THREE.Vector3, s: THREE.Vector3, out = new THREE.Color()) {
  const totalRayleigh = [5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5];
  const mieConst = [1.8399918514433978e14, 2.7798023919660528e14, 4.0790479543861094e14];
  const cutoff = 1.6110731556870734;
  const EE = 1000 * SUNSET.boost;
  const sunE = EE * Math.max(0, 1 - Math.exp(-((cutoff - Math.acos(THREE.MathUtils.clamp(s.y, -1, 1))) / 1.5)));
  const sunfade = 1 - THREE.MathUtils.clamp(1 - Math.exp(s.y / 450000), 0, 1);
  const rc = SUNSET.rayleigh - (1 - sunfade);
  const c = 0.2 * SUNSET.turbidity * 10e-18;
  const zen = Math.acos(Math.max(0, d.y));
  const inv = 1 / (Math.cos(zen) + 0.15 * Math.pow(93.885 - (zen * 180) / Math.PI, -1.253));
  const sR = 8.4e3 * inv, sM = 1.25e3 * inv;
  const cosT = d.dot(s);
  const rPhase = (3 / (16 * Math.PI)) * (1 + Math.pow(cosT * 0.5 + 0.5, 2));
  const g = SUNSET.mieDirectionalG;
  const mPhase = (1 / (4 * Math.PI)) * ((1 - g * g) / Math.pow(1 - 2 * g * cosT + g * g, 1.5));
  const k = THREE.MathUtils.clamp(Math.pow(1 - s.y, 5), 0, 1);
  const rgb = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const bR = totalRayleigh[i] * rc;
    const bM = 0.434 * c * mieConst[i] * SUNSET.mieCoefficient;
    const fex = Math.exp(-(bR * sR + bM * sM));
    const ratio = (bR * rPhase + bM * mPhase) / (bR + bM);
    let lin = Math.pow(sunE * ratio * (1 - fex), 1.5);
    lin *= 1 + (Math.pow(sunE * ratio * fex, 0.5) - 1) * k;
    const tex = (lin + 0.1 * fex) * 0.04 + [0, 0.0003, 0.00075][i];
    rgb[i] = Math.pow(tex, 1 / (1.2 + 1.2 * sunfade));
  }
  return out.setRGB(rgb[0], rgb[1]*.811, rgb[2]*.695, THREE.LinearSRGBColorSpace);
}

const HAZE_STEPS = 16;

export function createSunsetSky(renderer: THREE.WebGLRenderer) {
  const sun = new THREE.Vector3().setFromSphericalCoords(
    1,
    THREE.MathUtils.degToRad(90 - SUNSET.elevation),
    THREE.MathUtils.degToRad(SUNSET.azimuth),
  );

  const sky = new Sky();
  sky.scale.setScalar(20000);
  patchSky(sky);
  sky.material.uniforms.sunPosition.value.copy(sun);

  // the sky captured once: water reflections (kept bright enough for the sun's glow) and image-based lighting
  const envScene = new THREE.Scene();
  const envSky = new Sky();
  envSky.scale.setScalar(1000);
  patchSky(envSky);
  envSky.material.uniforms.sunPosition.value.copy(sun);
  envScene.add(envSky);
  const cubeRT = new THREE.WebGLCubeRenderTarget(512, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  });
  new THREE.CubeCamera(1, 2000, cubeRT).update(renderer, envScene);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const environment = pmrem.fromScene(envScene, 0, 1, 2000).texture;
  pmrem.dispose();

  // haze colour by angle from the sun, sampled just above the horizon
  const sunFlat = new THREE.Vector3(sun.x, 0, sun.z).normalize();
  const side = new THREE.Vector3(-sunFlat.z, 0, sunFlat.x);
  const el = THREE.MathUtils.degToRad(1.5);
  const d = new THREE.Vector3();
  const table: THREE.Color[] = [];
  const avg = new THREE.Color(0, 0, 0);
  for (let i = 0; i <= HAZE_STEPS; i++) {
    const a = (i / HAZE_STEPS) * Math.PI;
    d.copy(sunFlat).multiplyScalar(Math.cos(a) * Math.cos(el)).addScaledVector(side, Math.sin(a) * Math.cos(el)).setY(Math.sin(el));
    const c = skyRadiance(d, sun);
    table.push(c);
    avg.r += c.r / (HAZE_STEPS + 1);
    avg.g += c.g / (HAZE_STEPS + 1);
    avg.b += c.b / (HAZE_STEPS + 1);
  }
  const f = (v: number) => v.toFixed(5);
  const hazeGLSL = /* glsl */ `
const vec2 HAZE_SUN = vec2(${f(sunFlat.x)}, ${f(sunFlat.z)});
const vec3 HAZE[${HAZE_STEPS + 1}] = vec3[${HAZE_STEPS + 1}](${table.map((c) => `vec3(${f(c.r)}, ${f(c.g)}, ${f(c.b)})`).join(", ")});
vec3 hazeColor(vec3 dir) {
  vec2 h = dir.xz;
  float l = length(h);
  float a = l > 1e-5 ? acos(clamp(dot(h / l, HAZE_SUN), -1.0, 1.0)) * ${(HAZE_STEPS / Math.PI).toFixed(6)} : ${HAZE_STEPS / 2}.0;
  int i = int(min(floor(a), ${HAZE_STEPS - 1}.0));
  return mix(HAZE[i], HAZE[i + 1], a - float(i));
}
`;
  return { sky, sun, cubeRT, environment, hazeGLSL, horizon: avg, toward: table[0], away: table[HAZE_STEPS] };
}

/**
 * Every built-in material fades to the haze behind it rather than to one flat fog colour. Must run
 * before the first material is compiled.
 */
export function installHazeFog(hazeGLSL: string) {
  const C = THREE.ShaderChunk as Record<string, string>;
  C.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG
  varying float vFogDepth;
  varying vec3 vFogView;
#endif`;
  C.fog_vertex = /* glsl */ `
#ifdef USE_FOG
  vFogDepth = - mvPosition.z;
  vFogView = mvPosition.xyz;
#endif`;
  C.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
  uniform vec3 fogColor;
  varying float vFogDepth;
  varying vec3 vFogView;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
  ${hazeGLSL}
#endif`;
  C.fog_fragment = /* glsl */ `
#ifdef USE_FOG
  #ifdef FOG_EXP2
    float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
  #else
    float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
  #endif
  vec3 fogDirW = ( vec4( vFogView, 0.0 ) * viewMatrix ).xyz;
  gl_FragColor.rgb = mix( gl_FragColor.rgb, hazeColor( fogDirW ), fogFactor );
#endif`;
}

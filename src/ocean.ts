import * as THREE from "three";
import { asset } from "./asset";

// Open-ocean surface: Gerstner swell in the vertex shader, scrolling detail normals, sky reflection
// with Fresnel, sun glitter, light scattering through the crests, foam and a seamless horizon.

export const WAVES: [number, number, number, number][] = [
  // dirX, dirZ, steepness, wavelength (m)
  [1.0, 0.25, 0.07, 96],
  [0.7, 0.75, 0.08, 51],
  [0.95, -0.35, 0.1, 31],
  [0.3, 1.0, 0.12, 18],
  [-0.4, 0.9, 0.12, 11],
  [0.85, 0.55, 0.1, 6.8],
];

// Same swell height for other shaders (spray, foam) so they sit on the moving surface.
export const waveHeightGLSL = /* glsl */ `
uniform vec4 uWaves[${WAVES.length}];
float waveHeight(vec2 p, float t) {
  float y = 0.0;
  for (int i = 0; i < ${WAVES.length}; i++) {
    vec4 w = uWaves[i];
    float k = 6.28318 / w.w;
    float c = sqrt(9.8 / k);
    y += (w.z / k) * sin(k * (dot(normalize(w.xy), p) - c * t));
  }
  return y;
}
`;
export const waveUniform = () => ({ value: WAVES.map((w) => new THREE.Vector4(...w)) });

function polarGrid(rings: number, segments: number, minR: number, maxR: number) {
  const pos: number[] = [0, 0, 0];
  const idx: number[] = [];
  for (let i = 0; i < rings; i++) {
    const r = minR * Math.pow(maxR / minR, i / (rings - 1));
    for (let s = 0; s < segments; s++) {
      const a = (s / segments) * Math.PI * 2;
      pos.push(Math.cos(a) * r, 0, Math.sin(a) * r);
    }
  }
  const ring = (i: number, s: number) => 1 + i * segments + (s % segments);
  for (let s = 0; s < segments; s++) idx.push(0, ring(0, s + 1), ring(0, s));
  for (let i = 0; i < rings - 1; i++) {
    for (let s = 0; s < segments; s++) {
      const a = ring(i, s);
      const b = ring(i, s + 1);
      const c = ring(i + 1, s);
      const d = ring(i + 1, s + 1);
      idx.push(a, b, c, b, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

const vertex = /* glsl */ `
uniform float uTime;
uniform vec4 uWaves[${WAVES.length}];
varying vec3 vWorld;
varying vec3 vNormal;
varying float vHeight;
varying float vDist;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec2 p = wp.xz;
  float dist = length(p - cameraPosition.xz);
  vec3 offset = vec3(0.0);
  vec3 tangent = vec3(1.0, 0.0, 0.0);
  vec3 binormal = vec3(0.0, 0.0, 1.0);
  for (int i = 0; i < ${WAVES.length}; i++) {
    vec4 w = uWaves[i];
    float L = w.w;
    // fade short waves where the grid gets too coarse to carry them
    float fade = 1.0 - smoothstep(L * 3.0, L * 7.0, dist);
    float steep = w.z * fade;
    if (steep <= 0.0) continue;
    float k = 6.28318 / L;
    float c = sqrt(9.8 / k);
    vec2 d = normalize(w.xy);
    float f = k * (dot(d, p) - c * uTime);
    float a = steep / k;
    float cf = cos(f);
    float sf = sin(f);
    offset += vec3(d.x * a * cf, a * sf, d.y * a * cf);
    tangent += vec3(-d.x * d.x * steep * sf, d.x * steep * cf, -d.x * d.y * steep * sf);
    binormal += vec3(-d.x * d.y * steep * sf, d.y * steep * cf, -d.y * d.y * steep * sf);
  }
  wp.xyz += offset;
  vWorld = wp.xyz;
  vNormal = normalize(cross(binormal, tangent));
  vHeight = offset.y;
  vDist = dist;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const fragment = /* glsl */ `
uniform float uTime;
uniform sampler2D uNormals;
uniform samplerCube uSky;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uDeep;
uniform vec3 uScatter;
uniform float uFogDensity;
varying vec3 vWorld;
varying vec3 vNormal;
varying float vHeight;
varying float vDist;

vec3 detail(vec2 uv, float t) {
  vec3 n0 = texture2D(uNormals, uv / 31.0 + vec2(t / 41.0, t / 57.0)).rgb;
  vec3 n1 = texture2D(uNormals, uv / 13.0 - vec2(t / 37.0, -t / 29.0)).rgb;
  vec3 n2 = texture2D(uNormals, uv / 97.0 + vec2(-t / 160.0, t / 140.0)).rgb;
  vec3 n3 = texture2D(uNormals, uv / 5.3 + vec2(t / 19.0, t / 23.0)).rgb;
  vec3 n = (n0 + n1 + n2 + n3) * 0.5 - 1.0;
  return n.xzy;
}

void main() {
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 d = detail(vWorld.xz, uTime);
  float detailAmt = mix(0.85, 0.3, smoothstep(30.0, 2500.0, vDist));
  vec3 N = normalize(vNormal + vec3(d.x, 0.0, d.z) * detailAmt);
  if (dot(N, V) < 0.02) N = normalize(N + V * (0.02 - dot(N, V)));

  vec3 L = normalize(uSunDir);
  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.015);
  vec3 sky = textureCube(uSky, R).rgb;

  float cosV = clamp(dot(N, V), 0.0, 1.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosV, 5.0);
  fresnel = mix(fresnel, 0.6, smoothstep(2500.0, 7000.0, vDist));

  // body colour: ambient from the sky above plus light scattered through the wave
  vec3 ambient = textureCube(uSky, vec3(0.0, 1.0, 0.0)).rgb;
  float diffuse = max(dot(N, L), 0.0) * 0.35 + 0.65;
  vec3 body = uDeep * diffuse * (0.35 + 0.65 * ambient);
  float crest = clamp(vHeight * 0.45 + 0.35, 0.0, 1.0);
  float through = pow(max(dot(V, -L + N * 0.6), 0.0), 3.0) * crest;
  float side = pow(1.0 - cosV, 2.0) * crest;
  body += uScatter * uSunColor * (through * 0.9 + side * 0.25);

  vec3 col = mix(body, sky, fresnel);

  // sun: tight core plus broad glitter
  vec3 H = normalize(L + V);
  float nh = max(dot(N, H), 0.0);
  float spec = pow(nh, 900.0) * 14.0 + pow(nh, 120.0) * 0.9;
  col += uSunColor * spec * (1.0 - smoothstep(3000.0, 9000.0, vDist) * 0.5);

  // foam on the steep crests
  float fn0 = texture2D(uNormals, vWorld.xz / 7.0 + vec2(uTime * 0.02, -uTime * 0.015)).r;
  float fn1 = texture2D(uNormals, vWorld.xz / 2.3 - vec2(uTime * 0.03)).g;
  float foamMask = smoothstep(1.7, 2.5, vHeight + fn0 * 0.6);
  float foam = foamMask * smoothstep(0.55, 0.8, fn1 * 0.6 + fn0 * 0.4 + foamMask * 0.25) * (1.0 - smoothstep(120.0, 600.0, vDist));
  col = mix(col, vec3(0.86, 0.91, 0.92) * (0.5 + 0.5 * ambient), foam * 0.8);

  // haze into the horizon colour behind the surface
  vec3 hz = textureCube(uSky, normalize(vec3(-V.x, 0.02, -V.z))).rgb;
  float fog = 1.0 - exp(-pow(vDist * uFogDensity, 2.0));
  col = mix(col, hz, clamp(fog, 0.0, 1.0));

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createOcean(skyCube: THREE.CubeTexture, sunDir: THREE.Vector3) {
  const normals = new THREE.TextureLoader().load(asset("/textures/waternormals.jpg"));
  normals.wrapS = normals.wrapT = THREE.RepeatWrapping;
  normals.anisotropy = 8;

  const material = new THREE.ShaderMaterial({
    vertexShader: vertex,
    fragmentShader: fragment,
    uniforms: {
      uTime: { value: 0 },
      uWaves: { value: WAVES.map((w) => new THREE.Vector4(...w)) },
      uNormals: { value: normals },
      uSky: { value: skyCube },
      uSunDir: { value: sunDir.clone() },
      uSunColor: { value: new THREE.Color(1.0, 0.6, 0.34).multiplyScalar(2.0) },
      uDeep: { value: new THREE.Color(0x061c28) },
      uScatter: { value: new THREE.Color(0x1d5f68) },
      uFogDensity: { value: 0.00016 },
    },
  });
  const mesh = new THREE.Mesh(polarGrid(280, 256, 0.6, 14000), material);
  mesh.frustumCulled = false;
  mesh.receiveShadow = false;

  // CPU copy of the swell so things can sit on / react to the water
  const heightAt = (x: number, z: number, t: number) => {
    let y = 0;
    for (const [dx, dz, steep, L] of WAVES) {
      const k = (Math.PI * 2) / L;
      const c = Math.sqrt(9.8 / k);
      const len = Math.hypot(dx, dz);
      y += (steep / k) * Math.sin(k * ((dx / len) * x + (dz / len) * z - c * t));
    }
    return y;
  };

  return {
    mesh,
    heightAt,
    update(t: number, focus: THREE.Vector3) {
      material.uniforms.uTime.value = t;
      mesh.position.set(focus.x, 0, focus.z);
    },
  };
}

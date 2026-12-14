import * as THREE from "three";
import { mulberry } from './noise';
import { asset } from './asset';

// Thousands of cloud puffs in one draw call: instanced billboards that wrap around the camera on the GPU.

// Nine eroded cloud volumes in one baked atlas. RG: slope, B: optical depth, A: coverage.
// No per-pixel noise simulation in the browser's startup path.

const vertex = /* glsl */ `
uniform float uField;
uniform float uTime;
attribute vec3 aCenter;
attribute vec3 aOffset;
attribute vec2 aSize;
attribute float aShade;
attribute float aTile;
attribute float aAlpha;
varying vec2 vUv;
varying float vShade;
varying float vAlpha;
varying float vDist;
varying vec3 vView;
varying vec3 vSun;
uniform vec3 uSunDir;
void main() {
  vec3 c = aCenter;
  c.xz += vec2(.84,.46) * (1.9 + c.y*.0028) * uTime;
  c.xz = cameraPosition.xz + mod(c.xz - cameraPosition.xz + uField * 0.5, uField) - uField * 0.5;
  vec3 wp = c + aOffset;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  mv.xy += position.xy * aSize;
  gl_Position = projectionMatrix * mv;
  vec2 tile = vec2(mod(aTile, 3.0), floor(aTile / 3.0));
  vUv = (.96*uv + .02 + tile) / 3.;
  vShade = aShade + (uv.y-.5)*.78;
  float d = length(c.xz - cameraPosition.xz);
  vAlpha = aAlpha * (1.0 - smoothstep(uField * 0.36, uField * 0.5, d));
  vAlpha *= smoothstep(aSize.x * 0.1, aSize.x * 0.55, -mv.z);
  vDist = length(wp - cameraPosition);
  vView = wp - cameraPosition;
  // the sun in the billboard's own space: x right, y up, z toward the camera
  vSun = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
}
`;

const fragment = (haze: string) => /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uLit;
uniform vec3 uShadow;
uniform vec3 uSunDir;
uniform float uFogDensity;
varying vec2 vUv;
varying float vShade;
varying float vAlpha;
varying float vDist;
varying vec3 vView;
varying vec3 vSun;
${haze}
void main() {
  vec4 t = texture2D(uMap, vUv);
  float a = t.a * vAlpha;
  if (a < 0.004) discard;
  // each lobe lit on its sun side (wrapped, light scatters round), the heap brighter on top
  vec3 n = normalize(vec3(t.rg * 2.0 - 1.0, 0.68));
  float diff = dot(n, vSun) * 0.5 + 0.5;
  float lit = smoothstep(.15,1.18,vShade * .72 + diff * .62 + .2 - .27*t.b);
  vec3 col = mix(uShadow, uLit, lit);
  // the thick cores go grey where the light has far to travel
  col *= mix(1.0, .76, t.b * (1.0 - diff));
  // thin rims glow where the low sun shines through them
  vec3 dir = normalize(vView);
  float toward = pow(max(dot(dir, uSunDir), 0.0), 5.0);
  col += uLit * toward * (.26 + 1.26 * (1.0 - t.b));
  float f = 1.0 - exp(-pow(vDist * uFogDensity, 2.0));
  col = mix(col, hazeColor(dir), clamp(f, 0.0, 0.92));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createClouds(sunDir: THREE.Vector3, field: number, haze: string, onReady: () => void) {
  const random = mulberry(663);
  const rand = (a:number,b:number) => a + (b-a)*random();
  const quad = new THREE.PlaneGeometry(1, 1);
  const geo = new THREE.InstancedBufferGeometry();
  geo.index = quad.index;
  geo.setAttribute("position", quad.attributes.position);
  geo.setAttribute("uv", quad.attributes.uv);

  const center: number[] = [];
  const offset: number[] = [];
  const size: number[] = [];
  const shade: number[] = [];
  const tile: number[] = [];
  const alpha: number[] = [];
  const sunFlat = new THREE.Vector3(sunDir.x, 0, sunDir.z).normalize();
  const o = new THREE.Vector3();

  // heaps of cumulus from low over the sea up to the flying ceiling, and above them a thin high layer
  // that is overhead wherever you fly
  const clusters = 240;
  const high = 95;
  for (let k = 0; k < clusters + high; k++) {
    const upper = k >= clusters;
    const low = !upper && random() < 0.22;
    const cx = rand(-field / 2, field / 2);
    const cz = rand(-field / 2, field / 2);
    const cy = upper ? rand(1380, 1970) : low ? rand(310, 465) : rand(520, 965);
    const base = upper ? rand(245, 530) : low ? rand(52, 160) : rand(125, 365);
    const puffs = Math.floor(upper ? rand(3, 7) : rand(4, 11));
    for (let p = 0; p < puffs; p++) {
      o.set(rand(-1.4, 1.4) * base, rand(-0.15, 0.45) * base * (upper ? 0.25 : 1), rand(-0.9, 0.9) * base);
      const flat = 1 - Math.min(1, (o.x * o.x + o.z * o.z) / (base * base * 2.2));
      o.y *= flat;
      center.push(cx, cy, cz);
      offset.push(o.x, o.y, o.z);
      const s = base * rand(0.7, 1.35);
      size.push(s * rand(1.45, 2.42), s * (upper ? .44 : rand(.66, 1.35)));
      const toSun = (o.clone().setY(0).normalize().dot(sunFlat) * 0.5 + 0.5) * 0.55;
      const top = THREE.MathUtils.clamp(o.y / (base * 0.45), -0.3, 1) * 0.45;
      shade.push(THREE.MathUtils.clamp(0.35 + toSun + top, 0, 1));
      tile.push(Math.floor(random() * 9));
      alpha.push(upper ? rand(0.18, 0.39) : rand(0.47, 0.83));
    }
  }
  geo.setAttribute("aCenter", new THREE.InstancedBufferAttribute(new Float32Array(center), 3));
  geo.setAttribute("aOffset", new THREE.InstancedBufferAttribute(new Float32Array(offset), 3));
  geo.setAttribute("aSize", new THREE.InstancedBufferAttribute(new Float32Array(size), 2));
  geo.setAttribute("aShade", new THREE.InstancedBufferAttribute(new Float32Array(shade), 1));
  geo.setAttribute("aTile", new THREE.InstancedBufferAttribute(new Float32Array(tile), 1));
  geo.setAttribute("aAlpha", new THREE.InstancedBufferAttribute(new Float32Array(alpha), 1));
  geo.instanceCount = shade.length;

  const material = new THREE.ShaderMaterial({
    name:'clouds',
    vertexShader: vertex,
    fragmentShader: fragment(haze),
    transparent: true,
    depthWrite: false,
    uniforms: {
      uField: { value: field },
      uMap: { value: new THREE.TextureLoader().load(asset('/textures/vapour.png'),onReady) },
      uTime: { value: 0 },
      // evening light: sunlit sides peach and gold, shaded sides dusky violet
      uLit: { value: new THREE.Color(1.63, .83, .84) },
      uShadow: { value: new THREE.Color(.34, .17, .31) },
      uSunDir: { value: sunDir.clone().normalize() },
      uFogDensity: { value: 0.00012 },
    },
  });
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  return mesh;
}

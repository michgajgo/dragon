import * as THREE from "three";

// Thousands of cloud puffs in one draw call: instanced billboards that wrap around the camera on the GPU.

function rand(a: number, b: number) {
  return a + Math.random() * (b - a);
}

function puffAtlas() {
  const s = 512;
  const c = document.createElement("canvas");
  c.width = c.height = s;
  const g = c.getContext("2d")!;
  for (let tile = 0; tile < 4; tile++) {
    const ox = (tile % 2) * 256;
    const oy = Math.floor(tile / 2) * 256;
    for (let i = 0; i < 46; i++) {
      const x = ox + rand(70, 186);
      const y = oy + rand(80, 176);
      const r = rand(18, 62);
      const shade = Math.round(rand(205, 255));
      const grd = g.createRadialGradient(x, y, 0, x, y, r);
      grd.addColorStop(0, `rgba(${shade},${shade},${shade},0.34)`);
      grd.addColorStop(0.55, `rgba(${shade},${shade},${shade},0.14)`);
      grd.addColorStop(1, `rgba(${shade},${shade},${shade},0)`);
      g.fillStyle = grd;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

const vertex = /* glsl */ `
uniform float uField;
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
void main() {
  vec3 c = aCenter;
  c.xz = cameraPosition.xz + mod(c.xz - cameraPosition.xz + uField * 0.5, uField) - uField * 0.5;
  vec3 wp = c + aOffset;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  mv.xy += position.xy * aSize;
  gl_Position = projectionMatrix * mv;
  vec2 tile = vec2(mod(aTile, 2.0), floor(aTile / 2.0));
  vUv = (uv + tile) * 0.5;
  vShade = aShade;
  float d = length(c.xz - cameraPosition.xz);
  vAlpha = aAlpha * (1.0 - smoothstep(uField * 0.36, uField * 0.5, d));
  vAlpha *= smoothstep(aSize.x * 0.1, aSize.x * 0.55, -mv.z);
  vDist = length(wp - cameraPosition);
  vView = wp - cameraPosition;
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
${haze}
void main() {
  vec4 t = texture2D(uMap, vUv);
  float a = t.a * vAlpha;
  if (a < 0.004) discard;
  vec3 col = mix(uShadow, uLit, clamp(vShade * (0.65 + 0.35 * t.r), 0.0, 1.0));
  // thin edges glow where the low sun shines through them
  vec3 dir = normalize(vView);
  float toward = pow(max(dot(dir, uSunDir), 0.0), 6.0);
  col += uLit * toward * (1.0 - t.a) * 1.6;
  float f = 1.0 - exp(-pow(vDist * uFogDensity, 2.0));
  col = mix(col, hazeColor(dir), clamp(f, 0.0, 0.92));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createClouds(sunDir: THREE.Vector3, field: number, haze: string) {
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

  const clusters = 340;
  for (let k = 0; k < clusters; k++) {
    const low = Math.random() < 0.25;
    const cx = rand(-field / 2, field / 2);
    const cz = rand(-field / 2, field / 2);
    const cy = low ? rand(110, 170) : rand(190, 520);
    const base = low ? rand(40, 90) : rand(70, 220);
    const puffs = Math.floor(rand(8, 16));
    for (let p = 0; p < puffs; p++) {
      o.set(rand(-1.4, 1.4) * base, rand(-0.15, 0.45) * base, rand(-0.9, 0.9) * base);
      const flat = 1 - Math.min(1, (o.x * o.x + o.z * o.z) / (base * base * 2.2));
      o.y *= flat;
      center.push(cx, cy, cz);
      offset.push(o.x, o.y, o.z);
      const s = base * rand(0.7, 1.35);
      size.push(s * rand(1.4, 1.9), s);
      const toSun = (o.clone().setY(0).normalize().dot(sunFlat) * 0.5 + 0.5) * 0.55;
      const top = THREE.MathUtils.clamp(o.y / (base * 0.45), -0.3, 1) * 0.45;
      shade.push(THREE.MathUtils.clamp(0.35 + toSun + top, 0, 1));
      tile.push(Math.floor(Math.random() * 4));
      alpha.push(rand(0.55, 0.95));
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
    vertexShader: vertex,
    fragmentShader: fragment(haze),
    transparent: true,
    depthWrite: false,
    uniforms: {
      uField: { value: field },
      uMap: { value: puffAtlas() },
      // evening light: sunlit sides peach and gold, shaded sides dusky violet
      uLit: { value: new THREE.Color(1.25, 0.74, 0.5) },
      uShadow: { value: new THREE.Color(0.3, 0.27, 0.37) },
      uSunDir: { value: sunDir.clone().normalize() },
      uFogDensity: { value: 0.00012 },
    },
  });
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  return mesh;
}

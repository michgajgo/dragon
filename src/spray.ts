import * as THREE from "three";
import { waveHeightGLSL, waveUniform } from "./ocean";

// Sea spray simulated on the GPU. Each particle stores where and when it was born and how it was thrown;
// the vertex shader integrates gravity and drag, so per frame the CPU only writes the newly emitted slots.
// Kinds: droplets (streaks that fall back into the sea), mist (soft puffs that hang and spread) and
// foam (patches that lie on the moving surface and fade).

const MAX = 16000;
const DROP = 0;
const MIST = 1;
const FOAM = 2;

function rand(a: number, b: number) {
  return a + Math.random() * (b - a);
}

function atlas() {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 256;
  const g = c.getContext("2d")!;
  // tile 0: soft mist puff
  for (let i = 0; i < 40; i++) {
    const x = rand(100, 156);
    const y = rand(100, 156);
    const r = rand(24, 56);
    const grd = g.createRadialGradient(x, y, 0, x, y, r);
    grd.addColorStop(0, "rgba(255,255,255,0.22)");
    grd.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = grd;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }
  // tile 1: lacy foam: a milky base with clusters of bubbles, thinning toward the rim
  g.save();
  g.translate(384, 128);
  const base = g.createRadialGradient(0, 0, 0, 0, 0, 110);
  base.addColorStop(0, "rgba(255,255,255,0.2)");
  base.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = base;
  g.fillRect(-128, -128, 256, 256);
  for (let c = 0; c < 34; c++) {
    const ca = Math.random() * Math.PI * 2;
    const cd = 88 * Math.sqrt(Math.random());
    const cx = Math.cos(ca) * cd;
    const cy = Math.sin(ca) * cd;
    const spread = rand(8, 22);
    for (let i = 0; i < 70; i++) {
      const x = cx + (Math.random() + Math.random() - 1) * spread * 1.6;
      const y = cy + (Math.random() + Math.random() - 1) * spread * 1.6;
      const d = Math.hypot(x, y);
      if (d > 118) continue;
      const fall = 1 - Math.max(0, (d - 70) / 48);
      g.fillStyle = `rgba(255,255,255,${(rand(0.2, 0.65) * fall).toFixed(3)})`;
      g.beginPath();
      g.arc(x, y, rand(0.8, 3.6), 0, Math.PI * 2);
      g.fill();
    }
  }
  g.restore();
  const tex = new THREE.CanvasTexture(c);
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  return tex;
}

const vertex = /* glsl */ `
uniform float uTime;
uniform vec3 uSunDir;
uniform float uFogDensity;
attribute vec3 aStart;
attribute vec3 aVel;
attribute vec4 aInfo; // birth, life, size, kind
attribute float aSeed;
varying vec2 vUv;
varying float vAlpha;
varying float vKind;
varying float vLight;
varying float vFog;
${waveHeightGLSL}

void main() {
  float age = uTime - aInfo.x;
  float life = aInfo.y;
  float size = aInfo.z;
  float kind = aInfo.w;
  vKind = kind;
  vUv = uv;
  vAlpha = 0.0;
  vLight = 0.0;
  vFog = 0.0;
  if (age < 0.0 || age > life) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float u = age / life;
  float drag = kind < 0.5 ? 0.35 : (kind < 1.5 ? 1.5 : 1.1);
  float grav = kind < 0.5 ? 11.0 : (kind < 1.5 ? 0.5 : 0.0);
  float e = 1.0 - exp(-drag * age);
  vec3 p = aStart + aVel * (e / drag);
  p.y -= grav / drag * (age - e / drag);
  vec3 vel = aVel * (1.0 - e);
  vel.y -= grav / drag * e;
  float rot = aSeed * 6.2831 + age * (aSeed - 0.5) * 1.2;
  float cr = cos(rot);
  float sr = sin(rot);
  vec2 q = vec2(cr * position.x - sr * position.y, sr * position.x + cr * position.y);
  vec4 mv;
  if (kind > 1.5) {
    float s = size * (0.55 + 1.45 * sqrt(u));
    vec3 wp = vec3(p.x + q.x * s, 0.0, p.z + q.y * s);
    wp.y = waveHeight(wp.xz, uTime) + 0.1;
    p = wp;
    mv = viewMatrix * vec4(wp, 1.0);
    mv.xyz *= 1.0 - 0.6 / max(length(mv.xyz), 1.0); // pull toward the eye so the swell doesn't swallow it
    vAlpha = smoothstep(0.0, 0.05, u) * pow(1.0 - u, 1.4) * 0.6;
  } else if (kind < 0.5) {
    if (vel.y < 0.0 && p.y < waveHeight(p.xz, uTime) - 0.2) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
    mv = viewMatrix * vec4(p, 1.0);
    mv.xyz *= 1.0 - 0.25 / max(length(mv.xyz), 1.0);
    vec2 dir = (mat3(viewMatrix) * vel).xy;
    float L = length(dir);
    dir = L > 0.001 ? dir / L : vec2(0.0, 1.0);
    vec2 perp = vec2(dir.y, -dir.x); // keeps the quad facing the camera (mirrored quads get culled)
    float stretch = 1.0 + min(L * 0.1, 7.0);
    float s = size * (1.0 - 0.35 * u);
    mv.xy += dir * position.y * s * stretch + perp * position.x * s;
    vAlpha = (1.0 - u * u) * (0.45 + 0.5 * aSeed) * smoothstep(1.5, 5.0, -mv.z);
  } else {
    float s = size * (1.0 + 1.8 * sqrt(u));
    mv = viewMatrix * vec4(p, 1.0);
    mv.xy += q * s;
    vAlpha = smoothstep(0.0, 0.08, u) * pow(1.0 - u, 1.6) * 0.2;
    vAlpha *= smoothstep(max(s, 4.0), max(s, 4.0) * 3.0, -mv.z);
  }
  gl_Position = projectionMatrix * mv;
  vec3 toP = p - cameraPosition;
  float dist = length(toP);
  vLight = pow(max(dot(toP / max(dist, 0.001), uSunDir), 0.0), 5.0);
  vFog = 1.0 - exp(-pow(dist * uFogDensity, 2.0));
}
`;

const fragment = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uLit;
uniform vec3 uShade;
uniform vec3 uSun;
uniform vec3 uFogColor;
varying vec2 vUv;
varying float vAlpha;
varying float vKind;
varying float vLight;
varying float vFog;
void main() {
  float a;
  vec3 col;
  if (vKind < 0.5) {
    vec2 d = vUv * 2.0 - 1.0;
    a = 1.0 - smoothstep(0.1, 1.0, dot(d, d));
    col = uLit + uSun * vLight * 3.0;
  } else if (vKind < 1.5) {
    a = texture2D(uMap, vec2(vUv.x * 0.5, vUv.y)).a;
    col = mix(uShade, uLit, 0.45 + 0.55 * vUv.y) + uSun * vLight * 0.8;
  } else {
    a = texture2D(uMap, vec2(0.5 + vUv.x * 0.5, vUv.y)).a;
    col = uLit * 0.9;
  }
  a *= vAlpha;
  if (a < 0.003) discard;
  col = mix(col, uFogColor, clamp(vFog, 0.0, 1.0));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _side = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export class Spray {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry>;
  time = 0;
  private start: THREE.InstancedBufferAttribute;
  private vel: THREE.InstancedBufferAttribute;
  private info: THREE.InstancedBufferAttribute;
  private seed: THREE.InstancedBufferAttribute;
  private next = 0;
  private expires = 0;
  private dirtyFrom = 0;
  private dirtyCount = 0;
  private carry = new Map<string, number>();
  private material: THREE.ShaderMaterial;

  constructor(scene: THREE.Scene, sunDir: THREE.Vector3, fogColor: THREE.Color, fogDensity: number) {
    const quad = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = quad.index;
    geo.setAttribute("position", quad.attributes.position);
    geo.setAttribute("uv", quad.attributes.uv);
    const mk = (n: number) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(MAX * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.start = mk(3);
    this.vel = mk(3);
    this.info = mk(4);
    this.seed = mk(1);
    for (let i = 0; i < MAX; i++) this.info.setXYZW(i, -1e4, 0, 0, 0);
    geo.setAttribute("aStart", this.start);
    geo.setAttribute("aVel", this.vel);
    geo.setAttribute("aInfo", this.info);
    geo.setAttribute("aSeed", this.seed);
    geo.instanceCount = 0;

    this.material = new THREE.ShaderMaterial({
      name:'spray',
      vertexShader: vertex,
      fragmentShader: fragment,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uWaves: waveUniform(),
        uSunDir: { value: sunDir.clone().normalize() },
        uMap: { value: atlas() },
        uLit: { value: new THREE.Color(1.0, 0.97, 0.92) },
        uShade: { value: new THREE.Color(0.5, 0.57, 0.63) },
        uSun: { value: new THREE.Color(1.0, 0.78, 0.5) },
        uFogColor: { value: fogColor.clone() },
        uFogDensity: { value: fogDensity },
      },
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    scene.add(this.mesh);
  }

  private emit(kind: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number) {
    const i = this.next;
    this.expires = Math.max(this.expires, this.time + life);
    this.mesh.geometry.instanceCount = Math.max(this.mesh.geometry.instanceCount, i + 1);
    this.next = (this.next + 1) % MAX;
    this.start.setXYZ(i, x, y, z);
    this.vel.setXYZ(i, vx, vy, vz);
    this.info.setXYZW(i, this.time, life, size, kind);
    this.seed.setX(i, Math.random());
    if (this.dirtyCount === 0) this.dirtyFrom = i;
    this.dirtyCount = Math.min(MAX, this.dirtyCount + 1);
  }

  /** How many to emit this frame for a steady rate, keeping the fraction for the next frame. */
  private count(key: string, perSecond: number, dt: number) {
    const v = (this.carry.get(key) ?? 0) + perSecond * dt;
    const n = Math.floor(v);
    this.carry.set(key, v - n);
    return n;
  }

  /** Body or wing cutting the surface while flying: sheets thrown up and out, a rooster tail, mist and a foam wake. */
  skim(key: string, at: THREE.Vector3, fwd: THREE.Vector3, speed: number, strength: number, dt: number, width = 1.6) {
    if (strength <= 0) return;
    _side.crossVectors(fwd, UP).normalize();
    const fx = fwd.x, fz = fwd.z;
    const fl = Math.hypot(fx, fz) || 1;
    const dx = fx / fl, dz = fz / fl;
    const sp = Math.min(speed, 80);
    const drops = this.count(key + "d", (700 + sp * 30) * strength, dt);
    for (let k = 0; k < drops; k++) {
      const s = Math.random() < 0.5 ? -1 : 1;
      const off = rand(-width, width);
      const out = rand(2, 7 + sp * 0.12) * s;
      const up = rand(1.5, 4 + sp * 0.09) * (0.5 + strength);
      const carry = sp * rand(0.1, 0.5);
      this.emit(
        DROP,
        at.x + _side.x * off - dx * rand(0, 1.5),
        at.y + 0.1,
        at.z + _side.z * off - dz * rand(0, 1.5),
        _side.x * out + dx * carry,
        up,
        _side.z * out + dz * carry,
        rand(0.8, 1.6),
        rand(0.05, 0.13),
      );
    }
    const mist = this.count(key + "m", (50 + sp * 2.4) * strength, dt);
    for (let k = 0; k < mist; k++) {
      this.emit(
        MIST,
        at.x + rand(-width, width) * _side.x,
        at.y + rand(0.2, 1.2),
        at.z + rand(-width, width) * _side.z,
        dx * sp * rand(0.05, 0.2) + rand(-1.5, 1.5),
        rand(0.8, 3),
        dz * sp * rand(0.05, 0.2) + rand(-1.5, 1.5),
        rand(1.2, 2.2),
        rand(1.0, 2.2),
      );
    }
    const foam = this.count(key + "f", (20 + sp * 0.9) * strength, dt);
    for (let k = 0; k < foam; k++) {
      const off = rand(-width, width) * 0.7;
      this.emit(FOAM, at.x + _side.x * off, 0, at.z + _side.z * off, _side.x * rand(-1.8, 1.8), 0, _side.z * rand(-1.8, 1.8), rand(3.5, 6.5), rand(1.6, 3.2) * (0.6 + width * 0.25));
    }
  }

  /** Air from a wing downstroke hitting the water below: a ring of spray and mist pushed outward. */
  downwash(at: THREE.Vector3, strength: number) {
    if (strength <= 0.02) return;
    const n = Math.floor(160 * strength);
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const r = rand(2, 6);
      const out = rand(4, 11) * strength;
      this.emit(DROP, at.x + Math.cos(a) * r, at.y + 0.1, at.z + Math.sin(a) * r, Math.cos(a) * out, rand(1, 4) * strength, Math.sin(a) * out, rand(0.6, 1.2), rand(0.06, 0.12));
    }
    const m = Math.floor(18 * strength);
    for (let k = 0; k < m; k++) {
      const a = Math.random() * Math.PI * 2;
      const r = rand(2, 7);
      this.emit(MIST, at.x + Math.cos(a) * r, at.y + 0.3, at.z + Math.sin(a) * r, Math.cos(a) * rand(3, 7), rand(0.3, 1.5), Math.sin(a) * rand(3, 7), rand(1.4, 2.4), rand(2, 3.8));
    }
    this.emit(FOAM, at.x, 0, at.z, 0, 0, 0, rand(2.5, 4), 7 * strength + 3);
  }

  /** Something big hitting the sea: a crown of droplets, a column, a mist cloud and a foam ring. */
  splash(at: THREE.Vector3, power: number, low = false) {
    const p = Math.min(power, 2);
    const drops = Math.floor((low ? 180 : 700) * p);
    for (let k = 0; k < drops; k++) {
      const a = Math.random() * Math.PI * 2;
      const column = !low && Math.random() < 0.3;
      const out = column ? rand(0, 2.5) : rand(3, 10) * Math.sqrt(p);
      const up = (low ? rand(2, 6) : column ? rand(10, 22) : rand(5, 14)) * p;
      const r = column ? rand(0, 0.8) : rand(0.8, 2.4);
      this.emit(DROP, at.x + Math.cos(a) * r, at.y, at.z + Math.sin(a) * r, Math.cos(a) * out, up, Math.sin(a) * out, rand(1.2, 2.6), rand(0.06, 0.16) * (column ? 1.3 : 1));
    }
    const mist = Math.floor((low ? 9 : 60) * p);
    for (let k = 0; k < mist; k++) {
      const a = Math.random() * Math.PI * 2;
      const r = rand(0, 3);
      this.emit(MIST, at.x + Math.cos(a) * r, at.y + rand(0, 4 * p), at.z + Math.sin(a) * r, Math.cos(a) * rand(1, 6), rand(2, 7) * p, Math.sin(a) * rand(1, 6), rand(2, 3.8), rand(2.5, 5) * Math.sqrt(p));
    }
    for (let k = 0; k < 6; k++) {
      const a = Math.random() * Math.PI * 2;
      this.emit(FOAM, at.x, 0, at.z, Math.cos(a) * rand(1, 4), 0, Math.sin(a) * rand(1, 4), rand(4, 7), rand(5, 9) * p);
    }
  }

  /** Water running off something that just came out of the sea: drops shed along a to b, left behind as they fall. */
  drip(key: string, a: THREE.Vector3, b: THREE.Vector3, vel: THREE.Vector3, perSecond: number, dt: number) {
    const n = this.count(key, perSecond, dt);
    for (let k = 0; k < n; k++) {
      const f = Math.random();
      const keep = rand(0.3, 0.7);
      this.emit(
        DROP,
        a.x + (b.x - a.x) * f,
        a.y + (b.y - a.y) * f - 0.15,
        a.z + (b.z - a.z) * f,
        vel.x * keep + rand(-0.5, 0.5),
        vel.y * keep - rand(0.5, 2),
        vel.z * keep + rand(-0.5, 0.5),
        rand(0.9, 1.6),
        rand(0.035, 0.08),
      );
    }
  }

  /** Upload this frame's new particles and advance the clock. */
  flush() {
    this.material.uniforms.uTime.value = this.time;
    this.mesh.visible = this.time < this.expires;
    if (!this.mesh.visible) this.next = this.mesh.geometry.instanceCount = 0;
    if (this.dirtyCount === 0) return;
    const from = this.dirtyFrom;
    const n = this.dirtyCount;
    for (const attr of [this.start, this.vel, this.info, this.seed]) {
      const s = attr.itemSize;
      attr.clearUpdateRanges();
      if (from + n <= MAX) attr.addUpdateRange(from * s, n * s);
      else {
        attr.addUpdateRange(from * s, (MAX - from) * s);
        attr.addUpdateRange(0, (from + n - MAX) * s);
      }
      attr.needsUpdate = true;
    }
    this.dirtyCount = 0;
  }
}

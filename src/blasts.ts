import * as THREE from "three";
import {insideCut} from './erosion';
import type { Spray } from "./spray";
import type { Rock } from "./world";

// Plasma blasts: the shot builds up in the mouth (particles drawn in, a growing glow), leaves with a flash
// and a hot trail, and lands as a white flash, a shock ring, a fireball, embers, smoke and, on stone,
// rock chunks that rain into the sea. A fixed set of lights is handed from shot to blast so the light
// count never changes (which would recompile every material and stutter).

type Shot = { core: THREE.Mesh; vel: THREE.Vector3; life: number; light: number; power: number; last: THREE.Vector3 };
type Glow = { pos: THREE.Vector3; life: number; max: number; light: number; peak: number };
type Chunk = { pos: THREE.Vector3; vel: THREE.Vector3; rot: THREE.Euler; spin: THREE.Vector3; s: number; alive: boolean };

const LIGHTS = 3;
const SOUND_SPEED = 343;

// ---------- camera-facing particles drawn as one instanced mesh ----------
class Particles {
  readonly mesh: THREE.Mesh;
  private cap: number;
  private n = 0;
  private p: Float32Array; // pos xyz
  private v: Float32Array; // vel xyz
  private life: Float32Array; // age, max
  private sz: Float32Array; // size0, size1
  private c0: Float32Array; // rgba start
  private c1: Float32Array; // rgba end
  private phys: Float32Array; // drag, gravity, rot, spin
  private shape: Float32Array;
  private aPos: THREE.InstancedBufferAttribute;
  private aSize: THREE.InstancedBufferAttribute;
  private aCol: THREE.InstancedBufferAttribute;
  private aRot: THREE.InstancedBufferAttribute;
  private aShape: THREE.InstancedBufferAttribute;
  private geo: THREE.InstancedBufferGeometry;

  constructor(cap: number, kind: "glow" | "smoke", fogColor: THREE.Color, fogDensity: number, puff?: THREE.Texture) {
    this.cap = cap;
    this.p = new Float32Array(cap * 3);
    this.v = new Float32Array(cap * 3);
    this.life = new Float32Array(cap * 2);
    this.sz = new Float32Array(cap * 2);
    this.c0 = new Float32Array(cap * 4);
    this.c1 = new Float32Array(cap * 4);
    this.phys = new Float32Array(cap * 4);
    this.shape = new Float32Array(cap);
    const geo = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    geo.index = quad.index;
    geo.setAttribute("position", quad.attributes.position);
    const dyn = (n: number) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.aPos = dyn(3);
    this.aSize = dyn(1);
    this.aCol = dyn(4);
    this.aRot = dyn(1);
    this.aShape = dyn(1);
    geo.setAttribute("iPos", this.aPos);
    geo.setAttribute("iSize", this.aSize);
    geo.setAttribute("iCol", this.aCol);
    geo.setAttribute("iRot", this.aRot);
    geo.setAttribute("iShape", this.aShape);
    geo.instanceCount = 0;
    this.geo = geo;

    const mat = new THREE.ShaderMaterial({
      name:kind,
      transparent: true,
      depthWrite: false,
      blending: kind === "glow" ? THREE.AdditiveBlending : THREE.NormalBlending,
      uniforms: {
        uPuff: { value: puff ?? null },
        uFogColor: { value: fogColor },
        uFogDensity: { value: fogDensity },
      },
      vertexShader: /* glsl */ `
        attribute vec3 iPos;
        attribute float iSize;
        attribute vec4 iCol;
        attribute float iRot;
        attribute float iShape;
        uniform float uFogDensity;
        varying vec2 vUv;
        varying vec4 vCol;
        varying float vShape;
        varying float vFog;
        void main() {
          vUv = position.xy + 0.5;
          vCol = iCol;
          vShape = iShape;
          vec4 mv = viewMatrix * vec4(iPos, 1.0);
          float c = cos(iRot), s = sin(iRot);
          mv.xy += vec2(c * position.x - s * position.y, s * position.x + c * position.y) * iSize;
          gl_Position = projectionMatrix * mv;
          vFog = 1.0 - exp(-pow(length(mv.xyz) * uFogDensity, 2.0));
        }`,
      fragmentShader:
        kind === "glow"
          ? /* glsl */ `
        varying vec2 vUv;
        varying vec4 vCol;
        varying float vShape;
        varying float vFog;
        void main() {
          float r = length(vUv * 2.0 - 1.0);
          float blob = pow(max(0.0, 1.0 - r), 2.2);
          float ring = exp(-pow((r - 0.82) * 9.0, 2.0)) * smoothstep(1.0, 0.9, r);
          float a = mix(blob, ring, vShape) * vCol.a * (1.0 - vFog);
          if (a < 0.002) discard;
          gl_FragColor = vec4(vCol.rgb * a, 1.0);
        }`
          : /* glsl */ `
        uniform sampler2D uPuff;
        uniform vec3 uFogColor;
        varying vec2 vUv;
        varying vec4 vCol;
        varying float vFog;
        void main() {
          vec4 t = texture2D(uPuff, vUv);
          float a = t.a * vCol.a * (1.-smoothstep(.39,.50,length(vUv-.5)));
          if (a < 0.004) discard;
          vec3 col = vCol.rgb * (0.75 + 0.35 * t.r);
          gl_FragColor = vec4(mix(col, uFogColor, clamp(vFog, 0.0, 1.0)), a);
          #include <colorspace_fragment>
        }`,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = kind === "glow" ? 3 : 2;
  }

  spawn(
    pos: THREE.Vector3,
    vel: THREE.Vector3,
    life: number,
    size0: number,
    size1: number,
    c0: [number, number, number, number],
    c1: [number, number, number, number],
    drag = 0,
    gravity = 0,
    shape = 0,
  ) {
    if (this.n >= this.cap) return;
    const i = this.n++;
    this.p.set([pos.x, pos.y, pos.z], i * 3);
    this.v.set([vel.x, vel.y, vel.z], i * 3);
    this.life[i * 2] = 0;
    this.life[i * 2 + 1] = life;
    this.sz[i * 2] = size0;
    this.sz[i * 2 + 1] = size1;
    this.c0.set(c0, i * 4);
    this.c1.set(c1, i * 4);
    this.phys.set([drag, gravity, Math.random() * Math.PI * 2, (Math.random() - 0.5) * 1.2], i * 4);
    this.shape[i] = shape;
  }

  clear(){this.n=0;this.update(0);}
  update(dt: number) {
    let w = 0;
    for (let i = 0; i < this.n; i++) {
      const age = this.life[i * 2] + dt;
      const max = this.life[i * 2 + 1];
      if (age >= max) continue;
      if (w !== i) this.copy(i, w);
      this.life[w * 2] = age;
      const k = Math.exp(-this.phys[w * 4] * dt);
      this.v[w * 3] *= k;
      this.v[w * 3 + 1] = this.v[w * 3 + 1] * k - this.phys[w * 4 + 1] * dt;
      this.v[w * 3 + 2] *= k;
      this.p[w * 3] += this.v[w * 3] * dt;
      this.p[w * 3 + 1] += this.v[w * 3 + 1] * dt;
      this.p[w * 3 + 2] += this.v[w * 3 + 2] * dt;
      this.phys[w * 4 + 2] += this.phys[w * 4 + 3] * dt;
      w++;
    }
    this.n = w;
    const P = this.aPos.array as Float32Array;
    const S = this.aSize.array as Float32Array;
    const C = this.aCol.array as Float32Array;
    const R = this.aRot.array as Float32Array;
    const H = this.aShape.array as Float32Array;
    for (let i = 0; i < this.n; i++) {
      const t = this.life[i * 2] / this.life[i * 2 + 1];
      const e = 1 - (1 - t) * (1 - t); // grows fast, then slows
      P[i * 3] = this.p[i * 3];
      P[i * 3 + 1] = this.p[i * 3 + 1];
      P[i * 3 + 2] = this.p[i * 3 + 2];
      S[i] = this.sz[i * 2] + (this.sz[i * 2 + 1] - this.sz[i * 2]) * e;
      for (let c = 0; c < 4; c++) C[i * 4 + c] = this.c0[i * 4 + c] + (this.c1[i * 4 + c] - this.c0[i * 4 + c]) * t;
      // fade in over the first 8% so nothing pops
      C[i * 4 + 3] *= Math.min(1, t / 0.08);
      R[i] = this.phys[i * 4 + 2];
      H[i] = this.shape[i];
    }
    this.geo.instanceCount = this.n;
    for (const a of [this.aPos, this.aSize, this.aCol, this.aRot, this.aShape]) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, this.n * a.itemSize);
      a.needsUpdate = true;
    }
  }

  private copy(from: number, to: number) {
    this.p.copyWithin(to * 3, from * 3, from * 3 + 3);
    this.v.copyWithin(to * 3, from * 3, from * 3 + 3);
    this.life.copyWithin(to * 2, from * 2, from * 2 + 2);
    this.sz.copyWithin(to * 2, from * 2, from * 2 + 2);
    this.c0.copyWithin(to * 4, from * 4, from * 4 + 4);
    this.c1.copyWithin(to * 4, from * 4, from * 4 + 4);
    this.phys.copyWithin(to * 4, from * 4, from * 4 + 4);
    this.shape[to] = this.shape[from];
  }
}

function puffTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  for (let i = 0; i < 26; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = Math.random() * 28;
    const x = 64 + Math.cos(a) * d;
    const y = 64 + Math.sin(a) * d;
    const r = 16 + Math.random() * 26;
    const grd = g.createRadialGradient(x, y, 0, x, y, r);
    const v = 170 + Math.floor(Math.random() * 85);
    grd.addColorStop(0, `rgba(${v},${v},${v},0.32)`);
    grd.addColorStop(1, `rgba(${v},${v},${v},0)`);
    g.fillStyle = grd;
    g.fillRect(0, 0, 128, 128);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace;
  return t;
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const v3 = new THREE.Vector3();
const v3b = new THREE.Vector3();
function randDir(out: THREE.Vector3) {
  const u = Math.random() * 2 - 1;
  const a = Math.random() * Math.PI * 2;
  const s = Math.sqrt(1 - u * u);
  return out.set(s * Math.cos(a), u, s * Math.sin(a));
}

// HDR colours: values above 1 feed the bloom.
const PLASMA: [number, number, number, number] = [1.6, 1.3, 4.2, 1];
const PLASMA_END: [number, number, number, number] = [0.5, 0.2, 2.4, 0];

export class Blasts {
  // Travel time is game time: pausing freezes distant sounds, and leaving the flight clears them.
  private echoes: { at: THREE.Vector3; water: boolean; power: number; remaining: number }[] = [];
  onBreak:(at:THREE.Vector3,power:number,rock?:Rock)=>void=()=>{};
  reset(){
    this.stopCharging();
    this.echoes.length = 0;
    this.trailCarry = 0;
    for(const s of this.shots) this.scene.remove(s.core);
    this.shots.length=this.glows.length=this.chunks.length=this.chunkMesh.count=0;
    this.glow.clear();this.smoke.clear();
    this.lightOwner.fill(null);for(const l of this.lights)l.intensity=0;
  }
  /** Called when a shot lands: where, on water or not, power, and how far from the listener (for delay). */
  onImpact: (at: THREE.Vector3, onWater: boolean, power: number) => void = () => {};
  /** Camera shake request, 0..1 */
  onShake: (amount: number) => void = () => {};
  listener = new THREE.Vector3();

  private shots: Shot[] = [];
  private glows: Glow[] = [];
  private lights: THREE.PointLight[] = [];
  private lightOwner: (Shot | Glow | null)[] = [];
  private glow: Particles;
  private smoke: Particles;
  private coreGeo = new THREE.SphereGeometry(0.42, 16, 10);
  private coreMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(5, 4.6, 8), toneMapped: false });
  private chargeOrb: THREE.Mesh;
  private chargeLight: THREE.PointLight;
  private chunks: Chunk[] = [];
  private chunkMesh: THREE.InstancedMesh;
  private m4 = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private trailCarry = 0;

  constructor(private scene: THREE.Scene, private spray: Spray, fogColor: THREE.Color, fogDensity: number) {
    for (let i = 0; i < LIGHTS; i++) {
      const l = new THREE.PointLight(0x8f74ff, 0, 70, 2);
      scene.add(l);
      this.lights.push(l);
      this.lightOwner.push(null);
    }
    this.chargeLight = new THREE.PointLight(0x9c84ff, 0, 12, 2);
    scene.add(this.chargeLight);
    this.glow = new Particles(1400, "glow", fogColor, fogDensity);
    this.smoke = new Particles(760, "smoke", fogColor, fogDensity, puffTexture());
    scene.add(this.glow.mesh, this.smoke.mesh);

    this.chargeOrb = new THREE.Mesh(
      new THREE.SphereGeometry(1, 20, 14),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(1.4, 1.0, 3.6),
        transparent: true,
        opacity: 0.8,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    this.chargeOrb.visible = false;
    scene.add(this.chargeOrb);

    const chunkGeo = new THREE.DodecahedronGeometry(0.5, 0);
    const chunkMat = new THREE.MeshStandardMaterial({ color: 0x4a4540, roughness: 0.95, flatShading: true });
    this.chunkMesh = new THREE.InstancedMesh(chunkGeo, chunkMat, 192);
    this.chunkMesh.count = 0;
    this.chunkMesh.frustumCulled = false;
    this.chunkMesh.castShadow = true;
    scene.add(this.chunkMesh);
  }

  private takeLight(owner: Shot | Glow) {
    let i = this.lightOwner.indexOf(null);
    if (i < 0) i = 0;
    const prev = this.lightOwner[i];
    if (prev) prev.light = -1;
    this.lightOwner[i] = owner;
    return i;
  }

  private releaseLight(i: number) {
    if (i < 0) return;
    this.lightOwner[i] = null;
    this.lights[i].intensity = 0;
  }

  /** Build-up in the mouth. charge 0..1; carrier = the dragon's velocity so particles keep up. */
  charging(mouth: THREE.Vector3, carrier: THREE.Vector3, charge: number, dt: number) {
    const orb = this.chargeOrb;
    if (charge <= 0) {
      orb.visible = false;
      return;
    }
    orb.visible = true;
    orb.position.copy(mouth);
    const flicker = 1 + Math.sin(performance.now() * 0.06) * 0.08 + (Math.random() - 0.5) * 0.1;
    orb.scale.setScalar((0.15 + charge * 0.55) * flicker);
    (orb.material as THREE.MeshBasicMaterial).opacity = 0.35 + charge * 0.6;
    // energy drawn in from around the head
    const count = Math.floor(dt * (40 + charge * 160)) + (Math.random() < 0.5 ? 1 : 0);
    for (let i = 0; i < count; i++) {
      const r = rnd(1.4, 3.2);
      randDir(v3);
      const start = v3b.copy(mouth).addScaledVector(v3, r);
      const life = rnd(0.18, 0.3);
      v3.multiplyScalar(-r / life).add(carrier);
      this.glow.spawn(start, v3, life, 0.25, 0.08, [0.9, 0.7, 3.2, 0.9], [2.5, 2.2, 4.5, 0], 0, 0);
    }
    // light on the snout
    this.chargeLight.position.copy(mouth);
    this.chargeLight.intensity = (15 + charge * 70) * flicker;
  }

  stopCharging() {
    this.chargeOrb.visible = false;
    this.chargeLight.intensity = 0;
  }

  fire(origin: THREE.Vector3, dir: THREE.Vector3, carrier: THREE.Vector3, power: number) {
    this.stopCharging();
    const core = new THREE.Mesh(this.coreGeo, this.coreMat);
    core.position.copy(origin);
    core.scale.setScalar(1 + power * 1.05);
    this.scene.add(core);
    const vel = dir.clone().normalize().multiplyScalar(150 + power * 60).add(carrier);
    const shot: Shot = { core, vel, life: 3, light: -1, power, last: origin.clone() };
    shot.light = this.takeLight(shot);
    this.shots.push(shot);

    // muzzle flash and a small pressure ring
    this.glow.spawn(origin, carrier, 0.12, 2.5 + power * 3, 5 + power * 5, [5, 4.4, 8, 1], [1.2, 0.6, 4, 0]);
    this.glow.spawn(origin, carrier, 0.22, 0.6, 4 + power * 3, [1.2, 1.0, 2.6, 0.5], [0.4, 0.2, 1.4, 0], 0, 0, 1);
    for (let i = 0; i < 18; i++) {
      randDir(v3).multiplyScalar(rnd(6, 18)).addScaledVector(dir, rnd(10, 30)).add(carrier);
      this.glow.spawn(origin, v3, rnd(0.15, 0.35), 0.35, 0.1, PLASMA, PLASMA_END, 3, 0);
    }
  }

  private blast(at: THREE.Vector3, onWater: boolean, power: number, light: number) {
    const P = 0.7 + power * 1.45;
    // white flash, then the shock ring
    this.glow.spawn(at, v3.set(0, 0, 0), 0.16, 6 * P, 20 * P, [8, 7.6, 9, 1], [3, 2, 5, 0]);
    this.glow.spawn(at, v3.set(0, 0, 0), 0.32, 3, 26 * P, [1.6, 1.5, 1.9, 0.38], [0.6, 0.5, 0.9, 0], 0, 0, 1);
    // fireball: violet plasma core turning into orange fire
    for (let i = 0; i < 30; i++) {
      randDir(v3).multiplyScalar(rnd(4, 14) * P);
      if (onWater) v3.y = Math.abs(v3.y) * 1.4;
      const hot = Math.random() < 0.35;
      this.glow.spawn(
        at,
        v3,
        rnd(0.45, 1.0),
        rnd(2, 4) * P,
        rnd(6, 11) * P,
        hot ? [4.2, 2.6, 6.5, 1] : [7, 3.2, 1.1, 1],
        hot ? [0.9, 0.3, 1.8, 0] : [1.6, 0.35, 0.06, 0],
        2.6,
        -3,
      );
    }
    // embers flying out and falling
    for (let i = 0; i < 70; i++) {
      randDir(v3).multiplyScalar(rnd(14, 46) * P);
      if (onWater) v3.y = Math.abs(v3.y);
      else v3.y += 8;
      this.glow.spawn(at, v3, rnd(0.6, 1.8), rnd(0.25, 0.5), 0.08, [6, 3.4, 1.4, 1], [2.4, 0.6, 0.1, 0], 1.1, 9.8);
    }
    // smoke (or steam over water) that rises and spreads
    for (let i = 0; i < 18; i++) {
      randDir(v3).multiplyScalar(rnd(2, 6) * P);
      v3.y = Math.abs(v3.y) + rnd(2, 5);
      const start = v3b.copy(at).addScaledVector(v3, 0.3);
      if (onWater) {
        this.smoke.spawn(start, v3, rnd(2.5, 4.5), rnd(3, 5) * P, rnd(14, 22) * P, [0.82, 0.84, 0.86, 0.5], [0.85, 0.87, 0.9, 0], 0.7, -0.6);
      } else {
        this.smoke.spawn(start, v3, rnd(3.5, 6.5), rnd(3, 5) * P, rnd(16, 26) * P, [0.14, 0.12, 0.12, 0.75], [0.3, 0.29, 0.29, 0], 0.6, -0.4);
      }
    }

    if (onWater) {
      this.spray.splash(at, 1.4 + power * 0.9);
    } else {
      // rock chunks: some arc out and splash into the sea
      const n = Math.floor(30 + power * 43);
      // A heavy, low dust front travels outward before the finer dust lifts off the rim.
      for(let i=0;i<32;i++) {
        const a=i*2.4, size=rnd(.65,1.25)*P;
        v3.set(Math.sin(a),rnd(.08,.5),Math.cos(a));
        v3b.copy(at).addScaledVector(v3,rnd(2,7)*P);
        this.smoke.spawn(v3b,v3.multiplyScalar(rnd(9,20)*size),rnd(1.7,4.4),3*size,13*size,[.39,.31,.235,.79],[.54,.48,.41,0],1.2,-.28);
      }
      for (let i = 0; i < n; i++) {
        const c: Chunk = this.chunks.find((k) => !k.alive) ?? {
          pos: new THREE.Vector3(),
          vel: new THREE.Vector3(),
          rot: new THREE.Euler(),
          spin: new THREE.Vector3(),
          s: 1,
          alive: false,
        };
        if (!c.alive && !this.chunks.includes(c)) {
          if (this.chunks.length >= 192) break;
          this.chunks.push(c);
        }
        c.alive = true;
        c.pos.copy(at);
        randDir(c.vel).multiplyScalar(rnd(8, 26) * P);
        c.vel.y = Math.abs(c.vel.y) * 0.8 + rnd(2, 10);
        c.rot.set(rnd(0, 6), rnd(0, 6), rnd(0, 6));
        c.spin.set(rnd(-8, 8), rnd(-8, 8), rnd(-8, 8));
        c.s = (i%7===0?rnd(1.6,2.85):rnd(.25,1.3)) * (.77+power*.67);
      }
    }

    const g: Glow = { pos: at.clone(), life: 1.1, max: 1.1, light, peak: 2400 * P };
    if (light >= 0) this.lightOwner[light] = g;
    this.glows.push(g);
  }

  update(dt: number, rocks: Rock[], waterAt: (x: number, z: number) => number, solid: (p: THREE.Vector3) => boolean = () => false) {
    if (dt <= 0) return;
    for (let i = this.echoes.length - 1; i >= 0; i--) {
      const echo = this.echoes[i];
      echo.remaining -= dt;
      if (echo.remaining > 0) continue;
      this.onImpact(echo.at, echo.water, echo.power);
      this.echoes.splice(i, 1);
    }
    for (let i = this.shots.length - 1; i >= 0; i--) {
      const s = this.shots[i];
      s.life -= dt;
      s.vel.y -= 4 * dt;
      const p = s.core.position;
      s.last.copy(p);
      p.addScaledVector(s.vel, dt);
      // stretch the core along its flight so it reads as a streak
      this.q.setFromUnitVectors(v3.set(0, 0, 1), v3b.copy(s.vel).normalize());
      s.core.quaternion.copy(this.q);
      const base = 1 + s.power * 1.05;
      s.core.scale.set(base, base, base * (1.8 + Math.random() * 0.4));
      if (s.light >= 0) {
        this.lights[s.light].position.copy(p);
        this.lights[s.light].intensity = 120 + s.power * 140;
      }
      // hot trail: glow puffs laid along the path, a few crackling sparks
      const seg = p.distanceTo(s.last);
      this.trailCarry += seg;
      const step = 0.7;
      while (this.trailCarry > step) {
        this.trailCarry -= step;
        const k = 1 - this.trailCarry / Math.max(seg, 1e-3);
        v3b.copy(s.last).lerp(p, k);
        randDir(v3).multiplyScalar(0.8);
        this.glow.spawn(v3b, v3, rnd(0.25, 0.45), 1.3 + s.power, 0.2, [1.1, 0.8, 3.4, 0.8], [0.3, 0.1, 1.4, 0], 2, 0);
      }
      if (Math.random() < dt * 40) {
        randDir(v3).multiplyScalar(rnd(3, 9));
        this.glow.spawn(p, v3, rnd(0.2, 0.5), 0.3, 0.05, [3, 2.6, 6, 1], [1, 0.4, 3, 0], 1, 0);
      }

      const water = waterAt(p.x, p.z);
      let hit = false;
      let struck:Rock|undefined;
      let onWater = false;
      if (p.y < water + 0.3) {
        hit = onWater = true;
        p.y = water + 0.2;
      }
      if (!hit && solid(p)) {
        // cliffs, the island and the great stacks: step back to just outside the face
        hit = true;
        const inner=p.clone();
        for (let k=0;k<9;k++) {
          p.lerpVectors(s.last,inner,.5);
          if(solid(p)) inner.copy(p);else s.last.copy(p);
        }
      }
      for (const r of rocks) {
        if (hit) break;
        if (p.y < r.height && Math.hypot(p.x - r.pos.x, p.z - r.pos.z) < r.radius * 0.92) {
          if(r.damaged && insideCut(r.damaged,r.damaged.worldToLocal(v3.copy(p))))continue;
          struck=r;
          hit = true;
          // put the blast on the rock face, not inside it
          v3.set(p.x - r.pos.x, 0, p.z - r.pos.z).setLength(r.radius * 0.95);
          if(!r.damaged){p.x = r.pos.x + v3.x;p.z = r.pos.z + v3.z;}
        }
      }
      if (hit || s.life <= 0) {
        if (hit) {
          if(!onWater)this.onBreak(p,s.power*1.65,struck);
          this.blast(p, onWater, s.power, s.light);
          const dist = p.distanceTo(this.listener);
          this.onShake(Math.min(1, (0.25 + s.power * 0.6) * Math.min(1, 90 / Math.max(dist, 1))));
          this.echoes.push({ at: p.clone(), water: onWater, power: s.power, remaining: dist / SOUND_SPEED });
        } else this.releaseLight(s.light);
        this.scene.remove(s.core);
        this.shots.splice(i, 1);
      }
    }

    for (let i = this.glows.length - 1; i >= 0; i--) {
      const g = this.glows[i];
      g.life -= dt;
      const t = 1 - g.life / g.max;
      if (g.light >= 0) {
        const l = this.lights[g.light];
        l.position.copy(g.pos);
        l.position.y += 2;
        // a white flash that falls off fast, then the orange fireball glow, with flicker
        const flash = Math.exp(-t * 18);
        const fire = Math.max(0, 1 - t) ** 2 * (0.85 + Math.random() * 0.3);
        l.intensity = g.peak * (flash + fire * 0.25);
        l.color.setRGB(1, 0.55 + flash * 0.45, 0.35 + flash * 0.65);
      }
      if (g.life <= 0) {
        if (g.light >= 0) this.lights[g.light].color.set(0x8f74ff);
        this.releaseLight(g.light);
        this.glows.splice(i, 1);
      }
    }

    // rock chunks
    let n = 0;
    for (const c of this.chunks) {
      if (!c.alive) continue;
      c.vel.y -= 9.8 * dt;
      c.pos.addScaledVector(c.vel, dt);
      c.rot.x += c.spin.x * dt;
      c.rot.y += c.spin.y * dt;
      c.rot.z += c.spin.z * dt;
      const w = waterAt(c.pos.x, c.pos.z);
      if(c.vel.y<0 && solid(c.pos)) {
        this.smoke.spawn(c.pos,v3.set(0,2,0),1.2,1,5*c.s,[.35,.29,.25,.65],[.42,.4,.37,0],1,0);
        c.alive=false;continue;
      }
      if (c.pos.y < w) {
        c.alive = false;
        if (c.s > 0.8) this.spray.splash(v3.set(c.pos.x, w, c.pos.z), 0.25 * c.s);
        continue;
      }
      if (Math.random() < dt * 6) {
        this.smoke.spawn(c.pos, v3.set(0, 0.5, 0), 1.6, 0.6 * c.s, 2.5 * c.s, [0.25, 0.23, 0.22, 0.4], [0.4, 0.38, 0.37, 0], 1, 0);
      }
      this.q.setFromEuler(c.rot);
      this.m4.compose(c.pos, this.q, v3b.set(c.s*.71,c.s*1.24,c.s));
      this.chunkMesh.setMatrixAt(n++, this.m4);
    }
    this.chunkMesh.count = n;
    if (n) this.chunkMesh.instanceMatrix.needsUpdate = true;

    this.glow.update(dt);
    this.smoke.update(dt);
  }
}

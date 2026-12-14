import * as THREE from "three";
import { asset } from "./asset";
import { load, retry } from "./models";
import { strideLength } from './walker';
import { refineSkin } from './figureDetail';

// The original Hiccup model the owner supplied (CC-BY-4.0, credited on pause) is
// one T-posed mesh without a skeleton, so a skeleton is built for it here and every vertex is weighted to
// the bones by where it sits on the body. The same figure stands on the cliff, rides in the saddle with its
// fists round the grips, climbs down, walks, runs, jumps and climbs back up, all posed in code.
// Faces +Z with the feet at y = 0. Measured in the model's own units (1.83 tall), shown at SCALE.

const SCALE = 1;

const HIP_Y = 0.9;
const THIGH = 0.4;
const SHIN = 0.415;
const ANKLE = HIP_Y - THIGH - SHIN;
const LEG_X = 0.085;
const SPINE = 0.12;
const CHEST = 0.2;
const NECK = 0.25;
const HEAD = 0.07;
/** shoulder joint from the chest joint */
const SHOULDER = new THREE.Vector3(0.19, 0.205, -0.02);
const UPPER = 0.29;
const FORE = 0.22;
const PALM = 0.11;
const KNUCKLE = 0.035;

export type FigurePose = {
  t: number;
  /** ground speed, m/s */
  speed: number;
  /** 0 walk .. 1 run */
  run: number;
  /** 0..1 off the ground: knees tucked, arms out */
  air: number;
  /** 0..1 knees bent, as on landing or before a jump */
  crouch: number;
  /** 0..1 seated in the saddle */
  sit: number;
  /** 0..1 blend into the shared sitting pose from the opening scene */
  shore?: number;
  /** leaning into a turn, radians, positive to the right */
  lean: number;
  /** where the head turns, radians to the left */
  look: number;
  /** air rushing past, m/s */
  wind: number;
  /** riding: the wingbeat lifting the body, -1..1 */
  bob?: number;
  /** riding: 0..1 low over the neck */
  tuck?: number;
  /** How far the rear passenger leans into the pilot, releasing on dismount. */
  embrace?: number;
  /** debug: hold the stride at this phase and skip the easing */
  phase?: number;
};

export type Figure = {
  root: THREE.Group;
  waist: THREE.Object3D;
  update(dt: number, p: FigurePose): void;
  /** after update: pull the fists onto two points in world space (left first), by `weight` 0..1 */
  reach(points: readonly [THREE.Vector3, THREE.Vector3], weight: number): void;
  embrace(waist:THREE.Object3D, weight:number): void;
  /**
   * After update: put the ankles on two points in world space (left first), by `weight` 0..1, the soles
   * level to `sole`; with `knees`, the thighs point at those first (a leg passing round something).
   */
  plant(
    points: readonly [THREE.Vector3, THREE.Vector3],
    weight: number,
    sole?: THREE.Quaternion,
    knees?: readonly [THREE.Vector3, THREE.Vector3],
  ): void;
  /** ankle to sole, world units */
  ankle: number;
  /** eye height above the feet when standing, world units */
  eye: number;
  /** feet to the bottom of the seat, world units */
  seat: number;
  /** the middle of each closed fist (left first); a bar held in it runs along the marker's local Z */
  fists: [THREE.Object3D, THREE.Object3D];
  /** the ankle joints (left first) */
  ankles: [THREE.Object3D, THREE.Object3D];
};

const clamp = THREE.MathUtils.clamp;
const lerp = THREE.MathUtils.lerp;
const smooth = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

// bone order in the skeleton, the same for every figure
const B = {
  hips: 0, spine: 1, chest: 2, neck: 3, head: 4,
  arm: [5, 10], fore: [6, 11], hand: [7, 12], f1: [8, 13], f2: [9, 14],
  thigh: [15, 18], shin: [16, 19], foot: [17, 20],
  braid: 21, braidTip: 22,
} as const;

/**
 * Weights by body part in the T-pose. Arms run out along ±X at shoulder height, the head sits above the
 * shoulders, the legs below the crotch; each joint blends its two bones over a short span so it bends softly.
 */
function skinWeights(geo: THREE.BufferGeometry, astrid?: Set<number>) {
  const pos = geo.attributes.position;
  const n = pos.count;
  const idx = new Uint16Array(n * 4);
  const wts = new Float32Array(n * 4);
  const w = new Map<number, number>();
  const add = (bone: number, v: number) => {
    if (v > 1e-4) w.set(bone, (w.get(bone) ?? 0) + v);
  };
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const ax = Math.abs(x);
    const k = x >= 0 ? 0 : 1;
    w.clear();
    if (astrid && ax < .079 && y > 1.23 && y < 1.5 && pos.getZ(i) < -.094) {
      const root = smooth(1.495, 1.4, y);
      const tip = smooth(1.39, 1.29, y);
      const neck = smooth(1.456, 1.51, y);
      add(B.chest, (1-root)*(1-neck)); add(B.neck,(1-root)*neck);
      add(B.braid,root*(1-tip)); add(B.braidTip,root*tip);
    } else if (astrid?.has(i)) {
      // Astrid's arms are already down. Keep the pauldrons on the shoulders, not the wrists.
      const a = smooth(1.47, 1.35, y);
      const e = smooth(1.2, 1.08, y);
      const h = smooth(0.955, 0.89, y);
      const f = smooth(0.826, 0.775, y);
      add(B.chest, 1-a); add(B.arm[k], a*(1-e)); add(B.fore[k], a*e*(1-h));
      add(B.hand[k], a*e*h*(1-f)); add(B.f1[k], a*e*h*f);
    } else if (!astrid && y > 1.25 && y < 1.56 && ax > 0.158) {
      // arm: chest → shoulder → elbow → wrist → knuckles → finger joint
      const a = smooth(0.155, 0.25, ax);
      const e = smooth(0.44, 0.52, ax);
      const h = smooth(0.68, 0.72, ax);
      const thumb = y < 1.385 && ax < 0.8;
      const f = thumb ? 0 : smooth(0.8, 0.82, ax);
      const g = thumb ? 0 : smooth(0.835, 0.85, ax);
      add(B.chest, 1 - a);
      add(B.arm[k], a * (1 - e));
      add(B.fore[k], a * e * (1 - h));
      add(B.hand[k], a * e * h * (1 - f));
      add(B.f1[k], a * e * h * f * (1 - g));
      add(B.f2[k], a * e * h * f * g);
    } else if (y > 1.4) {
      // neck and head
      const nk = astrid ? smooth(1.456, 1.51, y) : smooth(1.43, 1.49, y);
      const hd = astrid ? smooth(1.50, 1.565, y) : smooth(1.5, 1.56, y);
      add(B.chest, 1 - nk);
      add(B.neck, nk * (1 - hd));
      add(B.head, nk * hd);
    } else {
      // trunk, and below the belt the legs
      const leg = astrid ? smooth(1.01, 0.74, y) : smooth(0.95, 0.78, y);
      const sp = smooth(0.94, 1.04, y);
      const ch = smooth(1.12, 1.24, y);
      const trunk = 1 - leg;
      add(B.hips, trunk * (1 - sp));
      add(B.spine, trunk * sp * (1 - ch));
      add(B.chest, trunk * sp * ch);
      if (leg > 0) {
        // below the crotch the legs are apart (the right boot reaches x = 0.010, the left leg starts at
        // 0.016): a clean cut there; above it the seat of the trousers shares out over a widening seam
        const seam = 0.03 * smooth(0.78, 0.9, y);
        const left = astrid ? smooth(-.013-seam, .013+seam, x) : seam > 0 ? smooth(0.013 - seam, 0.013 + seam, x) : x > 0.013 ? 1 : 0;
        const sh = smooth(0.55, 0.45, y);
        const ft = smooth(0.13, 0.07, y);
        for (const [s, share] of [[0, left], [1, 1 - left]] as const) {
          const m = leg * share;
          add(B.thigh[s], m * (1 - sh));
          add(B.shin[s], m * sh * (1 - ft));
          add(B.foot[s], m * sh * ft);
        }
      }
    }
    const top = [...w.entries()].sort((p, q) => q[1] - p[1]).slice(0, 4);
    const sum = top.reduce((s, [, v]) => s + v, 0) || 1;
    top.forEach(([b, v], j) => {
      idx[i * 4 + j] = b;
      wts[i * 4 + j] = v / sum;
    });
  }
  geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(idx, 4));
  geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(wts, 4));
}

// The supplied figure stands with one boot forward and her arms at different
// angles. Re-centre the hanging limbs over the rig before weighting. Follow
// whole shells across UV seams so a skirt stud never travels with the wrist.
function fitAstrid(g: THREE.BufferGeometry) {
  const p = g.attributes.position, ix = g.index!;
  const links = new Map<string, number>();
  const parent = Array.from({length:p.count}, (_,i)=>i);
  function find(i:number):number { return parent[i] === i ? i : parent[i] = find(parent[i]); }
  for (let i=0;i<p.count;i++) {
    const key = `${p.getX(i)},${p.getY(i)},${p.getZ(i)}`;
    parent[i] = links.get(key) ?? i;
    links.set(key,i);
  }
  for (let i=0;i<ix.count;i+=3) {
    const a = find(ix.getX(i));
    parent[find(ix.getX(i+1))] = a; parent[find(ix.getX(i+2))] = a;
  }
  const shells = new Set([489,511,404,658,1607,707].map(find));
  const boots = [find(2892),find(2737)];
  const legs = find(1552);
  const result = new Set<number>();
  for (let i=0;i<p.count;i++) {
    const id=find(i), x=p.getX(i), y=p.getY(i), z=p.getZ(i);
    if (shells.has(id)) {
      result.add(i);
      const s=x>0?1:-1;
      const hand=smooth(1.14,.81,y), arm=smooth(1.49,1.28,y);
      const dx=lerp(.048,s>0?.022:-.004,hand);
      const dz=s>0?lerp(.029,.059,hand):lerp(-.021,-.093,hand);
      p.setXYZ(i,x+dx*s*arm,y+.109*smooth(1.36,.81,y),z+dz*arm);
    } else if(id===legs || boots.includes(id)) {
      const left=id===legs?x>.018:id===boots[0];
      const k=smooth(.79,.365,y), toe=smooth(.38,.075,y);
      const shiftX=left?.063+.033*toe:.008;
      const shiftZ=left?.065:-.053;
      p.setXYZ(i,x-shiftX*k,y,z-shiftZ*k);
    }
  }
  return result;
}

export type Rider = 'hiccup' | 'astrid';
type Part = {geo: THREE.BufferGeometry; mat: THREE.Material};
const loaded: Partial<Record<Rider,Promise<Part[]>>> = {};
function loadFigure(who:Rider) {
  return loaded[who] ??= (async () => {
    const base = `/models/${who}/`;
    const detail = (name:string) => retry(() => new THREE.TextureLoader().loadAsync(asset(base+'textures/'+name+'.webp')));
    const [model, tex, finish] = await Promise.all([
      load(asset(base+"scene.gltf"), () => {}), detail('tailored'), detail('finish'),
    ]);
    const parts: Part[] = [];
    tex.flipY = finish.flipY = false;
    tex.anisotropy = finish.anisotropy = 8;
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.MeshStandardMaterial({name:who, map:tex, bumpMap:finish, bumpScale:who==='astrid'?.0012:.0018,
      roughnessMap:finish, roughness:.94, metalnessMap:finish, metalness:0.72, side:THREE.DoubleSide, envMapIntensity:1.42});
    model.updateMatrixWorld(true);
    model.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      const geo = o.geometry.clone().applyMatrix4(o.matrixWorld);
      const astrid = who==='astrid';
      const eyes = astrid && geo.attributes.position.count<200;
      if (astrid) geo.translate(.062,0,.012).scale(1.1,1.116,1.08);
      skinWeights(geo, astrid ? eyes ? new Set<number>() : fitAstrid(geo) : undefined);
      parts.push({geo:refineSkin(geo, astrid ? 1 : .73), mat:eyes ? o.material : mat});
    });
    if (!parts.length) throw new Error('rider mesh missing');
    return parts;
  })();
}

export function createFigure(who:Rider, onError:()=>void): Figure {
  const root = new THREE.Group();
  root.name = who;
  const astrid = who==='astrid';
  const figureScale = astrid ? .935 : 1;
  const seat = (HIP_Y - 0.11) * figureScale;
  const fig = new THREE.Group();
  root.add(fig);
  const bone = (parent: THREE.Object3D, x: number, y: number, z: number) => {
    const b = new THREE.Bone();
    b.position.set(x, y, z);
    parent.add(b);
    return b;
  };

  const hips = bone(fig, 0, HIP_Y, 0);
  const spine = bone(hips, 0, SPINE, 0);
  const chest = bone(spine, 0, CHEST, 0);
  const neck = bone(chest, 0, NECK, -0.01);
  const head = bone(neck, 0, HEAD, 0.01);
  const braid = bone(neck, .01, .01, -.128);
  const braidTip = bone(braid, 0, -.13, 0);
  // each limb hangs from its joint along -Y; the palm faces -X on the left hand and +X on the right
  const arms = [1, -1].map((s) => {
    const arm = bone(chest, SHOULDER.x * s, SHOULDER.y, SHOULDER.z);
    const fore = bone(arm, 0, -UPPER, 0);
    const hand = bone(fore, 0, -FORE, 0);
    const f1 = bone(hand, 0, -PALM, 0);
    const f2 = bone(f1, 0, -KNUCKLE, 0);
    const fist = new THREE.Object3D();
    fist.position.set(-0.045 * s, -0.088, 0);
    hand.add(fist);
    return { arm, fore, hand, f1, f2, fist, s };
  });
  const legs = [1, -1].map((s) => {
    const thigh = bone(hips, LEG_X * s, 0, 0);
    const shin = bone(thigh, 0, -THIGH, 0);
    const foot = bone(shin, 0, -SHIN, 0);
    return { thigh, shin, foot, s };
  });

  // bind in the T-pose the mesh was modelled in
  for (const A of arms) A.arm.rotation.z = (astrid ? .115 : Math.PI / 2) * A.s;
  root.updateMatrixWorld(true);
  const bones = [hips, spine, chest, neck, head, ...arms.flatMap((a) => [a.arm, a.fore, a.hand, a.f1, a.f2]), ...legs.flatMap((l) => [l.thigh, l.shin, l.foot])];
  if(astrid) bones.push(braid,braidTip);
  const skeleton = new THREE.Skeleton(bones);
  const bindMatrix = fig.matrixWorld.clone();
  for (const A of arms) A.arm.rotation.z = 0;

  fig.scale.setScalar(figureScale);
  loadFigure(who)
    .then(parts => {
      for (const {geo,mat} of parts) {
      const mesh = new THREE.SkinnedMesh(geo, mat);
      mesh.bind(skeleton, bindMatrix);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      // the layers of whatever it was put under (the dragon compiles off to the side on layer 1)
      mesh.layers.mask = root.layers.mask;
      fig.add(mesh);
      }
      root.userData.ready = true;
    })
    .catch((err) => {console.error(err); onError()});

  const e = new THREE.Euler(0, 0, 0, "YXZ");
  const set = (o: THREE.Object3D, x: number, y = 0, z = 0) => o.quaternion.setFromEuler(e.set(x, y, z));
  const Y = new THREE.Vector3(0, 1, 0);
  const qT = new THREE.Quaternion();

  let phase = 0;
  let move = 0;
  let runK = 0;

  const update = (dt: number, s: FigurePose) => {
    const snap = s.phase !== undefined;
    const ease = (k: number) => (snap ? 1 : 1 - Math.exp(-dt * k));
    move += (clamp(s.speed / 1.2, 0, 1) - move) * ease(7);
    runK += (clamp(s.run, 0, 1) - runK) * ease(5);
    const sit = s.sit;
    const shore = s.shore ?? 0;
    const stand = 1 - sit;
    // a stride is two steps; it lengthens as the run picks up so the feet keep pace with the ground
    const stride = strideLength(s.run) * SCALE;
    phase = snap ? s.phase! : (phase + (s.speed / stride) * Math.PI * 2 * dt) % (Math.PI * 2);
    const g = move * (1 - s.air) * stand;
    const r = runK * move * stand;
    const sp = Math.sin(phase);
    const breathe = Math.sin(s.t * 1.55);
    const idle = (1 - move) * stand;
    if (astrid) {
      const wind=clamp(s.wind/52,0,1);
      const sway=.05*Math.sin(s.t*2.3)+.095*sp*g-.12*s.lean;
      set(braid,.13+.23*wind+.035*breathe,0,sway);
      set(braidTip,.07+.11*wind+.065*Math.sin(3*s.t-.7),0,sway*.74+.05*Math.sin(s.t*2.3-.65));
    }
    const shift = Math.sin(s.t * 0.45);

    // ---------- pelvis ----------
    const hx = 0.06 * r + 0.3 * s.crouch * stand + sit * -0.08;
    const hyaw = -0.12 * g * (1 - 0.4 * r) * sp;
    const hroll = 0.035 * idle * shift + 0.03 * g * Math.cos(phase * 2) * (1 - r);
    set(hips, hx, hyaw, hroll);

    // ---------- legs ----------
    const thighA = lerp(0.51, 0.94, r) * g;
    const kneeA = lerp(1.0, 1.95, r) * g;
    let ext = 0;
    for (const L of legs) {
      const ph = phase + (L.s > 0 ? 0 : Math.PI);
      const s1 = Math.sin(ph);
      const swing = Math.max(0, Math.cos(ph + 0.35));
      const stance = Math.max(0, -Math.cos(ph + 0.35));
      let th = -thighA * s1 - 0.12 * r;
      let kn = 0.04 + kneeA * Math.pow(swing, 1.5) + 0.35 * r * stance;
      kn += Math.max(0, shift * L.s) * 0.08 * idle;
      th += -0.95 * s.crouch - 0.65 * s.air;
      kn += 1.8 * s.crouch + 1.25 * s.air;
      const toe = 0.38 * g * Math.max(0, -s1) * (1 - swing) - 0.15 * swing * g;
      // in the saddle: knees forward and apart round the dragon's neck, shins down its sides
      set(L.thigh, lerp(th, -1.25, sit), 0.12 * sit * L.s, lerp(0.02 * L.s, 0.42 * L.s, sit));
      set(L.shin, lerp(kn, 1.55, sit), 0, -0.2 * sit * L.s);
      set(L.foot, lerp(-(hx + th + kn) * (1 - s.air * 0.6) + toe, 0.55, sit));
      ext = Math.max(ext, THIGH * Math.cos(hx + th) + SHIN * Math.cos(hx + th + kn));
    }
    // the stance leg sets how high the hips ride, so the feet meet the ground all through the stride
    const groundY = ext + ANKLE + 0.005 + 0.095 * r * Math.max(0, -Math.cos(phase * 2));
    hips.position.y = lerp(lerp(groundY, HIP_Y - 0.06, s.air), HIP_Y, sit);
    hips.position.x = 0.012 * idle * shift;

    // ---------- trunk: leans into the run, counter-turns against the hips, breathes ----------
    const tuck = s.tuck ?? 0;
    const bob = s.bob ?? 0;
    const hug = s.embrace ?? 0;
    const lean = 0.035 * g + 0.22 * r + 0.18 * s.crouch * stand + sit * (0.45 + tuck * 0.3 + bob * 0.04 + hug * .105);
    set(spine, lean + breathe * 0.006, 0.07 * g * sp, -s.lean * 0.5 + hug*.087);
    set(chest, 0.012 * breathe + 0.05 * r + sit * 0.08, 0.12 * g * sp, -s.lean * 0.3 + hug*.075);
    const level = -(hx + lean + 0.05 * r + sit * 0.08) * 0.8;
    set(neck, level * 0.45, 0, s.lean * 0.3 + hug*.115);
    set(head, level * 0.55 + 0.02 * idle * Math.sin(s.t * 0.37), -(hyaw + 0.19 * g * sp) + s.look, s.lean * 0.3 + hug*.115);

    // ---------- arms: swing against the legs, fold for the run, fly out in a jump, reach for the grips ----------
    const armA = lerp(0.32, 0.75, r) * g;
    for (const A of arms) {
      const fwd = A.s > 0 ? -sp : sp; // > 0 while this arm swings forward
      const ax = -armA * fwd + 0.03 * idle * breathe - 0.25 * s.air;
      const az = (0.08 + 0.12 * r + 0.75 * s.air + 0.02 * breathe * idle) * A.s;
      set(A.arm, lerp(ax, -1.13 - tuck * 0.3, sit), 0, lerp(az, 0.1 * A.s, sit));
      const fold = 0.12 + lerp(0.1, 1.35, r) * g + 0.28 * g * Math.max(0, fwd) * (1 - r) + 0.35 * s.air + 0.3 * s.crouch;
      set(A.fore, -lerp(fold, 0.5, sit), 0, 0);
      set(A.hand, lerp(-0.08 - 0.1 * r, 0.1, sit), 0, 0);
      // in the saddle the forearms turn the palms down onto the crosswise grip, shared over elbow and wrist
      A.fore.quaternion.multiply(qT.setFromAxisAngle(Y, (-0.75+.54*hug) * sit * A.s));
      A.hand.quaternion.multiply(qT.setFromAxisAngle(Y, (-0.8+.64*hug) * sit * A.s));
      // fingers loosely curled on foot, spread in a jump, closed round the grip in the saddle
      const curl = lerp(lerp(0.4, 0.15, s.air) + 0.25 * r, 1.35-.95*hug, sit);
      set(A.f1, 0, 0, -curl * A.s);
      set(A.f2, 0, 0, -curl * 0.95 * A.s);
    }
    if (shore > 0) {
      const blend = (o: THREE.Object3D, x: number, y = 0, z = 0) =>
        o.quaternion.slerp(qT.setFromEuler(e.set(x,y,z)), shore);
      const seatedHipY = HIP_Y - (seat + (astrid ? .018 : .064)) / figureScale;
      hips.position.y = lerp(hips.position.y, seatedHipY, shore);
      hips.position.x *= 1 - shore;
      blend(hips,-.075,0,.013*shift);
      blend(spine,.15+.014*breathe,0,.012*shift);
      blend(chest,.065+.009*breathe);
      blend(neck,-.08);
      blend(head,-.065+.025*Math.sin(s.t*.46),s.look,.018*shift);
      for (const L of legs) {
        blend(L.thigh,-1.96+.09*L.s,.15*L.s,.13*L.s);
        blend(L.shin,1.17+.12*L.s); blend(L.foot,.72);
      }
      for (const A of arms) {
        blend(A.arm,-.82,.04*A.s,.19*A.s);
        blend(A.fore,-.91,-.28*A.s); blend(A.hand,.12);
        blend(A.f1,0,0,-.35*A.s); blend(A.f2,0,0,-.28*A.s);
      }
    }
  };

  // ---------- two-bone reach: a limb swings so its end lands on a point, the middle joint bending toward a pole ----------
  const S = new THREE.Vector3();
  const E = new THREE.Vector3();
  const W = new THREE.Vector3();
  const F = new THREE.Vector3();
  const T = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const pole = new THREE.Vector3();
  const mid = new THREE.Vector3();
  const cur = new THREE.Vector3();
  const want = new THREE.Vector3();
  const rootQ = new THREE.Quaternion();
  const qA = new THREE.Quaternion();
  const qF = new THREE.Quaternion();
  const qP = new THREE.Quaternion();
  const qL = new THREE.Quaternion();
  /** `upper` → `lower` → `end` hang along -Y; `tip` (under `end`) is what goes onto `point` */
  const solve = (upper: THREE.Object3D, lower: THREE.Object3D, end: THREE.Object3D, tip: THREE.Object3D, point: THREE.Vector3, px: number, py: number, pz: number, weight: number) => {
    upper.getWorldPosition(S);
    lower.getWorldPosition(E);
    end.getWorldPosition(W);
    tip.getWorldPosition(F);
    T.copy(point).sub(F).add(W);
    const L1 = S.distanceTo(E);
    const L2 = E.distanceTo(W);
    dir.subVectors(T, S);
    const d = clamp(dir.length(), Math.abs(L1 - L2) + 1e-3, (L1 + L2) * 0.999);
    dir.normalize();
    pole.set(px, py, pz).applyQuaternion(rootQ);
    pole.addScaledVector(dir, -pole.dot(dir)).normalize();
    const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d);
    mid.copy(S).addScaledVector(dir, a).addScaledVector(pole, Math.sqrt(Math.max(0, L1 * L1 - a * a)));
    T.copy(S).addScaledVector(dir, d);
    // swing the upper bone onto the middle joint, then the lower one onto the end, keeping their twist
    upper.getWorldQuaternion(qA);
    cur.set(0, -1, 0).applyQuaternion(qA);
    want.subVectors(mid, S).normalize();
    qA.premultiply(qL.setFromUnitVectors(cur, want));
    qF.copy(qA).multiply(lower.quaternion);
    cur.set(0, -1, 0).applyQuaternion(qF);
    want.subVectors(T, mid).normalize();
    qF.premultiply(qL.setFromUnitVectors(cur, want));
    upper.parent!.getWorldQuaternion(qP);
    upper.quaternion.slerp(qL.copy(qP).invert().multiply(qA), weight);
    lower.quaternion.slerp(qL.copy(qA).invert().multiply(qF), weight);
  };
  /** the fists onto two points, elbows out and back */
  const reach = (points: readonly [THREE.Vector3, THREE.Vector3], weight: number) => {
    if (weight <= 0.001) return;
    // a second pass takes out what turning the hand moved the fist off the point
    const passes = weight > 0.999 ? 2 : 1;
    for (let p = 0; p < passes; p++) {
      root.updateWorldMatrix(true, true);
      root.getWorldQuaternion(rootQ);
      for (const [k, A] of arms.entries()) solve(A.arm, A.fore, A.hand, A.fist, points[k], 0.8 * A.s, -0.3, -0.5, weight);
    }
  };
  // The palms, not the knuckles, lie across the belt. Anchor the wrists on
  // either side, bend the elbows outwards and lay one hand above the other.
  const wrist = new THREE.Vector3(), belt = new THREE.Quaternion();
  const embrace = (waist:THREE.Object3D, weight:number) => {
    if (weight <= .001) return;
    waist.getWorldQuaternion(belt);
    root.getWorldQuaternion(rootQ);
    for (const A of arms) {
      wrist.set(.122*A.s, .09 + .031*A.s, .112).applyMatrix4(waist.matrixWorld);
      solve(A.arm,A.fore,A.hand,A.hand,wrist,A.s,-.32,.18,weight);
      A.fore.getWorldQuaternion(qP);
      qL.setFromEuler(e.set(-1.49,-.25*A.s,-1.49*A.s));
      A.hand.quaternion.slerp(qP.invert().multiply(belt).multiply(qL),weight);
    }
  };
  /** `upper` aimed at `knee`, then `lower` at `point` from wherever that left the middle joint */
  const aim = (upper: THREE.Object3D, lower: THREE.Object3D, knee: THREE.Vector3, point: THREE.Vector3, weight: number) => {
    upper.getWorldPosition(S);
    lower.getWorldPosition(E);
    const L1 = S.distanceTo(E);
    upper.getWorldQuaternion(qA);
    cur.set(0, -1, 0).applyQuaternion(qA);
    want.subVectors(knee, S).normalize();
    qA.premultiply(qL.setFromUnitVectors(cur, want));
    mid.copy(S).addScaledVector(want, L1);
    qF.copy(qA).multiply(lower.quaternion);
    cur.set(0, -1, 0).applyQuaternion(qF);
    want.subVectors(point, mid).normalize();
    qF.premultiply(qL.setFromUnitVectors(cur, want));
    upper.parent!.getWorldQuaternion(qP);
    upper.quaternion.slerp(qL.copy(qP).invert().multiply(qA), weight);
    lower.quaternion.slerp(qL.copy(qA).invert().multiply(qF), weight);
  };
  const hipQ = new THREE.Quaternion();
  const footQ = new THREE.Quaternion();
  /**
   * The ankles onto two points. With `knees` each thigh points at its knee point and the shin then at the
   * ankle point, reaching as far as it goes (for a leg that has to pass round something); without, a
   * two-bone reach with the knees forward and out. With `sole`, the soles level to it (world).
   */
  const plant = (
    points: readonly [THREE.Vector3, THREE.Vector3],
    weight: number,
    sole?: THREE.Quaternion,
    knees?: readonly [THREE.Vector3, THREE.Vector3],
  ) => {
    if (weight <= 0.001) return;
    root.updateWorldMatrix(true, true);
    root.getWorldQuaternion(rootQ);
    hips.getWorldQuaternion(hipQ);
    for (const [k, L] of legs.entries()) {
      if (knees) aim(L.thigh, L.shin, knees[k], points[k], weight);
      else solve(L.thigh, L.shin, L.foot, L.foot, points[k], 0.45 * L.s, 0.15, 1, weight);
      if (!sole) continue;
      // toes turned a little out and down
      footQ.setFromEuler(e.set(0.12, 0.22 * L.s, 0));
      qP.copy(hipQ).multiply(L.thigh.quaternion).multiply(L.shin.quaternion).invert();
      qL.copy(qP).multiply(qA.copy(sole).multiply(footQ));
      L.foot.quaternion.slerp(qL, weight);
    }
  };

  update(0, { t: 0, speed: 0, run: 0, air: 0, crouch: 0, sit: 0, lean: 0, look: 0, wind: 3, phase: 0 });
  return {
    root,
    waist: spine,
    update,
    reach,
    embrace,
    plant,
    eye: 1.66 * SCALE,
    seat,
    ankle: ANKLE * SCALE,
    fists: [arms[0].fist, arms[1].fist],
    ankles: [legs[0].foot, legs[1].foot],
  };
}

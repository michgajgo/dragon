import * as THREE from "three";
import { asset } from "./asset";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

type BoneRig = { bone: THREE.Bone; rest: THREE.Quaternion };

export type Dragon = {
  root: THREE.Group; // faces +Z, up +Y, origin at body centre
  length: number;
  saddle: THREE.Vector3;
  mouth: THREE.Vector3; // local position of the mouth for blasts
  animate: (s: AnimState) => void;
  wingTips: (left: THREE.Vector3, right: THREE.Vector3) => void; // world positions
  /** lowest point of the legs in the root's space, for standing on the ground */
  feet: () => number;
  /**
   * The model's own saddle as the bones hold it now (it rides on the neck, the stirrups swing with the
   * front legs): the top of the seat and the two stirrup treads (left first), in the root's space.
   */
  saddleSpots: (seat: THREE.Vector3, stirrups: [THREE.Vector3, THREE.Vector3]) => void;
};

export type AnimState = {
  t: number;
  phase: number; // integrated wingbeat phase in radians
  flap: number; // 0..1 how hard the wings beat
  glide: number; // 0..1 wings held out
  bank: number; // -1..1
  mouthOpen: number; // 0..1
  climb: number; // -1..1
  /** 0..1 on the ground: wings folded along the sides */
  land?: number;
  /** 0..1 legs let down to stand (defaults to `land`) */
  gear?: number;
  /** on the ground: the head turns to look about, radians to the left */
  look?: number;
  gait?: number;
  stride?: number;
};

const loader = new GLTFLoader();

// a phone on a weak connection can drop a request; ask again a couple of times before giving up
export async function retry<T>(job: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await job();
    } catch (err) {
      if (i >= tries) throw err;
      await new Promise((r) => setTimeout(r, 800 * i));
    }
  }
}

export function load(url: string, onProgress: (p: number) => void) {
  return retry(
    () =>
      new Promise<THREE.Group>((resolve, reject) => {
        loader.load(
          url,
          (g) => resolve(g.scene),
          (e) => e.total && onProgress(e.loaded / e.total),
          reject,
        );
      }),
  );
}

// The model's eyes are plain lenses with no texture. Paint them in the shader from the bind-pose position
// (so the pattern rides along with the head): a green iris, pale round the pupil and deep at the rim,
// fine radial fibres, a narrow vertical slit and a dark ring so the low-poly lens reads round. A wet
// clearcoat catches the sky; a little glow keeps the iris readable at dusk.
const EYE = { centreX: 0.129, centreY: 0.663, centreZ: 1.525, axisX: 0.723, axisZ: 0.691, halfW: 0.068, halfH: 0.075 };
function eyeMaterial() {
  const mat = new THREE.MeshPhysicalMaterial({ roughness: 0.3, metalness: 0, clearcoat: 0.6, clearcoatRoughness: 0.06, envMapIntensity: 0.7 });
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vEyeP;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvEyeP = position;");
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vEyeP;")
      .replace(
        "#include <color_fragment>",
        /* glsl */ `#include <color_fragment>
        float eyeSide = vEyeP.x < 0.0 ? -1.0 : 1.0;
        vec3 eyeRel = vEyeP - vec3(${EYE.centreX} * eyeSide, ${EYE.centreY}, ${EYE.centreZ});
        vec3 eyeAxis = normalize(vec3(${EYE.axisX} * eyeSide, 0.0, ${EYE.axisZ}));
        vec3 eyeAcross = normalize(cross(eyeAxis, vec3(0.0, 1.0, 0.0)));
        float eu = dot(eyeRel, eyeAcross) / ${EYE.halfW};
        float ev = eyeRel.y / ${EYE.halfH};
        float er = length(vec2(eu, ev));
        float ea = atan(ev, eu);
        vec3 eyeIris = mix(vec3(0.7, 0.85, 0.17), vec3(0.26, 0.6, 0.027), smoothstep(0.1, 0.6, er));
        eyeIris = mix(eyeIris, vec3(0.033, 0.15, 0.007), smoothstep(0.55, 0.86, er));
        float fib = 0.5 + 0.5 * sin(ea * 37.0 + 2.5 * sin(ea * 6.0 + er * 9.0));
        eyeIris *= 0.84 + 0.3 * fib * (1.0 - smoothstep(0.65, 0.88, er));
        float eyeRim = smoothstep(0.82, 0.96, er);
        eyeIris *= 1.0 - smoothstep(0.84, 0.97, er) * 0.94;
        float slitH = 0.78;
        float slitW = 0.14 * pow(max(1.0 - abs(ev) / slitH, 0.0), 0.7);
        float eyeAA = fwidth(eu) * 1.2 + 0.004;
        float eyePupil = (1.0 - smoothstep(slitW - eyeAA, slitW + eyeAA, abs(eu))) * step(abs(ev), slitH);
        eyeIris *= 1.0 - (1.0 - smoothstep(slitW, slitW + 0.24, abs(eu))) * step(abs(ev), slitH + 0.1) * 0.5;
        eyeIris = mix(eyeIris, vec3(0.004), eyePupil);
        diffuseColor.rgb = eyeIris;`,
      )
      .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nroughnessFactor = mix(mix(roughnessFactor, 0.12, eyePupil), 0.9, eyeRim);")
      // the lens edge sticks out of the head: keep it dull and dark like the lid, not a shiny bezel
      .replace(
        "#include <lights_physical_fragment>",
        /* glsl */ `#include <lights_physical_fragment>
        material.specularColor *= 1.0 - eyeRim * 0.95;
        material.specularF90 *= 1.0 - eyeRim * 0.95;
        #ifdef USE_CLEARCOAT
          material.clearcoat *= 1.0 - eyeRim;
        #endif`,
      )
      .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance = eyeIris * 0.5 * (1.0 - eyePupil);");
  };
  return mat;
}

// The lenses are faceted; give them the smooth normals of a shallow dome so light rolls across them.
function smoothEyeNormals(geo: THREE.BufferGeometry) {
  const P = geo.attributes.position, N = geo.attributes.normal;
  const v = new THREE.Vector3(), c = new THREE.Vector3(), g = new THREE.Vector3();
  for (let i = 0; i < P.count; i++) {
    v.fromBufferAttribute(P, i);
    const s = v.x < 0 ? -1 : 1;
    g.set(EYE.axisX * s, 0, EYE.axisZ).normalize();
    c.set(EYE.centreX * s, EYE.centreY, EYE.centreZ).addScaledVector(g, -0.07);
    v.sub(c).normalize();
    N.setXYZ(i, v.x, v.y, v.z);
  }
  N.needsUpdate = true;
}

// Each lens is a shallow cup (where the iris is painted) under a dome whose faces point into the head.
// Drawn one-sided, the far half of that dome shows through at an angle as a dark seam across the iris,
// so keep only the faces that look out of the head.
function dropInnerDome(geo: THREE.BufferGeometry) {
  const P = geo.attributes.position, idx = geo.index;
  if (!idx) return;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), axis = new THREE.Vector3();
  const keep: number[] = [];
  for (let i = 0; i < idx.count; i += 3) {
    const ia = idx.getX(i), ib = idx.getX(i + 1), ic = idx.getX(i + 2);
    a.fromBufferAttribute(P, ia);
    b.fromBufferAttribute(P, ib).sub(a);
    c.fromBufferAttribute(P, ic).sub(a);
    axis.set(EYE.axisX * (a.x < 0 ? -1 : 1), 0, EYE.axisZ);
    if (b.cross(c).dot(axis) >= 0) keep.push(ia, ib, ic);
  }
  geo.setIndex(keep);
}

/** the wings folded on the ground: tuned by eye from the side and from above (debug ?pose=land) */
export const LAND_FOLD = { lift: -0.25, sweep: 1.0, curl: 0, fold: -1.6, tipCurl: 0, tipFold: -0.6 };

const tmpQ = new THREE.Quaternion();
const tmpQ2 = new THREE.Quaternion();
const axisQ = new THREE.Quaternion();
const worldAxis = new THREE.Vector3();

const axisQ2 = new THREE.Quaternion();

// Rotate a bone around an axis given in the dragon root's space, keeping its rest pose as base; a second
// axis and angle, if given, turn it again after the first.
function turn(rig: BoneRig | undefined, rootQ: THREE.Quaternion, axis: THREE.Vector3, angle: number, axis2?: THREE.Vector3, angle2 = 0) {
  if (!rig) return;
  const parent = rig.bone.parent!;
  parent.getWorldQuaternion(tmpQ);
  worldAxis.copy(axis).applyQuaternion(rootQ);
  axisQ.setFromAxisAngle(worldAxis, angle);
  if (axis2 && angle2) {
    worldAxis.copy(axis2).applyQuaternion(rootQ);
    axisQ.premultiply(axisQ2.setFromAxisAngle(worldAxis, angle2));
  }
  // local = parentInv * axisRot * parent * rest
  tmpQ2.copy(tmpQ).invert().multiply(axisQ).multiply(tmpQ).multiply(rig.rest);
  rig.bone.quaternion.copy(tmpQ2);
}

export async function loadDragon(onProgress: (p: number) => void): Promise<Dragon> {
  const model = await load(asset("/models/toothless/scene.gltf"), onProgress);
  model.updateMatrixWorld(true);

  const bones = new Map<string, BoneRig>();
  model.traverse((o) => {
    if ((o as THREE.Bone).isBone) bones.set(o.name, { bone: o as THREE.Bone, rest: o.quaternion.clone() });
  });
  const B = (prefix: string) => {
    for (const [k, v] of bones) if (k.startsWith(prefix)) return v;
    return undefined;
  };

  // Work out where the head, tail and wings are so the model can face +Z.
  const wp = (name: string) => {
    const b = B(name);
    const v = new THREE.Vector3();
    b?.bone.getWorldPosition(v);
    return v;
  };
  const head = wp("bn_head_0129");
  const tail = wp("bn_spine8");
  const lWing = wp("hp_membrana4");
  const rWing = wp("hp_membrana1");

  const forward = head.clone().sub(tail).setY(0).normalize();
  const left = lWing.clone().sub(rWing).normalize();
  const up = new THREE.Vector3().crossVectors(forward, left).normalize();
  if (up.y < 0) up.negate();
  const side = new THREE.Vector3().crossVectors(up, forward).normalize(); // +X in final frame
  const basis = new THREE.Matrix4().makeBasis(side, up, forward);
  const align = new THREE.Quaternion().setFromRotationMatrix(basis).invert();

  const pivot = new THREE.Group();
  pivot.quaternion.copy(align);
  pivot.add(model);
  pivot.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(pivot);
  const size = box.getSize(new THREE.Vector3());
  const targetLen = 8.5;
  const scale = targetLen / size.z;
  pivot.scale.setScalar(scale);
  pivot.updateMatrixWorld(true);
  box.setFromObject(pivot);
  const centre = box.getCenter(new THREE.Vector3());
  pivot.position.sub(centre);

  const root = new THREE.Group();
  root.add(pivot);
  root.updateMatrixWorld(true);

  // Materials: night-black scales, leather harness, glowing eyes. The model is built to be seen from
  // both sides (eyelids, snout, wing membranes have faces that point inward), so draw both.
  // A staggered field of overlapping pebbled scales: the centres catch the sky,
  // the narrow seams remain rough. Mip filtering takes over at chase distance.
  const pixels=new Uint8Array(256*256*4);
  for(let j=0;j<256;j++) for(let i=0;i<256;i++) {
    const k=(j*256+i)*4;
    const x=((i+(Math.floor(j/16)%2)*8)%16-7.5)/8,y=(j%16-7.5)/8;
    const dome=Math.max(0,1-x*x-y*y);
    pixels[k]=Math.round(58+175*Math.sqrt(dome)); pixels[k+1]=Math.round(174-dome*67);pixels[k+3]=255;
  }
  const grain=new THREE.DataTexture(pixels,256,256);
  grain.wrapS=grain.wrapT=THREE.RepeatWrapping;grain.repeat.set(10,10);
  grain.generateMipmaps=true;grain.minFilter=THREE.LinearMipmapLinearFilter;grain.magFilter=THREE.LinearFilter;grain.needsUpdate=true;
  const scales = new THREE.MeshPhysicalMaterial({
    name:'scales',
    side: THREE.DoubleSide,
    color: 0x181c26,
    bumpMap:grain,bumpScale:.0038,roughnessMap:grain,roughness:.91,
    metalness: 0.0,
    clearcoat: 0.35,
    clearcoatRoughness: 0.55,
    sheen: 0.6,
    sheenColor: new THREE.Color(0x2a3550),
    sheenRoughness: 0.5,
  });
  const leather = new THREE.MeshStandardMaterial({ color: 0x5b3a22, roughness: 0.78, metalness: 0.05, side: THREE.DoubleSide });
  const eyes = eyeMaterial();
  let harness = null as THREE.SkinnedMesh | null;
  model.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.castShadow = true;
    m.receiveShadow = true;
    m.frustumCulled = false;
    const name = (m.name + " " + (m.parent?.name ?? "")).toLowerCase();
    const matName = ((m.material as THREE.Material).name || "").toLowerCase();
    if (matName.includes("eye")) {
      m.material = eyes;
      dropInnerDome(m.geometry);
      smoothEyeNormals(m.geometry);
      // under a low sun the faceted lens shadows itself in a hard line across the iris
      m.castShadow = m.receiveShadow = false;
    } else if (m.geometry.attributes.position.count === 9011 || name.includes("harness")) {
      m.material = leather;
      harness = m as THREE.SkinnedMesh;
    } else m.material = scales;
  });

  // Saddle: on the top of the back just behind the wing roots (found by casting down onto the body)
  const headL = root.worldToLocal(wp("bn_head_0129"));
  const back = root.worldToLocal(wp("bn_spine2_021"));
  const saddle = new THREE.Vector3(0, back.y + targetLen * 0.03, back.z + targetLen * 0.01);
  const mouth = new THREE.Vector3(0, headL.y, box.max.z - centre.z + 0.2);

  const rig = {
    lRoot: B("hp_root_02"),
    rRoot: B("hp_root_002"),
    lW2: [B("bn_Lwing2_0"), B("bn_Lwing2_001"), B("bn_Lwing2_002")],
    rW2: [B("bn_Rwing2_0"), B("bn_Rwing2_001"), B("bn_Rwing2_002")],
    lW3: B("bn_Lwing3_0"),
    rW3: B("bn_Rwing3_0"),
    jaw: B("bn_mouth_092"),
    neck: B("bn_neck_04"),
    head: B("bn_head_0129"),
    spine: ["bn_spine2_021", "bn_spine3_002", "bn_spine4", "bn_spine5", "bn_spine6", "bn_spine7", "bn_spine8"].map(B),
    tailFins: [B("bn_LBflap"), B("bn_RBflap")],
    legs: ["bn_LFleg1", "bn_RFleg1", "bn_LBleg1", "bn_RBleg1"].map(B),
    knees: ["bn_LFleg2", "bn_RFleg2", "bn_LBleg2", "bn_RBleg2"].map(B),
    lTip: B("hp_membrana4"),
    rTip: B("hp_membrana1"),
  };

  const X = new THREE.Vector3(1, 0, 0);
  const Y = new THREE.Vector3(0, 1, 0);
  const Z = new THREE.Vector3(0, 0, 1);
  const rootQ = new THREE.Quaternion();

  const animate = (s: AnimState) => {
    root.updateMatrixWorld(true);
    root.getWorldQuaternion(rootQ);

    const fold = s.land ?? 0;
    // Tip lags the shoulder on folding, and leads on opening. Each curve has zero
    // end velocity, even if a takeoff interrupts the settling animation.
    const land = THREE.MathUtils.smootherstep(fold,0,.91);
    const elbow = THREE.MathUtils.smootherstep(fold,.065,.98);
    const tip = THREE.MathUtils.smootherstep(fold,.15,1);
    const air = 1 - land;
    const wave = s.phase + .16*Math.sin(s.phase-.6)*s.flap;
    const beat = Math.sin(wave);
    const lag = Math.sin(wave - .69);
    const amp = THREE.MathUtils.lerp(.055,.53,THREE.MathUtils.smoothstep(s.flap,0,1))*air;
    const glideLift = 0.08 * s.glide * air;
    const bank = s.bank * 0.12 * air;
    const F = LAND_FOLD;

    // shoulder: around the forward axis (positive lifts left wing); on the ground swept back and lowered
    turn(rig.lRoot, rootQ, Z, beat * amp + glideLift + bank + F.lift * land, Y, F.sweep * land);
    turn(rig.rRoot, rootQ, Z, -(beat * amp + glideLift - bank + F.lift * land), Y, -F.sweep * land);
    // fold and twist of the inner wing on the downstroke; folded back along the body when landed
    const curl = lag * amp * 0.55;
    const sweep = F.fold*elbow+.13*amp*Math.cos(wave-.55);
    for (const b of rig.lW2) turn(b, rootQ, Z, curl + F.curl * elbow, Y, sweep);
    for (const b of rig.rW2) turn(b, rootQ, Z, -curl - F.curl * elbow, Y, -sweep);
    const trailing = Math.sin(wave-1.26)*amp*.4 + Math.sin(s.t*3.1)*air*.018;
    turn(rig.lW3, rootQ, Z, trailing + F.tipCurl * tip, Y, F.tipFold * tip);
    turn(rig.rW3, rootQ, Z, -trailing - F.tipCurl * tip, Y, -F.tipFold * tip);

    // On foot, the diagonally opposite paws advance together and the knees lift on the return.
    const tucked = 1 - (s.gear ?? land);
    const gait = (s.gait ?? 0) * land, stride = s.stride ?? 0;
    for (let i = 0; i < 4; i++) {
      const phase = stride + (i === 1 || i === 2 ? Math.PI : 0) + (i >= 2 ? .32 : 0);
      const lift = Math.max(0, Math.cos(phase)) * gait;
      turn(rig.legs[i], rootQ, X, .9 * tucked - .46 * gait * Math.sin(phase) + .12 * lift);
      turn(rig.knees[i], rootQ, X, -.5 * tucked - .4 * lift);
    }

    // tail sways and follows the turn
    rig.spine.forEach((b, i) => {
      const k = (i + 1) / rig.spine.length;
      turn(b, rootQ, Y, (Math.sin(s.t * 1.6 - i * .55) * .05 + gait * .037 * Math.sin(stride - i * .3)) * k - s.bank * .07,
        X, s.climb * .04 + beat * .02 * k * air);
    });
    // A travelling wave reaches the tail after the shoulders. The paired fins
    // cup on the downbeat, trim for pitch and feather differentially in a turn.
    const delayed = wave - 1.42;
    const flex = (.045 + .19*s.flap) * (Math.sin(delayed) + .17*Math.sin(2*delayed-.5));
    const trim = .13*s.climb + .08*s.flap*Math.cos(delayed-.45);
    for (let i=0;i<2;i++) {
      const side = i===0 ? 1 : -1;
      const ripple = .025*Math.sin(5.1*s.t+side*.37) + .012*Math.sin(8.9*s.t);
      turn(rig.tailFins[i],rootQ,Z,air*(side*(.075+flex+ripple)+s.bank*.26)+land*side*.035*Math.sin(s.t*1.7),
        X,air*(trim+side*s.bank*.09));
    }

    // neck and head look into the turn (or about, on the ground), jaw opens for the blast
    turn(rig.neck, rootQ, Y, -s.bank * 0.18 + (s.look ?? 0) * land);
    turn(rig.head, rootQ, X, -s.climb * .12 - s.mouthOpen * .15 + gait * .035 * Math.cos(stride * 2));
    turn(rig.jaw, rootQ, X, s.mouthOpen * 0.55);
  };

  const wingTips = (l: THREE.Vector3, r: THREE.Vector3) => {
    if (rig.lTip) rig.lTip.bone.getWorldPosition(l);
    if (rig.rTip) rig.rTip.bone.getWorldPosition(r);
  };

  const legChain: THREE.Object3D[] = [];
  for (const L of rig.legs) L?.bone.traverse((o) => legChain.push(o));
  const fp = new THREE.Vector3();
  const feet = () => {
    root.updateMatrixWorld(true);
    let min = Infinity;
    for (const b of legChain) min = Math.min(min, root.worldToLocal(b.getWorldPosition(fp)).y);
    return Number.isFinite(min) ? min : -2;
  };

  // The saddle on the neck: its back rim is the highest point of the harness along the middle, the seat a
  // hand's width ahead of it down the slope. A few vertices of the seat and of each stirrup's tread are
  // picked once in the flying pose and followed through the skinning from then on.
  animate({ t: 0, phase: 0, flap: 0, glide: 1, bank: 0, mouthOpen: 0, climb: 0 });
  root.updateMatrixWorld(true);
  const toRoot = new THREE.Matrix4();
  const at = (i: number, out: THREE.Vector3) => {
    const h = harness!;
    out.fromBufferAttribute(h.geometry.attributes.position as THREE.BufferAttribute, i);
    h.applyBoneTransform(i, out);
    return out.applyMatrix4(toRoot);
  };
  let seatIdx: number[] = [];
  const treadIdx: [number[], number[]] = [[], []];
  if (harness) {
    const h: THREE.SkinnedMesh = harness;
    toRoot.copy(root.matrixWorld).invert().multiply(h.matrixWorld);
    const n = h.geometry.attributes.position.count;
    const P = Array.from({ length: n }, (_, i) => at(i, new THREE.Vector3()));
    const all = P.map((_, i) => i);
    const ahead = all.filter((i) => P[i].z > back.z && P[i].z < back.z + 1.4);
    const mid = ahead.filter((i) => Math.abs(P[i].x) < 0.08);
    if (mid.length) {
      const rim = mid.reduce((a, i) => (P[i].y > P[a].y ? i : a), mid[0]);
      const zs = P[rim].z + 0.2;
      const band = mid.filter((i) => Math.abs(P[i].z - zs) < 0.08);
      const top = Math.max(...band.map((i) => P[i].y));
      seatIdx = band.filter((i) => P[i].y > top - 0.03);
      // the treads: the lowest points out at the sides, below and a little ahead of the rim
      for (const [k, s] of [[0, 1], [1, -1]] as const) {
        const side = ahead.filter((i) => P[i].x * s > 0.45 && P[i].z > P[rim].z && P[i].z < P[rim].z + 0.55);
        treadIdx[k] = side.sort((a, b) => P[a].y - P[b].y).slice(0, 8);
      }
    }
  }
  const sv = new THREE.Vector3();
  const mean = (idx: number[], out: THREE.Vector3, fallback: THREE.Vector3) => {
    if (!idx.length) return out.copy(fallback);
    out.set(0, 0, 0);
    for (const i of idx) out.add(at(i, sv));
    return out.divideScalar(idx.length);
  };
  const fallbackL = new THREE.Vector3(0.5, saddle.y - 0.9, saddle.z + 0.5);
  const fallbackR = fallbackL.clone().setX(-0.5);
  const saddleSpots = (seat: THREE.Vector3, stirrups: [THREE.Vector3, THREE.Vector3]) => {
    root.updateMatrixWorld(true);
    if (harness) toRoot.copy(root.matrixWorld).invert().multiply(harness.matrixWorld);
    mean(seatIdx, seat, saddle);
    mean(treadIdx[0], stirrups[0], fallbackL);
    mean(treadIdx[1], stirrups[1], fallbackR);
  };

  return { root, length: targetLen, saddle, mouth, animate, wingTips, feet, saddleSpots };
}

// ---------- the saddle grip under the rider's hands ----------

/**
 * A leather-wrapped grip on the front of the saddle: two posts rising out of the dragon's back and
 * turning in to a bar where the rider's hands hold on. It is built in and added to `frame` (an object
 * under the dragon's root that rides with the saddle); `hands` are the middles of the two fists (left
 * first) in that frame, and `rider` is left out when finding the back under them.
 */
export function addSaddleGrip(dragon: Dragon, frame: THREE.Object3D, hands: [THREE.Vector3, THREE.Vector3], rider: THREE.Object3D) {
  frame.updateWorldMatrix(true, true);
  const dragonMeshes: THREE.Object3D[] = [];
  const riderParts = new Set<THREE.Object3D>();
  rider.traverse((o) => riderParts.add(o));
  dragon.root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && !riderParts.has(o)) dragonMeshes.push(o);
  });
  const ray = new THREE.Raycaster();
  const down = new THREE.Vector3(0, -1, 0).transformDirection(frame.matrixWorld);
  /** the back straight under a point of the frame, a little below the surface */
  const backUnder = (p: THREE.Vector3) => {
    ray.set(frame.localToWorld(p.clone().setY(p.y + 0.6)), down);
    const hit = ray.intersectObjects(dragonMeshes, false)[0];
    const y = hit ? frame.worldToLocal(hit.point.clone()).y : p.y - 0.35;
    return new THREE.Vector3(p.x, y - 0.03, p.z);
  };

  const [L, R] = hands;
  const r = 0.024;
  // the bar runs through both fists and a little beyond each hand, then bends down into a post
  const across = R.clone().sub(L).setY(0).normalize();
  const bar = (p: THREE.Vector3, out: number) => p.clone().addScaledVector(across, out);
  const outerL = bar(L, -0.07);
  const outerR = bar(R, 0.07);
  const pts = [
    backUnder(outerL.clone().addScaledVector(across, 0.03)),
    outerL.clone().setY(outerL.y - 0.07).addScaledVector(across, -0.005),
    outerL,
    bar(L, 0),
    bar(L.clone().lerp(R, 0.5), 0),
    bar(R, 0),
    outerR,
    outerR.clone().setY(outerR.y - 0.07).addScaledVector(across, 0.005),
    backUnder(outerR.clone().addScaledVector(across, -0.03)),
  ];
  const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal");
  const leather = new THREE.MeshStandardMaterial({ color: 0x3e2716, roughness: 0.66, metalness: 0.05 });
  const grip = new THREE.Mesh(new THREE.TubeGeometry(curve, 64, r, 10, false), leather);
  const metal = new THREE.MeshStandardMaterial({ color: 0x8c8577, roughness: 0.38, metalness: 0.85 });
  const capGeo = new THREE.SphereGeometry(r * 1.25, 12, 8);
  for (const p of [pts[0], pts[pts.length - 1]]) {
    const cap = new THREE.Mesh(capGeo, metal);
    cap.position.copy(p);
    grip.add(cap);
  }
  grip.traverse((o) => {
    o.castShadow = true;
    o.receiveShadow = true;
  });
  frame.add(grip);
  return grip;
}

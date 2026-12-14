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
};

export type AnimState = {
  t: number;
  phase: number; // integrated wingbeat phase in radians
  flap: number; // 0..1 how hard the wings beat
  glide: number; // 0..1 wings held out
  bank: number; // -1..1
  mouthOpen: number; // 0..1
  climb: number; // -1..1
};

const loader = new GLTFLoader();

// a phone on a weak connection can drop a request; ask again a couple of times before giving up
async function retry<T>(job: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await job();
    } catch (err) {
      if (i >= tries) throw err;
      await new Promise((r) => setTimeout(r, 800 * i));
    }
  }
}

function load(url: string, onProgress: (p: number) => void) {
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

const tmpQ = new THREE.Quaternion();
const tmpQ2 = new THREE.Quaternion();
const axisQ = new THREE.Quaternion();
const worldAxis = new THREE.Vector3();

// Rotate a bone around an axis given in the dragon root's space, keeping its rest pose as base.
function turn(rig: BoneRig | undefined, rootQ: THREE.Quaternion, axis: THREE.Vector3, angle: number) {
  if (!rig) return;
  const parent = rig.bone.parent!;
  parent.getWorldQuaternion(tmpQ);
  worldAxis.copy(axis).applyQuaternion(rootQ);
  axisQ.setFromAxisAngle(worldAxis, angle);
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
  const scales = new THREE.MeshPhysicalMaterial({
    side: THREE.DoubleSide,
    color: 0x17181d,
    roughness: 0.48,
    metalness: 0.0,
    clearcoat: 0.35,
    clearcoatRoughness: 0.55,
    sheen: 0.6,
    sheenColor: new THREE.Color(0x2a3550),
    sheenRoughness: 0.5,
  });
  const leather = new THREE.MeshStandardMaterial({ color: 0x5b3a22, roughness: 0.78, metalness: 0.05, side: THREE.DoubleSide });
  const eyes = eyeMaterial();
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
    } else if (m.geometry.attributes.position.count === 9011 || name.includes("harness")) m.material = leather;
    else m.material = scales;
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

    const beat = Math.sin(s.phase);
    const lag = Math.sin(s.phase - 0.9);
    const amp = THREE.MathUtils.lerp(0.14, 0.52, s.flap);
    const glideLift = 0.08 * s.glide;
    const bank = s.bank * 0.12;

    // shoulder: around the forward axis (positive lifts left wing)
    turn(rig.lRoot, rootQ, Z, beat * amp + glideLift + bank);
    turn(rig.rRoot, rootQ, Z, -(beat * amp + glideLift - bank));
    // fold and twist of the inner wing on the downstroke
    const curl = lag * amp * 0.55;
    for (const b of rig.lW2) turn(b, rootQ, Z, curl);
    for (const b of rig.rW2) turn(b, rootQ, Z, -curl);
    turn(rig.lW3, rootQ, Z, lag * amp * 0.35);
    turn(rig.rW3, rootQ, Z, -lag * amp * 0.35);

    // legs tucked back for flight
    for (const b of rig.legs) turn(b, rootQ, X, 0.9);
    for (const b of rig.knees) turn(b, rootQ, X, -0.5);

    // tail sways and follows the turn
    rig.spine.forEach((b, i) => {
      const k = (i + 1) / rig.spine.length;
      turn(b, rootQ, Y, Math.sin(s.t * 1.6 - i * 0.55) * 0.05 * k - s.bank * 0.07);
      turn(b, rootQ, X, s.climb * 0.04 + beat * 0.02 * k);
    });
    for (const b of rig.tailFins) turn(b, rootQ, Z, Math.sin(s.t * 2) * 0.1);

    // neck and head look into the turn, jaw opens for the blast
    turn(rig.neck, rootQ, Y, -s.bank * 0.18);
    turn(rig.head, rootQ, X, -s.climb * 0.12 - s.mouthOpen * 0.15);
    turn(rig.jaw, rootQ, X, s.mouthOpen * 0.55);
  };

  const wingTips = (l: THREE.Vector3, r: THREE.Vector3) => {
    if (rig.lTip) rig.lTip.bone.getWorldPosition(l);
    if (rig.rTip) rig.rTip.bone.getWorldPosition(r);
  };

  return { root, length: targetLen, saddle, mouth, animate, wingTips };
}

// ---------- Rider: T-pose mesh bent into a riding pose ----------

function smooth(e0: number, e1: number, x: number) {
  const t = THREE.MathUtils.clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function bend(
  geo: THREE.BufferGeometry,
  weight: (v: THREE.Vector3) => number,
  pivot: THREE.Vector3,
  q: THREE.Quaternion,
) {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const nrm = geo.attributes.normal as THREE.BufferAttribute | undefined;
  const v = new THREE.Vector3();
  const r = new THREE.Vector3();
  const n = new THREE.Vector3();
  const id = new THREE.Quaternion();
  const qq = new THREE.Quaternion();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const w = weight(v);
    if (w <= 0) continue;
    qq.copy(id).slerp(q, w);
    r.copy(v).sub(pivot).applyQuaternion(qq).add(pivot);
    pos.setXYZ(i, r.x, r.y, r.z);
    if (nrm) {
      n.fromBufferAttribute(nrm, i).applyQuaternion(qq);
      nrm.setXYZ(i, n.x, n.y, n.z);
    }
  }
  pos.needsUpdate = true;
  if (nrm) nrm.needsUpdate = true;
}

const qAxis = (x: number, y: number, z: number, deg: number) =>
  new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(x, y, z), THREE.MathUtils.degToRad(deg));

export async function loadRider(onProgress: (p: number) => void) {
  const model = await load(asset("/models/hiccup/scene.gltf"), onProgress);
  let mesh: THREE.Mesh | undefined;
  model.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) mesh = o as THREE.Mesh;
  });
  if (!mesh) throw new Error("rider mesh missing");
  const geo = mesh.geometry;

  // Raw space: z up, -y is the front, +x is the rider's left side.
  // The arms stay in the T-pose here; `arms.reach` bends them every frame so the hands hold the grip.
  for (const s of [1, -1]) {
    const isSide = (v: THREE.Vector3) => Math.sign(v.x) === s;
    // knees bend so the lower leg hangs back
    bend(geo, (v) => (isSide(v) ? smooth(0.56, 0.44, v.z) : 0), new THREE.Vector3(0.075 * s, 0, 0.5), qAxis(1, 0, 0, 85));
    // hips: thighs forward and apart to straddle
    bend(
      geo,
      (v) => (isSide(v) ? smooth(0.97, 0.82, v.z) : 0),
      new THREE.Vector3(0.08 * s, 0.0, 0.92),
      qAxis(0, 0, 1, 24 * s).multiply(qAxis(1, 0, 0, -78)),
    );
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();

  mesh.castShadow = true;
  mesh.receiveShadow = true;
  // The file uses a spec-gloss material three.js no longer reads, so apply its texture directly.
  const tex = await retry(() => new THREE.TextureLoader().loadAsync(asset("/models/hiccup/textures/HiccupTeen_diffuse.png")));
  tex.flipY = false;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  mesh.material = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.82, metalness: 0, side: THREE.DoubleSide });

  // Origin at the hips so the rider can lean on the saddle
  const root = new THREE.Group();
  model.position.y = -0.92;
  root.add(model);
  model.updateMatrixWorld(true);
  return { root, mesh, arms: riderArms(mesh) };
}

/** Raw-space points of the T-pose arm: shoulder, elbow and the middle of the palm. */
const ARM = { shoulder: [0.18, 0.02, 1.43], elbow: [0.52, 0.015, 1.42], palm: [0.78, 0.01, 1.395] };
/** Where the hands hold the saddle grip, in the rider's raw space at its resting lean (left hand; the right mirrors). */
export const GRIP_RAW = new THREE.Vector3(0.11, -0.27, 1.075);

// The T-pose hands are flat, palms down, fingers from x = 0.8 out to 0.88 (the thumb hangs below the palm
// nearer the wrist). Fold them at the knuckles and the middle joints so they close round the grip.
function curlFingers(base: Float32Array, baseN: Float32Array) {
  const count = base.length / 3;
  const x0 = new Float32Array(count);
  for (let i = 0; i < count; i++) x0[i] = base[i * 3];
  const v = new THREE.Vector3(), n = new THREE.Vector3(), piv = new THREE.Vector3();
  const q = new THREE.Quaternion(), qw = new THREE.Quaternion(), qI = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0);
  const joints = [
    { at: 0.84, from: 0.834, to: 0.852, deg: 62 },
    { at: 0.8, from: 0.796, to: 0.814, deg: 58 },
  ];
  for (const s of [1, -1]) {
    for (const J of joints) {
      piv.set(J.at * s, 0, 1.405);
      q.setFromAxisAngle(Y, THREE.MathUtils.degToRad(J.deg) * s);
      for (let i = 0; i < count; i++) {
        const k = i * 3;
        if (base[k + 2] < 1.3 || x0[i] * s < J.from) continue;
        qw.slerpQuaternions(qI, q, smooth(J.from, J.to, x0[i] * s));
        v.set(base[k], base[k + 1], base[k + 2]).sub(piv).applyQuaternion(qw).add(piv);
        n.set(baseN[k], baseN[k + 1], baseN[k + 2]).applyQuaternion(qw);
        base.set([v.x, v.y, v.z], k);
        baseN.set([n.x, n.y, n.z], k);
      }
    }
  }
}

// Two-bone reach for each arm, redone every frame on the CPU (a few hundred vertices): the elbow folds
// forward about its hinge, then the whole arm swings from the shoulder so the palm lands on the target,
// elbows pointing out and back. Each vertex turns by its own share of each rotation, so the shoulder and
// elbow bend smoothly instead of tearing.
function riderArms(mesh: THREE.Mesh) {
  const geo = mesh.geometry;
  if (!geo.attributes.normal) geo.computeVertexNormals();
  const src = geo.attributes.position, srcN = geo.attributes.normal;
  const count = src.count;
  const base = new Float32Array(count * 3);
  const baseN = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    base.set([src.getX(i), src.getY(i), src.getZ(i)], i * 3);
    baseN.set([srcN.getX(i), srcN.getY(i), srcN.getZ(i)], i * 3);
  }
  curlFingers(base, baseN);
  const pos = new THREE.BufferAttribute(base.slice(), 3).setUsage(THREE.DynamicDrawUsage);
  const nrm = new THREE.BufferAttribute(baseN.slice(), 3).setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute("position", pos);
  geo.setAttribute("normal", nrm);
  const P = pos.array as Float32Array, N = nrm.array as Float32Array;

  const sides = [1, -1].map((s) => {
    const idx: number[] = [], wa: number[] = [], we: number[] = [];
    for (let i = 0; i < count; i++) {
      const x = base[i * 3] * s, z = base[i * 3 + 2];
      const a = x > 0 ? smooth(0.15, 0.24, x) * smooth(1.22, 1.3, z) : 0;
      if (a <= 0) continue;
      idx.push(i);
      wa.push(a);
      we.push(smooth(0.44, 0.56, x));
    }
    const S = new THREE.Vector3(ARM.shoulder[0] * s, ARM.shoulder[1], ARM.shoulder[2]);
    const E = new THREE.Vector3(ARM.elbow[0] * s, ARM.elbow[1], ARM.elbow[2]);
    const H = new THREE.Vector3(ARM.palm[0] * s, ARM.palm[1], ARM.palm[2]);
    const u0 = E.clone().sub(S), f0 = H.clone().sub(E);
    // folding the elbow swings the forearm toward the front (-y)
    const hinge = f0.clone().cross(new THREE.Vector3(0, -1, 0)).normalize();
    const e1 = u0.clone().normalize();
    const e3 = hinge.clone().addScaledVector(e1, -hinge.dot(e1)).normalize();
    const e2 = new THREE.Vector3().crossVectors(e3, e1);
    return {
      s, S, E, hinge,
      idx: Uint32Array.from(idx), wa: Float32Array.from(wa), we: Float32Array.from(we),
      L1: u0.length(), L2: f0.length(), rest: u0.clone().negate().angleTo(f0),
      restFrameT: new THREE.Matrix4().makeBasis(e1, e2, e3).transpose(),
    };
  });

  const toRaw = new THREE.Matrix4();
  const t = new THREE.Vector3(), d = new THREE.Vector3(), pole = new THREE.Vector3();
  const f1 = new THREE.Vector3(), f2 = new THREE.Vector3(), f3 = new THREE.Vector3();
  const v = new THREE.Vector3(), n = new THREE.Vector3();
  const qE = new THREE.Quaternion(), qS = new THREE.Quaternion(), qw = new THREE.Quaternion(), qI = new THREE.Quaternion();
  const m = new THREE.Matrix4();

  return {
    /** Put the palms on two points given in `space` (left hand first). Call after the rider's transform is set. */
    reach(targets: [THREE.Vector3, THREE.Vector3], space: THREE.Object3D) {
      mesh.updateWorldMatrix(true, false);
      toRaw.copy(space.matrixWorld).invert().multiply(mesh.matrixWorld).invert();
      for (let k = 0; k < 2; k++) {
        const A = sides[k];
        t.copy(targets[k]).applyMatrix4(toRaw);
        d.copy(t).sub(A.S);
        const dist = THREE.MathUtils.clamp(d.length(), Math.abs(A.L1 - A.L2) + 0.01, (A.L1 + A.L2) * 0.998);
        d.normalize();
        const { L1, L2 } = A;
        const inner = Math.acos(THREE.MathUtils.clamp((L1 * L1 + L2 * L2 - dist * dist) / (2 * L1 * L2), -1, 1));
        qE.setFromAxisAngle(A.hinge, A.rest - inner);
        // elbow out to the side, a little back and down
        pole.set(0.8 * A.s, 0.45, -0.35);
        pole.addScaledVector(d, -pole.dot(d)).normalize();
        const cosA = THREE.MathUtils.clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1);
        f1.copy(d).multiplyScalar(cosA).addScaledVector(pole, Math.sqrt(1 - cosA * cosA));
        f3.crossVectors(pole, d).normalize();
        f2.crossVectors(f3, f1);
        qS.setFromRotationMatrix(m.makeBasis(f1, f2, f3).multiply(A.restFrameT));

        const { idx, wa, we, S, E } = A;
        for (let j = 0; j < idx.length; j++) {
          const i = idx[j] * 3;
          v.set(base[i], base[i + 1], base[i + 2]);
          n.set(baseN[i], baseN[i + 1], baseN[i + 2]);
          if (we[j] > 0) {
            qw.slerpQuaternions(qI, qE, we[j]);
            v.sub(E).applyQuaternion(qw).add(E);
            n.applyQuaternion(qw);
          }
          qw.slerpQuaternions(qI, qS, wa[j]);
          v.sub(S).applyQuaternion(qw).add(S);
          n.applyQuaternion(qw);
          P[i] = v.x; P[i + 1] = v.y; P[i + 2] = v.z;
          N[i] = n.x; N[i + 1] = n.y; N[i + 2] = n.z;
        }
      }
      pos.needsUpdate = true;
      nrm.needsUpdate = true;
    },
  };
}

/**
 * A leather-wrapped grip on the front of the saddle: two posts rising out of the back between the
 * rider's knees, turning out into short handles where the hands hold on. Built from the rider at its
 * resting lean, in the dragon's own space. Returns the two hand points (left first) in that space.
 */
export function addSaddleGrip(dragon: Dragon, riderRoot: THREE.Object3D, riderMesh: THREE.Object3D) {
  dragon.root.updateWorldMatrix(true, true);
  const rawToDragon = dragon.root.matrixWorld.clone().invert().multiply(riderMesh.matrixWorld);
  const raw = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z).applyMatrix4(rawToDragon);

  // the back under the posts: cast down onto the dragon (not the rider) from above the grip
  const dragonMeshes: THREE.Object3D[] = [];
  dragon.root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) dragonMeshes.push(o);
  });
  riderRoot.traverse((o) => {
    const i = dragonMeshes.indexOf(o);
    if (i >= 0) dragonMeshes.splice(i, 1);
  });
  const ray = new THREE.Raycaster();
  let footY = raw(0, -0.25, 0.8).y;
  const top = raw(0, -0.25, 1.05);
  ray.set(dragon.root.localToWorld(top.clone().setY(top.y + 1)), new THREE.Vector3(0, -1, 0).transformDirection(dragon.root.matrixWorld));
  const hit = ray.intersectObjects(dragonMeshes, false)[0];
  if (hit) footY = dragon.root.worldToLocal(hit.point.clone()).y;

  const pts: THREE.Vector3[] = [];
  for (const s of [1, -1]) {
    const side = [
      raw(0.17 * s, -0.275, 1.07),
      raw(0.09 * s, -0.275, 1.077),
      raw(0.052 * s, -0.27, 1.035),
      raw(0.045 * s, -0.255, 0.95),
    ];
    const foot = raw(0.04 * s, -0.24, 0.85);
    foot.y = Math.min(foot.y, footY - 0.04);
    side.push(foot);
    if (s === 1) pts.push(...side);
    else pts.push(...side.reverse());
  }
  const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal");
  const scale = riderRoot.scale.x;
  const leather = new THREE.MeshStandardMaterial({ color: 0x3e2716, roughness: 0.66, metalness: 0.05 });
  const grip = new THREE.Mesh(new THREE.TubeGeometry(curve, 64, 0.021 * scale, 10, false), leather);
  const metal = new THREE.MeshStandardMaterial({ color: 0x8c8577, roughness: 0.38, metalness: 0.85 });
  const capGeo = new THREE.SphereGeometry(0.026 * scale, 12, 8);
  for (const p of [pts[0], pts[pts.length - 1]]) {
    const cap = new THREE.Mesh(capGeo, metal);
    cap.position.copy(p);
    grip.add(cap);
  }
  grip.traverse((o) => {
    o.castShadow = true;
    o.receiveShadow = true;
  });
  dragon.root.add(grip);

  // the palm sits on top of the bar
  const lift = new THREE.Vector3(0, 0.028 * scale, 0);
  return [raw(GRIP_RAW.x, GRIP_RAW.y, GRIP_RAW.z).add(lift), raw(-GRIP_RAW.x, GRIP_RAW.y, GRIP_RAW.z).add(lift)] as [THREE.Vector3, THREE.Vector3];
}

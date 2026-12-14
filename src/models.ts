import * as THREE from "three";
import { asset } from "./asset";
import { dragonMaterials, sculpt } from './dragonDetail';
import { refineSkin } from './figureDetail';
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
  wet?: number;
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
function eyeMaterial(expression: THREE.IUniform<THREE.Vector4>) {
  const mat = new THREE.MeshPhysicalMaterial({ name:'iris', roughness: 0.23, metalness: 0, clearcoat: 0.72, clearcoatRoughness: 0.075, envMapIntensity: 0.72 });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uEye=expression;
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vEyeP;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvEyeP = position;");
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vEyeP; uniform vec4 uEye;")
      .replace(
        "#include <color_fragment>",
        /* glsl */ `#include <color_fragment>
        float eyeSide = vEyeP.x < 0.0 ? -1.0 : 1.0;
        vec3 eyeRel = vEyeP - vec3(${EYE.centreX} * eyeSide, ${EYE.centreY}, ${EYE.centreZ});
        vec3 eyeAxis = normalize(vec3(${EYE.axisX} * eyeSide, 0.0, ${EYE.axisZ}));
        vec3 eyeAcross = normalize(cross(eyeAxis, vec3(0.0, 1.0, 0.0)));
        float eu = dot(eyeRel, eyeAcross) / ${EYE.halfW};
        float ev = eyeRel.y / ${EYE.halfH};
        vec2 lens=vec2(eu,ev);
        float lid=smoothstep(.40-.51*uEye.x,.50-.51*uEye.x,abs(ev+.078)+eu*eu*.13);
        eu -= uEye.y;
        ev -= uEye.z;
        float er = length(vec2(eu, ev));
        float ea = atan(ev, eu);
        vec3 eyeIris = mix(vec3(0.7, 0.85, 0.17), vec3(0.26, 0.6, 0.027), smoothstep(0.1, 0.6, er));
        eyeIris = mix(eyeIris, vec3(0.033, 0.15, 0.007), smoothstep(0.55, 0.86, er));
        float fib = 0.5 + 0.5 * sin(ea * 37.0 + 2.5 * sin(ea * 6.0 + er * 9.0));
        eyeIris *= 0.84 + 0.3 * fib * (1.0 - smoothstep(0.65, 0.88, er));
        float eyeRim = max(lid,smoothstep(.73, .93, length(lens)));
        eyeIris *= 1.0 - smoothstep(0.84, 0.97, er) * 0.94;
        float slitH = 0.78;
        float slitW = uEye.w * pow(max(1.0 - pow(abs(ev) / slitH,2.), 0.0), 0.62);
        float eyeAA = fwidth(eu) * 1.2 + 0.004;
        float eyePupil = (1.0 - smoothstep(slitW - eyeAA, slitW + eyeAA, abs(eu))) * step(abs(ev), slitH);
        eyeIris *= 1.0 - (1.0 - smoothstep(slitW, slitW + 0.24, abs(eu))) * step(abs(ev), slitH + 0.1) * 0.5;
        eyeIris = mix(eyeIris, vec3(.001,.002,.004), eyePupil);
        float shine=1.-smoothstep(.064,.126+eyeAA*.42,length((lens-vec2(-.155,.069))*vec2(.84,1.22)));
        shine+=.42*(1.-smoothstep(.021,.058+eyeAA*.22,length(lens-vec2(.034,-.046))));
        diffuseColor.rgb = mix(eyeIris,vec3(.011,.016,.028),eyeRim);`,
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
      .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
        totalEmissiveRadiance = (eyeIris * .61 * (1. - eyePupil)+shine*vec3(1.7,1.96,2.05))*(1.-eyeRim);`);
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
export const LAND_FOLD = { lift:.15, sweep:.42, curl:.05, fold:.90, tipCurl:1.29, tipFold:-.51 };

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

  const wet={value:0}, expression={value:new THREE.Vector4(0,0,0,.27)};
  const {scales,leather}=dragonMaterials(wet);
  const eyes = eyeMaterial(expression);
  let skin:THREE.SkinnedMesh|undefined;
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
      m.geometry=refineSkin(m.geometry,.9);
      // under a low sun the faceted lens shadows itself in a hard line across the iris
      m.castShadow = m.receiveShadow = false;
    } else if (m.geometry.attributes.position.count === 9011 || name.includes("harness")) {
      m.material = leather;
      harness = m as THREE.SkinnedMesh;
    } else {
      m.material=scales;
      skin=m as THREE.SkinnedMesh;
      sculpt(skin);
    }
  });

  // Saddle: on the top of the back just behind the wing roots (found by casting down onto the body)
  const headL = root.worldToLocal(wp("bn_head_0129"));
  const back = root.worldToLocal(wp("bn_spine2_021"));
  const saddle = new THREE.Vector3(0, back.y + targetLen * 0.03, back.z + targetLen * 0.01);
  const mouth = new THREE.Vector3(0, headL.y, box.max.z - centre.z + 0.2);

  // The lens, lids, forehead, teeth and jaw were sibling rigs. Pivoting just
  // the skull slid the eyes out of their sockets during a climb or a blast.
  const neck=B('bn_neck_04')!.bone;
  const skull=new THREE.Bone();
  skull.position.copy(B('bn_head_0129')!.bone.position);
  for (const child of [...neck.children]) {
    child.position.sub(skull.position);
    skull.add(child);
  }
  neck.add(skull);
  const wings=['L','R'].map((side,i)=>{
    const w=(part:string)=>B(`bn_${side}wing${part}`);
    return {sign:i===0?1:-1,root:B(i===0?'hp_root_02':'hp_root_002'),
      elbows:['2_0','2_001','2_002'].map(w), wrists:['3_0','4_0','5_0'].map(w),
      tips:['3_1_','3_2_','3_4_'].map(w), fingers:['4_1_','5_1_'].map(w),
      web:w('6_'), flank:B(`bn_${side}flap`),
      ear:B(`bn_barbatana${i?1:3}_0`),earTip:B(`bn_barbatana${i?1:3}_1_`),
      sideFin:B(`bn_barbatana${i?5:4}_0`),
    };
  });
  const rig = {
    jaws: [B('bn_mouth_092'),B('bn_mouth_001')],
    neck: B("bn_neck_04"),
    head: {bone:skull,rest:skull.quaternion.clone()},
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
    const wave = s.phase + .18*Math.sin(s.phase-.6)*s.flap;
    const beat = Math.sin(wave);
    const amp = THREE.MathUtils.lerp(.09,.535,THREE.MathUtils.smoothstep(s.flap,0,1))*air;
    const glideLift = .055 * s.glide * air;
    const bank = s.bank * 0.12 * air;
    const F = LAND_FOLD;
    if(skin?.morphTargetInfluences) skin.morphTargetInfluences[0]=tip;
    wet.value=s.wet??0;
    // The impulse travels from shoulder through elbow and wrist to three
    // separate tip joints. The rear fingers cup the air on the downstroke.
    const lift=beat*amp+glideLift+F.lift*land;
    const curl=Math.sin(wave-.65)*amp*.58+F.curl*elbow;
    const sweep=F.fold*elbow+.18*amp*Math.cos(wave-.64);
    for (const w of wings) {
      const a=w.sign;
      const eddy=air*(.016*Math.sin(s.t*3.18+a*.82)+.009*Math.sin(s.t*6.8-a));
      turn(w.root,rootQ,Z,a*lift+bank,Y,a*F.sweep*land);
      for (const joint of w.elbows) turn(joint,rootQ,Z,a*curl,Y,a*sweep);
      for(let j=0;j<w.wrists.length;j++) {
        const lag=wave-1.03-j*.12;
        const flex=amp*.29*Math.sin(lag)+eddy*.65;
        const pitch=-Math.cos(lag-.18)*(.038*air+amp*.18)+s.climb*.042*air;
        turn(w.wrists[j],rootQ,Z,a*(flex+F.tipCurl*tip),X,pitch+F.tipFold*tip);
      }
      for(let j=0;j<w.tips.length;j++) {
        const lag=wave-1.36-j*.29;
        const flex=amp*(.19+j*.027)*Math.sin(lag)+eddy*(.62+j*.26);
        turn(w.tips[j],rootQ,Z,a*flex,Y,a*amp*.096*Math.cos(lag));
      }
      for(let j=0;j<w.fingers.length;j++) {
        const lag=wave-1.58-j*.13;
        turn(w.fingers[j],rootQ,X,-.23*amp*Math.cos(lag)+eddy,Z,a*.075*amp*Math.sin(lag));
      }
      turn(w.web,rootQ,X,-.081*air*Math.cos(wave-.75),Z,a*(.58*tip+.16*amp*beat));
      turn(w.flank,rootQ,Z,a*(.25*amp*Math.sin(wave-1.18)-.69*land)+bank,X,air*(.05*s.climb+eddy));
      const attentive=(s.look??0)*a;
      const flick=.13*Math.pow(Math.max(0,Math.cos(s.t*1.45+a*.16)),16)*Math.sin(s.t*11.7);
      turn(w.ear,rootQ,X,.05+.11*land+.08*attentive+flick-.16*s.mouthOpen,Y,a*(.085*land+.064*s.bank*a));
      turn(w.earTip,rootQ,X,.056*Math.sin(s.t*2.15+a*.31)+flick*.74);
      turn(w.sideFin,rootQ,Y,a*(.052+.087*s.mouthOpen+.029*Math.sin(s.t*1.93)));
    }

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
    turn(rig.head, rootQ, X, -s.climb * .12 - s.mouthOpen * .15 + gait * .035 * Math.cos(stride * 2)+.019*Math.sin(s.t*1.78),Z, -.13*s.bank+.038*land*Math.sin(s.t*1.16));
    for(const jaw of rig.jaws) turn(jaw,rootQ,X,-.112+.65*s.mouthOpen+.014*Math.sin(s.t*1.78));
    const tick=(s.t+.09*Math.sin(s.t*1.7))%10.64;
    const blink=1-THREE.MathUtils.smoothstep(Math.min(Math.abs(tick-3.21),Math.abs(tick-7.83)),.018,.134);
    expression.value.set(blink,.16*s.bank-.089*(s.look??0),s.climb*.07,.27+.098*land-.116*s.mouthOpen);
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

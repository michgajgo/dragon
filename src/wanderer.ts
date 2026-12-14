import * as THREE from "three";

// The title-screen figure, this game's own character: a hooded traveller in a long weathered cloak, a
// rust scarf and a walking staff, standing at the cliff edge and holding the menu out to the left.
// Built from simple solids; the cloak and the scarf move in the sea wind. Faces +Z, feet at y = 0.

const WIND = new THREE.Vector3(-0.55, 0, -0.83).normalize(); // blowing in from the sea, past the figure

function limb(a: THREE.Vector3, b: THREE.Vector3, r1: number, r2: number, mat: THREE.Material) {
  const len = a.distanceTo(b);
  const geo = new THREE.CylinderGeometry(r2, r1, len, 14, 1);
  geo.translate(0, len / 2, 0);
  const m = new THREE.Mesh(geo, mat);
  m.position.copy(a);
  m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
  m.castShadow = true;
  return m;
}

function ball(p: THREE.Vector3, r: number, mat: THREE.Material, sx = 1, sy = 1, sz = 1) {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r, 18, 14), mat);
  m.position.copy(p);
  m.scale.set(sx, sy, sz);
  m.castShadow = true;
  return m;
}

export function createWanderer() {
  const root = new THREE.Group();
  const cloakMat = new THREE.MeshStandardMaterial({ color: 0x2e342d, roughness: 0.95, side: THREE.DoubleSide });
  // woven wool: a fine cross-hatch and slow blotches of wear, so the cloth does not read as plastic
  cloakMat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vCP;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvCP = position;");
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vCP;")
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        float weave = sin(vCP.y * 900.0) * sin((vCP.x + vCP.z) * 900.0);
        float wear = sin(vCP.x * 23.0 + vCP.y * 7.0) * sin(vCP.z * 19.0 - vCP.y * 13.0);
        diffuseColor.rgb *= 0.93 + weave * 0.05 + wear * 0.07;`,
      );
  };
  const cloakIn = new THREE.MeshStandardMaterial({ color: 0x2b2e28, roughness: 1 });
  const scarfMat = new THREE.MeshStandardMaterial({ color: 0xb4532a, roughness: 0.88, side: THREE.DoubleSide });
  const leather = new THREE.MeshStandardMaterial({ color: 0x4a3122, roughness: 0.72 });
  const darkCloth = new THREE.MeshStandardMaterial({ color: 0x23211f, roughness: 0.95 });
  const wood = new THREE.MeshStandardMaterial({ color: 0x5b4330, roughness: 0.8 });
  const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

  // ---------- legs and boots under the hem ----------
  for (const [sx, fz] of [[1, 0.06], [-1, -0.04]] as const) {
    root.add(limb(V(0.1 * sx, 0.12, fz), V(0.095 * sx, 0.5, 0), 0.058, 0.066, darkCloth));
    const boot = ball(V(0.105 * sx, 0.07, fz + 0.04), 0.075, leather, 0.85, 0.75, 1.45);
    root.add(boot, limb(V(0.1 * sx, 0.04, fz), V(0.1 * sx, 0.22, fz), 0.064, 0.062, leather));
  }

  // ---------- the cloak: a lathe from the neck to the calves, flattened front to back ----------
  const prof = [
    [0.12, 1.5], [0.2, 1.475], [0.252, 1.42], [0.272, 1.34], [0.268, 1.18], [0.288, 0.98],
    [0.322, 0.75], [0.356, 0.54], [0.38, 0.37],
  ].map(([r, y]) => new THREE.Vector2(r, y));
  const cloakGeo = new THREE.LatheGeometry(prof, 72);
  cloakGeo.scale(1, 1, 0.74);
  {
    const cpos = cloakGeo.attributes.position;
    for (let i = 0; i < cpos.count; i++) {
      const x = cpos.getX(i), y = cpos.getY(i), z = cpos.getZ(i);
      const ang = Math.atan2(x, z);
      const depth = Math.max(0, Math.min(1, (1.3 - y) / 0.9));
      const fold = (Math.sin(ang * 9 + Math.sin(ang * 3) * 0.8) * 0.6 + Math.sin(ang * 17 + 1.3) * 0.25) * 0.022 * depth;
      const k = 1 + fold / Math.max(0.1, Math.hypot(x, z));
      cpos.setXYZ(i, x * k, y, z * k);
    }
    cloakGeo.computeVertexNormals();
  }
  const cloakRest = (cloakGeo.attributes.position.array as Float32Array).slice();
  const cloak = new THREE.Mesh(cloakGeo, cloakMat);
  cloak.castShadow = true;
  root.add(cloak);
  // a darker lining shows at the hem
  const lining = new THREE.Mesh(new THREE.CylinderGeometry(0.33, 0.37, 0.06, 40, 1, true).scale(1, 1, 0.72), cloakIn);
  lining.position.y = 0.4;
  root.add(lining);

  // ---------- hood and cowl ----------
  const hoodGeo = new THREE.SphereGeometry(0.125, 32, 22);
  const hp = hoodGeo.attributes.position;
  for (let i = 0; i < hp.count; i++) {
    const x = hp.getX(i), y = hp.getY(i), z = hp.getZ(i);
    // the hood hangs in a soft point at the back
    const back = Math.max(0, -z / 0.125);
    const lower = Math.max(0, -y / 0.125);
    const upper = Math.max(0, y / 0.125);
    const seam = Math.exp(-((x / 0.012) ** 2)) * back * 0.006;
    // narrow over the crown, flaring into the shoulders; cloth folds run down the back
    const fold = Math.sin(Math.atan2(x, -z) * 7) * 0.006 * back * (0.3 + lower);
    hp.setXYZ(
      i,
      x * (1 - upper * upper * 0.2 + lower * 0.22),
      y - back * lower * 0.07 + upper * back * 0.035 - lower * lower * 0.015,
      z - back * back * 0.06 * (1 - lower * 0.4) - upper * back * back * 0.05 - seam - fold,
    );
  }
  hoodGeo.computeVertexNormals();
  const hood = new THREE.Mesh(hoodGeo, cloakMat);
  hood.position.set(0, 1.62, -0.02);
  hood.scale.set(0.95, 1.08, 1.15);
  hood.castShadow = true;
  root.add(hood);
  const cowl = new THREE.Mesh(new THREE.TorusGeometry(0.118, 0.042, 12, 30), cloakMat);
  cowl.rotation.x = Math.PI / 2;
  cowl.scale.set(1.08, 0.85, 1);
  cowl.position.set(0, 1.49, -0.015);
  cowl.castShadow = true;
  root.add(cowl);

  // ---------- scarf: a wrap at the neck and a long tail streaming in the wind ----------
  const wrap = new THREE.Mesh(new THREE.TorusGeometry(0.128, 0.034, 10, 28), scarfMat);
  wrap.rotation.x = Math.PI / 2;
  wrap.position.set(0, 1.465, 0);
  wrap.scale.set(1.08, 0.82, 1);
  root.add(wrap);
  const TAIL = 22;
  const tailGeo = new THREE.PlaneGeometry(0.12, 0.9, 1, TAIL);
  const tail = new THREE.Mesh(tailGeo, scarfMat);
  tail.castShadow = true;
  root.add(tail);
  const tailAnchor = V(0.07, 1.45, -0.13);

  // ---------- left arm: reaching out to hold the menu ----------
  const shL = V(0.235, 1.39, 0);
  const elL = shL.clone().add(V(0.52, -0.5, 0.69).normalize().multiplyScalar(0.29));
  const wrL = elL.clone().add(V(0.22, -0.12, 1).normalize().multiplyScalar(0.27));
  root.add(ball(shL, 0.075, cloakMat, 1, 0.9, 1));
  root.add(limb(shL, elL, 0.068, 0.056, cloakMat));
  root.add(ball(elL, 0.057, cloakMat));
  root.add(limb(elL, wrL, 0.056, 0.064, cloakMat));
  const handL = ball(wrL.clone().add(V(0.01, -0.005, 0.05)), 0.045, leather, 0.8, 0.7, 1.2);
  root.add(handL);
  const hand = new THREE.Object3D();
  hand.position.copy(handL.position);
  root.add(hand);

  // ---------- right arm and the staff ----------
  const shR = V(-0.235, 1.39, 0);
  const elR = V(-0.29, 1.1, 0.05);
  const wrR = V(-0.31, 0.9, 0.16);
  root.add(ball(shR, 0.075, cloakMat, 1, 0.9, 1));
  root.add(limb(shR, elR, 0.068, 0.056, cloakMat), ball(elR, 0.057, cloakMat), limb(elR, wrR, 0.056, 0.062, cloakMat));
  root.add(ball(wrR.clone().add(V(0, -0.02, 0.03)), 0.046, leather, 0.9, 1, 1.1));
  const foot = V(-0.37, 0, 0.36);
  const knob = V(-0.27, 1.95, 0.05);
  root.add(limb(foot, knob, 0.019, 0.024, wood));
  root.add(ball(knob, 0.038, wood, 1, 1.3, 1));
  root.add(limb(V(-0.29, 1.62, 0.09), V(-0.285, 1.7, 0.08), 0.03, 0.03, leather));

  // ---------- satchel and strap across the back ----------
  const strap = limb(V(0.17, 1.45, -0.19), V(-0.23, 0.98, -0.235), 0.012, 0.012, leather);
  strap.scale.set(1.8, 1, 0.35);
  root.add(strap);
  const bag = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.18, 0.08, 2, 2, 1), leather);
  bag.position.set(-0.27, 0.92, -0.1);
  bag.rotation.set(0.05, 0.5, 0.06);
  bag.castShadow = true;
  root.add(bag);

  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).receiveShadow = true;
  });

  // wind in local space (the figure turns, the wind keeps blowing from the sea)
  const windL = WIND.clone();
  const cp = cloakGeo.attributes.position;
  const tp = tailGeo.attributes.position;
  const tmp = new THREE.Vector3();

  const update = (t: number) => {
    // cloak: the hem lifts and ripples downwind, the shoulders stay put
    for (let i = 0; i < cp.count; i++) {
      const x = cloakRest[i * 3], y = cloakRest[i * 3 + 1], z = cloakRest[i * 3 + 2];
      const a = Math.max(0, Math.min(1, (1.38 - y) / 1.0));
      const k = a * a;
      const ang = Math.atan2(x, z);
      const back = 0.5 + 0.5 * Math.max(0, -Math.cos(ang - Math.atan2(windL.x, windL.z) + Math.PI));
      const gust = 0.75 + 0.25 * Math.sin(t * 0.7) + 0.12 * Math.sin(t * 1.9 + 1.3);
      const ripple = Math.sin(t * 3.1 + y * 7 + ang * 3) * 0.018 + Math.sin(t * 5.3 - y * 11 + ang * 5) * 0.007;
      const push = k * (0.05 + 0.03 * Math.sin(t * 2.2 + ang * 2 + y * 3)) * gust * back;
      const rl = Math.hypot(x, z) || 1;
      cp.setXYZ(i, x + windL.x * push + (x / rl) * ripple * k, y + push * 0.25, z + windL.z * push + (z / rl) * ripple * k);
    }
    cp.needsUpdate = true;
    cloakGeo.computeVertexNormals();

    // scarf tail: hangs from the neck and streams downwind, fluttering harder toward the end
    for (let i = 0; i < tp.count; i++) {
      const across = tp.getX(i) > 0 ? 1 : -1;
      const v = 1 - (tp.getY(i) / 0.9 + 0.5); // 0 at the knot .. 1 at the end
      const s = v * 0.9;
      const lift = 0.55 + 0.15 * Math.sin(t * 1.3);
      tmp.copy(tailAnchor);
      tmp.addScaledVector(windL, s * lift);
      tmp.y -= s * (1 - lift) * 0.9 + v * v * 0.05;
      const fl = Math.sin(t * 8.5 - v * 9) * 0.06 * v + Math.sin(t * 13 - v * 15) * 0.02 * v;
      tmp.y += fl;
      // width runs across the wind, twisting a little
      const tw = Math.sin(t * 4 - v * 6) * 0.5 * v;
      const wx = -windL.z, wz = windL.x;
      tmp.x += wx * 0.06 * across * Math.cos(tw);
      tmp.z += wz * 0.06 * across * Math.cos(tw);
      tmp.y += 0.06 * across * Math.sin(tw);
      tp.setXYZ(i, tmp.x, tmp.y, tmp.z);
    }
    tp.needsUpdate = true;
    tailGeo.computeVertexNormals();
  };
  update(0);

  return { root, hand, update };
}

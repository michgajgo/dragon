import * as THREE from 'three';

/** One curved subdivision of the supplied skin. Split UVs stay split but share a tangent plane,
 * so the silhouette rounds off without opening seams down a cheek or along a sleeve. */
export function refineSkin(source: THREE.BufferGeometry, roundness: number) {
  const index = source.index;
  if (!index) return source;
  const { position, normal, uv, skinIndex, skinWeight } = source.attributes;
  const n = position.count;
  const plane: THREE.Vector3[] = [];
  const groups = new Map<string, THREE.Vector3>();
  const points = new Array<THREE.Vector3>(n);
  const normals = new Array<THREE.Vector3>(n);
  for (let i = 0; i < n; i++) {
    const p = points[i] = new THREE.Vector3().fromBufferAttribute(position, i);
    const key = `${Math.round(p.x*1e5)},${Math.round(p.y*1e5)},${Math.round(p.z*1e5)}`;
    const sum = groups.get(key) ?? new THREE.Vector3();
    const face = normals[i] = new THREE.Vector3().fromBufferAttribute(normal, i);
    plane[i] = sum.add(face);
    groups.set(key, sum);
  }
  for (const sum of groups.values()) sum.normalize();
  const p: number[] = [], ns: number[] = [], tex: number[] = [], bones: number[] = [], weights: number[] = [];
  for (let i = 0; i < n; i++) {
    const original = normals[i];
    // Keep a crease on sharp metal edges and straighten the seams of the rounded parts.
    if (original.dot(plane[i]) > .32) original.lerp(plane[i], .94).normalize();
    p.push(points[i].x, points[i].y, points[i].z);
    ns.push(original.x, original.y, original.z);
    tex.push(uv.getX(i), uv.getY(i));
    for (let j = 0; j < 4; j++) {
      bones.push(skinIndex.getComponent(i, j));
      weights.push(skinWeight.getComponent(i, j));
    }
  }

  const edge = new Map<number, number>();
  const delta = new THREE.Vector3(), m = new THREE.Vector3(), norm = new THREE.Vector3();
  const bend = new THREE.Vector3();
  // The figure armatures are small; the supplied dragon has over 120 joints.
  let high = 0;
  for (const id of bones) high = Math.max(high, id);
  const blend = new Float32Array(high+1);
  const active: number[] = [];
  function midpoint(a: number, b: number) {
    const key = Math.min(a,b) * n + Math.max(a,b);
    const known = edge.get(key);
    if (known !== undefined) return known;
    const v = p.length / 3;
    edge.set(key, v);
    delta.subVectors(points[b], points[a]);
    // Project the chord towards both tangent planes. Cap it at 1 cm on long, thin triangles.
    bend.copy(plane[b]).multiplyScalar(delta.dot(plane[b])).addScaledVector(plane[a], -delta.dot(plane[a]));
    bend.multiplyScalar(.125 * roundness).clampLength(0, .01);
    m.lerpVectors(points[a], points[b], .5).add(bend);
    norm.addVectors(normals[a], normals[b]).normalize();
    if (norm.lengthSq() < .01) norm.copy(normals[a]);
    p.push(m.x, m.y, m.z);
    ns.push(norm.x, norm.y, norm.z);
    tex.push((tex[a*2]+tex[b*2])*.5, (tex[a*2+1]+tex[b*2+1])*.5);
    // Interpolate by bone identity, since the vertex slots need not be in the same order.
    active.length = 0;
    for (let j = 0; j < 8; j++) {
      const k = (j < 4 ? a : b) * 4 + (j % 4), bone = bones[k];
      if (!weights[k]) continue;
      if (!blend[bone]) active.push(bone);
      blend[bone] += weights[k];
    }
    if (active.length > 4) active.sort((x,y) => blend[y] - blend[x]);
    let total = 0;
    for (let j = 0; j < 4; j++) {
      const weight = blend[active[j]] || 0;
      bones.push(active[j] ?? 0);
      weights.push(weight);
      total += weight;
    }
    for (let j = 0; j < 4; j++) weights[v*4+j] /= total || 1;
    for (const bone of active) blend[bone] = 0;
    return v;
  }
  const triangles: number[] = [];
  for (let i = 0; i < index.count; i += 3) {
    const a = index.getX(i), b = index.getX(i+1), c = index.getX(i+2);
    const ab = midpoint(a,b), bc = midpoint(b,c), ca = midpoint(c,a);
    triangles.push(a,ab,ca, ab,b,bc, ca,bc,c, ab,bc,ca);
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(triangles);
  out.setAttribute('position', new THREE.Float32BufferAttribute(p,3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(ns,3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(tex,2));
  out.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(bones,4));
  out.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights,4));
  return out;
}

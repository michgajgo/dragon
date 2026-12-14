import type { SDF } from "./terrain";

export type MeshData = { position: Float32Array; normal: Float32Array; index: Uint32Array };

const CORNERS = [
  [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0],
  [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
];
const EDGES = [
  [0, 1], [2, 3], [4, 5], [6, 7],
  [0, 2], [1, 3], [4, 6], [5, 7],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

/**
 * Surface nets: turns a signed distance function (negative inside) into a closed mesh. Unlike a
 * heightfield it keeps overhangs, arches and caves. Normals come from the field's gradient.
 */
export function surfaceNets(sdf: SDF, lo: [number, number, number], hi: [number, number, number], cell: number): MeshData {
  const min = { x: lo[0], y: lo[1], z: lo[2] };
  const nx = Math.ceil((hi[0] - lo[0]) / cell) + 1;
  const ny = Math.ceil((hi[1] - lo[1]) / cell) + 1;
  const nz = Math.ceil((hi[2] - lo[2]) / cell) + 1;
  const val = new Float32Array(nx * ny * nz);
  const gi = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) val[gi(i, j, k)] = sdf(min.x + i * cell, min.y + j * cell, min.z + k * cell);

  const cx = nx - 1, cy = ny - 1, cz = nz - 1;
  const ci = (i: number, j: number, k: number) => i + cx * (j + cy * k);
  const cellVert = new Int32Array(cx * cy * cz).fill(-1);
  const pos: number[] = [];
  const v = new Float32Array(8);
  for (let k = 0; k < cz; k++)
    for (let j = 0; j < cy; j++)
      for (let i = 0; i < cx; i++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const o = CORNERS[c];
          v[c] = val[gi(i + o[0], j + o[1], k + o[2])];
          if (v[c] < 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0, sy = 0, sz = 0, n = 0;
        for (const [a, b] of EDGES) {
          const va = v[a], vb = v[b];
          if (va < 0 === vb < 0) continue;
          const t = va / (va - vb);
          const oa = CORNERS[a], ob = CORNERS[b];
          sx += oa[0] + (ob[0] - oa[0]) * t;
          sy += oa[1] + (ob[1] - oa[1]) * t;
          sz += oa[2] + (ob[2] - oa[2]) * t;
          n++;
        }
        cellVert[ci(i, j, k)] = pos.length / 3;
        pos.push(min.x + (i + sx / n) * cell, min.y + (j + sy / n) * cell, min.z + (k + sz / n) * cell);
      }

  const idx: number[] = [];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) idx.push(a, c, b, a, d, c);
    else idx.push(a, b, c, a, c, d);
  };
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const inside = val[gi(i, j, k)] < 0;
        // edge along x
        if (i < cx && j > 0 && k > 0 && j < cy && k < cz && inside !== val[gi(i + 1, j, k)] < 0) {
          quad(cellVert[ci(i, j - 1, k - 1)], cellVert[ci(i, j, k - 1)], cellVert[ci(i, j, k)], cellVert[ci(i, j - 1, k)], !inside);
        }
        // edge along y
        if (j < cy && i > 0 && k > 0 && i < cx && k < cz && inside !== val[gi(i, j + 1, k)] < 0) {
          quad(cellVert[ci(i - 1, j, k - 1)], cellVert[ci(i - 1, j, k)], cellVert[ci(i, j, k)], cellVert[ci(i, j, k - 1)], !inside);
        }
        // edge along z
        if (k < cz && i > 0 && j > 0 && i < cx && j < cy && inside !== val[gi(i, j, k + 1)] < 0) {
          quad(cellVert[ci(i - 1, j - 1, k)], cellVert[ci(i, j - 1, k)], cellVert[ci(i, j, k)], cellVert[ci(i - 1, j, k)], !inside);
        }
      }

  const P = new Float32Array(pos);
  // smooth normals from the field itself, measured over a few cells: finer noise than the mesh can carry
  // otherwise shades the rock in a regular grid of dimples
  const N = new Float32Array(P.length);
  const h = cell * 1.25;
  for (let q = 0; q < P.length; q += 3) {
    const x = P[q], y = P[q + 1], z = P[q + 2];
    const gx = sdf(x + h, y, z) - sdf(x - h, y, z);
    const gy = sdf(x, y + h, z) - sdf(x, y - h, z);
    const gz = sdf(x, y, z + h) - sdf(x, y, z - h);
    const l = Math.hypot(gx, gy, gz) || 1;
    N[q] = gx / l;
    N[q + 1] = gy / l;
    N[q + 2] = gz / l;
  }

  // winding must agree with the field's normals so the faces point outward
  const I = new Uint32Array(idx);
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const abx = P[b] - P[a], aby = P[b + 1] - P[a + 1], abz = P[b + 2] - P[a + 2];
    const acx = P[c] - P[a], acy = P[c + 1] - P[a + 1], acz = P[c + 2] - P[a + 2];
    const fx = aby * acz - abz * acy, fy = abz * acx - abx * acz, fz = abx * acy - aby * acx;
    const dn = fx * (N[a] + N[b] + N[c]) + fy * (N[a + 1] + N[b + 1] + N[c + 1]) + fz * (N[a + 2] + N[b + 2] + N[c + 2]);
    if (dn < 0) {
      const sw = I[t + 1];
      I[t + 1] = I[t + 2];
      I[t + 2] = sw;
    }
  }
  return { position: P, normal: N, index: I };
}

import { calderaPlan, highlandPlan, mesaPlan, needlesPlan, ridgePlan, stackShape, wallPlan, type StackPlan } from "./terrain";
import { surfaceNets, type MeshData } from "./mesher";

// Builds one island of the archipelago from its plan: the height grid used for flying over and into
// it, a detailed and a light mesh of its ground, where its waterfalls pour off, and its sea stacks.
// No three.js and no DOM, so it runs in a worker while the game keeps drawing.

export const ISLAND_KINDS = { mesa: mesaPlan, ridge: ridgePlan, highland: highlandPlan, needles: needlesPlan, wall: wallPlan, caldera: calderaPlan };
export type IslandKind = keyof typeof ISLAND_KINDS;

export type HeightGrid = { x0: number; z0: number; cell: number; nx: number; nz: number; heights: Float32Array };
export type BuiltFall = { x: number; z: number; nx: number; nz: number; width: number; top: number };
export type BuiltStack = { plan: StackPlan; mesh: MeshData };
export type BuiltIsland = HeightGrid & {
  kind: IslandKind;
  seed: number;
  moss: number;
  /** where land and stacks are, in island coordinates: minX, minZ, maxX, maxZ */
  box: [number, number, number, number];
  top: number;
  fine: MeshData;
  coarse: MeshData;
  falls: BuiltFall[];
  stacks: BuiltStack[];
};

/** cells lying wholly deeper than this are left out of the meshes */
const DEEP = -20;
export const OUT_AT_SEA = -60;

/** Ground height on the grid, split into triangles exactly like the mesh so it matches what you see. */
export function gridHeight(g: HeightGrid, x: number, z: number) {
  const fx = (x - g.x0) / g.cell, fz = (z - g.z0) / g.cell;
  if (fx < 0 || fz < 0 || fx >= g.nx - 1 || fz >= g.nz - 1) return OUT_AT_SEA;
  const i = Math.floor(fx), j = Math.floor(fz);
  const tx = fx - i, tz = fz - j;
  const h = g.heights, k = i + j * g.nx;
  const h00 = h[k], h10 = h[k + 1], h01 = h[k + g.nx], h11 = h[k + g.nx + 1];
  if (tx + tz <= 1) return h00 + (h10 - h00) * tx + (h01 - h00) * tz;
  return h11 + (h01 - h11) * (1 - tx) + (h10 - h11) * (1 - tz);
}

/** The ground as triangles, every `step`-th sample, with only the vertices the kept cells use. */
function gridMesh(g: HeightGrid, step: number): MeshData {
  const { nx, nz, heights: h, cell, x0, z0 } = g;
  const cx = Math.floor((nx - 1) / step), cz = Math.floor((nz - 1) / step);
  const vx = cx + 1, vz = cz + 1;
  const gi = (i: number, j: number) => Math.min(nx - 1, i * step) + Math.min(nz - 1, j * step) * nx;
  const keep = new Uint8Array(cx * cz);
  const mark = new Uint8Array(vx * vz);
  let cells = 0;
  for (let j = 0; j < cz; j++)
    for (let i = 0; i < cx; i++) {
      // keep a cell if any sample inside it rises above the deep sea floor
      let hi = -1e9;
      for (let b = 0; b <= step && hi < DEEP; b++)
        for (let a = 0; a <= step; a++) hi = Math.max(hi, h[Math.min(nx - 1, i * step + a) + Math.min(nz - 1, j * step + b) * nx]);
      if (hi < DEEP) continue;
      keep[i + j * cx] = 1;
      cells++;
      const v = i + j * vx;
      mark[v] = mark[v + 1] = mark[v + vx] = mark[v + vx + 1] = 1;
    }
  const remap = new Int32Array(vx * vz);
  let n = 0;
  for (let k = 0; k < mark.length; k++) remap[k] = mark[k] ? n++ : -1;
  const position = new Float32Array(n * 3);
  const normal = new Float32Array(n * 3);
  const d = step * cell;
  for (let j = 0; j < vz; j++)
    for (let i = 0; i < vx; i++) {
      const r = remap[i + j * vx];
      if (r < 0) continue;
      const q = r * 3;
      position[q] = x0 + Math.min(nx - 1, i * step) * cell;
      position[q + 1] = h[gi(i, j)];
      position[q + 2] = z0 + Math.min(nz - 1, j * step) * cell;
      const il = Math.max(0, i - 1), ir = Math.min(vx - 1, i + 1);
      const jl = Math.max(0, j - 1), jr = Math.min(vz - 1, j + 1);
      const gx = (h[gi(ir, j)] - h[gi(il, j)]) / ((ir - il) * d);
      const gz = (h[gi(i, jr)] - h[gi(i, jl)]) / ((jr - jl) * d);
      const l = Math.hypot(gx, 1, gz);
      normal[q] = -gx / l;
      normal[q + 1] = 1 / l;
      normal[q + 2] = -gz / l;
    }
  const index = new Uint32Array(cells * 6);
  let t = 0;
  for (let j = 0; j < cz; j++)
    for (let i = 0; i < cx; i++) {
      if (!keep[i + j * cx]) continue;
      const a = remap[i + j * vx], b = remap[i + 1 + j * vx], c = remap[i + (j + 1) * vx], e = remap[i + 1 + (j + 1) * vx];
      index[t++] = a; index[t++] = c; index[t++] = b;
      index[t++] = b; index[t++] = c; index[t++] = e;
    }
  return { position, normal, index };
}

export function buildIsland(kind: IslandKind, seed: number): BuiltIsland {
  const p = ISLAND_KINDS[kind](seed);
  const cell = p.cell;
  const nx = Math.ceil((2 * (p.RX * 1.3 + 60)) / cell) + 1;
  const nz = Math.ceil((2 * (p.RZ * 1.3 + 60)) / cell) + 1;
  const x0 = (-(nx - 1) * cell) / 2, z0 = (-(nz - 1) * cell) / 2;
  const heights = new Float32Array(nx * nz);
  const box: [number, number, number, number] = [1e9, 1e9, -1e9, -1e9];
  let top = 0;
  for (let j = 0; j < nz; j++)
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * cell, z = z0 + j * cell;
      const v = p.height(x, z);
      heights[i + j * nx] = v;
      if (v > -3) {
        if (x < box[0]) box[0] = x;
        if (z < box[1]) box[1] = z;
        if (x > box[2]) box[2] = x;
        if (z > box[3]) box[3] = z;
        if (v > top) top = v;
      }
    }
  const grid: HeightGrid = { x0, z0, cell, nx, nz, heights };

  const falls: BuiltFall[] = [];
  for (const f of p.falls) {
    const back = f.inset ?? 14;
    const x = f.x - f.nx * back, z = f.z - f.nz * back;
    const h = gridHeight(grid, x, z) - 0.5;
    if (h > 30) falls.push({ x, z, nx: f.nx, nz: f.nz, width: f.width, top: h });
  }

  const stacks: BuiltStack[] = p.stacks.map((sp) => {
    const sh = stackShape(sp);
    box[0] = Math.min(box[0], sp.x - sh.radius);
    box[1] = Math.min(box[1], sp.z - sh.radius);
    box[2] = Math.max(box[2], sp.x + sh.radius);
    box[3] = Math.max(box[3], sp.z + sh.radius);
    top = Math.max(top, sh.top);
    return { plan: sp, mesh: surfaceNets(sh.sdf, sh.min, sh.max, sh.cell) };
  });

  return { kind, seed, moss: p.moss, ...grid, box, top, fine: gridMesh(grid, 1), coarse: gridMesh(grid, 3), falls, stacks };
}

/** Every buffer of a built island, to hand it from the worker without copying. */
export function transferables(b: BuiltIsland): ArrayBuffer[] {
  const out: ArrayBuffer[] = [b.heights.buffer as ArrayBuffer];
  for (const m of [b.fine, b.coarse, ...b.stacks.map((s) => s.mesh)]) out.push(m.position.buffer as ArrayBuffer, m.normal.buffer as ArrayBuffer, m.index.buffer as ArrayBuffer);
  return out;
}

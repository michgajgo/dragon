import { fbm, noise3, smoothstepJS } from "./noise";

// Height functions for the archipelago, free of three.js so they can be checked on their own.
// Every island is a plan: a footprint, a height for any point of its local ground, where its
// waterfalls pour off, and which rock stacks stand around it.

export const angDiff = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export function terrace(h: number, step: number) {
  const k = h / step;
  const i = Math.floor(k);
  const f = k - i;
  return (i + f * 0.3 + smoothstepJS(0.55, 0.92, f) * 0.7) * step;
}

// ---------- coastline: radius around the island centre as a function of angle ----------
const TABLE = 4096;
type CoastOpts = {
  lumps?: number;
  fine?: number;
  ribs?: number;
  /** [angle, depth, width]: coves cut into the shore */
  notches?: [number, number, number][];
  /** [angle, amount, width]: headlands pushed out */
  capes?: [number, number, number][];
};

export function makeCoast(RX: number, RZ: number, seed: number, o: CoastOpts = {}) {
  const table = new Float32Array(TABLE + 1);
  for (let i = 0; i <= TABLE; i++) {
    const th = (i / TABLE) * Math.PI * 2 - Math.PI;
    const c = Math.cos(th), s = Math.sin(th);
    let r = 1 + (o.lumps ?? 0.13) * fbm(c * 1.3 + 7, s * 1.3 + 2, 0.5, seed, 3) + (o.fine ?? 0.05) * fbm(c * 6 + 1, s * 6, 2.5, seed + 1, 3);
    // buttresses and gullies along the cliff foot, a few tens of metres apart
    r += (o.ribs ?? 0.014) * (1 - 2 * Math.sqrt(noise3(c * 40, s * 40, 4.5, seed + 7) ** 2 + 0.012)) + 0.006 * noise3(c * 110, s * 110, 1.5, seed + 8);
    for (const [nth, depth, width] of o.notches ?? []) r -= depth * Math.exp(-((angDiff(th, nth) / width) ** 2));
    for (const [cth, amt, width] of o.capes ?? []) r += amt * Math.exp(-((angDiff(th, cth) / width) ** 2));
    table[i] = r;
  }
  const at = (th: number) => {
    const f = ((th + Math.PI) / (Math.PI * 2)) * TABLE;
    const i = Math.max(0, Math.min(TABLE - 1, Math.floor(f)));
    const t = f - i;
    return { r: table[i] + (table[i + 1] - table[i]) * t, dr: (table[i + 1] - table[i]) * (TABLE / (Math.PI * 2)) };
  };
  const gMin = 1 / Math.max(RX, RZ);
  /** Signed distance to the shore in metres (positive inland), how far inland in island terms (0..1), and the outward normal. */
  const dist = (x: number, z: number) => {
    const ex = x / RX, ez = z / RZ;
    const rho = Math.max(1e-3, Math.hypot(ex, ez));
    const th = Math.atan2(ez, ex);
    const { r, dr } = at(th);
    const f = r - rho;
    const inland = f / r;
    // first-order distance f/|grad f|: right near the shore even where it turns sharply (the coves).
    // The angular part only matters near the shore; deep inland it would blow up toward the centre.
    const w = 1 - smoothstepJS(0.12, 0.35, inland);
    const dthx = -ez / (rho * rho * RX), dthz = ex / (rho * rho * RZ);
    const drx = ex / (rho * RX), drz = ez / (rho * RZ);
    const gx = dr * dthx * w - drx, gz = dr * dthz * w - drz;
    const g = Math.max(Math.hypot(gx, gz), gMin);
    return { d: f / g, inland, nx: -gx / g, nz: -gz / g };
  };
  /** The point on the shore at angle th, `inset` metres inland, with the outward normal. */
  const point = (th: number, inset: number) => {
    let lo = 0.2, hi = 1.8;
    const ex = Math.cos(th), ez = Math.sin(th);
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (dist(ex * mid * RX, ez * mid * RZ).d > inset) lo = mid;
      else hi = mid;
    }
    const x = ex * lo * RX, z = ez * lo * RZ;
    const c = dist(x, z);
    const l = Math.hypot(c.nx, c.nz) || 1;
    return { x, z, nx: c.nx / l, nz: c.nz / l };
  };
  return { RX, RZ, dist, point };
}

// ---------- shared pieces of shore ----------
/** A sea cliff: rises straight out of the water and rounds over at the lip, stepped back by lava beds. */
function cliffWall(d: number, top: number, W: number, bedH: number, beds = 0.55) {
  const s = Math.min(1, d / W);
  const f = Math.sqrt(s) * (1 - 0.15 * (1 - s));
  const raw = -5 + (top + 5) * f;
  return raw < top - 4 ? terrace(raw, bedH) * beds + raw * (1 - beds) : raw;
}

/** Below the shore: a shelf dropping away, with boulders and reefs at the cliff foot. */
function seabed(x: number, z: number, d: number, seed: number) {
  const h = Math.max(-48, -5 + d * 0.4);
  const b = fbm(x / 11, z / 11, 0.7, seed, 2);
  const k = smoothstepJS(-38, -3, d);
  return Math.max(h, (-3 + Math.max(0, b + 0.15) * 9) * k - (1 - k) * 40);
}

export type Stream = { x: number; z: number; nx: number; nz: number; w: number; depth: number; len: number };
/** A valley running inland from a waterfall's lip; (nx, nz) points out over the drop. */
function streamCut(x: number, z: number, s: Stream, d: number, W: number) {
  const vx = x - s.x, vz = z - s.z;
  const along = -(vx * s.nx + vz * s.nz);
  if (along < -40 || along > s.len) return 0;
  const perp = vx * -s.nz + vz * s.nx;
  const valley = Math.exp(-((perp / (s.w + along * 0.08)) ** 2)) * smoothstepJS(-30, 10, along) * (1 - smoothstepJS(s.len * 0.5, s.len, along));
  return valley * (s.depth + along * 0.06) * smoothstepJS(0, W + 6, d);
}

export type Fall = { x: number; z: number; nx: number; nz: number; width: number; inset?: number };
export type StackKind = "arch" | "column" | "blade" | "needle";
export type StackPlan = { kind: StackKind; x: number; z: number; yaw: number; size: [number, number, number]; seed: number };
export type IslandPlan = {
  name: string;
  /** footprint radii */
  RX: number;
  RZ: number;
  /** grid spacing in metres */
  cell: number;
  height: (x: number, z: number) => number;
  /** how far grass and moss climb the steep faces, 0..1 */
  moss: number;
  falls: Fall[];
  stacks: StackPlan[];
};

const fallsFrom = (streams: Stream[], width: number): Fall[] => streams.map((s) => ({ x: s.x, z: s.z, nx: s.nx, nz: s.nz, width }));
const offshore = (p: { x: number; z: number; nx: number; nz: number }, out: number, side: number) => ({
  x: p.x + p.nx * out - p.nz * side,
  z: p.z + p.nz * out + p.nx * side,
});

// ---------- 1. the waterfall island: grass slopes over sea cliffs of every height, a flat-topped mountain of
// stepped basalt beds behind, and streams that run down the grass and drop off the cliffs into open bays ----------
export function mesaPlan(seed: number): IslandPlan {
  const RX = 1100, RZ = 800;
  // [angle, depth, width]: wide shallow bays, so the falls show from far out at sea; the first faces the home island
  const bays: [number, number, number][] = [
    [Math.PI - 0.12, 0.06, 0.17],
    [-1.95, 0.055, 0.15],
    [0.55, 0.05, 0.15],
  ];
  const coast = makeCoast(RX, RZ, seed, { lumps: 0.12, fine: 0.05, ribs: 0.006, notches: bays });
  const streams: Stream[] = bays.map(([th]) => ({ ...coast.point(th, 0), w: 24, depth: 14, len: 560 }));
  // the massif sits off-centre, toward the north-east, so its sheer side meets the sea there
  const MX = 230, MZ = 170;
  const height = (x: number, z: number) => {
    const { d, inland } = coast.dist(x, z);
    if (d < 0) return seabed(x, z, d, seed + 5);
    const th = Math.atan2(z / RZ, x / RX);
    // sea cliffs from 40 m to 260 m along the coast, lower by the bays so the falls are a fair drop
    const n = clamp01(0.5 + 0.95 * fbm(x / 480, z / 480, 1.7, seed + 2, 3));
    let coastTop = 40 + 220 * n * n;
    for (const [bt] of bays) coastTop = mix(coastTop, 140, Math.exp(-((angDiff(th, bt) / 0.22) ** 2)));
    // grass rising inland from the cliff top, rolling
    const slope = 150 * smoothstepJS(0, 620, d) + 22 * fbm(x / 160, z / 160, 4.4, seed + 6, 3) * smoothstepJS(0, 80, d);
    // the massif: a flat top at about 470 m, flanks of stepped beds (grass ledges between rock bands)
    const dm = Math.hypot((x - MX) / 640, (z - MZ) / 470) + 0.16 * fbm(x / 260, z / 260, 3.3, seed + 8, 3);
    const raw = 475 * smoothstepJS(1.18, 0.42, dm);
    const massif = terrace(raw, 36 + 8 * noise3(x / 420, 2, z / 420, seed + 9)) * 0.85 + raw * 0.15;
    const top = Math.max(coastTop + slope, massif + 10 * smoothstepJS(0.05, 0.3, inland));
    const W = 8 + 12 * (0.5 + 0.5 * noise3(x / 120, 0, z / 120, seed + 3));
    let h = cliffWall(d, top, W, 16 + 7 * noise3(x / 300, 1, z / 300, seed + 4));
    for (const s of streams) h -= streamCut(x, z, s, d, W);
    return h;
  };
  const a = coast.point(-0.6, 0);
  const b = coast.point(1.5, 0);
  return {
    name: "mesa",
    RX,
    RZ,
    cell: 7,
    height,
    moss: 0.3,
    falls: fallsFrom(streams, 14).map((f) => ({ ...f, inset: 11 })),
    stacks: [
      { kind: "arch", ...offshore(a, 130, 0), yaw: Math.atan2(-a.nz, a.nx) + Math.PI / 2, size: [200, 120, 48], seed: seed + 50 },
      { kind: "column", ...offshore(b, 170, 60), yaw: 0.6, size: [34, 190, 0.08], seed: seed + 51 },
      { kind: "column", ...offshore(b, 90, -150), yaw: 2.2, size: [22, 130, -0.1], seed: seed + 52 },
    ],
  };
}

// ---------- 2. the sawtooth ridge: a row of sharp peaks, a sheer north wall, steep grass to the south ----------
export function ridgePlan(seed: number): IslandPlan {
  const RX = 1350, RZ = 430;
  const coast = makeCoast(RX, RZ, seed, { lumps: 0.08, fine: 0.06 });
  const height = (x: number, z: number) => {
    const { d } = coast.dist(x, z);
    if (d < 0) return seabed(x, z, d, seed + 5);
    const u = x / RX;
    const env = Math.max(0, 1 - u * u);
    const pk = Math.pow(1 - Math.abs(noise3(x / 190, 0.5, 0, seed + 1)), 3) * 0.55 + Math.pow(1 - Math.abs(noise3(x / 70, 2.5, 0, seed + 2)), 2) * 0.2;
    const crest = 60 + 430 * Math.pow(env, 0.5) * (0.5 + pk);
    // the crest line runs close to the north shore
    const zc = -RZ * 0.38 + 45 * noise3(x / 420, 1, 0, seed + 3);
    const dc = Math.abs(z - zc);
    const t = clamp01(dc / (dc + d + 1));
    const prof = z < zc ? 1 - 0.28 * Math.pow(t, 1.2) : 0.08 + 0.92 * Math.pow(1 - t, 1.55);
    const W = 8 + 8 * (0.5 + 0.5 * noise3(x / 100, 0, z / 100, seed + 4));
    let h = cliffWall(d, crest * prof, W, 15 + 6 * noise3(x / 250, 3, z / 250, seed + 6));
    // gullies running down the grass
    h -= 16 * Math.pow(1 - Math.abs(noise3(x / 55, 0, z / 150, seed + 8)), 4) * smoothstepJS(W, W + 60, d) * (z > zc ? 1 : 0.3);
    return h;
  };
  const p = coast.point(-Math.PI / 2 + 0.25, 0);
  const q = coast.point(Math.PI * 0.95, 0);
  return {
    name: "ridge",
    RX,
    RZ,
    cell: 7,
    height,
    moss: 0.5,
    falls: [],
    stacks: [
      { kind: "needle", ...offshore(p, 140, 0), yaw: 0, size: [30, 260, 0.05], seed: seed + 50 },
      { kind: "blade", ...offshore(q, 160, 0), yaw: 1.4, size: [300, 210, 80], seed: seed + 51 },
    ],
  };
}

// ---------- 3. the green highlands: mossy ridges cut through by a sea gorge, falls pouring into it ----------
export function highlandPlan(seed: number): IslandPlan {
  const RX = 1500, RZ = 1150;
  const coast = makeCoast(RX, RZ, seed, { lumps: 0.12, fine: 0.05, notches: [[Math.PI, 0.05, 0.05], [0.12, 0.05, 0.05]] });
  const gorgeZ = (x: number) => 220 * Math.sin(x / 560 + 0.7) + 70 * noise3(x / 260, 2, 0, seed + 9);
  const gorgeW = (x: number) => 80 + 30 * noise3(x / 200, 4, 0, seed + 10);
  const FLOOR = 16;
  const streams: Stream[] = [];
  for (const [x, side] of [[-560, 1], [80, -1], [620, 1]] as const) {
    const zc = gorgeZ(x);
    const e = 1;
    const slope = (gorgeZ(x + e) - gorgeZ(x - e)) / (2 * e);
    const l = Math.hypot(slope, 1);
    // the lip on the rim, pointing across the gorge
    const nx = (slope / l) * side, nz = (-1 / l) * side;
    const w = gorgeW(x);
    streams.push({ x: x - nx * (w + 4), z: zc - nz * (w + 4), nx, nz, w: 22, depth: 30, len: 520 });
  }
  const height = (x: number, z: number) => {
    const { d, inland } = coast.dist(x, z);
    const dg = Math.abs(z - gorgeZ(x));
    const cut = 1 - smoothstepJS(FLOOR, gorgeW(x), dg);
    if (d < 0) {
      const h = seabed(x, z, d, seed + 5);
      return cut > 0 ? mix(h, Math.min(h, -14), cut) : h;
    }
    const top = 60 + 80 * clamp01(0.5 + 0.8 * fbm(x / 500, z / 500, 1.3, seed + 2, 3));
    const W = 10 + 12 * (0.5 + 0.5 * noise3(x / 110, 0, z / 110, seed + 3));
    let h = cliffWall(d, top, W, 14 + 6 * noise3(x / 260, 2, z / 260, seed + 4));
    // mossy mountains: sharp crests from ridged noise, rising inland
    const r1 = 1 - Math.abs(noise3(x / 520, 0.3, z / 520, seed + 11));
    const r2 = 1 - Math.abs(noise3(x / 230, 1.7, z / 230, seed + 12));
    const r3 = 1 - Math.abs(noise3(x / 95, 2.9, z / 95, seed + 13));
    const ridges = r1 * r1 * 0.62 + r2 * r2 * 0.27 * r1 + r3 * r3 * 0.11 * r2;
    h += 560 * ridges * smoothstepJS(0.04, 0.42, inland) + Math.max(0, d - W) * 0.02;
    for (const s of streams) h -= streamCut(x, z, s, d, W) * (1 - cut);
    // the gorge: near-sheer walls cut down to the sea
    if (cut > 0) h = mix(h, -14, Math.pow(cut, 0.55));
    return h;
  };
  const p = coast.point(-2.2, 0);
  return {
    name: "highland",
    RX,
    RZ,
    cell: 7,
    height,
    moss: 0.75,
    falls: fallsFrom(streams, 8).map((f) => ({ ...f, inset: 6 })),
    stacks: [{ kind: "column", ...offshore(p, 150, 0), yaw: 1, size: [40, 220, -0.06], seed: seed + 50 }],
  };
}

// ---------- 4. the needles: a small green islet guarded by two great spires and an arch ----------
export function needlesPlan(seed: number): IslandPlan {
  const RX = 430, RZ = 300;
  const coast = makeCoast(RX, RZ, seed, { lumps: 0.15, fine: 0.06 });
  const height = (x: number, z: number) => {
    const { d, inland } = coast.dist(x, z);
    if (d < 0) return seabed(x, z, d, seed + 5);
    const top = 55 + 45 * clamp01(0.5 + 0.8 * fbm(x / 250, z / 250, 1.1, seed + 2, 3));
    const W = 7 + 7 * (0.5 + 0.5 * noise3(x / 80, 0, z / 80, seed + 3));
    let h = cliffWall(d, top, W, 12);
    h += 75 * smoothstepJS(0.1, 0.8, inland) * (0.6 + 0.4 * fbm(x / 120, z / 120, 2.2, seed + 6, 2));
    h += 14 * (0.5 + 0.5 * fbm(x / 70, z / 70, 3.3, seed + 7, 2)) * smoothstepJS(W, W + 40, d);
    return h;
  };
  const a = coast.point(-2.25, 0);
  const b = coast.point(-3.0, 0);
  const c = coast.point(0.9, 0);
  return {
    name: "needles",
    RX,
    RZ,
    cell: 5,
    height,
    moss: 0.35,
    falls: [],
    stacks: [
      { kind: "needle", ...offshore(a, 120, -60), yaw: 0.3, size: [44, 310, 0.05], seed: seed + 50 },
      { kind: "needle", ...offshore(a, 210, 90), yaw: 1.1, size: [30, 230, -0.08], seed: seed + 51 },
      { kind: "needle", ...offshore(a, 60, 210), yaw: 2.0, size: [18, 150, 0.1], seed: seed + 54 },
      { kind: "arch", ...offshore(b, 110, 0), yaw: Math.atan2(-b.nz, b.nx) + Math.PI / 2, size: [170, 100, 42], seed: seed + 52 },
      { kind: "column", ...offshore(c, 100, 0), yaw: 0.4, size: [20, 120, 0.12], seed: seed + 53 },
    ],
  };
}

// ---------- 5. the great wall: a tilted block, a 450 m sheer face on one side and a long grass slope ----------
export function wallPlan(seed: number): IslandPlan {
  const RX = 950, RZ = 650;
  const coves: [number, number, number][] = [[1.25, 0.08, 0.12], [-2.0, 0.07, 0.12]];
  const coast = makeCoast(RX, RZ, seed, { lumps: 0.1, fine: 0.05, ribs: 0.007, notches: coves });
  const ax = Math.cos(-0.45), az = Math.sin(-0.45);
  const streams: Stream[] = coves.map(([th]) => ({ ...coast.point(th, 0), w: 26, depth: 22, len: 600 }));
  const height = (x: number, z: number) => {
    const { d } = coast.dist(x, z);
    if (d < 0) return seabed(x, z, d, seed + 5);
    const u = (x * ax + z * az) / RX;
    let top = 45 + 430 * Math.pow(smoothstepJS(-1.0, 0.92, u), 1.5) * (0.85 + 0.3 * fbm(x / 400, z / 400, 1.9, seed + 2, 2));
    // a jagged skyline along the high edge instead of a flat lid
    top += 85 * Math.pow(1 - Math.abs(noise3(x / 170, 0.5, z / 170, seed + 12)), 3) * smoothstepJS(0.15, 0.8, u);
    // the big face leans back a little, so its basalt beds show as grass ledges between bands of rock
    const W = 8 + 10 * (0.5 + 0.5 * noise3(x / 120, 0, z / 120, seed + 3)) + top * 0.2;
    let h = cliffWall(d, top, W, 30 + 8 * noise3(x / 300, 1, z / 300, seed + 4), 0.85);
    h += 22 * (0.5 + 0.5 * fbm(x / 150, z / 150, 4.4, seed + 6, 3)) * smoothstepJS(W, W + 80, d);
    for (const s of streams) h -= streamCut(x, z, s, d, W);
    return h;
  };
  const p = coast.point(-0.45, 0);
  return {
    name: "wall",
    RX,
    RZ,
    cell: 6,
    height,
    moss: 0.25,
    falls: fallsFrom(streams, 9),
    stacks: [{ kind: "column", ...offshore(p, 160, 120), yaw: 0.2, size: [30, 170, 0.1], seed: seed + 50 }],
  };
}

// ---------- 6. the crater: a ring of cliffs round a sea lagoon, open to the sea through one gap ----------
export function calderaPlan(seed: number): IslandPlan {
  const R = 850, RZ = R * 0.92;
  const GAP = 2.4;
  const coast = makeCoast(R, RZ, seed, { lumps: 0.09, fine: 0.05, notches: [[GAP, 0.12, 0.08]] });
  const RIM = 0.63;
  const height = (x: number, z: number) => {
    const { d } = coast.dist(x, z);
    const ex = x / R, ez = z / RZ;
    const rho = Math.hypot(ex, ez);
    const th = Math.atan2(ez, ex);
    const c = Math.cos(th), s = Math.sin(th);
    const gap = Math.exp(-((angDiff(th, GAP) / 0.16) ** 2));
    const rimR = RIM + 0.035 * noise3(c * 3, s * 3, 0.5, seed + 9);
    // the crater floor below the sea, with steep inner walls up to the rim
    const inner = Math.pow(smoothstepJS(rimR - 0.17, rimR, rho), 0.6);
    let h: number;
    if (d < 0) h = seabed(x, z, d, seed + 5);
    else {
      const crest = 220 + 120 * clamp01(0.5 + 0.8 * fbm(c * 2, s * 2, 1.5, seed + 2, 3));
      const W = 10 + 8 * (0.5 + 0.5 * noise3(x / 110, 0, z / 110, seed + 3));
      const coastTop = 85 + 45 * clamp01(0.5 + 0.8 * fbm(x / 300, z / 300, 2.5, seed + 4, 2));
      h = cliffWall(d, coastTop, W, 15) + (crest - coastTop) * Math.pow(smoothstepJS(1.0, rimR + 0.02, rho), 1.25) * smoothstepJS(W, W + 40, d);
      h -= 14 * Math.pow(1 - Math.abs(noise3(c * 9, rho * 4, 1.5, seed + 6)), 4) * smoothstepJS(W, W + 60, d);
    }
    h = mix(-16, h, inner);
    // the breach: the sea runs in through the gap
    h = mix(h, Math.min(h, -12), gap * smoothstepJS(0.25, 0.45, rho));
    return h;
  };
  // one fall from the inner rim into the lagoon, one off the outer cliff
  const th0 = GAP + Math.PI + 0.3;
  const lipR = RIM - 0.01;
  const ix = Math.cos(th0) * lipR * R, iz = Math.sin(th0) * lipR * RZ;
  const il = Math.hypot(ix, iz);
  const outer = coast.point(GAP - 1.5, 0);
  return {
    name: "caldera",
    RX: R,
    RZ,
    cell: 6,
    height,
    moss: 0.4,
    falls: [
      { x: ix, z: iz, nx: -ix / il, nz: -iz / il, width: 9, inset: 10 },
      { x: outer.x, z: outer.z, nx: outer.nx, nz: outer.nz, width: 8 },
    ],
    stacks: [],
  };
}

// ---------- sea stacks and arches: signed distance fields (negative inside) ----------
export type SDF = (x: number, y: number, z: number) => number;

export function strata(y: number, seed: number) {
  // harder beds stand out a little from softer ones
  const l = y / 6.5 + noise3(0, y / 30, 0, seed) * 0.8;
  const f = l - Math.floor(l);
  return smoothstepJS(0.7, 1, f) * 1.4 - 0.7;
}

export function bladeSDF(L: number, H: number, W: number, seed: number): SDF {
  const half = L / 2;
  return (x, y, z) => {
    const t = x / half;
    const env = Math.max(0, 1 - t * t);
    // jagged crest: a row of sharp peaks
    const pk = Math.max(0, noise3(x / 34, 0, 0, seed)) ** 1.2 * 0.45 + Math.max(0, noise3(x / 13, 3, 0, seed + 1)) * 0.12;
    const ridge = H * (0.18 + 0.82 * Math.pow(env, 0.55)) * (0.72 + pk);
    const hf = Math.min(1.2, Math.max(0, y / ridge));
    // one face sheer, the back sloping and grassed
    const wSheer = W * 0.42 * Math.pow(1 - Math.min(1, hf), 0.25);
    const wSlope = W * 0.95 * (1 - Math.min(1, hf));
    const dz = z >= 0 ? z - wSlope : -z - wSheer;
    let d = Math.max(dz * 0.9, (y - ridge) * 0.7, Math.abs(x) - half * 1.05);
    d += fbm(x / 36, y / 30, z / 36, seed + 3, 3) * 11 + fbm(x / 9, y / 7, z / 9, seed + 5, 2) * 2.4 + strata(y, seed);
    return d;
  };
}

export function archSDF(L: number, H: number, W: number, seed: number): SDF {
  const half = L / 2;
  return (x, y, z) => {
    const t = x / half;
    const topY = H * (0.62 + 0.38 * Math.cos(t * 1.25)) + Math.max(0, noise3(x / 22, 0, 0, seed)) * 14;
    const hf = Math.max(0, Math.min(1, y / topY));
    const w = W * 0.5 * (1.15 - hf * 0.45);
    let d = Math.max(Math.abs(z) - w, y - topY, Math.abs(x) - half * (1 - hf * 0.18));
    // the tunnel the sea has punched through
    const ax = (x + L * 0.06) / (L * 0.24), ay = (y + 6) / (H * 0.58);
    const tunnel = (Math.hypot(ax, ay) - 1) * Math.min(L * 0.24, H * 0.58);
    d = Math.max(d, -tunnel);
    d += fbm(x / 26, y / 24, z / 26, seed + 3, 3) * 7 + fbm(x / 8, y / 6, z / 8, seed + 5, 2) * 1.8 + strata(y, seed);
    return d;
  };
}

export function columnSDF(R: number, H: number, lean: number, seed: number): SDF {
  return (x, y, z) => {
    const hf = Math.max(0, Math.min(1, y / H));
    const ox = lean * hf * hf * H;
    const r = R * (1.12 - hf * 0.42) + (1 - smoothstepJS(-4, 6, y)) * R * 0.25;
    const ang = Math.atan2(z, x - ox);
    const crown = H * (0.9 + 0.1 * noise3(Math.cos(ang) * 2, 0, Math.sin(ang) * 2, seed + 9));
    let d = Math.max(Math.hypot(x - ox, z) - r, y - crown);
    d += fbm(x / 22, y / 26, z / 22, seed + 3, 3) * R * 0.32 + fbm(x / 7, y / 6, z / 7, seed + 5, 2) * 1.6 + strata(y, seed);
    // the wave-cut notch at the waterline
    d += 2.4 * Math.exp(-(((y - 1.2) / 2.2) ** 2));
    return d;
  };
}

/** A slender spire, many times taller than wide, bending a little as it rises, with a mossy crown. */
export function needleSDF(R: number, H: number, lean: number, seed: number): SDF {
  const ph = (seed % 97) * 0.37;
  return (x, y, z) => {
    const hf = Math.max(0, Math.min(1, y / H));
    const ox = lean * hf * hf * H + 0.035 * H * Math.sin(hf * 2.6 + ph) * hf;
    const oz = 0.03 * H * Math.sin(hf * 3.3 + ph * 1.7) * hf;
    const r = R * (1.05 - hf * 0.5) * (1 + 0.1 * Math.sin(y / 11 + ph)) + (1 - smoothstepJS(-4, 8, y)) * R * 0.35;
    const ang = Math.atan2(z - oz, x - ox);
    const crown = H * (0.92 + 0.08 * noise3(Math.cos(ang) * 2, 0, Math.sin(ang) * 2, seed + 9));
    let d = Math.max(Math.hypot(x - ox, z - oz) - r, y - crown);
    d += fbm(x / 18, y / 24, z / 18, seed + 3, 3) * R * 0.3 + fbm(x / 6, y / 5, z / 6, seed + 5, 2) * 1.3 + strata(y, seed) * 0.8;
    d += 2.0 * Math.exp(-(((y - 1.2) / 2.2) ** 2));
    return d;
  };
}

export type StackShape = { sdf: SDF; min: [number, number, number]; max: [number, number, number]; cell: number; radius: number; top: number };
/** The field, the box to mesh it in, its mesh resolution and its reach for collisions. */
export function stackShape(sp: StackPlan): StackShape {
  const [a, b, c] = sp.size;
  switch (sp.kind) {
    case "arch":
      return { sdf: archSDF(a, b, c, sp.seed), min: [-a / 2 - 25, -14, -c - 10], max: [a / 2 + 25, b + 30, c + 10], cell: Math.max(3, a / 60), radius: a / 2 + 30, top: b + 30 };
    case "blade":
      return { sdf: bladeSDF(a, b, c, sp.seed), min: [-a / 2 - 25, -14, -c * 0.7], max: [a / 2 + 25, b * 1.15, c * 1.2], cell: Math.max(3.4, a / 100), radius: a / 2 + 30, top: b * 1.15 };
    case "column": {
      const l = Math.abs(c) * b;
      return { sdf: columnSDF(a, b, c, sp.seed), min: [-2.1 * a - (c < 0 ? l : 0), -12, -2.1 * a], max: [2.1 * a + (c > 0 ? l : 0), b + 12, 2.1 * a], cell: Math.min(4.5, Math.max(2.8, a / 9)), radius: 2.1 * a + l, top: b + 12 };
    }
    case "needle": {
      const l = Math.abs(c) * b + 0.07 * b;
      return { sdf: needleSDF(a, b, c, sp.seed), min: [-1.9 * a - l, -12, -1.9 * a - 0.06 * b], max: [1.9 * a + l, b + 10, 1.9 * a + 0.06 * b], cell: Math.min(4, Math.max(2.4, a / 9)), radius: 1.9 * a + l + 0.06 * b, top: b + 10 };
    }
  }
}

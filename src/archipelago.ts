import * as THREE from "three";
import {insideCut, registerGround} from './erosion';
import { ISLAND_FIELD, makeWaterfall, rockGeometry, terrainMaterial, type Island, type RockTextures } from "./island";
import { buildIsland, gridHeight, OUT_AT_SEA, type BuiltIsland, type IslandKind } from "./islandBuild";
import type { MeshData } from "./mesher";
import { stackShape, type SDF } from "./terrain";

// Six more islands, each a different kind of land, share the home island's repeating patch of sea:
// a plateau with waterfalls ahead of the first flight, a cluster of needles, a sawtooth ridge, a
// caldera, a sheer wall and a big green highland. A worker builds them one by one and each comes
// out of the haze when it is ready. Far away they draw a light mesh, up close the detailed one.

const LAYOUT: { kind: IslandKind; seed: number; x: number; z: number }[] = [
  // centres relative to the home island's. The first flight goes through the arch toward the waterfall
  // island behind it; the sawtooth ridge stands on the horizon to the right of the title view.
  { kind: "mesa", seed: 1148, x: 5600, z: -400 },
  { kind: "ridge", seed: 1185, x: 4750, z: 3100 },
  { kind: "needles", seed: 1259, x: 300, z: -4400 },
  { kind: "caldera", seed: 1259, x: -1500, z: 4600 },
  { kind: "wall", seed: 1148, x: -5000, z: 900 },
  { kind: "highland", seed: 1296, x: -5600, z: -5200 },
];
/** the detailed mesh inside NEAR metres of an island, the light one beyond FAR */
const NEAR = 2900, FAR = 3300;
/** an island fades into the haze between these distances, so it never pops when it wraps round */
const FADE_FROM = 5100, FADE_TO = 6650;
/** seconds to come out of the haze once built */
const BIRTH = 2.5;

type Stack = { mesh:THREE.Mesh; cx: number; cz: number; yaw: number; sdf: SDF; radius: number; top: number };
type Isle = {
  b: BuiltIsland;
  group: THREE.Group;
  fine: THREE.Mesh;
  coarse: THREE.Mesh;
  stacks: Stack[];
  falls: ReturnType<typeof makeWaterfall>[];
  appear: { value: number };
  born: number;
  detailed: boolean;
};

export type IsleInfo = {
  kind: IslandKind;
  x: number;
  z: number;
  box: [number, number, number, number];
  top: number;
  /** waterfalls: world position of the lip, the way the water pours, the height it falls from */
  falls: { x: number; z: number; nx: number; nz: number; top: number }[];
};

// Indices are immutable; the elevation and shading buffers are updated on impact.
function dropArray(this: { array: unknown }) {
  this.array = null;
}
function geometry(m: MeshData) {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(m.position, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(m.normal, 3));
  g.setIndex(new THREE.BufferAttribute(m.index, 1).onUpload(dropArray as () => void));
  g.computeBoundingSphere();
  return g;
}

/** Wraps the home island with the rest of the archipelago; the result answers for all of them. */
const fallP = new THREE.Vector3();

export function createArchipelago(
  scene: THREE.Scene,
  home: Island,
  opts: {
    rockTex: RockTextures;
    rockMat: (appear: THREE.IUniform) => THREE.Material;
    sink: string;
    fog: THREE.FogExp2;
    haze: string;
  },
) {
  const time = { value: 0 };
  const base = home.group.position.clone();
  const isles: Isle[] = [];
  const lastFocus = new THREE.Vector3(base.x, 0, base.z);
  const travel = home.facing.clone();

  const wrap = (g: THREE.Group, focus: THREE.Vector3) => {
    const half = ISLAND_FIELD / 2;
    let moved = false;
    for (const k of ["x", "z"] as const) {
      const d = focus[k] - g.position[k];
      if (d > half) {
        g.position[k] += ISLAND_FIELD * Math.round(d / ISLAND_FIELD);
        moved = true;
      } else if (d < -half) {
        g.position[k] += ISLAND_FIELD * Math.round(d / ISLAND_FIELD);
        moved = true;
      }
    }
    return moved;
  };
  /** horizontal distance from a point to an island's box, 0 inside it */
  const boxDist = (s: Isle, x: number, z: number) => {
    const [x0, z0, x1, z1] = s.b.box;
    const lx = x - s.group.position.x, lz = z - s.group.position.z;
    return Math.hypot(Math.max(x0 - lx, 0, lx - x1), Math.max(z0 - lz, 0, lz - z1));
  };
  let pendingMove = false;

  const add = (i: number, b: BuiltIsland) => {
    const L = LAYOUT[i];
    const group = new THREE.Group();
    group.position.set(base.x + L.x, 0, base.z + L.z);
    wrap(group, lastFocus);
    const appear = { value: 0 };
    const mat = terrainMaterial(opts.rockTex, opts.sink, time, b.moss, appear);
    const fine = new THREE.Mesh(geometry(b.fine), mat);
    const coarse = new THREE.Mesh(geometry(b.coarse), mat);
    fine.receiveShadow = coarse.receiveShadow = true;
    fine.visible = false;
    group.add(fine, coarse);
    registerGround(group,b,mat.userData.marks,fine,coarse);

    const rockMat = opts.rockMat(appear);
    const stacks: Stack[] = [];
    for (const st of b.stacks) {
      const sp = st.plan;
      const sh = stackShape(sp);
      const mesh = new THREE.Mesh(rockGeometry(st.mesh, sp.seed), rockMat);
      mesh.position.set(sp.x, 0, sp.z);
      mesh.rotation.y = sp.yaw;
      mesh.receiveShadow = true;
      group.add(mesh);
      stacks.push({ mesh,cx: sp.x, cz: sp.z, yaw: sp.yaw, sdf: sh.sdf, radius: sh.radius, top: sh.top });
    }

    const look = { sink: opts.sink, time, fog: opts.fog, haze: opts.haze };
    const falls = b.falls.map((f) => {
      const w = makeWaterfall(new THREE.Vector3(f.x, 0, f.z), new THREE.Vector2(f.nx, f.nz).normalize(), f.top, look, f.width, (x, z) => gridHeight(b, x, z));
      group.add(w.ribbon, w.mist);
      return w;
    });

    scene.add(group);
    isles.push({ b, group, fine, coarse, stacks, falls, appear, born: -1, detailed: false });
    // rock stacks of the open sea must move off the new land
    pendingMove = true;
  };

  // ---------- building: in a worker, or a little at a time here if workers are unavailable ----------
  const done = new Set<number>();
  const onBuilt = (i: number, b: BuiltIsland) => {
    if (done.has(i)) return;
    done.add(i);
    add(i, b);
  };
  const buildHere = () => {
    const next = LAYOUT.findIndex((_, i) => !done.has(i));
    if (next < 0) return;
    onBuilt(next, buildIsland(LAYOUT[next].kind, LAYOUT[next].seed));
    setTimeout(buildHere, 250);
  };
  try {
    const worker = new Worker(new URL("./islandWorker.ts", import.meta.url), { type: "module" });
    // Queue only the next job. Aim the preload cone along the current flight path.
    const requestNext = () => {
      const target = lastFocus.clone().addScaledVector(travel, 1550);
      let next=-1, best=Infinity;
      LAYOUT.forEach((l,i)=>{
        if(done.has(i)) return;
        const delta=(d:number)=>d-Math.round(d/ISLAND_FIELD)*ISLAND_FIELD;
        const dist=Math.hypot(delta(base.x+l.x-target.x),delta(base.z+l.z-target.z));
        if(dist<best){best=dist;next=i;}
      });
      if(next<0) worker.terminate();
      else worker.postMessage({i:next,kind:LAYOUT[next].kind,seed:LAYOUT[next].seed});
    };
    worker.onmessage = (e: MessageEvent<{ i: number; island: BuiltIsland }>) => {
      onBuilt(e.data.i, e.data.island);
      requestNext();
    };
    worker.onerror = (e) => {
      e.preventDefault();
      worker.terminate();
      setTimeout(buildHere, 500);
    };
    requestNext();
  } catch {
    setTimeout(buildHere, 1500);
  }

  // ---------- questions about the ground ----------
  const groundAt = (s: Isle, x: number, z: number) => {
    const lx = x - s.group.position.x, lz = z - s.group.position.z;
    const [x0, z0, x1, z1] = s.b.box;
    if (lx < x0 - 40 || lx > x1 + 40 || lz < z0 - 40 || lz > z1 + 40) return OUT_AT_SEA;
    return gridHeight(s.b, lx, lz);
  };
  const _l = new THREE.Vector3();
  const toStack = (s: Isle, st: Stack, x: number, y: number, z: number) => {
    const lx = x - s.group.position.x - st.cx, lz = z - s.group.position.z - st.cz;
    const c = Math.cos(st.yaw), sn = Math.sin(st.yaw);
    return _l.set(c * lx - sn * lz, y, sn * lx + c * lz);
  };

  const island: Island = {
    group: home.group,
    spot: home.spot,
    facing: home.facing,
    startHeading: home.startHeading,
    moved: false,
    heightAt(x, z) {
      let h = home.heightAt(x, z);
      for (const s of isles) h = Math.max(h, groundAt(s, x, z));
      return h;
    },
    nearestFall(p, out) {
      let best = home.nearestFall(p, out);
      for (const s of isles)
        for (const f of s.falls) {
          const d = f.nearest(p, fallP);
          if (d < best) {
            best = d;
            out.copy(fallP);
          }
        }
      return best;
    },
    collide(p, r, n) {
      let best = home.collide(p, r, n);
      for (const s of isles) {
        if (boxDist(s, p.x, p.z) > r + 10 || p.y - r > s.b.top + 10) continue;
        // ground and cliffs
        const h = groundAt(s, p.x, p.z);
        if (h > -40 && p.y - r < h + 30) {
          const e = 3;
          const gx = (groundAt(s, p.x + e, p.z) - groundAt(s, p.x - e, p.z)) / (2 * e);
          const gz = (groundAt(s, p.x, p.z + e) - groundAt(s, p.x, p.z - e)) / (2 * e);
          const inv = 1 / Math.hypot(gx, 1, gz);
          const dist = (p.y - h) * inv;
          if (dist < r && r - dist > best) {
            best = r - dist;
            n.set(-gx * inv, inv, -gz * inv);
          }
        }
        // the sea stacks
        for (const st of s.stacks) {
          const wx = s.group.position.x + st.cx, wz = s.group.position.z + st.cz;
          if (Math.abs(p.x - wx) > st.radius + r || Math.abs(p.z - wz) > st.radius + r || p.y > st.top + r) continue;
          const q = toStack(s, st, p.x, p.y, p.z);
          if(insideCut(st.mesh,q,r)) continue;
          const qx = q.x, qy = q.y, qz = q.z;
          const d = st.sdf(qx, qy, qz) - 1;
          if (d >= r || r - d <= best) continue;
          const e = 1.5;
          const gx = st.sdf(qx + e, qy, qz) - st.sdf(qx - e, qy, qz);
          const gy = st.sdf(qx, qy + e, qz) - st.sdf(qx, qy - e, qz);
          const gz = st.sdf(qx, qy, qz + e) - st.sdf(qx, qy, qz - e);
          const c = Math.cos(st.yaw), sn = Math.sin(st.yaw);
          const wgx = c * gx + sn * gz, wgz = -sn * gx + c * gz;
          const l = Math.hypot(wgx, gy, wgz) || 1;
          best = r - d;
          n.set(wgx / l, gy / l, wgz / l);
        }
      }
      return best;
    },
    solid(p) {
      if (home.solid(p)) return true;
      for (const s of isles) {
        if (boxDist(s, p.x, p.z) > 0 || p.y > s.b.top) continue;
        if (p.y < groundAt(s, p.x, p.z)) return true;
        for (const st of s.stacks) {
          const wx = s.group.position.x + st.cx, wz = s.group.position.z + st.cz;
          if (Math.abs(p.x - wx) > st.radius || Math.abs(p.z - wz) > st.radius || p.y > st.top) continue;
          const q = toStack(s, st, p.x, p.y, p.z);
          if (!insideCut(st.mesh,q) && st.sdf(q.x, q.y, q.z) < 1.5) return true;
        }
      }
      return false;
    },
    excludes(x, z, r) {
      if (home.excludes(x, z, r)) return true;
      for (const s of isles) if (boxDist(s, x, z) < r + 60) return true;
      return false;
    },
    update(t, focus, view) {
      home.update(t, focus, view);
      if (focus.distanceToSquared(lastFocus)>.001) travel.subVectors(focus,lastFocus).setY(0).normalize();
      lastFocus.copy(focus);
      time.value = t;
      let moved = home.moved || pendingMove;
      pendingMove = false;
      for (const s of isles) {
        if (wrap(s.group, focus)) moved = true;
        // real time, so an island also finishes appearing while the game is paused
        const now = performance.now() / 1000;
        if (s.born < 0) s.born = now;
        const d = boxDist(s, focus.x, focus.z);
        const birth = Math.min(1, (now - s.born) / BIRTH);
        const far = 1 - THREE.MathUtils.smoothstep(d, FADE_FROM, FADE_TO);
        s.appear.value = birth * birth * (3 - 2 * birth) * far;
        s.group.visible = far > 0;
        if (!s.group.visible) continue;
        if (s.detailed ? d > FAR : d < NEAR) s.detailed = !s.detailed;
        s.fine.visible = s.detailed;
        s.coarse.visible = !s.detailed;
        for (const f of s.falls) f.update(t, focus);
      }
      island.moved = moved;
    },
  };

  const info = (): IsleInfo[] =>
    isles.map((s) => ({
      kind: s.b.kind,
      x: s.group.position.x,
      z: s.group.position.z,
      box: s.b.box,
      top: s.b.top,
      falls: s.b.falls.map((f) => ({ x: s.group.position.x + f.x, z: s.group.position.z + f.z, nx: f.nx, nz: f.nz, top: f.top })),
    }));
  return { island, info, built: () => isles.length };
}

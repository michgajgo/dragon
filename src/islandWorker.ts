import { buildIsland, transferables, type IslandKind } from "./islandBuild";

type Job = { i: number; kind: IslandKind; seed: number };
const ctx = self as unknown as Worker;

ctx.onmessage = (e: MessageEvent<Job>) => {
  const { i, kind, seed } = e.data;
  const island = buildIsland(kind, seed);
  ctx.postMessage({ i, island }, transferables(island));
};

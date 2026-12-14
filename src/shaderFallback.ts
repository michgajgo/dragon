import * as THREE from "three";

// Safari (iPad, Mac) turns every shader into Metal code when it links, and can refuse one that works
// everywhere else. A custom material registers simpler steps of itself here (the define FALLBACK_STEP
// switches parts of its shader off); when its program fails to link, the next step is used, so the
// rocks or the grass never just vanish, and the console names the material and step that failed.
type Entry = { mats: THREE.Material[]; step: number; max: number; apply?: (m: THREE.Material, step: number) => void };
const entries = new Map<string, Entry>();

function setStep(m: THREE.Material, e: Entry) {
  const sm = m as THREE.MeshStandardMaterial;
  sm.defines = { ...sm.defines, FALLBACK_STEP: e.step };
  e.apply?.(m, e.step);
}

/** `max`: the last step, usually the plain material with its custom shader code dropped (done in `apply`). */
export function fallbackSteps(mat: THREE.Material, max: number, apply?: (m: THREE.Material, step: number) => void) {
  let e = entries.get(mat.name);
  if (!e) entries.set(mat.name, (e = { mats: [], step: 0, max, apply }));
  e.mats.push(mat);
  setStep(mat, e);
}

export function watchShaders(renderer: THREE.WebGLRenderer) {
  renderer.debug.onShaderError = (gl, program, vs, fs) => {
    if (gl.isContextLost()) return; // handled by the canvas's context recovery path
    const src = gl.getShaderSource(fs) || gl.getShaderSource(vs) || "";
    const name = /#define SHADER_NAME (\S+)/.exec(src)?.[1] ?? /#define SHADER_TYPE (\S+)/.exec(src)?.[1] ?? "unknown";
    const step = Number(/#define FALLBACK_STEP (\d+)/.exec(src)?.[1] ?? -1);
    const log = (gl.getProgramInfoLog(program) || gl.getShaderInfoLog(fs) || gl.getShaderInfoLog(vs) || "").trim();
    const ua = navigator.userAgent;
    const who = `${/iPad|iPhone|Macintosh|Android|Windows|Linux/.exec(ua)?.[0] ?? ""} ${/Version\/[\d.]+|Chrome\/\d+|Firefox\/\d+/.exec(ua)?.[0] ?? ""}`;
    console.error(`shader failed: ${name} step ${step} (${who}) ${log.slice(0, 200)}`);
    const e = entries.get(name);
    if (!e || step !== e.step || e.step >= e.max) return;
    e.step++;
    for (const m of e.mats) {
      setStep(m, e);
      m.needsUpdate = true;
    }
  };
}

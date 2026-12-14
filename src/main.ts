import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { createWorld, FOG_COLOR, FOG_DENSITY } from "./world";
import { addSaddleGrip, loadDragon, loadRider, type Dragon } from "./models";
import { Controls, type SteerMode } from "./controls";
import { Blasts } from "./blasts";
import { Sound } from "./audio";
import { Quality } from "./quality";
import { createWanderer } from "./wanderer";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("scene");
const qs = new URLSearchParams(location.search);
const debugView = qs.get("view");
const debugPose = qs.get("pose");
// iPads with a keyboard or trackpad report a fine pointer, so any touch screen counts
const isTouch = matchMedia("(any-pointer: coarse)").matches || navigator.maxTouchPoints > 0;
document.body.classList.toggle("touch", isTouch);

let toastTimer = 0;
function toast(msg: string, ms = 3400) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("show"), ms);
}
window.addEventListener("error", (e) => {
  console.error(e.error ?? e.message);
  toast("문제가 생겼어요. 화면을 새로 고쳐 주세요", 6000);
});
window.addEventListener("unhandledrejection", (e) => {
  console.error(e.reason);
  e.preventDefault();
});

// ---------- settings (kept in this browser) ----------
type Settings = { mode: SteerMode; sens: number; invert: boolean; bright: number; muted: boolean; music: boolean };
const DEFAULTS: Settings = { mode: "auto", sens: 0.5, invert: false, bright: 0.45, muted: false, music: true };
function loadSettings(): Settings {
  try {
    const s = JSON.parse(localStorage.getItem("dragon-settings") ?? "{}");
    const legacyMuted = localStorage.getItem("dragon-muted") === "1";
    return { ...DEFAULTS, muted: legacyMuted, ...s };
  } catch {
    return { ...DEFAULTS };
  }
}
const settings = loadSettings();
function saveSettings() {
  try {
    localStorage.setItem("dragon-settings", JSON.stringify(settings));
  } catch {
    /* private mode */
  }
}

// ---------- renderer: HDR scene with 4x MSAA, bloom on the brightest light, then tone mapping ----------
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, stencil: false, powerPreference: "high-performance" });
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const applyBrightness = () => {
  renderer.toneMappingExposure = THREE.MathUtils.lerp(0.36, 0.82, settings.bright);
};
applyBrightness();

// iPads drop the 3D context when memory runs short; come back with a fresh page instead of a frozen one
canvas.addEventListener("webglcontextlost", (e) => {
  e.preventDefault();
  // stop drawing: the island meshes keep no CPU copy, so a restored context could not re-upload them
  renderer.setAnimationLoop(null);
  toast("화면을 다시 준비하고 있어요…", 8000);
});
canvas.addEventListener("webglcontextrestored", () => location.reload());

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.3, 26000);

const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.24, 0.55, 1.25);
composer.addPass(bloom);
composer.addPass(new OutputPass());

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  composer.setSize(w, h);
}
const quality = new Quality((ratio) => {
  renderer.setPixelRatio(ratio);
  composer.setPixelRatio(ratio);
  resize();
}, Number(qs.get("scale")) || 0);
window.addEventListener("resize", resize);

const world = createWorld(scene, renderer);
const controls = new Controls(canvas);
const blasts = new Blasts(scene, world.spray, FOG_COLOR, FOG_DENSITY);
const sound = new Sound();

// ---------- the traveller on the headland, holding out the title menu ----------
const wanderer = createWanderer();
{
  const isl = world.island;
  wanderer.root.position.copy(isl.spot).sub(isl.group.position);
  wanderer.root.rotation.y = Math.atan2(isl.facing.x, isl.facing.z);
  isl.group.add(wanderer.root);
}
const boardEl = $("title-board");
const titleCam = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), blend: 1 };

// ---------- player ----------
const player = new THREE.Object3D(); // position + heading
scene.add(player);
const body = new THREE.Group(); // banks and pitches, the dragon hangs under it
player.add(body);
let dragon: Dragon | null = null;
let riderRoot: THREE.Object3D | null = null;
let riderBaseY = 0;
/** the rider's arms and the two points on the saddle grip its hands hold */
let riderHold: { arms: Awaited<ReturnType<typeof loadRider>>["arms"]; grips: [THREE.Vector3, THREE.Vector3]; space: THREE.Object3D } | null = null;
const BELLY = 1.25; // dragon centre to belly

const flight = {
  heading: 0,
  pitch: 0,
  bank: 0,
  speed: 36,
  flap: 0.4,
  phase: 0,
  mouth: 0,
  shake: 0,
  splashCd: 0,
  charge: 0,
  recoil: 0,
  recoilV: 0,
  punch: 0,
};
function resetFlight() {
  player.position.set(0, 30, 0);
  Object.assign(flight, { heading: world.island.startHeading, pitch: 0, bank: 0, speed: 36, flap: 0.4, mouth: 0, shake: 0, charge: 0, recoil: 0, recoilV: 0, punch: 0 });
}
resetFlight();

// Models stream in while the scene already runs; their shaders compile off to the side so the frame never stalls.
Promise.all([loadDragon(() => {}), loadRider(() => {})])
  .then(async ([d, rider]) => {
    const riderScale = d.length / 5.6 / 1.83;
    rider.root.scale.setScalar(riderScale);
    rider.root.position.copy(d.saddle);
    rider.root.position.y += 0.05 * riderScale;
    riderBaseY = rider.root.position.y;
    rider.root.rotation.x = THREE.MathUtils.degToRad(18);
    d.root.add(rider.root);
    riderRoot = rider.root;
    if (debugPose !== "rest") {
      riderHold = { arms: rider.arms, grips: addSaddleGrip(d, rider.root, rider.mesh), space: d.root };
      rider.arms.reach(riderHold.grips, d.root);
    }
    d.root.traverse((o) => o.layers.set(1));
    body.add(d.root);
    try {
      await renderer.compileAsync(scene, camera);
    } catch {
      /* compiles on first draw instead */
    }
    d.root.traverse((o) => o.layers.set(0));
    dragon = d;
    setTimeout(() => quality.start(), 1500);
  })
  .catch((err) => {
    console.error(err);
    toast("드래곤을 불러오지 못했어요. 화면을 새로 고쳐 주세요", 10000);
  });

// ---------- screens: title → play ⇄ pause, settings over either ----------
let lastInputKey = false;
window.addEventListener("keydown", () => (lastInputKey = true), { capture: true });
window.addEventListener("pointerdown", () => (lastInputKey = false), { capture: true });

type Screen = "title" | "play" | "pause";
let screen: Screen = "title";
let started = false;
const titleEl = $("title");
const hud = $("hud");
const pauseEl = $("pause-menu");
const settingsEl = $("settings");
const stickEl = $("stick");

function activeMenu(): HTMLElement | null {
  if (!settingsEl.hidden) return null;
  if (!pauseEl.hidden) return pauseEl;
  if (screen === "title") return titleEl;
  return null;
}
function menuItems(menu: HTMLElement) {
  return [...menu.querySelectorAll<HTMLButtonElement>(".menu-item")].filter((b) => !b.disabled);
}
function select(menu: HTMLElement, idx: number) {
  const items = menuItems(menu);
  if (!items.length) return;
  const i = (idx + items.length) % items.length;
  menu.querySelectorAll(".menu-item").forEach((b) => b.classList.remove("sel"));
  items[i].classList.add("sel");
  items[i].focus({ preventScroll: true });
}

function refreshHud() {
  const playing = screen === "play" && settingsEl.hidden;
  controls.enabled = playing;
  stickEl.hidden = !(isTouch && playing && controls.wantsStick);
  if (stickEl.hidden || !playing) controls.releaseStick();
  $("recal").hidden = !(playing && controls.usingTilt);
}

function setScreen(s: Screen) {
  screen = s;
  document.body.classList.toggle("on-title", s === "title");
  if (s === "title") {
    titleEl.hidden = false;
    titleEl.classList.remove("leaving");
    ($("menu-continue") as HTMLButtonElement).disabled = !started;
    select(titleEl, 0);
  } else if (!titleEl.hidden) {
    titleEl.classList.add("leaving");
    setTimeout(() => {
      if (screen !== "title") titleEl.hidden = true;
    }, 700);
  }
  hud.hidden = s === "title";
  pauseEl.hidden = s !== "pause";
  sound.setMusicLevel(s === "title" ? 0.55 : s === "pause" ? 0.3 : 0.34);
  if (s === "pause") select(pauseEl, 0);
  if (s !== "play") {
    controls.fire = controls.boost = false;
    document.querySelectorAll(".action.on").forEach((b) => b.classList.remove("on"));
  }
  refreshHud();
}

function startPlay(fresh: boolean) {
  if (fresh) resetFlight();
  // leaving the title: the camera swoops from the traveller down to the dragon (a cut if it is far away)
  if (screen === "title" && !debugView) titleCam.blend = titleCam.pos.distanceTo(player.position) < 1500 ? 0 : 1;
  const first = !started;
  started = true;
  setScreen("play");
  controls.resetView();
  if (!first && !fresh) return;
}

function openSettings() {
  syncSettingsUI();
  settingsEl.hidden = false;
  refreshHud();
  if (lastInputKey) settingsEl.querySelector<HTMLElement>(".seg button[aria-checked='true'], .row:not([hidden]) input")?.focus({ preventScroll: true });
}
function closeSettings() {
  settingsEl.hidden = true;
  refreshHud();
  const m = activeMenu();
  if (m) select(m, menuItems(m).findIndex((b) => b.dataset.act === "settings"));
}

function act(name: string | undefined) {
  sound.unlock();
  controls.requestTilt();
  switch (name) {
    case "new":
      startPlay(true);
      break;
    case "continue":
    case "resume":
      startPlay(false);
      break;
    case "settings":
      openSettings();
      break;
    case "title":
      setScreen("title");
      break;
  }
}

for (const menu of [titleEl, pauseEl]) {
  menu.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".menu-item");
    if (b && !b.disabled) act(b.dataset.act);
  });
  menu.addEventListener("pointerover", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".menu-item");
    if (b && !b.disabled) select(menu, menuItems(menu).indexOf(b));
  });
}
$("pause").addEventListener("click", () => setScreen("pause"));
$("settings-close").addEventListener("click", closeSettings);
settingsEl.addEventListener("click", (e) => {
  if (e.target === settingsEl) closeSettings();
});

window.addEventListener("keydown", (e) => {
  if (!settingsEl.hidden) {
    if (e.code === "Escape") closeSettings();
    return;
  }
  const menu = activeMenu();
  if (menu) {
    const items = menuItems(menu);
    const cur = items.findIndex((b) => b.classList.contains("sel"));
    if (e.code === "ArrowDown" || e.code === "KeyS") {
      e.preventDefault();
      select(menu, cur + 1);
    } else if (e.code === "ArrowUp" || e.code === "KeyW") {
      e.preventDefault();
      select(menu, cur - 1);
    } else if (e.code === "Enter" || e.code === "Space") {
      e.preventDefault();
      act(items[Math.max(0, cur)]?.dataset.act);
    } else if (e.code === "Escape" && screen === "pause") setScreen("play");
    return;
  }
  if (screen === "play" && (e.code === "Escape" || e.code === "KeyP")) setScreen("pause");
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && screen === "play") setScreen("pause");
});

// ---------- settings panel ----------
const modeBtns = [...settingsEl.querySelectorAll<HTMLButtonElement>("[data-mode]")];
const sensEl = $<HTMLInputElement>("set-sens");
const invertEl = $<HTMLInputElement>("set-invert");
const brightEl = $<HTMLInputElement>("set-bright");
const soundSetEl = $<HTMLInputElement>("set-sound");
const musicSetEl = $<HTMLInputElement>("set-music");
if (!isTouch) {
  $("row-mode").hidden = true;
  sensEl.closest(".row")!.toggleAttribute("hidden", true);
}
function syncSettingsUI() {
  for (const b of modeBtns) b.setAttribute("aria-checked", String(b.dataset.mode === settings.mode));
  sensEl.value = String(settings.sens);
  invertEl.checked = settings.invert;
  brightEl.value = String(settings.bright);
  soundSetEl.checked = !settings.muted;
  musicSetEl.checked = settings.music;
}
function applySettings() {
  controls.mode = settings.mode;
  controls.sensitivity = settings.sens;
  controls.invert = settings.invert;
  applyBrightness();
  setMuted(settings.muted);
  sound.setMusic(settings.music);
  refreshHud();
}
for (const b of modeBtns) {
  b.addEventListener("click", () => {
    settings.mode = b.dataset.mode as SteerMode;
    if (settings.mode === "tilt" && !controls.hasTilt) {
      controls.requestTilt();
    }
    syncSettingsUI();
    applySettings();
    saveSettings();
  });
}
sensEl.addEventListener("input", () => {
  settings.sens = Number(sensEl.value);
  applySettings();
  saveSettings();
});
invertEl.addEventListener("change", () => {
  settings.invert = invertEl.checked;
  applySettings();
  saveSettings();
});
brightEl.addEventListener("input", () => {
  settings.bright = Number(brightEl.value);
  applySettings();
  saveSettings();
});
soundSetEl.addEventListener("change", () => {
  settings.muted = !soundSetEl.checked;
  applySettings();
  saveSettings();
});
musicSetEl.addEventListener("change", () => {
  settings.music = musicSetEl.checked;
  sound.unlock();
  applySettings();
  saveSettings();
});

// ---------- input, sound ----------
controls.autoTilt();
controls.attachStick(stickEl);
controls.onTilt = () => refreshHud();
const unlockSound = () => sound.unlock();
for (const ev of ["pointerup", "touchend", "keydown", "click"]) window.addEventListener(ev, unlockSound, { passive: true });
const askTilt = () => controls.requestTilt();
for (const ev of ["touchend", "click"]) window.addEventListener(ev, askTilt, { passive: true });

$("recal").addEventListener("click", () => controls.calibrate());

const soundBtn = $("sound");
function setMuted(m: boolean) {
  sound.setMuted(m);
  soundBtn.classList.toggle("muted", m);
  soundBtn.setAttribute("aria-label", m ? "소리 켜기" : "소리 끄기");
}
soundBtn.addEventListener("click", () => {
  settings.muted = !settings.muted;
  applySettings();
  saveSettings();
});

const hold = (id: string, key: "boost" | "fire") => {
  const el = $(id);
  const on = (e: PointerEvent) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    controls[key] = true;
    el.classList.add("on");
  };
  const off = () => {
    controls[key] = false;
    el.classList.remove("on");
  };
  el.addEventListener("pointerdown", on);
  el.addEventListener("pointerup", off);
  el.addEventListener("pointercancel", off);
  el.addEventListener("contextmenu", (e) => e.preventDefault());
};
hold("boost", "boost");
hold("fire", "fire");
const fireBtn = $("fire");

blasts.onImpact = (p, onWater, power) => {
  if (onWater) {
    sound.splash(p, 1.2 + power * 0.6);
    sound.boom(p, 0.5 + power * 0.4);
  } else {
    sound.boom(p, 0.8 + power * 0.5);
    sound.crumble(p, 0.6 + power * 0.6);
  }
};
blasts.onShake = (a) => {
  flight.shake = Math.max(flight.shake, a);
};

// ---------- loop ----------
const clock = new THREE.Clock();
const fwd = new THREE.Vector3(0, 0, 1);
const tmp = new THREE.Vector3();
const tmp2 = new THREE.Vector3();
const tipWet = { tipL: 0, tipR: 0 };
const tipL = new THREE.Vector3();
const tipR = new THREE.Vector3();
const skimAt = new THREE.Vector3();
const fallAt = new THREE.Vector3();
const camLook = new THREE.Vector3();
const mouthW = new THREE.Vector3();
const carrier = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const cam = { heading: 0, dist: 15 };
let t = 0; // game time: sums the clamped frame steps so a stalled tab resumes where it left off
const waterAt = (x: number, z: number) => world.ocean.heightAt(x, z, t);
let fireCooldown = 0;
let fireWasHeld = false;
let lastHud = 0;
let lastStroke = 0;

const clamp = THREE.MathUtils.clamp;
const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

// ---------- title: an over-the-shoulder shot of the traveller on the headland, as in the sketch ----------
const camLocal = new THREE.Vector3();
const lookLocal = new THREE.Vector3();
const handPx = new THREE.Vector3();
let boardX = -1;
let boardY = -1;
const lerpV = (a: [number, number, number], b: [number, number, number], k: number, out: THREE.Vector3) =>
  out.set(a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k);

function titleFrame(dt: number, dtReal: number) {
  body.visible = false;
  wanderer.update(t);
  const w = wanderer.root;
  w.updateMatrixWorld();
  const W = window.innerWidth;
  const H = window.innerHeight;
  // portrait screens pull back so the figure still fits on the right
  const k = THREE.MathUtils.smoothstep(W / H, 0.62, 1.25);
  lerpV([0.55, 1.9, -2.6], [0.62, 1.78, -1.55], k, camLocal);
  lerpV([0.2, 0.75, 6.5], [0.38, 0.67, 3.32], k, lookLocal);
  camLocal.x += Math.sin(t * 0.23) * 0.035;
  camLocal.y += Math.sin(t * 0.31) * 0.02;
  camera.position.copy(w.localToWorld(camLocal));
  camera.up.copy(UP);
  camera.lookAt(w.localToWorld(lookLocal));
  camera.fov = 50;
  camera.updateProjectionMatrix();
  titleCam.pos.copy(camera.position);
  titleCam.quat.copy(camera.quaternion);

  // the menu board hangs from the traveller's outstretched hand
  w.localToWorld(handPx.copy(wanderer.hand.position)).project(camera);
  const bw = boardEl.offsetWidth;
  const bh = boardEl.offsetHeight;
  const hx = (handPx.x * 0.5 + 0.5) * W;
  const hy = (-handPx.y * 0.5 + 0.5) * H;
  const x = clamp(hx - bw * 0.4, 12, W - bw - 12);
  const y = clamp(hy + 2, H * 0.28, H - bh - 40);
  if (Math.abs(x - boardX) > 0.5 || Math.abs(y - boardY) > 0.5) {
    boardX = x;
    boardY = y;
    boardEl.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
  }

  sound.listen(camera);
  skimAt.copy(world.island.spot);
  sound.update(dtReal, 30, false, 70, 0, skimAt);
  sound.waterfall(dtReal, fallAt, world.island.nearestFall(camera.position, fallAt));
  world.update(dt, t, world.island.spot);
  composer.render(dtReal);
}

function step() {
  quality.tick(performance.now());
  const dtReal = Math.min(clock.getDelta(), 0.05);
  // the world keeps moving gently behind the menus, but the game stops on pause
  const dt = screen === "pause" ? 0 : dtReal;
  t += dt;
  world.spray.time = t;
  controls.update(dtReal);
  if (screen === "title") {
    titleFrame(dt, dtReal);
    return;
  }
  body.visible = true;

  const rollIn = controls.roll;
  const pitchIn = controls.pitch;
  const boosting = controls.boost || controls.keyBoost();

  // flight model: positive bank = right wing down; heading decreases toward screen-right (-X)
  flight.bank += (rollIn * 0.85 - flight.bank) * (1 - Math.exp(-dt * 3));
  flight.heading += -flight.bank * dt * 0.95 * (flight.speed / 34);
  flight.pitch += (pitchIn * 0.6 - flight.pitch) * (1 - Math.exp(-dt * 2.6));
  const targetSpeed = boosting ? 62 : 34 - flight.pitch * 14;
  flight.speed += (targetSpeed - flight.speed) * (1 - Math.exp(-dt * (boosting ? 1.4 : 0.8)));

  fwd.set(Math.sin(flight.heading) * Math.cos(flight.pitch), Math.sin(flight.pitch), Math.cos(flight.heading) * Math.cos(flight.pitch));
  player.position.addScaledVector(fwd, flight.speed * dt);
  const px = player.position.x;
  const pz = player.position.z;

  // the sea: the belly may dip in, the ceiling sits above the clouds
  const water = world.ocean.heightAt(px, pz, t);
  const vDown = -fwd.y * flight.speed;
  // The dragon can plunge in up to its back: the sea drags at it and floats it back up, nose rising,
  // instead of acting like a floor it bounces off.
  const sub = clamp((water + BELLY - player.position.y) / (BELLY + 0.7), 0, 1);
  if (sub > 0) {
    flight.speed -= sub * dt * 16;
    player.position.y += sub * sub * dt * 7;
    const lift = 0.1 + sub * 0.25;
    if (flight.pitch < lift) flight.pitch += (lift - flight.pitch) * (1 - Math.exp(-dt * (1.5 + sub * 4)));
  }
  if (player.position.y < water - 0.7) player.position.y = water - 0.7;
  if (player.position.y > 650) {
    player.position.y = 650;
    if (flight.pitch > 0) flight.pitch *= 0.6;
  }
  const clear = player.position.y - BELLY - water;
  const skim = clamp(1 - clear / 1.6, 0, 1);
  flight.speed -= skim * dt * 5;
  skimAt.set(px - fwd.x * 1.5, water, pz - fwd.z * 1.5);
  if (dt > 0) world.spray.skim("body", skimAt, fwd, flight.speed, skim, dt, 1.7);

  if (sub > 0.15 && dt > 0) world.spray.skim("bow", tmp.set(px + fwd.x * 2.5, water, pz + fwd.z * 2.5), fwd, flight.speed, sub * 1.6, dt, 2.4);
  flight.splashCd -= dt;
  if (clear < 0 && vDown > 3 && flight.splashCd <= 0) {
    const power = clamp(vDown / 12, 0.5, 1.9);
    tmp.set(px, water, pz);
    world.spray.splash(tmp, power);
    sound.splash(tmp, power);
    flight.shake = Math.max(flight.shake, 0.35 * power);
    flight.splashCd = 0.8;
  }

  // sea stacks push you away on contact
  for (const r of world.rocks) {
    const dx = px - r.pos.x;
    const dz = pz - r.pos.z;
    const reach = r.radius + 3.2;
    if (Math.abs(dx) > reach || Math.abs(dz) > reach || player.position.y > r.height + 3) continue;
    const d = Math.hypot(dx, dz);
    if (d >= reach) continue;
    const nx = dx / (d || 1);
    const nz = dz / (d || 1);
    const away = Math.atan2(nx, nz);
    player.position.x = r.pos.x + nx * reach;
    player.position.z = r.pos.z + nz * reach;
    flight.heading += Math.sign(Math.sin(away - flight.heading)) * 0.8;
    flight.speed *= 0.6;
    if (flight.shake < 0.2) sound.thud(player.position, clamp(flight.speed / 45, 0.45, 1.3));
    flight.shake = 1;
  }
  // cliffs, slopes and the great stacks: glance off the face, losing speed
  const pen = world.island.collide(player.position, 2.4, tmp);
  if (pen > 0) {
    player.position.addScaledVector(tmp, pen);
    const into = fwd.dot(tmp);
    if (into < 0) {
      const v = tmp2.copy(fwd).addScaledVector(tmp, -into * 1.5).normalize();
      flight.heading = Math.atan2(v.x, v.z);
      flight.pitch = Math.asin(clamp(v.y, -0.9, 0.9));
      flight.speed *= 1 + into * 0.45;
      if (into < -0.25) {
        if (flight.shake < 0.2) sound.thud(player.position, clamp(-into * 1.3, 0.35, 1.3) * clamp(flight.speed / 40, 0.6, 1.2));
        flight.shake = Math.max(flight.shake, 0.4 - into * 0.6);
      } else if (into < -0.08 && flight.shake < 0.05) {
        sound.scrape(player.position, -into * 3);
        flight.shake = Math.max(flight.shake, 0.12);
      }
    }
  }
  flight.shake = Math.max(0, flight.shake - dtReal * 1.8);

  // recoil: a damped spring that throws the dragon back a little when it fires
  flight.recoilV += (-flight.recoil * 90 - flight.recoilV * 12) * dt;
  flight.recoil += flight.recoilV * dt;

  player.rotation.set(0, flight.heading, 0);
  body.rotation.set(-flight.pitch * 0.9 - flight.recoil * 0.25, 0, flight.bank, "YXZ");
  body.position.set(0, Math.sin(t * 2.3) * 0.15, -flight.recoil);

  // ---------- plasma: hold to build it up, release to fire ----------
  carrier.copy(fwd).multiplyScalar(flight.speed);
  fireCooldown -= dt;
  const fireHeld = screen === "play" && (controls.fire || controls.keyFire());
  if (dragon) dragon.root.localToWorld(mouthW.copy(dragon.mouth));
  if (fireHeld && fireCooldown <= 0 && dragon) {
    flight.charge = Math.min(1, flight.charge + dt / 0.75);
    flight.mouth = Math.max(flight.mouth, 0.35 + flight.charge * 0.5);
    blasts.charging(mouthW, carrier, flight.charge, dt);
    sound.charge(mouthW, flight.charge);
  } else if (fireWasHeld && flight.charge > 0 && dragon) {
    const power = 0.25 + flight.charge * 0.75;
    blasts.fire(mouthW, fwd, carrier, power);
    sound.chargeEnd();
    sound.launch(mouthW, power);
    flight.mouth = 1;
    flight.recoilV += 4 + power * 9;
    flight.speed -= 2 + power * 4;
    flight.shake = Math.max(flight.shake, 0.12 + power * 0.3);
    flight.punch = 1;
    flight.charge = 0;
    fireCooldown = 0.35;
  } else if (flight.charge > 0 && !fireHeld) {
    flight.charge = 0;
    blasts.stopCharging();
    sound.chargeEnd();
  }
  fireWasHeld = fireHeld;
  fireBtn.style.setProperty("--charge", flight.charge.toFixed(3));
  flight.mouth = Math.max(0, flight.mouth - dt * 2.2);
  flight.punch = Math.max(0, flight.punch - dtReal * 3);

  // Wings: beat harder when climbing or boosting, glide when diving. The phase is integrated, so a
  // change in tempo bends the rhythm smoothly instead of jumping.
  const flapTarget = clamp(0.35 + pitchIn * 0.45 + (boosting ? 0.4 : 0) - Math.max(0, -pitchIn) * 0.3, 0.08, 0.92);
  flight.flap += (flapTarget - flight.flap) * (1 - Math.exp(-dt * 1.3));
  flight.phase += (5.0 + flight.flap * 1.8) * dt;
  if (debugPose !== "rest") {
    dragon?.animate({
      t: debugPose === "freeze" ? 0 : t,
      phase: debugPose === "freeze" ? 0 : flight.phase,
      flap: flight.flap,
      glide: 1 - flight.flap,
      bank: flight.bank,
      mouthOpen: Math.min(1, flight.mouth * 1.6),
      climb: flight.pitch,
    });
  }

  // Rider: rides the wingbeat a beat late, leans into turns, tucks down on boost and rocks back on a shot
  if (riderRoot && debugPose !== "rest") {
    const ph = debugPose === "freeze" ? 0 : flight.phase;
    const beat = Math.sin(ph - 1.1);
    const amp = 0.4 + flight.flap * 0.6;
    const boostLean = boosting ? 1 : 0;
    riderRoot.userData.tuck = (riderRoot.userData.tuck ?? 0) + (boostLean - (riderRoot.userData.tuck ?? 0)) * (1 - Math.exp(-dt * 3));
    const tuck = riderRoot.userData.tuck as number;
    riderRoot.position.y = riderBaseY + beat * 0.035 * amp - tuck * 0.03;
    riderRoot.rotation.set(
      THREE.MathUtils.degToRad(18 + tuck * 14 + beat * 2.2 * amp) - flight.recoil * 0.6 + flight.pitch * 0.15,
      -flight.bank * 0.08,
      flight.bank * 0.16,
    );
    if (riderHold) riderHold.arms.reach(riderHold.grips, riderHold.space);
  }

  // wingtips
  if (dragon) dragon.wingTips(tipL, tipR);
  else {
    tmp.crossVectors(fwd, UP).normalize();
    tipL.copy(player.position).addScaledVector(tmp, -5);
    tipR.copy(player.position).addScaledVector(tmp, 5);
  }
  let tipSkim = 0;
  if (dt > 0) {
    for (const [tip, key] of [[tipL, "tipL"], [tipR, "tipR"]] as const) {
      const hw = world.ocean.heightAt(tip.x, tip.z, t);
      const s = clamp(1 - (tip.y - hw) / 0.7, 0, 2.2);
      if (s > 0) {
        world.spray.skim(key, tmp.set(tip.x, hw, tip.z), fwd, flight.speed, s * 0.85, dt, 0.5 + Math.max(0, s - 1) * 0.6);
        tipSkim = Math.max(tipSkim, Math.min(1, s));
        // the wing cutting in: a burst of spray right away, not only the trail behind it
        if (tipWet[key] < 0.5 && s > 0.8) {
          world.spray.splash(tmp, 0.35 + Math.min(1, flight.speed / 60) * 0.4);
          sound.splash(tmp, 0.5);
        }
      }
      tipWet[key] = s;
    }
    const drag = Math.max(0, tipWet.tipR - 0.5) - Math.max(0, tipWet.tipL - 0.5);
    flight.heading -= drag * dt * 0.35;
    flight.speed -= (Math.max(0, tipWet.tipL - 0.5) + Math.max(0, tipWet.tipR - 0.5)) * dt * 3;
  }

  // each downstroke: a whoosh from both wings, and air hitting the water when flying low
  const stroke = Math.floor((flight.phase - Math.PI / 2) / (Math.PI * 2));
  if (stroke !== lastStroke) {
    lastStroke = stroke;
    const k = 0.3 + flight.flap * 0.7;
    sound.flap(tipL, k);
    sound.flap(tipR, k);
    if (clear < 10) world.spray.downwash(tmp.set(px, water, pz), (1 - clear / 10) * k);
  }

  blasts.listener.copy(camera.position);
  blasts.update(dt, world.rocks, waterAt, world.island.solid);

  // ---------- camera ----------
  {
    // chase view you can swing 360° around the dragon
    cam.heading += wrapPi(flight.heading - cam.heading) * (1 - Math.exp(-dt * 3));
    const distTarget = (14 + Math.max(0, flight.speed - 34) * 0.14) * controls.zoom;
    cam.dist += (distTarget - cam.dist) * (1 - Math.exp(-dtReal * 2.5));
    const elev = clamp(0.25 - flight.pitch * 0.3 + controls.orbitPitch, -0.6, 1.45);
    const az = cam.heading + Math.PI + controls.orbitYaw;
    camera.position
      .set(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev))
      .multiplyScalar(cam.dist)
      .add(player.position);
    const facing = Math.max(0, Math.cos(controls.orbitYaw)) * (1 - Math.min(1, Math.abs(controls.orbitPitch)));
    camLook.copy(player.position).addScaledVector(fwd, 9 * facing);
    camLook.y += 1.5;
    camera.up.copy(UP);
    camera.lookAt(camLook);
    camera.rotateZ(-flight.bank * 0.35 * facing);
    const fovTarget = 62 + (flight.speed - 34) * 0.35 + flight.punch * 5;
    camera.fov += (fovTarget - camera.fov) * (1 - Math.exp(-dtReal * (flight.punch > 0.6 ? 14 : 2)));
  }
  if (titleCam.blend < 1) {
    // swoop from the headland down to the dragon
    titleCam.blend = Math.min(1, titleCam.blend + dtReal / 2.6);
    const b = titleCam.blend;
    const e = b * b * b * (b * (b * 6 - 15) + 10);
    camera.position.lerpVectors(titleCam.pos, camera.position, e);
    camera.quaternion.slerpQuaternions(titleCam.quat, camera.quaternion, Math.min(1, e * 1.25));
  }
  const camWater = world.ocean.heightAt(camera.position.x, camera.position.z, t);
  camera.position.y = Math.max(camera.position.y, camWater + 1.1, world.island.heightAt(camera.position.x, camera.position.z) + 2);
  if (flight.shake > 0) {
    const s = flight.shake * flight.shake;
    camera.position.x += (Math.random() - 0.5) * s * 1.2;
    camera.position.y += (Math.random() - 0.5) * s * 1.2;
    camera.rotateZ((Math.random() - 0.5) * s * 0.03);
  }
  camera.updateProjectionMatrix();

  if (debugView) {
    const offs: Record<string, [number, number, number]> = {
      side: [11, 1, 0],
      front: [0, 2, 11],
      back: [0, 3, -11],
      top: [0, 12, 0.01],
      rider: [4.5, 2.2, 3.5],
      riderb: [-2.5, 2.5, -3],
    };
    // view=rel&rel=x,y,z,tx,ty,tz,fov: any camera and aim, in metres from the dragon along its heading
    const rel = debugView === "rel" ? (new URLSearchParams(location.search).get("rel") ?? "").split(",").map(Number) : null;
    const o = rel ? (rel.slice(0, 3) as [number, number, number]) : (offs[debugView] ?? offs.side);
    camera.position.copy(player.position).add(tmp.set(...o).applyAxisAngle(UP, flight.heading));
    camera.up.copy(UP);
    const close = debugView.startsWith("rider");
    const aim = rel ? new THREE.Vector3(rel[3], rel[4], rel[5]) : new THREE.Vector3(0, close ? 1 : 0, close ? 2.3 : 0);
    camera.lookAt(tmp.copy(player.position).add(aim.applyAxisAngle(UP, flight.heading)));
    camera.fov = rel ? rel[6] || 30 : close ? 40 : 55;
    camera.updateProjectionMatrix();
  }

  if (debugCam) {
    camera.position.copy(debugCam.p);
    camera.up.copy(UP);
    camera.lookAt(debugCam.t);
    camera.fov = 55;
    camera.updateProjectionMatrix();
  }

  // ---------- sound follows the camera ----------
  sound.listen(camera);
  sound.update(dtReal, screen === "pause" ? 0 : flight.speed, boosting, clear, Math.max(skim, tipSkim * 0.7), skim >= tipSkim ? skimAt : tipL.y < tipR.y ? tipL : tipR);
  sound.waterfall(dtReal, fallAt, world.island.nearestFall(camera.position, fallAt));

  world.update(dt, t, debugCam ? debugCam.p : player.position);
  composer.render(dtReal);

  if (t - lastHud > 0.2) {
    lastHud = t;
    const ground = Math.max(water, world.island.heightAt(px, pz));
    $("alt").textContent = Math.max(0, Math.round(player.position.y - BELLY - ground)).toString();
    $("spd").textContent = Math.round(flight.speed * 3.6).toString();
    if (quality.fps) $("fps").textContent = `${Math.round(quality.fps)} fps`;
  }
}

let debugCam: { p: THREE.Vector3; t: THREE.Vector3 } | null = null;

applySettings();
syncSettingsUI();
if (debugView) startPlay(false);
else setScreen("title");
renderer.setAnimationLoop(step);

declare global {
  interface Window {
    __game?: unknown;
  }
}
window.__game = {
  flight,
  player,
  controls,
  quality,
  sound,
  spray: world.spray,
  world,
  renderer,
  scene,
  camera,
  blasts,
  get screen() {
    return screen;
  },
  /** debug: a fixed camera looking at an island of the archipelago from compass angle `deg` */
  isleCam(kind: string, deg = 180, dist = 1200, up = 300, aim = 0.35) {
    const s = world.archipelago.info().find((i) => i.kind === kind);
    if (!s) return false;
    const cx = s.x + (s.box[0] + s.box[2]) / 2, cz = s.z + (s.box[1] + s.box[3]) / 2;
    const r = Math.max(s.box[2] - s.box[0], s.box[3] - s.box[1]) / 2 + dist;
    const a = THREE.MathUtils.degToRad(deg);
    debugCam = { p: new THREE.Vector3(cx + Math.sin(a) * r, up, cz + Math.cos(a) * r), t: new THREE.Vector3(cx, s.top * aim, cz) };
    return true;
  },
  /** debug: a fixed camera anywhere */
  cam(px: number, py: number, pz: number, tx: number, ty: number, tz: number) {
    debugCam = px === undefined ? null : { p: new THREE.Vector3(px, py, pz), t: new THREE.Vector3(tx, ty, tz) };
  },
  /** debug: fly in from `back` metres west of an island of the archipelago */
  isle(kind: string, back = 900, up = 160, side = 0) {
    const s = world.archipelago.info().find((i) => i.kind === kind);
    if (!s) return false;
    const cx = s.x + (s.box[0] + s.box[2]) / 2, cz = s.z + (s.box[1] + s.box[3]) / 2;
    player.position.set(s.x + s.box[0] - back, up, cz + side);
    flight.heading = Math.atan2(cx - player.position.x, cz - player.position.z);
    return true;
  },
  get dragon() {
    return dragon;
  },
};

import * as THREE from "three";
import { insideCut } from './erosion';
import { watchShaders } from "./shaderFallback";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { createWorld, FOG_COLOR, FOG_DENSITY } from "./world";
import { addSaddleGrip, loadDragon, type Dragon } from "./models";
import { Controls, type SteerMode } from "./controls";
import { Blasts } from "./blasts";
import { Sound } from "./audio";
import { Quality } from "./quality";
import { createFigure, type FigurePose } from "./hiccup";
import { createGrass } from "./grass";
import { Walker, WALK, runAmount, type Obstacle } from "./walker";
import { Companion } from './companion';
import { rearSeat } from './tandem';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("scene");
const qs = new URLSearchParams(location.search);
const debugView = qs.get("view");
const debugPose = qs.get("pose");
/** debug: a longer frame step, so a slow test browser gets through the game in fewer frames */
const MAX_DT = Number(qs.get("maxdt")) || 0.05;
/** debug: run the game without drawing (a test browser without graphics), drawing only when asked */
const NO_RENDER = qs.has("norender");
let drawNext = 0;
// iPads with a keyboard or trackpad report a fine pointer, so any touch screen counts
const isTouch = matchMedia("(any-pointer: coarse)").matches || navigator.maxTouchPoints > 0;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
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
watchShaders(renderer);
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
canvas.addEventListener("webglcontextrestored", (event) => {
  // Don't let Three reinitialise the expired renderer with discarded island indices
  // while the replacement page is loading. In particular Safari may fail in initGLContext.
  event.stopImmediatePropagation();
  location.reload();
}, { capture: true, once: true });

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.3, 26000);

const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.135, 0.39, 1.48);
for (const target of [bloom.renderTargetBright, ...bloom.renderTargetsHorizontal, ...bloom.renderTargetsVertical]) {
  target.depthBuffer = false;
}
composer.addPass(bloom);
// Bloom blends in place and OutputPass draws straight to the screen. Swapping here
// would allocate another full-size multisampled HDR target on the next frame.
const output = new OutputPass();
output.needsSwap = false;
composer.addPass(output);

function resize(ratio: number) {
  const w = Math.max(1,window.innerWidth);
  const h = Math.max(1,window.innerHeight);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setDrawingBufferSize(w, h, ratio);
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  composer.setSize(canvas.width, canvas.height);
}
function draw(dt: number) {
  if (NO_RENDER && drawNext <= 0) return;
  drawNext--;
  world.ocean.reflect(renderer,scene,camera);
  composer.render(dt);
  rendered++;
  if (rendered === 1) requestAnimationFrame(() => $("opening").remove());
}
let rendered = 0;
const quality = new Quality(resize, Number(qs.get("scale")) || 0, isTouch ? 2_400_000 : Infinity);
window.addEventListener("resize", () => quality.resize());

// Start the character downloads before building any of the terrain or sky textures.
let figureFailed = false;
const figureError = () => {
  figureFailed = true;
  toast('인물을 불러오지 못했어요. 화면을 새로 고쳐 주세요', 12000);
};
const titlePair = [createFigure('hiccup',figureError), createFigure('astrid',figureError)];
const dragonLoad = loadDragon(() => {});
const world = createWorld(scene, renderer);
const controls = new Controls(canvas);
const blasts = new Blasts(scene, world.spray, FOG_COLOR, FOG_DENSITY);
blasts.onBreak=world.damage;
const sound = new Sound();

// ---------- Two seated figures, looking out to sea ----------
const titleSpot = new THREE.Group();
{
  const isl = world.island;
  titleSpot.position.copy(isl.spot).sub(isl.group.position);
  titleSpot.rotation.y = Math.atan2(isl.facing.x, isl.facing.z);
  isl.group.add(titleSpot);
}
const titleFigure = titlePair[0];
const contactCanvas=document.createElement('canvas');contactCanvas.width=contactCanvas.height=128;
const contactCtx=contactCanvas.getContext('2d')!;
const shade=contactCtx.createRadialGradient(64,64,0,64,64,64);
shade.addColorStop(0,'rgba(17,9,4,.88)');shade.addColorStop(.46,'rgba(23,14,8,.53)');shade.addColorStop(1,'rgba(28,18,9,0)');
contactCtx.fillStyle=shade;contactCtx.fillRect(0,0,128,128);
const contactMat=new THREE.MeshBasicMaterial({map:new THREE.CanvasTexture(contactCanvas),transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1});
titlePair.forEach((f,i)=>{
  const x = i ? -.44 : .44;
  const pos = titleSpot.localToWorld(new THREE.Vector3(x,0,0));
  f.root.position.set(x,world.island.heightAt(pos.x,pos.z)-pos.y,0);
  f.root.rotation.y = i ? .11 : -.12;
  titleSpot.add(f.root);
  const geo=new THREE.PlaneGeometry(.93,.77,10,10).rotateX(-Math.PI/2).translate(x,0,.055);
  const p=geo.attributes.position;
  for(let j=0;j<p.count;j++) {
    const q=titleSpot.localToWorld(new THREE.Vector3().fromBufferAttribute(p,j));
    p.setY(j,world.island.heightAt(q.x,q.z)-q.y+.004);
  }
  titleSpot.add(new THREE.Mesh(geo,contactMat));
});
const fill = new THREE.DirectionalLight(0xffdfc2,1.21);
// Keep the same lights in both scenes. Swapping their count recompiled every lit
// surface at the instant the rider was chosen. A softer bounce lights the dark side in flight.
fill.position.set(-2,3,-3).applyQuaternion(titleSpot.quaternion);
scene.add(fill,fill.target);

// ---------- a single view volume for grass, rocks and foam ----------
const grass = createGrass(scene, world.island, world.sun);
const view = new THREE.Frustum();
const projection = new THREE.Matrix4();
const grassWalker = new THREE.Vector3();
function updateScenery(dt: number, focus: THREE.Vector3, person: THREE.Object3D | null) {
  camera.updateMatrixWorld();
  view.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  world.update(dt, t, focus, view);
  if (person) person.getWorldPosition(grassWalker);
  grass.update(t, focus, camera, view, person ? grassWalker : null, screen !== 'title' && fold.legs > .75 ? player : null);
}

// ---------- player ----------
const player = new THREE.Object3D(); // position + heading
scene.add(player);
const body = new THREE.Group(); // banks and pitches, the dragon hangs under it
player.add(body);
let dragon: Dragon | null = null;
/** the same figure rides, climbs down and walks */
const riders = [createFigure('hiccup',figureError), createFigure('astrid',figureError)];
let hero = riders[0];
/**
 * The dragon's own saddle where its neck carries it, in the dragon's space: the rider sits in it and the
 * grip stands on it, so both turn with the neck when it looks about. Its origin is the top of the seat.
 */
const saddleFrame = new THREE.Group();
const passenger = rearSeat(saddleFrame,riders[1]);
const seatSpot = new THREE.Vector3();
/** the stirrup treads (left first), in the dragon's space */
const stirrups: [THREE.Vector3, THREE.Vector3] = [new THREE.Vector3(), new THREE.Vector3()];
/** where the rider's feet point (the figure's origin) goes in the saddle frame */
const seat = new THREE.Vector3();
const heroPose: FigurePose = { t: 0, speed: 0, run: 0, air: 0, crouch: 0, sit: 1, lean: 0, look: 0, wind: 30, bob: 0, tuck: 0 };
/** the two ends of the saddle grip the fists close on (left first), in the saddle frame */
const grips: [THREE.Vector3, THREE.Vector3] = [new THREE.Vector3(0.12, 0.13, 0.33), new THREE.Vector3(-0.12, 0.13, 0.33)];
/**
 * The neck is wider than a rider's legs can straddle: the knees go out over its top edges (in the saddle
 * frame) and the shins hang down its sides toward the stirrups.
 */
const knees: [THREE.Vector3, THREE.Vector3] = [new THREE.Vector3(0.5, -0.05, 0.11), new THREE.Vector3(-0.5, -0.05, 0.11)];
const limbW: [THREE.Vector3, THREE.Vector3] = [new THREE.Vector3(), new THREE.Vector3()];
const kneeW: [THREE.Vector3, THREE.Vector3] = [new THREE.Vector3(), new THREE.Vector3()];
const upW = new THREE.Vector3();
const aheadW = new THREE.Vector3();
const soleQ = new THREE.Quaternion();
let saddleYaw0 = 0;
/** the saddle frame onto the saddle as the bones hold it now; `calibrate` in the plain flying pose */
function followSaddle(d = dragon, calibrate = false) {
  if (!d) return;
  d.saddleSpots(seatSpot, stirrups);
  saddleFrame.position.copy(seatSpot);
  // it turns with the line between the stirrups, from however that line lies when flying straight
  const yaw = Math.atan2(stirrups[1].z - stirrups[0].z, stirrups[0].x - stirrups[1].x);
  if (calibrate) saddleYaw0 = yaw;
  saddleFrame.rotation.set(0, THREE.MathUtils.clamp(yaw - saddleYaw0, -0.6, 0.6), 0);
}
/** after posing the rider: pull the fists onto the grip, by `weight` 0..1 */
function holdGrip(weight: number) {
  if (!dragon || weight <= 0.001) return;
  saddleFrame.updateWorldMatrix(true, false);
  for (let k = 0; k < 2; k++) limbW[k].copy(grips[k]).applyMatrix4(saddleFrame.matrixWorld);
  hero.reach(limbW, weight);
}
/** after posing the rider: the feet into the stirrups, the ball of each foot on the tread, by `weight` 0..1 */
function standInStirrups(weight: number) {
  if (!dragon || weight <= 0.001) return;
  saddleFrame.updateWorldMatrix(true, false);
  saddleFrame.getWorldQuaternion(soleQ);
  upW.set(0, 1, 0).applyQuaternion(soleQ);
  aheadW.set(0, 0, 1).applyQuaternion(soleQ);
  for (let k = 0; k < 2; k++) {
    limbW[k].copy(stirrups[k]).applyMatrix4(dragon.root.matrixWorld);
    limbW[k].addScaledVector(upW, hero.ankle + 0.015).addScaledVector(aheadW, -0.07);
    kneeW[k].copy(knees[k]).applyMatrix4(saddleFrame.matrixWorld);
  }
  hero.plant(limbW, weight, soleQ, kneeW);
}
const BELLY = 1.25; // dragon centre to belly
const DIVE_DEPTH = 3.8; // metres below the local wave, measured at the body centre

// ---------- on the ground: land, climb off, walk about, climb back on, take off ----------
type Mode = "fly" | "landing" | "landed" | "takeoff" | "dismount" | "walk" | "mount";
let mode: Mode = "fly";
let modeT = 0;
/** the glide down to a spot: a curve from p0 leaving along t0 to p1 arriving along t1 */
const glide = { p0: new THREE.Vector3(), p1: new THREE.Vector3(), t0: new THREE.Vector3(), t1: new THREE.Vector3(), dur: 3 };
/** where the dragon stands, and how high its centre rides above its feet */
const stand = { pos: new THREE.Vector3(), heading: 0, pitch: 0, height: 2.4 };
/** 0..1 wings folded along the sides, legs let down */
const fold = { wings: 0, legs: 0 };
/** climbing off or on: from p0/q0 to p1/q1 */
const hop = { p0: new THREE.Vector3(), p1: new THREE.Vector3(), q0: new THREE.Quaternion(), q1: new THREE.Quaternion(), dur: 1 };
const walker = new Walker(world.island, (x, z) => world.ocean.heightAt(x, z, t));
const companion = new Companion(world.island, stand);
/** the walker goes round the standing dragon */
const dragonBlock: Obstacle = { pos: stand.pos, heading: 0, halfWidth: 1.3, halfLength: 3.5 };
let nearSaddle = false;
let jumpQueued = false;
let groundSeated = false;
let groundSitBlend = 0;
const seatedMove = { x: 0, y: 0 };
let jumpWasHeld = false;
let boostWasHeld = false;
let landSpotOk = false;
let landCheckAt = 0;
const seatW = new THREE.Vector3();
const seatQ = new THREE.Quaternion();

// Flight physics is in m/s, including drag in water, impacts and take-off.
const CRUISE = 250 / 3.6;
const BOOST = 300 / 3.6;
const flight = {
  heading: 0,
  pitch: 0,
  bank: 0,
  speed: CRUISE,
  flap: 0.4,
  phase: 0,
  mouth: 0,
  shake: 0,
  splashCd: 0,
  charge: 0,
  recoil: 0,
  recoilV: 0,
  punch: 0,
  /** what is left of a take-off leap, m/s upward */
  lift: 0,
  /** the sea floating the body up (or what is left of it after coming out), m/s upward */
  heave: 0,
  /** 0..1 how much water is still running off the body and wings */
  wet: 0,
  /** in the water this frame */
  dipped: false,
};
function resetFlight() {
  player.position.set(0, 30, 0);
  Object.assign(flight, { heading: world.island.startHeading, pitch: 0, bank: 0, speed: CRUISE, flap: 0.4, mouth: 0, shake: 0, charge: 0, recoil: 0, recoilV: 0, punch: 0, lift: 0, heave: 0, wet: 0, dipped: false, splashCd: 0 });
}
resetFlight();

// Models stream in while the scene already runs; their shaders compile off to the side so the frame never stalls.
dragonLoad
  .then(async (d) => {
    // the rider sits in the model's own saddle on the neck, the grip stands on its front
    d.animate({ t: 0, phase: 0, flap: 0, glide: 1, bank: 0, mouthOpen: 0, climb: 0 });
    d.root.add(saddleFrame);
    followSaddle(d, true);
    seat.set(0, -hero.seat + 0.02, -0.03);
    hero.root.position.copy(seat);
    saddleFrame.add(hero.root);
    addSaddleGrip(d, saddleFrame, grips, hero.root);
    // how high the centre rides above the feet with the legs let down
    d.animate({ t: 0, phase: 0, flap: 0, glide: 1, bank: 0, mouthOpen: 0, climb: 0, land: 1, gear: 1 });
    stand.height = -d.feet() + 0.12;
    body.add(d.root);
    d.root.traverse(o=>o.layers.enable(2));
    dragon = d;
    try {
      await renderer.compileAsync(d.root, camera, scene);
    } catch {
      /* compiles on first draw instead */
    }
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
const hud = $("hud");
const pauseEl = $("pause-menu");
const settingsEl = $("settings");
const stickEl = $("stick");

function activeMenu(): HTMLElement | null {
  if (!settingsEl.hidden) return null;
  if (!pauseEl.hidden) return pauseEl;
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
  refreshCtx();
}

const ctxBtn = $<HTMLButtonElement>("ctx");
const ctx2Btn = $<HTMLButtonElement>("ctx2");
const sitBtn = $<HTMLButtonElement>("sit");
const boostBtn = $("boost");
/** what you can do right here: land, climb off or back on; and on a keyboard, take off */
function refreshCtx() {
  const playing = screen === "play" && settingsEl.hidden;
  let label = "";
  if (mode === "fly" && landSpotOk) label = "착륙";
  else if (mode === "landed") label = "내리기";
  else if (mode === "walk" && nearSaddle && !groundSeated) label = "타기";
  ctxBtn.hidden = !playing || !label;
  if (label) ctxBtn.querySelector("span")!.textContent = label;
  ctx2Btn.hidden = !playing || mode !== "landed";
  sitBtn.hidden = !playing || mode !== 'walk';
  sitBtn.querySelector('span')!.textContent = groundSeated ? '일어서기' : '앉기';
}
function toggleGroundSeat() {
  if (screen !== 'play' || mode !== 'walk' || !settingsEl.hidden || !walker.grounded) return;
  groundSeated = !groundSeated;
  jumpQueued = false;
  document.body.classList.toggle('seated', groundSeated);
  refreshCtx();
}
sitBtn.addEventListener('click', toggleGroundSeat);
function ctxAction() {
  if (screen !== "play" || groundSeated) return;
  if (mode === "fly") {
    if (!startLanding()) toast("가까이에 내려앉을 땅이 없어요");
  } else if (mode === "landed") startDismount();
  else if (mode === "walk" && !startMount()) toast("드래곤 옆으로 가까이 가 주세요");
}
ctxBtn.addEventListener("click", ctxAction);
ctx2Btn.addEventListener("click", () => startTakeoff());

function setScreen(s: Screen) {
  if(s==='title' && screen!=='title') {
    blasts.reset();world.resetDamage();
    fireWasHeld=false;flight.charge=0;sound.chargeEnd();
  }
  screen = s;
  controls.titleView = s === 'title';
  if (controls.titleView) controls.resetView();
  document.body.classList.toggle("on-title", s === "title");
  titleSpot.visible = s === 'title';
  fill.intensity = s === 'title' ? 1.21 : .52;
  canvas.style.cursor = '';
  hud.hidden = s === "title";
  hud.inert = s !== "play";
  pauseEl.hidden = s !== "pause";
  sound.setMusicLevel(s === "pause" ? 0.115 : 0.18);
  sound.setMusic(s !== 'title' && settings.music);
  if (s === "pause") select(pauseEl, 0);
  if (s !== "play") {
    jumpQueued = false;
    // Opening the menu while charging should cancel the shot, not release it.
    if (flight.charge > 0) {
      fireWasHeld = false;
      flight.charge = 0;
      blasts.stopCharging();
      sound.chargeEnd();
    }
    controls.fire = controls.boost = false;
    document.querySelectorAll(".action.on").forEach((b) => b.classList.remove("on"));
  }
  refreshHud();
}

/** back in the saddle and in the air, for a new game */
function resetGround() {
  if (mode === "fly") return;
  seatRider();
  fold.wings = fold.legs = 0;
  flight.lift = 0;
  landSpotOk = nearSaddle = false;
  setMode("fly");
}

function startPlay(fresh: boolean) {
  if (fresh) {
    resetFlight();
    resetGround();
    cam.heading=flight.heading;
    cam.dist=14.5;
    camera.fov=63;
    fireCooldown=0;
    lastHud=-1;
    tipWet.tipL=tipWet.tipR=0;
    camFrom.k=1;
    debugCam=null;
    landSpotOk=nearSaddle=false;
    landCheckAt=0;
  }
  setScreen("play");
  controls.resetView();
  // however the tablet is held right now counts as level
  if (controls.usingTilt) controls.calibrate();
}

// Raycast the deformed triangles rather than fixed screen regions. Refresh the skinned bounds
// for the seated posture; Three otherwise keeps the first raycast's bounding sphere.
const pickRay = new THREE.Raycaster();
const pointer = new THREE.Vector2();
function pick(e:Pick<PointerEvent,'clientX'|'clientY'>) {
  if (screen!=='title' || !dragon) return -1;
  const box = canvas.getBoundingClientRect();
  pointer.set(2*(e.clientX-box.left)/box.width-1,1-2*(e.clientY-box.top)/box.height);
  camera.updateMatrixWorld();
  pickRay.setFromCamera(pointer,camera);
  const meshes:THREE.SkinnedMesh[]=[];
  titlePair.forEach((f,i)=>{
    f.root.updateWorldMatrix(true,true);
    f.root.traverse(o=>{
      if(o instanceof THREE.SkinnedMesh) {
        if(!o.userData.seated) {o.computeBoundingSphere();o.boundingSphere!.radius+=.15;o.userData.seated=true;}
        o.userData.choice=i; meshes.push(o);
      }
    });
  });
  return pickRay.intersectObjects(meshes,false)[0]?.object.userData.choice ?? -1;
}
const taps=new Map<number,{index:number;x:number;y:number}>();
let pending=-1, soloTimer=0;
function cancelPick() {
  clearTimeout(soloTimer);
  pending=-1;
  taps.clear();
}
canvas.addEventListener('pointerdown',e=>{
  if(screen!=='title' || e.button!==0) return;
  const index=pick(e);
  if(index>=0) taps.set(e.pointerId,{index,x:e.clientX,y:e.clientY});
  else if(!e.isPrimary) cancelPick();
});
canvas.addEventListener('pointermove',e=>{
  const tap=taps.get(e.pointerId);
  if(tap && Math.hypot(e.clientX-tap.x,e.clientY-tap.y)>9) cancelPick();
  if(screen==='title' && e.pointerType==='mouse') canvas.style.cursor=e.buttons?'grabbing':pick(e)>=0?'pointer':'grab';
});
canvas.addEventListener('pointercancel',cancelPick);
window.addEventListener('blur',cancelPick);
canvas.addEventListener('pointerup',e=>{
  if (screen==='title') canvas.style.cursor='';
  const tap=taps.get(e.pointerId);
  taps.delete(e.pointerId);
  if(!tap || pick(e)!==tap.index) return;
  const both=[...taps.values()].some(o=>o.index!==tap.index);
  selectRider(both?2:tap.index);
});
// A chord on a touch screen, two successive clicks, or 3 all start a pair.
// Unlock audio and tilt in the actual gesture, even for the delayed solo start.
function selectRider(index:number){
  if(screen!=='title' || !dragon || !riders[index===1?1:0].root.userData.ready) return;
  sound.unlock();
  controls.requestTilt();
  if(index===2 || (pending>=0 && pending!==index)) {
    if (riders.every(f=>f.root.userData.ready)) choose(2);
    return;
  }
  if(pending===index) return choose(index);
  pending=index;
  soloTimer=window.setTimeout(()=>choose(index),760);
}
function choose(index:number){
  cancelPick();
  if(screen!=='title') return;
  for(const rider of riders) rider.root.removeFromParent();
  hero=riders[index===1?1:0];
  hero.root.traverse(o=>o.layers.enable(2));
  passenger.set(index===2);
  seat.y=-hero.seat+.02;
  seatRider();
  startPlay(true);
}

function openSettings() {
  syncSettingsUI();
  settingsEl.hidden = false;
  pauseEl.inert = true;
  refreshHud();
  if (lastInputKey) settingsEl.querySelector<HTMLElement>(".row:not([hidden]) button[aria-checked='true'], .row:not([hidden]) input")?.focus({ preventScroll: true });
}
function closeSettings() {
  settingsEl.hidden = true;
  pauseEl.inert = false;
  refreshHud();
  const m = activeMenu();
  if (m) select(m, menuItems(m).findIndex((b) => b.dataset.act === "settings"));
}

function act(name: string | undefined) {
  sound.unlock();
  controls.requestTilt();
  switch (name) {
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

for (const menu of [pauseEl]) {
  menu.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".menu-item");
    if (b && !b.disabled) act(b.dataset.act);
  });
  menu.addEventListener("pointerover", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".menu-item");
    if (b && !b.disabled) select(menu, menuItems(menu).indexOf(b));
  });
  menu.addEventListener("focusin", (e) => {
    const b = e.target;
    if (b instanceof HTMLButtonElement && b.matches('.menu-item:not(.sel)')) {
      select(menu, menuItems(menu).indexOf(b));
    }
  });
}
$("pause").addEventListener("click", () => setScreen("pause"));
$("settings-close").addEventListener("click", closeSettings);
settingsEl.addEventListener("click", (e) => {
  if (e.target === settingsEl) closeSettings();
});

window.addEventListener("keydown", (e) => {
  if(screen==='play' && mode==='walk' && !e.repeat && e.code==='Space') jumpQueued=true;
  if(screen==='play' && mode==='landed' && !e.repeat && e.code==='Space') startTakeoff();
  if(screen==='title' && !e.repeat && /^(Digit|Numpad)[123]$/.test(e.code)) {
    selectRider(Number(e.code.at(-1))-1);
    return;
  }
  if (!settingsEl.hidden) {
    if (e.code === "Escape") closeSettings();
    return;
  }
  const menu = activeMenu();
  if (menu) {
    if(e.target instanceof HTMLAnchorElement && e.code==='Enter')return;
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
  if (screen === "play" && !e.repeat && (e.code === "KeyE" || (e.code === "KeyL" && mode === "fly"))) ctxAction();
  if (!e.repeat && e.code === 'KeyX') toggleGroundSeat();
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
  for (const b of modeBtns) {
    const selected = b.dataset.mode === settings.mode;
    b.setAttribute("aria-checked", String(selected));
    b.tabIndex = selected ? 0 : -1;
  }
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
  sound.setMusic(screen !== 'title' && settings.music);
  refreshHud();
}
for (const b of modeBtns) {
  b.addEventListener('keydown', (e) => {
    const delta = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = modeBtns[(modeBtns.indexOf(b) + delta + modeBtns.length) % modeBtns.length];
    next.click();
    next.focus();
  });
  b.addEventListener("click", () => {
    settings.mode = b.dataset.mode as SteerMode;
    if (settings.mode === "tilt" && !controls.hasTilt) {
      controls.requestTilt(true);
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
    if(key==='boost' && mode==='landed') startTakeoff();
    if(key==='fire' && mode==='walk')jumpQueued=true;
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
const fireLabel = fireBtn.querySelector("span")!;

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
const dripVel = new THREE.Vector3();
const dripTail = new THREE.Vector3();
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

// ---------- title: Hiccup seen from behind on the headland, the sea and the stacks beyond ----------
const camLocal = new THREE.Vector3();
const lookLocal = new THREE.Vector3();
const lerpV = (a: [number, number, number], b: [number, number, number], k: number, out: THREE.Vector3) =>
  out.set(a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k);
const idlePose: FigurePose = { speed: 0, run: 0, air: 0, crouch: 0, sit: 1, shore: 1, lean: 0, look: 0, t: 0, wind: 5 };
const shoreLook = (astrid: boolean) => astrid ? .12+.14*Math.sin(t*.32)
  : .32*Math.sin(t*.21)*THREE.MathUtils.smoothstep(Math.sin(t*.13),.1,.8);
const shoreWind = () => 5 + 2*Math.sin(t*.37) + Math.sin(t*1.3);

function titleFrame(dt: number, dtReal: number) {
  body.visible = false;
  hero.root.visible = false;
  // Avoid filling the GPU queue with empty hillside frames while both models decode.
  if (!figureFailed && titlePair.some(f => !f.root.userData.ready)) return;
  idlePose.t = t;
  // now and then a slow look along the coast
  idlePose.look = pending===0?-.45:shoreLook(false);
  idlePose.wind = shoreWind();
  const wt = (window as unknown as { __walkTest?: Partial<FigurePose> }).__walkTest;
  titleFigure.update(dt, wt ? { ...idlePose, ...wt } : idlePose);
  titlePair[1].update(dt,{...idlePose,t:t+2.4,look:pending===1?.45:shoreLook(true)});
  const w = titleSpot;
  w.updateMatrixWorld();
  const W = Math.max(1,window.innerWidth);
  const H = Math.max(1,window.innerHeight);
  const k = THREE.MathUtils.smoothstep(W / H, 0.44, 1.14);
  lerpV([0, 1.68, -4.88], [.12, 1.48, -3.52], k, camLocal);
  lerpV([0, .28, 5.8], [-.19, .15, 4.8], k, lookLocal);
  if(!reduceMotion.matches){
    camLocal.x += Math.sin(t * 0.23) * 0.035;
    camLocal.y += Math.sin(t * 0.31) * 0.02;
  }
  // Rotate both ends of the composed shot around the seated pair.
  camLocal.applyAxisAngle(UP, controls.orbitYaw);
  lookLocal.applyAxisAngle(UP, controls.orbitYaw);
  const lift = clamp(controls.orbitPitch, -.23, 1.1);
  camLocal.y += lift * 3.2;
  lookLocal.y -= lift * 3.8;
  camera.position.copy(w.localToWorld(camLocal));
  camera.position.y = Math.max(camera.position.y,world.island.heightAt(camera.position.x,camera.position.z)+.42);
  camera.up.copy(UP);
  camera.lookAt(w.localToWorld(lookLocal));
  camera.fov = clamp(Math.max(49,THREE.MathUtils.radToDeg(2*Math.atan(.22/camera.aspect))) * controls.zoom, 29, 87);
  const wc = (window as unknown as { __walkCam?: number[] }).__walkCam;
  if (wc) {
    camera.position.copy(w.localToWorld(camLocal.set(wc[0], wc[1], wc[2])));
    camera.lookAt(w.localToWorld(lookLocal.set(wc[3], wc[4], wc[5])));
    camera.fov = wc[6] ?? 35;
  }
  camera.updateProjectionMatrix();

  sound.listen(camera);
  skimAt.copy(world.island.spot);
  sound.update(dtReal, 30, false, 70, 0, skimAt);
  sound.waterfall(dtReal, fallAt, world.island.nearestFall(camera.position, fallAt));
  updateScenery(dt, world.island.spot, null);
  draw(dtReal);
}

// ---------- on the ground: glide down, climb off, walk about, climb back on, leap into the air ----------
const smooth = (e0: number, e1: number, x: number) => THREE.MathUtils.smoothstep(x, e0, e1);
const lerp = THREE.MathUtils.lerp;
const gv = new THREE.Vector3();
const spotTmp = new THREE.Vector3();
const head = new THREE.Vector3();
const qTmp = new THREE.Quaternion();
const TAKEOFF_CROUCH = 0.58;
const walkCam = { yaw: 0, dist: 4.6 };
let dragonLook = 0;

/** nose-up angle of the ground along a heading, over the dragon's length */
function slopePitch(x: number, z: number, heading: number) {
  const fx = Math.sin(heading) * 3;
  const fz = Math.cos(heading) * 3;
  return Math.atan2(world.island.heightAt(x + fx, z + fz) - world.island.heightAt(x - fx, z - fz), 6);
}
/** height of the dragon's centre standing here: on its legs, front and back on the slope */
function standY(x: number, z: number, heading: number) {
  const fx = Math.sin(heading) * 2.6;
  const fz = Math.cos(heading) * 2.6;
  const ends = (world.island.heightAt(x + fx, z + fz) + world.island.heightAt(x - fx, z - fz)) / 2;
  return Math.max(ends, world.island.heightAt(x, z) - 0.25) + stand.height;
}
/** dry, fairly level ground under the whole body, and no rock in the way */
function landable(x: number, z: number, heading: number) {
  const h = world.island.heightAt(x, z);
  if (h < world.ocean.heightAt(x, z, t) + 0.8) return false;
  const fx = Math.sin(heading);
  const fz = Math.cos(heading);
  for (const [a, b] of [[3.6, 0], [-3.6, 0], [0, 2], [0, -2], [2.2, 1.6], [2.2, -1.6], [-2.2, 1.6], [-2.2, -1.6]]) {
    const qx = x + fx * a + fz * b;
    const qz = z + fz * a - fx * b;
    const hh = world.island.heightAt(qx, qz);
    if (Math.abs(hh - h) > 1.5 || hh < world.ocean.heightAt(qx, qz, t) + 0.3) return false;
  }
  return !world.island.solid(spotTmp.set(x, h + 2.6, z)) && !world.island.solid(spotTmp.set(x, h + 4.5, z));
}
/** somewhere ahead to come down, reachable on a glide that clears the ground; the centre's position goes to `out` */
function findLandingSpot(out: THREE.Vector3) {
  const { x: px, y: py, z: pz } = player.position;
  const fx = Math.sin(flight.heading);
  const fz = Math.cos(flight.heading);
  const far = clamp(flight.speed * 1.3, 16, 88);
  for (let d = far; d >= 8; d -= 3) {
    const x = px + fx * d;
    const z = pz + fz * d;
    if (!landable(x, z, flight.heading)) continue;
    const y = standY(x, z, flight.heading);
    let clearWay = true;
    for (let k = 1; k < 8 && clearWay; k++) {
      const u = k / 8;
      if (world.island.heightAt(px + fx * d * u, pz + fz * d * u) > py + (y - py) * u - 1.4) clearWay = false;
    }
    if (!clearWay) continue;
    out.set(x, y, z);
    return true;
  }
  return false;
}

function setMode(m: Mode) {
  mode = m;
  modeT = 0;
  if (m !== 'walk') {
    companion.reset();
    groundSeated = false;
    groundSitBlend = 0;
    heroPose.shore = 0;
    document.body.classList.remove('seated');
  }
  syncModeUi();
}
function syncModeUi() {
  controls.walking = mode === "walk" || mode === "landed";
  document.body.dataset.mode = mode;
  if (mode === "fly" || mode === "landed" || mode === "walk") boostBtn.textContent = mode === "walk" ? "달리기" : mode === "landed" ? "이륙" : "가속";
  if (mode === "fly" || mode === "landed" || mode === "walk") fireLabel.textContent = mode === "walk" ? "점프" : "발사";
  if (mode !== "fly" && mode !== "landed") {
    controls.fire = false;
    fireBtn.classList.remove("on");
  }
  if (mode === "dismount" || mode === "mount") {
    controls.boost = false;
    boostBtn.classList.remove("on");
  }
  refreshHud();
  refreshCtx();
}

/** the rider straight back in the saddle */
function seatRider() {
  if (dragon && hero.root.parent !== saddleFrame) saddleFrame.add(hero.root);
  hero.root.position.copy(seat);
  hero.root.rotation.set(0, 0, 0);
  Object.assign(heroPose, { sit: 1, shore:0, air: 0, crouch: 0, speed: 0, run: 0, lean: 0, look: 0, tuck:0, bob:0 });
}
/** where the saddle is in the world right now */
function saddleWorld(p: THREE.Vector3, q: THREE.Quaternion) {
  if (!dragon) return;
  saddleFrame.updateWorldMatrix(true, false);
  p.copy(seat).applyMatrix4(saddleFrame.matrixWorld);
  saddleFrame.getWorldQuaternion(q);
}

function startLanding() {
  if (mode !== "fly" || !dragon || !findLandingSpot(glide.p1)) return false;
  glide.p0.copy(player.position);
  const dist = glide.p0.distanceTo(glide.p1);
  const v = Math.max(flight.speed, 12);
  glide.dur = clamp((2.4 * dist) / v, 2.4, 4.6);
  // leave along the flight path, with no longer a lead-in than the way there, or the curve loops past the spot
  glide.t0.copy(fwd).multiplyScalar(Math.min(v * glide.dur, 2.2 * dist));
  const h1 = Math.atan2(glide.p1.x - glide.p0.x, glide.p1.z - glide.p0.z);
  // arriving slowly, settling down onto the legs
  glide.t1.set(Math.sin(h1) * 1.2, -2.4, Math.cos(h1) * 1.2).multiplyScalar(glide.dur);
  stand.heading = h1;
  stand.pitch = slopePitch(glide.p1.x, glide.p1.z, h1);
  if (flight.charge > 0) {
    flight.charge = 0;
    blasts.stopCharging();
    sound.chargeEnd();
  }
  setMode("landing");
  return true;
}

function landingStep(dt: number) {
  const u = Math.min(1, modeT / glide.dur);
  const u2 = u * u;
  const u3 = u2 * u;
  player.position
    .set(0, 0, 0)
    .addScaledVector(glide.p0, 2 * u3 - 3 * u2 + 1)
    .addScaledVector(glide.t0, u3 - 2 * u2 + u)
    .addScaledVector(glide.p1, -2 * u3 + 3 * u2)
    .addScaledVector(glide.t1, u3 - u2);
  gv.set(0, 0, 0)
    .addScaledVector(glide.p0, 6 * u2 - 6 * u)
    .addScaledVector(glide.t0, 3 * u2 - 4 * u + 1)
    .addScaledVector(glide.p1, -6 * u2 + 6 * u)
    .addScaledVector(glide.t1, 3 * u2 - 2 * u)
    .divideScalar(glide.dur);
  const vh = Math.hypot(gv.x, gv.z);
  if (vh > 1.5) flight.heading += wrapPi(Math.atan2(gv.x, gv.z) - flight.heading) * (1 - Math.exp(-dt * 5));
  flight.speed = gv.length();
  // the nose follows the glide, then rears up while the wings brake hard over the spot
  const flare = smooth(0.48, 0.8, u) * (1 - smooth(0.88, 1, u));
  const pitchTo = Math.atan2(gv.y, Math.max(vh, 2)) * 0.6 * (1 - smooth(0.45, 0.75, u)) + flare * 0.55 + smooth(0.88, 1, u) * stand.pitch;
  flight.pitch += (pitchTo - flight.pitch) * (1 - Math.exp(-dt * 4));
  flight.bank *= Math.exp(-dt * 3);
  flight.flap += (lerp(0.12, 1, smooth(0.42, 0.62, u)) - flight.flap) * (1 - Math.exp(-dt * 3));
  fold.legs = smooth(0.4, 0.8, u);
  fold.wings = 0;
  if (u >= 1) {
    stand.heading = flight.heading;
    stand.pitch = slopePitch(player.position.x, player.position.z, stand.heading);
    stand.pos.set(player.position.x, standY(player.position.x, player.position.z, stand.heading), player.position.z);
    flight.speed = 0;
    flight.shake = Math.max(flight.shake, 0.22);
    sound.thud(tmp.set(player.position.x, player.position.y - stand.height, player.position.z), 0.4);
    camFrom.start(1.6);
    setMode("landed");
  }
}

/** standing: breathing, the wings folding away */
function standStep(dt: number) {
  const riding = mode==='landed';
  flight.speed = riding ? companion.ride(dt,controls.move,()=>sound.paw(stand.pos,companion.gait)) : 0;
  if (mode === 'walk' && companion.step(dt, walker)) sound.paw(stand.pos, companion.gait);
  player.position.lerp(stand.pos, 1 - Math.exp(-dt * (mode === 'walk' ? 22 : 8)));
  flight.heading += wrapPi(stand.heading - flight.heading) * (1 - Math.exp(-dt * 10));
  flight.pitch += (stand.pitch - flight.pitch) * (1 - Math.exp(-dt * 8));
  flight.bank *= Math.exp(-dt * 5);
  flight.flap += (0.05 - flight.flap) * (1 - Math.exp(-dt * 2));
  fold.legs = 1;
  fold.wings = Math.min(1, fold.wings + dt / 1.24);
}

function startTakeoff() {
  if (mode !== "landed") return;
  if (controls.usingTilt) controls.calibrate();
  camFrom.start(1.4);
  setMode("takeoff");
}
function takeoffStep(dt: number) {
  // a crouch with the wings opening, then a leap on one hard downstroke
  player.position.copy(stand.pos);
  fold.wings = Math.max(0, fold.wings - dt / TAKEOFF_CROUCH);
  fold.legs = 1;
  flight.flap += (1 - flight.flap) * (1 - Math.exp(-dt * 6));
  if (modeT >= TAKEOFF_CROUCH) {
    flight.heading = stand.heading;
    flight.pitch = 0.42;
    flight.speed = 16;
    flight.lift = 9;
    flight.flap = 1;
    flight.shake = Math.max(flight.shake, 0.18);
    tmp.set(stand.pos.x, stand.pos.y - stand.height, stand.pos.z);
    sound.flap(tmp, 1);
    sound.thud(tmp, 0.3);
    setMode("fly");
  }
}

function startDismount() {
  if (mode !== "landed" || !dragon) return;
  const h = stand.heading;
  const lx = Math.cos(h);
  const lz = -Math.sin(h);
  const fx = Math.sin(h);
  const fz = Math.cos(h);
  const feetY = stand.pos.y - stand.height;
  let found = false;
  // beside the saddle on the left, else the right, else a little further along
  search: for (const [s, f] of [[1, 1.18], [-1, 1.18], [1, 2], [-1, 2], [1, .4], [-1, .4], [1, -1.2], [-1, -1.2]]) {
    for (const r of [2.2, 2.9, 3.7]) {
      const x = stand.pos.x + lx * s * r + fx * f;
      const z = stand.pos.z + lz * s * r + fz * f;
      if (!walker.standable(x, z) || Math.abs(world.island.heightAt(x, z) - feetY) > 2.2) continue;
      hop.p1.set(x, world.island.heightAt(x, z), z);
      found = true;
      break search;
    }
  }
  if (!found) {
    toast("여기서는 내릴 자리가 없어요");
    return;
  }
  scene.attach(hero.root);
  hop.p0.copy(hero.root.position);
  hop.q0.copy(hero.root.quaternion);
  // facing away from the dragon and a little ahead
  const ox = hop.p1.x - stand.pos.x;
  const oz = hop.p1.z - stand.pos.z;
  const ol = Math.hypot(ox, oz) || 1;
  const yaw = Math.atan2(ox / ol + fx * 0.9, oz / ol + fz * 0.9);
  hop.q1.setFromAxisAngle(UP, yaw);
  hop.dur = 1.15;
  walkCam.yaw = yaw;
  walkCam.dist = 5;
  controls.resetView();
  camFrom.start(1.5);
  setMode("dismount");
}

function startMount() {
  if (groundSeated) return false;
  if (mode !== "walk" || !dragon) return false;
  if (!nearSaddle || !walker.grounded) return false;
  hop.p0.copy(hero.root.position);
  hop.q0.copy(hero.root.quaternion);
  saddleWorld(hop.p1, hop.q1);
  hop.dur = 1.05;
  controls.resetView();
  camFrom.start(1.4);
  setMode("mount");
  return true;
}

/** climbing off over the side and dropping down, or springing up and swinging into the saddle */
function hopStep(dt: number) {
  const u = Math.min(1, modeT / hop.dur);
  const down = mode === "dismount";
  if (!down) saddleWorld(hop.p1, hop.q1);
  const eh = down ? smooth(0.05, 0.6, u) : smooth(0.35, 0.95, u);
  const ev = down ? smooth(0.3, 1, u) : smooth(0, 0.6, u);
  const r = hero.root;
  r.position.set(
    hop.p0.x + (hop.p1.x - hop.p0.x) * eh,
    hop.p0.y + (hop.p1.y - hop.p0.y) * ev + Math.sin(Math.PI * u) * (down ? 0.35 : 0.5),
    hop.p0.z + (hop.p1.z - hop.p0.z) * eh,
  );
  r.quaternion.slerpQuaternions(hop.q0, hop.q1, smooth(0.1, 0.75, u));
  Object.assign(heroPose, { t, speed: 0, run: 0, lean: 0, look: 0, bob: 0, tuck: 0, wind: 4 });
  if (down) {
    heroPose.sit = 1 - smooth(0, 0.4, u);
    heroPose.air = smooth(0.25, 0.45, u) * (1 - smooth(0.75, 0.9, u));
    heroPose.crouch = smooth(0.8, 0.93, u) * 0.75;
  } else {
    heroPose.crouch = smooth(0, 0.12, u) * (1 - smooth(0.12, 0.3, u)) * 0.7;
    heroPose.air = smooth(0.15, 0.35, u) * (1 - smooth(0.6, 0.85, u));
    heroPose.sit = smooth(0.55, 0.95, u);
  }
  hero.update(dt, heroPose);
  // out of the stirrups and off the grip on the way down, back into them on the way up
  standInStirrups(down ? 1 - smooth(0, 0.25, u) : smooth(0.65, 0.95, u));
  holdGrip(down ? 1 - smooth(0, 0.3, u) : smooth(0.6, 0.9, u));
  if (u < 1) return;
  if (down) {
    walker.place(hop.p1, walkCam.yaw);
    walker.crouch = 0.75;
    sound.step(hop.p1, 0.9);
    setMode("walk");
  } else {
    seatRider();
    setMode("landed");
  }
}

function walkStep(dt: number) {
  const running = controls.boost || controls.keyRun();
  const before = walker.heading;
  dragonBlock.heading = stand.heading;
  const res = walker.step(dt, groundSeated ? seatedMove : controls.move, walkCam.yaw + controls.orbitYaw, running && !groundSeated, jumpQueued && !groundSeated, dragon ? dragonBlock : null);
  jumpQueued = false;
  hero.root.position.copy(walker.pos);
  hero.root.quaternion.setFromAxisAngle(UP, walker.heading);
  const sp = walker.speed;
  const turnRate = dt > 0 ? wrapPi(walker.heading - before) / dt : 0;
  heroPose.t = t;
  heroPose.speed = sp;
  heroPose.run = runAmount(sp);
  heroPose.air = walker.air;
  heroPose.crouch = walker.crouch;
  heroPose.sit = 0;
  const sitTarget = groundSeated ? 1 : 0;
  groundSitBlend = lerp(groundSitBlend, sitTarget, 1 - Math.exp(-dt * 8));
  if (Math.abs(groundSitBlend-sitTarget) < .003) groundSitBlend = sitTarget;
  heroPose.shore = groundSitBlend;
  heroPose.lean += (clamp(-turnRate * sp * 0.035, -0.3, 0.3) - heroPose.lean) * (1 - Math.exp(-dt * 6));
  const astrid = hero.root.name === 'astrid';
  heroPose.t += astrid ? 2.4 * groundSitBlend : 0;
  heroPose.look = shoreLook(astrid) * groundSitBlend;
  heroPose.bob = 0;
  heroPose.tuck = 0;
  heroPose.wind = lerp(4 + sp, shoreWind(), groundSitBlend);
  hero.update(dt, heroPose);
  if (res.stepped) sound.step(walker.pos, heroPose.run);
  if (res.jumped) sound.step(walker.pos, 1);
  if (res.landed > 0.25) sound.step(walker.pos, Math.min(1.4, res.landed));

  // close enough to the saddle to climb back on
  saddleWorld(seatW, seatQ);
  const near = walker.grounded && Math.hypot(walker.pos.x - seatW.x, walker.pos.z - seatW.z) < 3.3;
  if (near !== nearSaddle) {
    nearSaddle = near;
    refreshCtx();
  }
}

/** the camera follows the dragon in the air */
function chaseCamera(dt: number, dtReal: number, depth: number) {
  // chase view you can swing 360° around the dragon
  cam.heading += wrapPi(flight.heading - cam.heading) * (1 - Math.exp(-dt * 3));
  const rush = smooth(CRUISE, BOOST, flight.speed);
  const distTarget = (14.5 + rush * 1.8) * controls.zoom;
  cam.dist += (distTarget - cam.dist) * (1 - Math.exp(-dtReal * 2.5));
  const dive = smooth(-1.4,DIVE_DEPTH,depth);
  const elev = clamp(0.25 - flight.pitch * 0.3 + controls.orbitPitch + dive*.35, -0.6, 1.45);
  const az = cam.heading + Math.PI + controls.orbitYaw;
  camera.position
    .set(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev))
    .multiplyScalar(cam.dist)
    .add(player.position);
  const facing = Math.max(0, Math.cos(controls.orbitYaw)) * (1 - Math.min(1, Math.abs(controls.orbitPitch)));
  camera.position.y=Math.max(camera.position.y,waterAt(camera.position.x,camera.position.z)+1.1+dive*1.6);
  camLook.copy(player.position).addScaledVector(fwd, (9 - 6*dive) * facing);
  camLook.y += 1.5 - dive;
  camera.up.copy(UP);
  camera.lookAt(camLook);
  camera.rotateZ(-flight.bank * 0.35 * facing);
  const fovTarget = 55 + smooth(0, CRUISE, flight.speed) * 8 + rush * 6 + flight.punch * 5;
  camera.fov += (fovTarget - camera.fov) * (1 - Math.exp(-dtReal * (flight.punch > 0.6 ? 14 : 2)));
}
/** a three-quarter view of the dragon standing, from behind on its left */
function standCamera(dt: number, dtReal: number) {
  cam.heading += wrapPi(stand.heading - cam.heading) * (1 - Math.exp(-dt * 2));
  cam.dist += (13 * controls.zoom - cam.dist) * (1 - Math.exp(-dtReal * 2.5));
  const elev = clamp(0.3 + controls.orbitPitch, -0.25, 1.45);
  const az = cam.heading + Math.PI + controls.orbitYaw;
  camLook.copy(player.position);
  camLook.y += 0.9;
  camera.position
    .set(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev))
    .multiplyScalar(cam.dist)
    .add(camLook);
  camera.up.copy(UP);
  camera.lookAt(camLook);
  camera.fov += (55 - camera.fov) * (1 - Math.exp(-dtReal * 2));
}
/** close behind the walker; it swings round behind them as they go, and pulls in when the ground is in the way */
function walkCamera(dt: number, dtReal: number) {
  // a drag turns the view for good; walking away from the camera swings it round behind, walking towards it does not
  walkCam.yaw = wrapPi(walkCam.yaw + controls.orbitYaw);
  controls.orbitYaw = 0;
  const ahead = mode === "walk" ? clamp(controls.move.y * 1.4 - Math.abs(controls.move.x) * 0.4, 0, 1) : 0;
  if (ahead > 0 && walker.speed > 0.3 && !controls.looking) {
    walkCam.yaw += wrapPi(walker.heading - walkCam.yaw) * (1 - Math.exp(-dt * 1.2 * ahead * Math.min(1, walker.speed / WALK)));
  }
  const want = (4.4 + heroPose.run * 0.8) * controls.zoom;
  const elev = clamp(0.2 + controls.orbitPitch, -0.3, 1.3);
  const az = walkCam.yaw + Math.PI + controls.orbitYaw;
  const ox = Math.sin(az) * Math.cos(elev);
  const oy = Math.sin(elev);
  const oz = Math.cos(az) * Math.cos(elev);
  head.copy(hero.root.position);
  head.y += 1.25 - .58 * groundSitBlend;
  let d = want;
  for (let k = 1; k <= 6; k++) {
    const f = (k / 6) * want;
    const x = head.x + ox * f, z = head.z + oz * f, y = head.y + oy * f;
    const dx = x - player.position.x, dz = z - player.position.z;
    const cross = dx * Math.cos(flight.heading) - dz * Math.sin(flight.heading);
    const along = dx * Math.sin(flight.heading) + dz * Math.cos(flight.heading);
    const blocked = mode === 'walk' && y < player.position.y + 1.35 && cross * cross / 2.4 + along * along / 15 < 1;
    if (blocked || world.island.heightAt(x, z) > y - 0.4) {
      d = Math.max(1.3, f - want / 6);
      break;
    }
  }
  walkCam.dist += (d - walkCam.dist) * (1 - Math.exp(-dtReal * (d < walkCam.dist ? 14 : 3)));
  camera.position.set(ox, oy, oz).multiplyScalar(walkCam.dist).add(head);
  camera.up.copy(UP);
  camera.lookAt(head);
  camera.fov += (58 - camera.fov) * (1 - Math.exp(-dtReal * 2));
}

/** a smooth hand-over between camera rigs */
const camFrom = {
  pos: new THREE.Vector3(),
  quat: new THREE.Quaternion(),
  fov: 60,
  k: 1,
  dur: 1,
  start(dur: number) {
    this.pos.copy(camera.position);
    this.quat.copy(camera.quaternion);
    this.fov = camera.fov;
    this.k = 0;
    this.dur = dur;
  },
  apply(dt: number) {
    if (this.k >= 1) return;
    this.k = Math.min(1, this.k + dt / this.dur);
    const b = this.k;
    const e = b * b * b * (b * (b * 6 - 15) + 10);
    camera.position.lerpVectors(this.pos, camera.position, e);
    qTmp.copy(camera.quaternion);
    camera.quaternion.copy(this.quat).slerp(qTmp, e);
    camera.fov = lerp(this.fov, camera.fov, e);
  },
};

function step() {
  quality.tick(performance.now());
  const dtReal = Math.min(clock.getDelta(), MAX_DT);
  // the world keeps moving gently behind the menus, but the game stops on pause
  const dt = screen === "pause" ? 0 : dtReal;
  t += dt;
  modeT += dt;
  world.spray.time = t;
  controls.update(dtReal);
  if (screen === "title") {
    titleFrame(dt, dtReal);
    return;
  }
  body.visible = true;
  hero.root.visible = true;

  const boostHeld = controls.boost || controls.keyBoost();
  const boostTap = boostHeld && !boostWasHeld;
  boostWasHeld = boostHeld;
  const jumpHeld = controls.fire || controls.keyJump();
  if (mode === "walk" && jumpHeld && !jumpWasHeld) jumpQueued = true;
  jumpWasHeld = jumpHeld;
  if (boostTap && mode === "landed") startTakeoff();
  else if (boostTap && mode === "landing" && modeT > 0.3) setMode("fly");

  const flying = mode === "fly";
  const onFoot = mode === "walk" || mode === "dismount" || mode === "mount";
  const rollIn = controls.roll;
  const pitchIn = controls.pitch;
  const boosting = flying && boostHeld;
  let px = player.position.x;
  let pz = player.position.z;
  let water = world.ocean.heightAt(px, pz, t);
  let clear = 99;
  let skim = 0;

  if (flying) {
    // flight model: positive bank = right wing down; heading decreases toward screen-right (-X)
    flight.bank += (rollIn * 0.85 - flight.bank) * (1 - Math.exp(-dt * 3));
    flight.heading += -flight.bank * dt * 1.22 * clamp(flight.speed / CRUISE, .52, 1.2);
    // Ease into a level swim near maximum depth, still allowing an immediate climb.
    const depthMix=smooth(.4,DIVE_DEPTH-.35,water-player.position.y);
    const pitchTarget = pitchIn * THREE.MathUtils.degToRad(80) * (pitchIn<0 ? 1-.92*depthMix : 1);
    const pitchResponse = controls.stickPitch ? (Math.abs(pitchIn)<.09 ? 3.3 : 2.6)
      : pitchTarget*flight.pitch<0 ? 6.8 : Math.abs(pitchIn)<.09 ? 6.1 : 4.95;
    flight.pitch += (pitchTarget-flight.pitch)*(1-Math.exp(-dt*pitchResponse));
    const targetSpeed = boosting ? BOOST : CRUISE;
    const response = flight.dipped ? .55 : boosting ? 3.2 : flight.speed < CRUISE - 8 ? 1.08 : 2.5;
    flight.speed += (targetSpeed - flight.speed) * (1 - Math.exp(-dt * response));
    if (Math.abs(targetSpeed - flight.speed) < .1) flight.speed = targetSpeed;

    fwd.set(Math.sin(flight.heading) * Math.cos(flight.pitch), Math.sin(flight.pitch), Math.cos(flight.heading) * Math.cos(flight.pitch));
    player.position.addScaledVector(fwd, flight.speed * dt);
    // what is left of a take-off leap, the wings and legs drawing in
    if (flight.lift > 0) {
      player.position.y += flight.lift * dt;
      flight.lift = Math.max(0, flight.lift - dt * 8);
    }
    fold.wings = Math.max(0, fold.wings - dt * 3);
    fold.legs = Math.max(0, fold.legs - dt * 0.9);
    px = player.position.x;
    pz = player.position.z;

    // the sea: the belly may dip in, the ceiling sits above the clouds
    water = world.ocean.heightAt(px, pz, t);
    const vDown = -fwd.y * flight.speed - flight.heave;
    // Keep the impact at the surface, but let momentum carry the wings below it.
    const depth=water-player.position.y;
    const sub = clamp((depth + BELLY) / (BELLY + .85), 0, 1);
    const deep = smooth(.55,DIVE_DEPTH,depth);
    if (sub > 0) {
      if (!flight.dipped && vDown > 2) flight.speed *= 1 - clamp(vDown / 45, 0, 0.3);
      flight.speed = Math.max(6, flight.speed - sub * (4 + (.011+.008*deep) * flight.speed * flight.speed) * dt);
      flight.heave += (sub * (11+9*deep) - flight.heave * (1.5 + 4 * sub)) * dt;
      flight.wet = Math.min(1, flight.wet + sub * dt * 1.5);
      const lift = .055 + sub * .14 + deep * .095;
      if (flight.pitch < lift) flight.pitch += (lift - flight.pitch) * (1 - Math.exp(-dt * (1.3 + sub * 2.8 + deep*4.5)));
    } else {
      // out of the water the pop settles back into the glide, and the body drips dry
      flight.heave *= Math.exp(-dt * 2.4);
      flight.wet = Math.max(0, flight.wet - dt * 0.45);
    }
    flight.dipped = sub > 0;
    player.position.y += flight.heave * dt;
    if (player.position.y < water - DIVE_DEPTH) {
      player.position.y = water - DIVE_DEPTH;
      flight.heave = Math.max(0, flight.heave);
    }
    if (player.position.y > 650) {
      player.position.y = 650;
      if (flight.pitch > 0) flight.pitch *= 0.6;
    }
    clear = player.position.y - BELLY - water;
    skim = clamp(1 - clear / 1.6, 0, 1) * (1-.88*deep);
    flight.speed -= skim * dt * 5;
    skimAt.set(px - fwd.x * 1.5, water, pz - fwd.z * 1.5);
    if (dt > 0) world.spray.skim("body", skimAt, fwd, flight.speed, skim * .52, dt, 1.7);

    if (sub > 0.15 && dt > 0) world.spray.skim("bow", tmp.set(px + fwd.x * 2.5, water, pz + fwd.z * 2.5), fwd, flight.speed, sub * (.65-.58*deep), dt, 2.4);
    flight.splashCd -= dt;
    if (clear < 0 && depth < 1.6 && vDown > 3 && flight.splashCd <= 0) {
      const power = clamp(vDown / 12, 0.5, 1.9);
      tmp.set(px, water, pz);
      world.spray.splash(tmp, power, true);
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
      if(r.damaged && insideCut(r.damaged,r.damaged.worldToLocal(tmp.copy(player.position)),2.4))continue;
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
  } else {
    if (mode === "landing") landingStep(dt);
    else if (mode === "takeoff") takeoffStep(dt);
    else standStep(dt);
    fwd.set(Math.sin(flight.heading) * Math.cos(flight.pitch), Math.sin(flight.pitch), Math.cos(flight.heading) * Math.cos(flight.pitch));
    px = player.position.x;
    pz = player.position.z;
    water = world.ocean.heightAt(px, pz, t);
  }
  flight.shake = Math.max(0, flight.shake - dtReal * 1.8);

  // recoil: a damped spring that throws the dragon back a little when it fires
  flight.recoilV += (-flight.recoil * 90 - flight.recoilV * 12) * dt;
  flight.recoil += flight.recoilV * dt;

  const standing = mode === "landed" || onFoot || mode === "takeoff";
  const crouch = mode === "takeoff" ? smooth(0, TAKEOFF_CROUCH, modeT) : 0;
  player.rotation.set(0, flight.heading, 0);
  body.rotation.set(-flight.pitch * (flying ? 1 : .9) - flight.recoil * 0.25, 0, flight.bank, "YXZ");
  body.position.set(0, standing ? Math.sin(t * 1.3) * 0.025 - crouch * 0.4 : Math.sin(t * 2.3) * 0.15 * (1 - fold.legs), -flight.recoil);
  if (mode === 'walk' || mode === 'landed') {
    body.position.y += .06 * companion.gait * Math.sin(companion.phase * 2);
    body.rotation.z += .036 * companion.gait * Math.sin(companion.phase);
  }

  // ---------- plasma: hold to build it up, release to fire ----------
  carrier.copy(fwd).multiplyScalar(flight.speed);
  fireCooldown -= dt;
  const fireHeld = screen === "play" && (mode === "fly" || mode === "landed") && (controls.fire || controls.keyFire());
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
    if (flying) flight.speed = Math.max(0, flight.speed - 2 - power * 4);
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
  // change in tempo bends the rhythm smoothly instead of jumping. Folded on the ground, they rest.
  if (flying) {
    const flapTarget = flight.dipped ? .11 : clamp(0.35 + pitchIn * 0.45 + (boosting ? 0.4 : 0) - Math.max(0, -pitchIn) * 0.3, 0.08, 0.92);
    flight.flap += (Math.max(flapTarget, flight.lift / 9) - flight.flap) * (1 - Math.exp(-dt * 1.3));
  }
  flight.phase += (4.18 + flight.flap * 2.18) * dt * (1 - smooth(0,1,fold.wings));
  // on the ground the dragon looks about, and keeps an eye on its rider
  let lookTo = 0;
  if (onFoot) lookTo = clamp(wrapPi(Math.atan2(hero.root.position.x - px, hero.root.position.z - pz) - flight.heading), -0.75, 0.75);
  else if (mode === "landed") lookTo = 0.3 * Math.sin(t * 0.33) * smooth(0.2, 0.7, Math.sin(t * 0.19));
  dragonLook += (lookTo - dragonLook) * (1 - Math.exp(-dt * 2.2));
  if (debugPose !== "rest") {
    dragon?.animate({
      t: debugPose === "freeze" ? 0 : t,
      phase: debugPose === "freeze" ? 0 : flight.phase,
      flap: flight.flap,
      glide: 1 - flight.flap,
      bank: flight.bank,
      mouthOpen: Math.min(1, flight.mouth * 1.6),
      climb: flying ? flight.pitch : 0,
      land: fold.wings,
      gear: fold.legs,
      look: dragonLook,
      gait: companion.gait,
      stride: companion.phase,
      wet:flight.wet,
    });
  }
  followSaddle();

  // Rider: rides the wingbeat a beat late, leans into turns, tucks down on boost and rocks back on a shot;
  // or climbs off and walks about
  if (mode === "dismount" || mode === "mount") hopStep(dt);
  else if (mode === "walk") walkStep(dt);
  else if (debugPose !== "rest") {
    const ph = debugPose === "freeze" ? 0 : flight.phase;
    const beat = Math.sin(ph - 1.1) * (1 - fold.wings);
    const amp = 0.4 + flight.flap * 0.6;
    heroPose.tuck! += ((boosting ? 1 : 0) - heroPose.tuck!) * (1 - Math.exp(-dt * 3));
    heroPose.t = t;
    heroPose.bob = beat * amp;
    heroPose.wind = Math.max(4, flight.speed);
    heroPose.lean = flight.bank * 0.25;
    hero.root.rotation.set(-flight.recoil * 0.6 + flight.pitch * 0.12, -flight.bank * 0.08, flight.bank * 0.14);
    hero.root.position.set(0,-hero.seat,0).applyQuaternion(hero.root.quaternion);
    hero.root.position.y+=.02 + beat * .024 * amp - heroPose.tuck! * .02;
    hero.root.position.z+=seat.z;
    hero.update(dt, heroPose);
    standInStirrups(1);
    holdGrip(1);
  }

  if(passenger.active) {
    const hold=mode==='walk'?0:mode==='dismount'?1-smooth(0,.23,modeT/hop.dur):mode==='mount'?smooth(.75,1,modeT/hop.dur):1;
    passenger.update(dt,hero,heroPose,hold,dragonLook);
  }

  // wingtips
  if (dragon) dragon.wingTips(tipL, tipR);
  else {
    tmp.crossVectors(fwd, UP).normalize();
    tipL.copy(player.position).addScaledVector(tmp, -5);
    tipR.copy(player.position).addScaledVector(tmp, 5);
  }
  let tipSkim = 0;
  if (dt > 0 && flying) {
    for (const [tip, key] of [[tipL, "tipL"], [tipR, "tipR"]] as const) {
      const hw = world.ocean.heightAt(tip.x, tip.z, t);
      const s = clamp(1 - (tip.y - hw) / 0.7, 0, 2.2)*(1-smooth(.85,3.5,hw-tip.y));
      if (s > 0) {
        world.spray.skim(key, tmp.set(tip.x, hw, tip.z), fwd, flight.speed, s * 0.85, dt, 0.5 + Math.max(0, s - 1) * 0.6);
        tipSkim = Math.max(tipSkim, Math.min(1, s));
        // the wing cutting in: a burst of spray right away, not only the trail behind it
        if (tipWet[key] < 0.5 && s > 0.8 && hw-tip.y<1.4) {
          world.spray.splash(tmp, 0.35 + Math.min(1, flight.speed / 60) * 0.4, true);
          sound.splash(tmp, 0.5);
        }
      }
      tipWet[key] = s;
    }
    const drag = Math.max(0, tipWet.tipR - 0.5) - Math.max(0, tipWet.tipL - 0.5);
    flight.heading -= drag * dt * 0.35;
    flight.speed -= (Math.max(0, tipWet.tipL - 0.5) + Math.max(0, tipWet.tipR - 0.5)) * dt * 3;
    // after a dip, water runs off the wings and the belly and falls away behind
    if (flight.wet > 0.02 && clear > 0.4) {
      dripVel.copy(fwd).multiplyScalar(flight.speed);
      dripVel.y += flight.heave;
      const rate = 420 * flight.wet * flight.wet;
      world.spray.drip("dripL", player.position, tipL, dripVel, rate, dt);
      world.spray.drip("dripR", player.position, tipR, dripVel, rate, dt);
      tmp.copy(player.position).addScaledVector(fwd, 2.2);
      dripTail.copy(player.position).addScaledVector(fwd, -3.5);
      world.spray.drip("dripB", tmp, dripTail, dripVel, rate * 0.6, dt);
    }
  }

  // each downstroke: a whoosh from both wings, and air hitting the water when flying low
  const stroke = Math.floor((flight.phase - Math.PI / 2) / (Math.PI * 2));
  if (stroke !== lastStroke) {
    lastStroke = stroke;
    if (fold.wings < 0.6) {
      const k = 0.3 + flight.flap * 0.7;
      sound.flap(tipL, k);
      sound.flap(tipR, k);
      if (clear < 10 && clear > -BELLY) world.spray.downwash(tmp.set(px, water, pz), (1 - clear / 10) * k);
    }
  }

  // landing spots come and go as you fly over the islands
  if (flying && t - landCheckAt > 0.14) {
    landCheckAt = t;
    const ok = !!dragon && player.position.y - Math.max(water, world.island.heightAt(px, pz)) < 60 && findLandingSpot(spotTmp);
    if (ok !== landSpotOk) {
      landSpotOk = ok;
      refreshCtx();
    }
  }

  blasts.listener.copy(camera.position);
  blasts.update(dt, world.rocks, waterAt, world.island.solid);

  // ---------- camera ----------
  if (mode === "walk" || mode === "dismount") walkCamera(dt, dtReal);
  else if (mode === "landed" || mode === "mount") standCamera(dt, dtReal);
  else chaseCamera(dt, dtReal,water-player.position.y);
  camFrom.apply(dtReal);
  const camWater = world.ocean.heightAt(camera.position.x, camera.position.z, t);
  const camGround = world.island.heightAt(camera.position.x, camera.position.z);
  camera.position.y = Math.max(camera.position.y, camWater + (onFoot ? 0.5 : 1.1), camGround + (onFoot ? 0.35 : 2));
  if (flight.shake > 0 && !reduceMotion.matches) {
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
  const windSpeed = screen === "pause" ? 0 : onFoot ? walker.speed : flight.speed;
  sound.update(dtReal, windSpeed, boosting, clear, Math.max(skim, tipSkim * 0.7), skim >= tipSkim ? skimAt : tipL.y < tipR.y ? tipL : tipR);
  sound.waterfall(dtReal, fallAt, world.island.nearestFall(camera.position, fallAt));

  updateScenery(dt, debugCam ? debugCam.p : onFoot ? hero.root.position : player.position, onFoot ? hero.root : null);
  draw(dtReal);

  if (t - lastHud > 0.2) {
    lastHud = t;
    if (onFoot) {
      const hp = hero.root.position;
      $("alt").textContent = Math.max(0, Math.round(hp.y - world.ocean.heightAt(hp.x, hp.z, t))).toString();
      $("spd").textContent = Math.round(walker.speed * 3.6).toString();
    } else {
      const ground = Math.max(water, world.island.heightAt(px, pz));
      const submerged=flying && player.position.y<water-.5;
      $("alt").textContent = (submerged ? Math.round(player.position.y-water) : Math.max(0, Math.round(player.position.y - (standing ? stand.height : BELLY) - ground))).toString();
      $("spd").textContent = Math.round(flight.speed * 3.6).toString();
    }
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
  get hero(){return hero;},
  get passenger(){return passenger.active?riders[1]:null;},
  titlePair,
  titleFigure,
  /** debug: draw the next n frames (with ?norender) */
  draw(n = 1) {
    drawNext = n;
  },
  get rendered() {
    return rendered;
  },
  walker,
  stand,
  fold,
  get mode() {
    return mode;
  },
  ctx: ctxAction,
  /** debug: stand the dragon on the ground at x, z facing `deg`, as if it had just landed */
  standAt(x: number, z: number, deg = 0) {
    const h = THREE.MathUtils.degToRad(deg);
    stand.heading = flight.heading = h;
    stand.pitch = flight.pitch = slopePitch(x, z, h);
    stand.pos.set(x, standY(x, z, h), z);
    player.position.copy(stand.pos);
    flight.speed = flight.bank = 0;
    fold.wings = fold.legs = 1;
    if (mode !== "landed") {
      seatRider();
      setMode("landed");
    }
    return landable(x, z, h);
  },
};

// Steering: device tilt (relative to a calibrated pose, filtered and shaped for fine control), an on-screen
// joystick, or the keyboard. Camera: drag the screen to orbit 360°, pinch or wheel to zoom, double tap / C to reset.

export type SteerMode = "auto" | "tilt" | "stick";

type Pointer = { x: number; y: number; sx: number; sy: number; t: number };

const LOOK_HOLD_MS = 3000;
const DEG = Math.PI / 180;

export class Controls {
  roll = 0; // -1 (left) .. 1 (right)
  pitch = 0; // -1 (dive) .. 1 (climb)
  boost = false;
  fire = false;
  hasTilt = false;
  /** iOS asks for motion permission; it can only be requested from a tap. */
  tiltNeedsTap = false;
  onTilt: () => void = () => {};
  /** Off on the title screen and while paused. */
  enabled = false;
  titleView = false;
  /** On foot: the joystick is always on screen and it walks instead of steering. */
  walking = false;
  /** walking direction, each -1..1: x to the right of the view, y away from it */
  move = { x: 0, y: 0 };

  mode: SteerMode = "auto";
  /** 0 = calm (needs a big tilt), 1 = sharp (a small tilt is enough) */
  sensitivity = 0.5;
  stickPitch = false;
  invert = false;

  orbitYaw = 0;
  orbitPitch = 0;
  zoom = 1;
  private lastLook = -1e9;

  private rawRoll = 0;
  private rawPitch = 0;
  private fRoll = 0; // filtered
  private fPitch = 0;
  private neutralPitch = 0;
  private neutralRoll = 0;
  private gotSample = false;
  private listening = false;
  private keys = new Set<string>();
  private keyAxis = { x: 0, y: 0 };
  private pointers = new Map<number, Pointer>();
  private pinch = 0;
  private lastTap = { t: 0, x: 0, y: 0 };
  private stick = { x: 0, y: 0, id: -1 };

  constructor(private canvas: HTMLElement) {
    window.addEventListener("keydown", (e) => {
      this.keys.add(e.code);
      if (this.titleView && e.code === 'KeyC') this.resetView();
      if (!this.enabled) return;
      if (e.code === "Space" || e.code.startsWith("Arrow")) e.preventDefault();
      if (e.code === "KeyC") this.resetView();
    });
    window.addEventListener("keyup", (e) => this.keys.delete(e.code));
    window.addEventListener("blur", () => this.keys.clear());

    canvas.addEventListener("pointerdown", this.onDown);
    canvas.addEventListener("pointermove", this.onMove);
    canvas.addEventListener("pointerup", this.onUp);
    canvas.addEventListener("pointercancel", this.onUp);
    canvas.addEventListener("dblclick", () => this.resetView());
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (!this.enabled && !this.titleView) return;
        this.zoom = clamp(this.zoom * Math.exp(e.deltaY * 0.0012), 0.45, 2.6);
        this.lastLook = performance.now();
      },
      { passive: false },
    );
  }

  /** Tilt is steering right now. */
  get usingTilt() {
    return this.hasTilt && this.mode !== "stick";
  }
  /** The joystick should be on screen (touch devices only, decided by the page). In auto mode it stays
   * on screen next to tilt and takes over while the thumb is on it. */
  get wantsStick() {
    return this.walking || this.mode !== "tilt" || !this.hasTilt;
  }

  get looking() {
    return this.pointers.size > 0;
  }

  resetView() {
    this.orbitYaw = 0;
    this.orbitPitch = 0;
    this.zoom = 1;
    this.lastLook = -1e9;
  }

  // ---------- camera drag ----------
  private onDown = (e: PointerEvent) => {
    if (!this.enabled && !this.titleView) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now() });
    this.canvas.setPointerCapture(e.pointerId);
    this.pinch = 0;
  };

  private onMove = (e: PointerEvent) => {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    const all = [...this.pointers.values()];
    if (all.length >= 2) {
      const d = Math.hypot(all[0].x - all[1].x, all[0].y - all[1].y);
      if (this.pinch > 0) this.zoom = clamp(this.zoom * (this.pinch / d), 0.45, 2.6);
      this.pinch = d;
    } else {
      const k = (Math.PI * 1.6) / window.innerHeight;
      this.orbitYaw -= dx * k;
      this.orbitPitch = clamp(this.orbitPitch + dy * k, -0.75, 1.25);
      if (this.orbitYaw > Math.PI) this.orbitYaw -= Math.PI * 2;
      if (this.orbitYaw < -Math.PI) this.orbitYaw += Math.PI * 2;
    }
    this.lastLook = performance.now();
  };

  private onUp = (e: PointerEvent) => {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    this.pointers.delete(e.pointerId);
    this.pinch = 0;
    const now = performance.now();
    const still = Math.hypot(p.x - p.sx, p.y - p.sy) < 12 && now - p.t < 250;
    if (still && e.pointerType !== "mouse") {
      if (now - this.lastTap.t < 320 && Math.hypot(p.x - this.lastTap.x, p.y - this.lastTap.y) < 40) this.resetView();
      this.lastTap = { t: now, x: p.x, y: p.y };
    }
  };

  // ---------- joystick: the base jumps under the thumb, the knob follows it within the ring ----------
  // Listened for on the whole document in the capture phase, so no overlay, retargeting or browser quirk
  // can swallow the thumb. Touch events and pointer events are both accepted for the same finger: some
  // browsers (iPad Safari) cancel the pointer once the touch is claimed, others send pointers only.
  private stickReset: () => void = () => {};
  releaseStick() {
    this.stickReset();
  }
  attachStick(zone: HTMLElement) {
    const base = zone.querySelector<HTMLElement>(".stick-base")!;
    const knob = zone.querySelector<HTMLElement>(".stick-knob")!;
    let cx = 0;
    let cy = 0;
    let touchId: number | null = null;
    let pointerId: number | null = null;
    const radius = () => Math.max(40, base.offsetWidth * 0.5 || 60);
    const inZone = (x: number, y: number, target: EventTarget | null) => {
      if (!this.enabled || zone.hidden) return false;
      if (target instanceof Element && target.closest("button, .card, .overlay")) return false;
      const r = zone.getBoundingClientRect();
      return r.width > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };

    const place = () => {
      const zr = zone.getBoundingClientRect();
      const r = radius();
      cx = clamp(cx, zr.left + r + 8, zr.right - r - 8);
      cy = clamp(cy, zr.top + r + 8, zr.bottom - r - 8);
      base.style.left = `${cx - zr.left - r}px`;
      base.style.bottom = `${zr.bottom - cy - r}px`;
    };
    const move = (x: number, y: number) => {
      const r = radius();
      let dx = (x - cx) / (r * 0.8);
      let dy = (y - cy) / (r * 0.8);
      let m = Math.hypot(dx, dy);
      // a thumb that runs well past the ring drags the base along, so turning back needs no long reach
      if (m > 1.3) {
        const pull = (m - 1.3) / m;
        cx += (x - cx) * pull;
        cy += (y - cy) * pull;
        place();
        dx = (x - cx) / (r * 0.8);
        dy = (y - cy) / (r * 0.8);
        m = Math.hypot(dx, dy);
      }
      if (m > 1) {
        dx /= m;
        dy /= m;
      }
      knob.style.transform = `translate3d(${(dx * r * 0.8).toFixed(1)}px, ${(dy * r * 0.8).toFixed(1)}px, 0)`;
      this.stick.x = dx;
      this.stick.y = -dy;
    };
    const begin = (x: number, y: number) => {
      if (this.stick.id >= 0) return move(x, y);
      this.stick.id = 1;
      cx = x;
      cy = y;
      place();
      zone.classList.add("active");
      move(x, y);
    };
    const reset = () => {
      touchId = pointerId = null;
      this.stick = { x: 0, y: 0, id: -1 };
      zone.classList.remove("active");
      knob.style.transform = "";
      base.style.left = "";
      base.style.bottom = "";
    };
    this.stickReset = reset;

    const find = (list: TouchList) => {
      for (let i = 0; i < list.length; i++) if (list[i].identifier === touchId) return list[i];
      return null;
    };
    const opts = { capture: true, passive: false } as const;
    document.addEventListener(
      "touchstart",
      (e) => {
        // a thumb whose release never arrived is dropped as soon as it is missing from the screen
        if (touchId !== null && !find(e.touches)) reset();
        if (touchId !== null) return;
        for (let i = 0; i < e.changedTouches.length; i++) {
          const t = e.changedTouches[i];
          if (!inZone(t.clientX, t.clientY, t.target)) continue;
          touchId = t.identifier;
          begin(t.clientX, t.clientY);
          if (e.cancelable) e.preventDefault();
          break;
        }
      },
      opts,
    );
    document.addEventListener(
      "touchmove",
      (e) => {
        if (touchId === null) return;
        const t = find(e.changedTouches);
        if (!t) return;
        move(t.clientX, t.clientY);
        if (e.cancelable) e.preventDefault();
      },
      opts,
    );
    const touchEnd = (e: TouchEvent) => {
      if (touchId !== null && find(e.changedTouches)) reset();
    };
    document.addEventListener("touchend", touchEnd, true);
    document.addEventListener("touchcancel", touchEnd, true);

    document.addEventListener(
      "pointerdown",
      (e) => {
        if (pointerId !== null || !inZone(e.clientX, e.clientY, e.target)) return;
        pointerId = e.pointerId;
        begin(e.clientX, e.clientY);
        // the camera drag must not see the thumb that steers
        e.stopPropagation();
      },
      true,
    );
    document.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerId === pointerId) move(e.clientX, e.clientY);
      },
      true,
    );
    const pointerEnd = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      pointerId = null;
      // a cancelled touch pointer: the touch events carry the thumb from here
      if (touchId === null || e.type === "pointerup") reset();
    };
    document.addEventListener("pointerup", pointerEnd, true);
    document.addEventListener("pointercancel", pointerEnd, true);
    window.addEventListener("blur", reset);
  }

  // ---------- tilt ----------
  /** Listen for tilt right away where the browser allows it (Android, most tablets). */
  autoTilt() {
    const DOE = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } })
      .DeviceOrientationEvent;
    if (!DOE) return;
    if (typeof DOE.requestPermission === "function") {
      this.tiltNeedsTap = navigator.maxTouchPoints>0 || matchMedia("(any-pointer: coarse)").matches;
      return;
    }
    this.listen();
  }

  /** Call from a tap (pointerup / touchend) on iOS. */
  async requestTilt(explicit=false) {
    if (!this.tiltNeedsTap && !(explicit && !this.listening)) return;
    this.tiltNeedsTap = false;
    const DOE = (window as unknown as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } })
      .DeviceOrientationEvent;
    try {
      const r = await DOE?.requestPermission?.();
      if (r === "granted" || (DOE && !DOE.requestPermission)) this.listen();
    } catch {
      /* declined: keep the joystick */
    }
  }

  private listen() {
    if (this.listening) return;
    this.listening = true;
    window.addEventListener("deviceorientation", this.onOrient);
  }

  calibrate() {
    this.neutralPitch = this.fPitch = this.rawPitch;
    this.neutralRoll = this.fRoll = this.rawRoll;
  }

  private onOrient = (e: DeviceOrientationEvent) => {
    if (e.beta == null || e.gamma == null) return;
    const b = e.beta * DEG;
    const g = e.gamma * DEG;
    // world-down expressed in device axes, then turned into screen axes for the current orientation
    const dx = Math.sin(g) * Math.cos(b);
    const dy = -Math.sin(b);
    const dz = -Math.cos(g) * Math.cos(b);
    const ang = (screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0) * DEG;
    const sx = dx * Math.cos(ang) - dy * Math.sin(ang);
    const sy = dx * Math.sin(ang) + dy * Math.cos(ang);
    // Held up in front of you, turning the tablet like a steering wheel steers by the wheel's own angle and
    // leaves climb and dive alone, however far back the screen is tipped; lying flat it steers by tipping
    // a side down. Between the two the readings blend.
    const up = smoothstep(0.25, 0.6, -sy);
    const side = Math.asin(clamp(sx, -1, 1));
    const wheel = Math.atan2(sx, Math.max(1e-3, -sy));
    this.rawRoll = side + (wheel - side) * up;
    this.rawPitch = Math.atan2(dz, -sy + (Math.hypot(sx, sy) + sy) * up);
    if (!this.gotSample) {
      this.gotSample = true;
      this.hasTilt = true;
      this.calibrate();
      this.onTilt();
    }
  };

  update(dt: number) {
    let r = 0;
    let p = 0;

    if (this.hasTilt) {
      // Adaptive smoothing: hand tremor is filtered hard, a deliberate tilt passes through quickly.
      let dp = this.rawPitch - this.fPitch;
      if (dp > Math.PI) dp -= Math.PI * 2;
      if (dp < -Math.PI) dp += Math.PI * 2;
      const dr = this.rawRoll - this.fRoll;
      const cut = (d: number) => 1 - Math.exp(-dt * (4 + 70 * Math.min(1, Math.abs(d) / (12 * DEG))));
      this.fRoll += dr * cut(dr);
      // Damp tiny sensor noise while passing a deliberate change of pitch promptly.
      this.fPitch += dp * (1-Math.exp(-dt*(9+57*smoothstep(.32,6,Math.abs(dp)/DEG))));
    }

    if (this.usingTilt) {
      const range = lerp(42, 14, this.sensitivity) * DEG;
      r = shape(clamp((this.fRoll - this.neutralRoll) / range, -1, 1));
      let dp = this.fPitch - this.neutralPitch;
      if (dp > Math.PI) dp -= Math.PI * 2;
      if (dp < -Math.PI) dp += Math.PI * 2;
      p = pitchCurve(dp / (range * 0.76),.033);
    }

    if (this.stick.id >= 0) {
      r = shape(this.stick.x, 0.07);
      this.stickPitch = true;
      const y = this.stick.y;
      const travel = clamp((Math.abs(y) - .055) / .945, 0, 1);
      p = Math.sign(y) * Math.pow(travel, lerp(2.7, 1.45, this.sensitivity));
    } else if (Math.abs(p) > .015) {
      this.stickPitch = false;
    }

    // keys ramp in so a short press is a small correction
    const k = this.keys;
    const kx = (k.has("ArrowRight") || k.has("KeyD") ? 1 : 0) - (k.has("ArrowLeft") || k.has("KeyA") ? 1 : 0);
    const ky = (k.has("ArrowUp") || k.has("KeyW") ? 1 : 0) - (k.has("ArrowDown") || k.has("KeyS") ? 1 : 0);
    const ramp = (cur: number, to: number) => (to ? clamp(cur + to * dt * 2.6, -1, 1) : cur * Math.exp(-dt * 10));
    this.keyAxis.x = ramp(this.keyAxis.x, kx);
    this.keyAxis.y = ramp(this.keyAxis.y, ky);
    if (kx || Math.abs(this.keyAxis.x) > 0.02) r = this.keyAxis.x;
    if (ky || Math.abs(this.keyAxis.y) > 0.02) {
      p = this.keyAxis.y;
      this.stickPitch = false;
    }

    // walking takes the stick or the keys as they are: no tilt, no ramp, no inverting
    let mx = 0;
    let my = 0;
    if (this.stick.id >= 0) {
      mx = this.stick.x;
      my = this.stick.y;
    }
    if (kx || ky) {
      mx = kx / Math.hypot(kx, ky);
      my = ky / Math.hypot(kx, ky);
    }
    const ml = Math.hypot(mx, my);
    if (ml < 0.1 || !this.enabled) mx = my = 0;
    this.move.x = mx;
    this.move.y = my;

    if (this.invert) p = -p;
    if (!this.enabled || this.walking) r = p = 0;

    const s = 1 - Math.exp(-dt * 9);
    this.roll += (r - this.roll) * s;
    const response = p*this.pitch<0 ? 24 : Math.abs(p)<.015 ? 21 : 15;
    this.pitch += (p - this.pitch) * (1-Math.exp(-dt*response));

    // the view drifts back behind the dragon a few seconds after you let go
    if (!this.titleView && !this.looking && performance.now() - this.lastLook > LOOK_HOLD_MS) {
      const d = Math.exp(-dt * 1.4);
      this.orbitYaw *= d;
      this.orbitPitch *= d;
    }
  }

  keyBoost() {
    return this.enabled && (this.keys.has("Space") || this.keys.has("ShiftLeft"));
  }
  keyFire() {
    return this.enabled && this.keys.has("KeyF");
  }
  keyJump() {
    return this.enabled && this.keys.has("Space");
  }
  keyRun() {
    return this.enabled && (this.keys.has("ShiftLeft") || this.keys.has("ShiftRight"));
  }
}

function smoothstep(e0: number, e1: number, x: number) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}
function clamp(v: number, a: number, b: number) {
  return Math.min(b, Math.max(a, v));
}
function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}
/** Small dead zone, then a soft curve: fine near the centre, full authority at the edge. */
function pitchCurve(v:number,dead:number) {
  const x=clamp((Math.abs(v)-dead)/(1-dead),0,1);
  return Math.sign(v)*x*(.74+.26*x);
}
function shape(v: number, dead = 0.03) {
  const a = Math.abs(v);
  if (a < dead) return 0;
  const x = Math.min(1, (a - dead) / (1 - dead));
  return Math.sign(v) * (0.45 * x * x * x + 0.55 * x);
}

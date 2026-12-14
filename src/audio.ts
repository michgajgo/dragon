import * as THREE from "three";
import { asset } from "./asset";

// Spatial sound, all synthesized: wind and sea beds around the listener, and one-shots (wingbeats,
// plasma, splashes, impacts) placed in 3D with HRTF panning so they come from where they happen.

type Bed = { gain: GainNode; filter: BiquadFilterNode };

const _f = new THREE.Vector3();
const _u = new THREE.Vector3();

export class Sound {
  readonly ctx: AudioContext;
  private master: GainNode;
  private noise: AudioBuffer;
  private wind: Bed[] = [];
  private rumble: Bed;
  private sea: Bed;
  private skim: Bed & { panner: PannerNode };
  /** the nearest waterfall: the deep thunder of the plunge and the hiss of white water */
  private fall: { low: Bed; hiss: Bed; panner: PannerNode; swell: number };
  private muted = false;
  private gust = 0;
  /** an outdoor space: plasma shots and blasts ring off the sea and the cliffs */
  private verb: ConvolverNode;
  private verbIn: GainNode;
  // the theme tune, looping; it runs past the compressor so explosions do not pump it
  private music: HTMLAudioElement;
  private musicGain: GainNode;
  private musicOn = false;
  private musicLevel = 0.18;

  constructor() {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new AC({ latencyHint: "interactive" });
    const ctx = this.ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 4;
    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    this.master.connect(comp).connect(ctx.destination);
    this.noise = this.makeNoise(4);

    // Wind: two decorrelated noise bands, one per ear, plus a low body rumble
    for (const side of [-0.8, 0.8]) {
      const p = ctx.createStereoPanner();
      p.pan.value = side;
      this.wind.push(this.bed("bandpass", 700, 0.6, p));
      p.connect(this.master);
    }
    this.rumble = this.bed("lowpass", 160, 0.7, this.master);
    this.sea = this.bed("lowpass", 650, 0.5, this.master);
    const panner = this.panner(4, 1.2);
    panner.connect(this.master);
    this.skim = { ...this.bed("bandpass", 1500, 0.45, panner), panner };
    const fallPanner = this.panner(70);
    fallPanner.connect(this.master);
    this.fall = { low: this.bed("lowpass", 420, 0.6, fallPanner), hiss: this.bed("bandpass", 1800, 0.5, fallPanner), panner: fallPanner, swell: 0 };

    this.verb = ctx.createConvolver();
    this.verb.buffer = this.makeSpace(2.2);
    this.verbIn = ctx.createGain();
    this.verbIn.gain.value = 0.5;
    this.verbIn.connect(this.verb).connect(this.master);

    this.music = new Audio(asset("/audio/theme.mp3"));
    this.music.loop = true;
    this.music.preload = "auto";
    this.music.setAttribute("playsinline", "");
    this.musicGain = ctx.createGain();
    this.musicGain.gain.value = 0;
    try {
      ctx.createMediaElementSource(this.music).connect(this.musicGain);
      this.musicGain.connect(ctx.destination);
    } catch {
      /* falls back to the element's own output */
    }
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.music.pause();
      else this.playMusic();
    });
  }

  /** Decaying stereo noise, darker as it fades: the impulse of a wide open space. */
  private makeSpace(seconds: number) {
    const ctx = this.ctx;
    const n = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const t = i / ctx.sampleRate;
        // the first reflections come back off the water after a few tens of milliseconds
        const early = t > 0.03 && t < 0.12 ? 1.6 : 1;
        const k = 0.5 + 0.45 * Math.min(1, t / seconds);
        lp = lp * k + (Math.random() * 2 - 1) * (1 - k);
        d[i] = lp * Math.exp(-t * 3.2) * early * 2.2;
      }
    }
    return buf;
  }

  private playMusic() {
    if (!this.musicOn || this.muted || !this.running || document.hidden) return;
    if (this.music.paused) this.music.play().catch(() => {});
    this.musicGain.gain.setTargetAtTime(this.musicLevel, this.ctx.currentTime, 0.6);
  }

  setMusic(on: boolean) {
    this.musicOn = on;
    if (on) this.playMusic();
    else {
      this.musicGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.15);
      this.music.pause();
      this.music.currentTime = 0;
    }
  }

  /** Mix below the wind and wing beats. */
  setMusicLevel(v: number) {
    this.musicLevel = v;
    if (this.musicOn && !this.muted) this.musicGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.8);
  }

  private makeNoise(seconds: number) {
    const ctx = this.ctx;
    const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate);
    const d = buf.getChannelData(0);
    // pink-ish noise (Paul Kellet's filter)
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < d.length; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856;
      b4 = 0.55 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.016898;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    }
    return buf;
  }

  private bed(type: BiquadFilterType, freq: number, q: number, out: AudioNode): Bed {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = freq;
    filter.Q.value = q;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    src.connect(filter).connect(gain).connect(out);
    src.start(0, Math.random() * 3);
    return { gain, filter };
  }

  private panner(ref: number, rolloff = 1) {
    const p = this.ctx.createPanner();
    p.panningModel = "HRTF";
    p.distanceModel = "inverse";
    p.refDistance = ref;
    p.maxDistance = 4000;
    p.rolloffFactor = rolloff;
    return p;
  }

  private place(p: PannerNode, at: THREE.Vector3) {
    if (p.positionX) {
      const t = this.ctx.currentTime;
      p.positionX.setValueAtTime(at.x, t);
      p.positionY.setValueAtTime(at.y, t);
      p.positionZ.setValueAtTime(at.z, t);
    } else p.setPosition(at.x, at.y, at.z);
  }

  /** Browsers start audio only after a tap or key press. */
  unlock() {
    // the tune must be started inside the tap itself or phones refuse it
    if (this.musicOn && !this.muted && this.music.paused) this.music.play().catch(() => {});
    if (this.ctx.state !== "running") this.ctx.resume().then(() => this.playMusic()).catch(() => {});
    else this.playMusic();
  }

  get running() {
    return this.ctx.state === "running";
  }

  setMuted(m: boolean) {
    this.muted = m;
    this.master.gain.setTargetAtTime(m ? 0 : 0.9, this.ctx.currentTime, 0.05);
    if (m) {
      this.musicGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
      this.music.pause();
    } else this.playMusic();
  }

  get isMuted() {
    return this.muted;
  }

  /** Put the ears where the camera is, facing where it looks. */
  listen(camera: THREE.Camera) {
    if (!this.running) return;
    const l = this.ctx.listener;
    camera.getWorldDirection(_f);
    _u.set(0, 1, 0).applyQuaternion(camera.quaternion);
    const p = camera.position;
    if(!Number.isFinite(p.lengthSq()+_f.lengthSq()+_u.lengthSq()))return;
    if (l.positionX) {
      const t = this.ctx.currentTime;
      l.positionX.setValueAtTime(p.x, t);
      l.positionY.setValueAtTime(p.y, t);
      l.positionZ.setValueAtTime(p.z, t);
      l.forwardX.setValueAtTime(_f.x, t);
      l.forwardY.setValueAtTime(_f.y, t);
      l.forwardZ.setValueAtTime(_f.z, t);
      l.upX.setValueAtTime(_u.x, t);
      l.upY.setValueAtTime(_u.y, t);
      l.upZ.setValueAtTime(_u.z, t);
    } else {
      l.setPosition(p.x, p.y, p.z);
      l.setOrientation(_f.x, _f.y, _f.z, _u.x, _u.y, _u.z);
    }
  }

  /** Continuous beds: wind from airspeed, sea from height above the water, rush where the dragon cuts the surface. */
  update(dt: number, speed: number, boost: boolean, altitude: number, skim: number, skimAt: THREE.Vector3) {
    if (!this.running) return;
    const t = this.ctx.currentTime;
    this.gust += (Math.random() - 0.5) * dt * 1.5;
    this.gust *= Math.exp(-dt * 0.6);
    const v = THREE.MathUtils.clamp((speed - 12) / 60, 0, 1.2);
    const w = (0.05 + v * 0.34 + (boost ? 0.1 : 0)) * (1 + this.gust);
    this.wind.forEach((b, i) => {
      b.gain.gain.setTargetAtTime(w * (i ? 1 - this.gust * 0.5 : 1 + this.gust * 0.5), t, 0.12);
      b.filter.frequency.setTargetAtTime(380 + v * 1100 + this.gust * 300 + i * 90, t, 0.2);
    });
    this.rumble.gain.gain.setTargetAtTime(0.06 + v * 0.3, t, 0.2);
    const near = THREE.MathUtils.clamp(1 - altitude / 140, 0, 1);
    this.sea.gain.gain.setTargetAtTime((0.05 + near * near * 0.4) * (0.8 + 0.2 * Math.sin(t * 0.5)), t, 0.3);
    this.sea.filter.frequency.setTargetAtTime(380 + near * 700, t, 0.3);
    this.place(this.skim.panner, skimAt);
    this.skim.gain.gain.setTargetAtTime(skim * (0.35 + v * 0.5), t, 0.06);
    this.skim.filter.frequency.setTargetAtTime(900 + v * 1600, t, 0.1);
  }

  /** The roar of the nearest waterfall from the closest point of its water. Far off the air has soaked up
   *  the hiss and only the low thunder carries; past a couple of kilometres it is gone. */
  waterfall(dt: number, at: THREE.Vector3, dist: number) {
    if (!this.running) return;
    const t = this.ctx.currentTime;
    const f = this.fall;
    f.swell += (Math.random() - 0.5) * dt * 2;
    f.swell *= Math.exp(-dt * 0.8);
    const on = 1 - THREE.MathUtils.smoothstep(dist, 900, 1800);
    const air = THREE.MathUtils.clamp(1 - dist / 700, 0, 1);
    this.place(f.panner, at);
    f.low.gain.gain.setTargetAtTime(on * 0.6 * (1 + f.swell * 0.4), t, 0.25);
    f.low.filter.frequency.setTargetAtTime(220 + air * 380, t, 0.3);
    f.hiss.gain.gain.setTargetAtTime(on * air * 0.34 * (1 - f.swell * 0.3), t, 0.2);
    f.hiss.filter.frequency.setTargetAtTime(1100 + air * 1500, t, 0.3);
  }

  private shot(at: THREE.Vector3, ref: number) {
    const p = this.panner(ref);
    this.place(p, at);
    p.connect(this.master);
    return p;
  }

  private noiseBurst(out: AudioNode, type: BiquadFilterType, f0: number, f1: number, attack: number, decay: number, level: number, q = 0.7, delay = 0) {
    const ctx = this.ctx;
    const t = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(f1, t + attack + decay);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(level, 0.0002), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    src.connect(f).connect(g).connect(out);
    src.start(t, Math.random() * 3);
    src.stop(t + attack + decay + 0.05);
    src.onended = () => g.disconnect();
  }

  private tone(out: AudioNode, type: OscillatorType, f0: number, f1: number, decay: number, level: number, delay = 0) {
    const ctx = this.ctx;
    const t = ctx.currentTime + delay;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + decay);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(level, 0.0002), t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + decay + 0.05);
    o.onended = () => g.disconnect();
  }

  /** One wing pushing air on the downstroke. */
  flap(at: THREE.Vector3, strength: number) {
    if (!this.running) return;
    const p = this.shot(at, 5);
    const k = 0.3 + strength * 0.7;
    this.noiseBurst(p, "lowpass", 260, 700, 0.14, 0.34, 0.5 * k);
    this.tone(p, "sine", 68, 44, 0.3, 0.16 * k);
    setTimeout(() => p.disconnect(), 800);
  }

  private chargeNode: { o: OscillatorNode; o2: OscillatorNode; g: GainNode; p: PannerNode } | null = null;

  /** Rising whine while the blast builds up in the mouth; level 0..1. */
  charge(at: THREE.Vector3, level: number) {
    if (!this.running) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    if (!this.chargeNode) {
      const p = this.shot(at, 5);
      const g = ctx.createGain();
      g.gain.value = 0;
      const o = ctx.createOscillator();
      o.type = "sawtooth";
      const o2 = ctx.createOscillator();
      o2.type = "sine";
      const f = ctx.createBiquadFilter();
      f.type = "bandpass";
      f.frequency.value = 1800;
      f.Q.value = 1.2;
      o.connect(f).connect(g);
      o2.connect(g);
      g.connect(p);
      o.start(t);
      o2.start(t);
      this.chargeNode = { o, o2, g, p };
    }
    const c = this.chargeNode;
    this.place(c.p, at);
    c.o.frequency.setTargetAtTime(380 + level * 1500, t, 0.05);
    c.o2.frequency.setTargetAtTime(760 + level * 2600, t, 0.05);
    c.g.gain.setTargetAtTime(0.03 + level * 0.1, t, 0.04);
  }

  chargeEnd() {
    const c = this.chargeNode;
    if (!c) return;
    this.chargeNode = null;
    const t = this.ctx.currentTime;
    c.g.gain.setTargetAtTime(0, t, 0.02);
    c.o.stop(t + 0.15);
    c.o2.stop(t + 0.15);
    c.o2.onended = () => c.p.disconnect();
  }

  /** The bolt leaving the mouth: a shriek that drops in pitch, a crack and a chest-deep thump. */
  /**
   * The plasma shot, in layers: a sharp crack, a heavy chest thump, the shriek of the bolt tearing away
   * (a growling sweep through a resonant filter), a rush of air behind it, and the echo off the sea.
   */
  launch(at: THREE.Vector3, power: number) {
    if (!this.running) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const p = this.shot(at, 9);
    const send = ctx.createGain();
    send.gain.value = 0.35 + power * 0.35;
    p.connect(send).connect(this.verbIn);

    // crack
    this.noiseBurst(p, "highpass", 7000, 2500, 0.002, 0.07, 0.9 + power * 0.5);
    this.noiseBurst(p, "bandpass", 3200, 900, 0.002, 0.16, 0.6 + power * 0.4, 1.4);
    // thump
    this.tone(p, "sine", 170, 42, 0.42, 0.55 + power * 0.55);
    this.tone(p, "triangle", 95, 30, 0.6, 0.35 * power);

    // shriek: a sawtooth with a fast growl on its pitch, swept down through a ringing band
    const o = ctx.createOscillator();
    o.type = "sawtooth";
    const f0 = 1500 + power * 500;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(140, t + 0.38);
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 55 + power * 30;
    const lfoAmt = ctx.createGain();
    lfoAmt.gain.setValueAtTime(f0 * 0.18, t);
    lfoAmt.gain.exponentialRampToValueAtTime(20, t + 0.38);
    lfo.connect(lfoAmt).connect(o.frequency);
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.Q.value = 5;
    bp.frequency.setValueAtTime(3800, t);
    bp.frequency.exponentialRampToValueAtTime(500, t + 0.42);
    const shape = ctx.createWaveShaper();
    shape.curve = Sound.softClip;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.35 + power * 0.25, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
    o.connect(bp).connect(shape).connect(g).connect(p);
    o.start(t);
    lfo.start(t);
    o.stop(t + 0.55);
    lfo.stop(t + 0.55);
    o.onended = () => g.disconnect();

    // air rushing after the bolt
    this.noiseBurst(p, "bandpass", 2400, 260, 0.03, 0.75, 0.45 + power * 0.35, 0.9);
    setTimeout(() => {
      p.disconnect();
      send.disconnect();
    }, 3200);
  }

  private static softClip = (() => {
    const c = new Float32Array(1024);
    for (let i = 0; i < c.length; i++) {
      const x = (i / (c.length - 1)) * 2 - 1;
      c[i] = Math.tanh(x * 2.5) / Math.tanh(2.5);
    }
    return c;
  })();

  /** Stone breaking up and raining into the sea. */
  crumble(at: THREE.Vector3, size = 1) {
    if (!this.running) return;
    const p = this.shot(at, 25);
    this.noiseBurst(p, "bandpass", 1600, 300, 0.02, 1.6, 0.5 * size, 1.4);
    this.noiseBurst(p, "lowpass", 300, 50, 0.08, 2.2, 0.7 * size);
    setTimeout(() => p.disconnect(), 3000);
  }

  zap(at: THREE.Vector3) {
    if (!this.running) return;
    const p = this.shot(at, 6);
    this.tone(p, "sawtooth", 1500, 140, 0.42, 0.18);
    this.tone(p, "square", 760, 90, 0.32, 0.07);
    this.noiseBurst(p, "highpass", 4000, 1200, 0.005, 0.25, 0.25);
    setTimeout(() => p.disconnect(), 900);
  }

  boom(at: THREE.Vector3, size = 1) {
    if (!this.running) return;
    const p = this.shot(at, 30);
    const send = this.ctx.createGain();
    send.gain.value = 0.6;
    p.connect(send).connect(this.verbIn);
    setTimeout(() => send.disconnect(), 4000);
    this.noiseBurst(p, "lowpass", 1400, 90, 0.01, 1.5, 1.2 * size);
    this.tone(p, "sine", 70, 28, 1.0, 0.7 * size);
    setTimeout(() => p.disconnect(), 2000);
  }

  splash(at: THREE.Vector3, size = 1) {
    if (!this.running) return;
    const p = this.shot(at, 12);
    this.noiseBurst(p, "bandpass", 900, 2600, 0.015, 0.9 + size * 0.4, 1.1 * size, 0.5);
    this.noiseBurst(p, "lowpass", 600, 120, 0.01, 0.6, 0.6 * size);
    setTimeout(() => p.disconnect(), 2200);
  }

  /**
   * The dragon slamming into rock, strength about 0.3..1.3: the contact crack, a heavy body blow with a
   * leathery slap, stone crunching under the claws, grit and pebbles rattling down the face, a short
   * grunt from the dragon and the boom rolling back off the cliff.
   */
  thud(at: THREE.Vector3, strength = 1) {
    if (!this.running) return;
    const ctx = this.ctx;
    const k = Math.min(1.3, Math.max(0.25, strength));
    const p = this.shot(at, 14);
    const send = ctx.createGain();
    send.gain.value = 0.25 + k * 0.35;
    p.connect(send).connect(this.verbIn);
    // body blow through a soft clipper, so it punches instead of booming
    const body = ctx.createWaveShaper();
    body.curve = Sound.softClip;
    const bodyOut = ctx.createGain();
    bodyOut.gain.value = 0.8;
    body.connect(bodyOut).connect(p);
    this.tone(body, "sine", 135, 34, 0.55, 0.95 * k);
    this.tone(body, "triangle", 78, 30, 0.42, 0.45 * k);
    // contact crack and leather slap
    this.noiseBurst(p, "highpass", 5200, 2600, 0.001, 0.045, 0.55 * k);
    this.noiseBurst(p, "bandpass", 620, 260, 0.002, 0.11, 0.9 * k, 1.1);
    // stone crunching
    this.noiseBurst(p, "bandpass", 1500, 700, 0.004, 0.2, 0.6 * k, 1.6);
    this.noiseBurst(p, "bandpass", 2600, 1300, 0.003, 0.12, 0.35 * k, 2.2, 0.03);
    // grit and pebbles rattling down
    const n = 6 + Math.round(k * 6);
    for (let i = 0; i < n; i++) {
      const d = 0.05 + Math.pow(Math.random(), 1.4) * (0.5 + k * 0.4);
      const f = 1800 + Math.random() * 3200;
      this.noiseBurst(p, "bandpass", f, f * 0.7, 0.001, 0.02 + Math.random() * 0.05, (0.08 + Math.random() * 0.22) * k * (1 - d * 0.6), 4, d);
    }
    // rumble rolling back off the face
    this.noiseBurst(p, "lowpass", 380, 70, 0.03, 0.9 + k * 0.5, 0.45 * k, 0.7, 0.04);
    // the dragon's grunt: a growl through a vocal formant
    const g = ctx.createGain();
    const t = ctx.currentTime + 0.035;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.16 * k, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
    const o = ctx.createOscillator();
    o.type = "sawtooth";
    o.frequency.setValueAtTime(150, t);
    o.frequency.exponentialRampToValueAtTime(82, t + 0.3);
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 32;
    const lfoAmt = ctx.createGain();
    lfoAmt.gain.value = 18;
    lfo.connect(lfoAmt).connect(o.frequency);
    const formant = ctx.createBiquadFilter();
    formant.type = "bandpass";
    formant.frequency.value = 520;
    formant.Q.value = 3;
    o.connect(formant).connect(g).connect(p);
    o.start(t);
    lfo.start(t);
    o.stop(t + 0.36);
    lfo.stop(t + 0.36);
    setTimeout(() => {
      p.disconnect();
      send.disconnect();
      bodyOut.disconnect();
      g.disconnect();
    }, 2600);
  }

  /** A pair of paws landing nearly together, distinct from the walker's lighter footfalls. */
  paw(at: THREE.Vector3, gait: number) {
    if (!this.running || this.muted) return;
    const p = this.shot(at, 4.8);
    const k = .55 + gait * .45;
    this.noiseBurst(p, 'lowpass', 470, 90, .012, .24, .32 * k);
    this.tone(p, 'sine', 103 + Math.random() * 14, 49, .2, .085 * k);
    this.noiseBurst(p, 'bandpass', 1150, 560, .008, .13, .14 * k, .9, .06);
    setTimeout(() => p.disconnect(), 520);
  }

  /** A footstep on turf and stone: a soft heel thump and a little crunch, harder at a run or landing a jump. */
  step(at: THREE.Vector3, strength = 0.5) {
    if (!this.running) return;
    const k = Math.min(1.4, Math.max(0.15, strength));
    const p = this.shot(at, 2.5);
    this.noiseBurst(p, "lowpass", 420 + k * 160, 110, 0.004, 0.08 + k * 0.06, 0.2 + k * 0.28);
    const f = 1900 + Math.random() * 1100;
    this.noiseBurst(p, "bandpass", f, f * 0.7, 0.002, 0.04 + k * 0.04, 0.05 + k * 0.09, 1.4, 0.01);
    setTimeout(() => p.disconnect(), 700);
  }

  /** Grazing a cliff: claws and scales grinding along the stone, with grit falling away. */
  scrape(at: THREE.Vector3, strength = 0.5) {
    if (!this.running) return;
    const k = Math.min(1, Math.max(0.2, strength));
    const p = this.shot(at, 10);
    this.noiseBurst(p, "bandpass", 900, 1600, 0.04, 0.38, 0.4 * k, 1.8);
    this.noiseBurst(p, "bandpass", 2400, 3400, 0.03, 0.3, 0.18 * k, 3);
    this.noiseBurst(p, "lowpass", 260, 120, 0.02, 0.3, 0.3 * k);
    for (let i = 0; i < 5; i++) {
      const d = 0.08 + Math.random() * 0.45;
      const f = 2000 + Math.random() * 2500;
      this.noiseBurst(p, "bandpass", f, f * 0.75, 0.001, 0.03, 0.12 * k, 4, d);
    }
    setTimeout(() => p.disconnect(), 1400);
  }
}

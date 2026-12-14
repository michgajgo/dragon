// Frame pacing: measures the display's refresh rate and the real frame rate, and moves the render
// resolution up or down so frames keep up with the screen (aiming for up to 240 per second).

const MAX_TARGET = 240;

export class Quality {
  fps = 0;
  refresh = 60;
  ratio = 0;
  private maxRatio = 2;
  private minRatio = 0.75;
  private last = 0;
  private frames = 0;
  private windowStart = 0;
  private intervals: number[] = [];
  private good = 0;
  private needGood = 4;
  private lastChange = 0;
  private lastUp = -1e9;
  private active = false;

  constructor(private apply: (ratio: number) => void, private fixed = 0, private pixelBudget = Infinity) {
    this.resize();
  }

  /** Apply the screen budget before allocating the first HDR buffer, also on rotation. */
  resize() {
    const pixels = Math.max(1, window.innerWidth * window.innerHeight);
    this.maxRatio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(this.pixelBudget / pixels));
    this.minRatio = Math.min(0.75, this.maxRatio);
    this.ratio = this.fixed || Math.min(this.maxRatio, Math.max(this.minRatio, this.ratio || 1.5));
    this.apply(this.ratio);
  }

  /** Start adapting once loading hitches are over. */
  start() {
    this.active = !this.fixed;
    this.lastChange = performance.now();
  }

  get target() {
    return Math.min(this.refresh, MAX_TARGET);
  }

  tick(now: number) {
    if (this.last) {
      const d = now - this.last;
      if (d > 0 && d < 100) {
        this.intervals.push(d);
        if (this.intervals.length > 240) this.intervals.shift();
      }
    }
    this.last = now;
    this.frames++;
    if (!this.windowStart) this.windowStart = now;
    const span = now - this.windowStart;
    if (span < 500) return;
    this.fps = (this.frames * 1000) / span;
    this.frames = 0;
    this.windowStart = now;

    // Refresh rate: the fastest frames we keep getting (10th percentile interval), rounded to common rates.
    if (this.intervals.length > 30) {
      const s = [...this.intervals].sort((a, b) => a - b);
      const est = 1000 / s[Math.floor(s.length * 0.1)];
      const rates = [60, 75, 90, 100, 120, 144, 165, 180, 200, 240, 280, 360, 480, 500];
      const snapped = rates.reduce((a, b) => (Math.abs(b - est) < Math.abs(a - est) ? b : a));
      if (snapped > this.refresh || Math.abs(est - this.refresh) > this.refresh * 0.25) this.refresh = snapped;
    }

    if (!this.active || now - this.lastChange < 1000) return;
    const target = this.target;
    if (this.fps < target * 0.88 && this.ratio > this.minRatio) {
      if (now - this.lastUp < 3000) this.needGood = Math.min(this.needGood * 2, 64);
      this.set(Math.max(this.minRatio, this.ratio * 0.88), now);
      this.good = 0;
    } else if (this.fps > target * 0.96 && this.ratio < this.maxRatio) {
      if (++this.good >= this.needGood) {
        this.set(Math.min(this.maxRatio, this.ratio * 1.06), now);
        this.lastUp = now;
        this.good = 0;
      }
    } else this.good = 0;
  }

  private set(r: number, now: number) {
    r = Math.min(this.maxRatio, Math.max(this.minRatio, Math.round(r * 100) / 100));
    if (r === this.ratio) return;
    this.ratio = r;
    this.lastChange = now;
    this.apply(r);
  }
}

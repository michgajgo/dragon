import * as THREE from "three";
import type { Island } from "./island";

// On foot: Hiccup walks, runs and jumps over the islands. Dry ground only (the sea stops you at the
// water's edge), slopes up to about 48°, and no walking off a drop; a jump can carry you over one.

export const WALK = 3.65;
export const RUN = 10.2;
const JUMP_V = 10.25;
const GRAVITY = 17;

// Same stride for the pose and footfalls; the faster sprint has a longer airborne phase.
export const runAmount = (speed: number) => THREE.MathUtils.smoothstep(speed, WALK, RUN);
export const strideLength = (run: number) => THREE.MathUtils.lerp(2.04, 4.48, run);

const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** where the standing dragon is, so the walker goes round it */
export type Obstacle = { pos: THREE.Vector3; heading: number; halfWidth: number; halfLength: number };

export type StepResult = { landed: number; jumped: boolean; stepped: boolean };

export class Walker {
  pos = new THREE.Vector3();
  vel = new THREE.Vector3();
  vy = 0;
  grounded = true;
  heading = 0;
  /** 0..1 knees bent after landing from a height */
  crouch = 0;
  /** 0..1 off the ground, eased for the pose */
  air = 0;
  private stride = 0;
  private probe = new THREE.Vector3();
  private n = new THREE.Vector3();
  private result: StepResult = { landed: 0, jumped: false, stepped: false };

  constructor(
    private island: Island,
    private sea: (x: number, z: number) => number,
  ) {}

  place(p: THREE.Vector3, heading: number) {
    this.pos.copy(p);
    this.vel.set(0, 0, 0);
    this.vy = 0;
    this.grounded = true;
    this.heading = heading;
    this.crouch = 0;
    this.air = 0;
    this.stride = 0;
  }

  get speed() {
    return Math.hypot(this.vel.x, this.vel.z);
  }

  /** ground a person can stand on: above the waterline */
  dry(x: number, z: number) {
    return this.island.heightAt(x, z) > this.sea(x, z) + 0.15;
  }

  /** Flat dry ground here, for setting the walker down. */
  standable(x: number, z: number) {
    if (!this.dry(x, z)) return false;
    const h = this.island.heightAt(x, z);
    return Math.abs(this.island.heightAt(x + 0.6, z) - h) < 0.7 && Math.abs(this.island.heightAt(x, z + 0.6) - h) < 0.7;
  }

  private canMove(x0: number, z0: number, x1: number, z1: number) {
    const d = Math.hypot(x1 - x0, z1 - z0);
    if (d < 1e-6) return true;
    if (!this.dry(x1, z1)) return false;
    // measure the slope over half a stride ahead, not over one frame's step
    const ux = (x1 - x0) / d;
    const uz = (z1 - z0) / d;
    const ax = x0 + ux * 0.5;
    const az = z0 + uz * 0.5;
    const ga = this.island.heightAt(ax, az);
    if (this.grounded) {
      const rise = (ga - this.island.heightAt(x0, z0)) / 0.5;
      if (rise > 1.1) return false; // too steep to climb
      if (rise < -1.5 || !this.dry(ax, az)) return false; // the edge of a drop or of the water: stop
    } else if (ga > this.pos.y + 0.3) return false; // a bank in the way of the jump
    return true;
  }

  /**
   * One frame. `move` is the stick (x right, y away from the view), `viewYaw` the direction the camera
   * looks along. Returns what happened, for sounds and the camera.
   */
  step(dt: number, move: { x: number; y: number }, viewYaw: number, running: boolean, jump: boolean, block: Obstacle | null) {
    const res = this.result;
    res.landed = 0;
    res.jumped = false;
    res.stepped = false;

    const fx = Math.sin(viewYaw);
    const fz = Math.cos(viewYaw);
    let dx = fx * move.y - fz * move.x;
    let dz = fz * move.y + fx * move.x;
    const len = Math.hypot(dx, dz);
    const mag = Math.min(1, len);
    if (len > 1e-4) {
      dx /= len;
      dz /= len;
    }
    const want = mag * (running ? RUN : WALK);
    // quick to start and stop on the ground, little steering in the air
    const k = 1 - Math.exp(-dt * (this.grounded ? 10 : 1.6));
    this.vel.x += (dx * want - this.vel.x) * k;
    this.vel.z += (dz * want - this.vel.z) * k;
    const sp = this.speed;
    if (sp > 0.2 && mag > 0.05) {
      const target = Math.atan2(this.vel.x, this.vel.z);
      this.heading += wrapPi(target - this.heading) * (1 - Math.exp(-dt * (this.grounded ? 12 : 4)));
    }

    // move, sliding along whatever blocks the way
    const x0 = this.pos.x;
    const z0 = this.pos.z;
    let x1 = x0 + this.vel.x * dt;
    let z1 = z0 + this.vel.z * dt;
    if (!this.canMove(x0, z0, x1, z1)) {
      if (this.canMove(x0, z0, x1, z0)) {
        z1 = z0;
        this.vel.z *= 0.5;
      } else if (this.canMove(x0, z0, x0, z1)) {
        x1 = x0;
        this.vel.x *= 0.5;
      } else {
        x1 = x0;
        z1 = z0;
        this.vel.x = this.vel.z = 0;
      }
    }
    this.pos.x = x1;
    this.pos.z = z1;

    // rock faces and landmarks at chest height push back sideways
    this.probe.set(this.pos.x, this.pos.y + 1.0, this.pos.z);
    const pen = this.island.collide(this.probe, 0.32, this.n);
    if (pen > 0) {
      const h = Math.hypot(this.n.x, this.n.z);
      if (h > 0.35) {
        this.pos.x += (this.n.x / h) * pen;
        this.pos.z += (this.n.z / h) * pen;
      }
    }

    // round the standing dragon: an ellipse along its body
    if (block) {
      const c = Math.cos(block.heading);
      const s = Math.sin(block.heading);
      const ox = this.pos.x - block.pos.x;
      const oz = this.pos.z - block.pos.z;
      let lz = ox * s + oz * c;
      let lx = ox * c - oz * s;
      const q = (lx / block.halfWidth) ** 2 + (lz / block.halfLength) ** 2;
      if (q < 1) {
        if (q < 1e-6) lx = block.halfWidth;
        else {
          const f = 1 / Math.sqrt(q);
          lx *= f;
          lz *= f;
        }
        this.pos.x = block.pos.x + lx * c + lz * s;
        this.pos.z = block.pos.z - lx * s + lz * c;
      }
    }

    // up and down
    const g = this.island.heightAt(this.pos.x, this.pos.z);
    if (this.grounded) {
      if (jump) {
        this.vy = JUMP_V;
        this.grounded = false;
        res.jumped = true;
      } else if (g < this.pos.y - 0.5) {
        this.grounded = false; // off a ledge
        this.vy = 0;
      } else this.pos.y = g;
    }
    if (!this.grounded) {
      this.pos.y += (this.vy - .5 * GRAVITY * dt) * dt;
      this.vy -= GRAVITY * dt;
      if (this.pos.y <= g && this.vy <= 0) {
        res.landed = Math.min(1.5, -this.vy / 7);
        this.crouch = Math.max(this.crouch, Math.min(1, -this.vy / 11));
        this.pos.y = g;
        this.vy = 0;
        this.grounded = true;
      }
    }
    this.air += ((this.grounded ? 0 : 1) - this.air) * (1 - Math.exp(-dt * 12));
    this.crouch = Math.max(0, this.crouch - dt * 2.8);

    // a footfall every half stride, for the sound
    if (this.grounded && sp > 0.3) {
      this.stride += (2 * sp * dt) / strideLength(runAmount(sp));
      if (this.stride >= 1) {
        this.stride -= 1;
        res.stepped = true;
      }
    }
    return res;
  }
}

import * as THREE from 'three';
import type { Island } from './island';
import { RUN, type Walker } from './walker';

type Standing = { pos: THREE.Vector3; heading: number; height: number; pitch: number };
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const { clamp, smoothstep } = THREE.MathUtils;
const detours = [0, .42, -.42, .85, -.85, 1.22, -1.22];

/** Walk a little behind and to the side, leaving the camera and the path to the saddle clear. */
export class Companion {
  phase = 0;
  gait = 0;
  private speed = 0;
  private side = 1;
  private following = false;
  private probe = new THREE.Vector3();
  private normal = new THREE.Vector3();

  constructor(private island: Island, private stand: Standing) {}

  reset() {
    this.following = false;
    this.speed = this.phase = this.gait = 0;
  }

  private clear(x: number, z: number, heading: number, step: number) {
    const { island, stand, probe, normal } = this;
    const h = island.heightAt(x, z);
    if (h < .8 || Math.abs(h - island.heightAt(stand.pos.x, stand.pos.z)) > step * .86 + .035) return false;
    const dx = Math.sin(heading), dz = Math.cos(heading);
    // A forefoot and both sides must have support. Don't cut across a cliff or a hole the rider jumped.
    const front = island.heightAt(x + 2.2 * dx, z + 2.2 * dz);
    if (Math.abs(front - h) > 1.8 || Math.abs(island.heightAt(x + dz, z - dx) - h) > 1 ||
        Math.abs(island.heightAt(x - dz, z + dx) - h) > 1) return false;
    if (island.collide(probe.set(x, h + 1.85, z), 1.12, normal) > 0) return false;
    return !island.solid(probe.set(x + 2.5 * dx, front + 1.55, z + 2.5 * dz));
  }

  /** Returns true on a paw contact. Only advances in the walking state, never while boarding. */
  step(dt: number, rider: Walker) {
    if (dt <= 0) return false;
    const { stand, island } = this;
    const p = stand.pos;
    const dx = rider.pos.x - p.x, dz = rider.pos.z - p.z;
    const distance = Math.hypot(dx, dz);
    const sx = Math.sin(rider.heading), sz = Math.cos(rider.heading);
    if (!this.following && distance > 7.15) {
      this.side = dx * sz - dz * sx > 0 ? -1 : 1;
      this.following = true;
    }
    // Don't shuffle forward on every small step or turn away as the rider walks back to mount.
    if (distance < 5.25) this.following = false;
    const wanted = this.following ? Math.min(RUN * 1.45, (distance - 5.05) * 3.65) : 0;
    this.speed += (wanted - this.speed) * (1 - Math.exp(-dt * (wanted > this.speed ? 5 : 10)));
    this.gait += (smoothstep(this.speed, 0, 5.5) - this.gait) * (1 - Math.exp(-dt * 9));
    if (!this.following || this.speed < .01) return false;

    // At a run keep to one flank. As the rider stops, turn the neck and saddle towards them.
    const lateral = this.side * 3.75 * smoothstep(rider.speed, .1, 2.9);
    const target = Math.atan2(dx + sz * lateral, dz - sx * lateral);
    const turn = clamp(wrap(target - stand.heading), -dt * 2.95, dt * 2.95);
    const desired = stand.heading + turn;
    const alignment = clamp(Math.cos(target - desired) * 1.24, 0, 1);
    const step = Math.min(this.speed * dt * alignment, distance - 5.18);
    if (step < 1e-5) {
      stand.heading = desired;
      return false;
    }
    for (const bend of detours) {
      const a = desired + bend * this.side;
      const x = p.x + Math.sin(a) * step, z = p.z + Math.cos(a) * step;
      if (!this.clear(x, z, a, step)) continue;
      const fx = Math.sin(a) * 2.3, fz = Math.cos(a) * 2.3;
      const front = island.heightAt(x + fx, z + fz), rear = island.heightAt(x - fx, z - fz);
      const h = island.heightAt(x, z);
      if (Math.abs(rear - h) > 2.1) continue;
      stand.pitch = Math.atan2(front - rear, 4.6);
      stand.heading = desired + clamp(bend * this.side, -dt * 1.6, dt * 1.6);
      p.set(x, Math.max(h - .12, (front + rear) * .5) + stand.height, z);
      const prev = Math.floor(this.phase / Math.PI);
      this.phase += step * Math.PI * 2 / (3.15 + this.gait * 2.2);
      return prev !== Math.floor(this.phase / Math.PI);
    }
    this.speed = 0;
    return false;
  }
}

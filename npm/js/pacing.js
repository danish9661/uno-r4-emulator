// pacing.js — pure virtual-clock pacing math for the board session.
// Kept dependency-free so the speed gate and unit tests can drive it
// without workers.
//
// Model: virtual instruction count V(t) must track
//   V_target(wall) = anchorInstr + (wall - anchorWall) * speed * RA_HZ
// The host loop periodically asks for the target and sends it to the
// RA worker as `runUntil`. Speed changes re-anchor (no jump): the
// current virtual position becomes the new anchor.

import { RA_HZ } from './rpc.js';

export class PaceController {
  constructor({ speed = 1, hz = RA_HZ } = {}) {
    this.speed = speed;
    this.hz = hz;
    this.anchorWallMs = null; // performance.now() domain (any monotonic ms)
    this.anchorInstr = 0;
  }
  /** (Re)anchor at the current virtual position. Call on start and on
   *  every speed change so virtual time never jumps. */
  anchor(wallMs, instr) {
    this.anchorWallMs = wallMs;
    this.anchorInstr = instr;
  }
  setSpeed(speed, wallMs, instr) {
    this.speed = speed;
    this.anchor(wallMs, instr);
  }
  targetAt(wallMs) {
    if (this.anchorWallMs === null) return this.anchorInstr;
    const elapsedSec = Math.max(0, (wallMs - this.anchorWallMs) / 1000);
    return Math.floor(this.anchorInstr + elapsedSec * this.speed * this.hz);
  }
  /** Error of achieved virtual position vs target, in percent of the
   *  elapsed virtual span since anchor (0 when nothing elapsed). */
  errorPct(wallMs, instr) {
    const target = this.targetAt(wallMs);
    const span = target - this.anchorInstr;
    if (span <= 0) return 0;
    return ((instr - target) / span) * 100;
  }
}

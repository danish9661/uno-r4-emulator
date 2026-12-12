// pace.test.mjs — PaceController math (the speed-gate's core claim):
// virtual position tracks wall*speed with re-anchoring on speed change.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PaceController } from '../js/pacing.js';
import { RA_HZ } from '../js/rpc.js';

test('target tracks wall clock at 1x', () => {
  const p = new PaceController({ speed: 1 });
  p.anchor(1000, 0);
  assert.equal(p.targetAt(1000), 0);
  assert.equal(p.targetAt(2000), RA_HZ);
  assert.equal(p.targetAt(11000), 10 * RA_HZ);
});

test('target tracks wall clock at 2x', () => {
  const p = new PaceController({ speed: 2 });
  p.anchor(0, 0);
  assert.equal(p.targetAt(3000), 6 * RA_HZ);
});

test('speed change re-anchors without a jump', () => {
  const p = new PaceController({ speed: 1 });
  p.anchor(0, 0);
  const atChange = p.targetAt(5000); // 5s virtual @1x
  p.setSpeed(2, 5000, atChange);
  assert.equal(p.targetAt(5000), atChange, 'no jump at the change instant');
  assert.equal(p.targetAt(6000), atChange + 2 * RA_HZ, 'then runs at new speed');
  assert.equal(p.errorPct(5000, atChange), 0);
});

test('errorPct measures achieved-vs-target drift', () => {
  const p = new PaceController({ speed: 1 });
  p.anchor(0, 0);
  // After 10s wall the target is 10s virtual; engine achieved 9.9s.
  const err = p.errorPct(10000, Math.floor(9.9 * RA_HZ));
  assert.ok(Math.abs(err + 1) < 0.01, `expected ~-1%, got ${err}`);
});

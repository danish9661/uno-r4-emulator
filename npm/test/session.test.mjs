// session.test.mjs — Minima board session in real Node workers:
// blink GPIO timing + Serial1 (SCI2) echo + pace sanity at 1x.
// Skipped unless npm/pkg is built (run: node scripts/build.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import url from 'node:url';
import path from 'node:path';
import { UnoR4BoardSession } from '../js/index.js';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const pkgWasm = path.join(here, '../pkg/uno_r4_minima_wasm_bg.wasm');
const fw = (name) => fs.readFileSync(path.join(here, '../fw', name));

async function waitFor(fn, timeoutMs = 15000, label = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for ' + label);
}

test('minima blink: D13 toggles with virtual time', { skip: !fs.existsSync(pkgWasm) && 'build npm/pkg first (node scripts/build.mjs)' }, async () => {
  const serial = [];
  const s = new UnoR4BoardSession({
    variant: 'minima',
    firmware: fw('r4blink.bin'),
    enumerateUsb: false,
    onSerial: (t) => serial.push(t)
  });
  try {
    await s.ready;
    const p1 = await s.poll();
    assert.equal(typeof p1.pins[13], 'number', 'D13 readable');
    // Blink toggles every ~1s virtual: sample until both levels seen.
    const seen = new Set();
    const t0 = Date.now();
    while (seen.size < 2 && Date.now() - t0 < 20000) {
      const p = await s.poll();
      seen.add(p.pins[13]);
      if (seen.size < 2) await new Promise((r) => setTimeout(r, 300));
    }
    assert.equal(seen.size, 2, `D13 must toggle, saw only ${[...seen]}`);
    const stats = s.getStats();
    assert.ok(Math.abs(stats.paceErrorPct) < 5, `pace error ${stats.paceErrorPct}%`);
  } finally { await s.close(); }
});

test('minima Serial1 echo over SCI2', { skip: !fs.existsSync(pkgWasm) && 'build npm/pkg first (node scripts/build.mjs)' }, async () => {
  const chunks = [];
  const s = new UnoR4BoardSession({
    variant: 'minima',
    firmware: fw('r4serial1.bin'),
    enumerateUsb: false,
    onSerial: (t, ch) => chunks.push({ t, ch })
  });
  try {
    await s.ready;
    await waitFor(() => s.virtualSec() > 0.3, 10000, 'boot');
    s.injectSerial([0xA5], { channel: 'sci2' });
    // r4serial1 is a raw echo sketch (loop: if available write(read())).
    const got = await waitFor(() => {
      const all = chunks.filter((c) => c.ch === 'sci2').map((c) => c.t).join('');
      return all.includes('\uFFFD') ? all : null; // 0xA5 alone is invalid UTF-8
    }, 15000, 'raw 0xA5 echo on sci2');
    assert.ok(got.length > 0);
  } finally { await s.close(); }
});

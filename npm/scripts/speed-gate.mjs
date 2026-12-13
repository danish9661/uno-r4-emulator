// speed-gate.mjs — standalone pace/RPC gate for @danish9661/uno-r4-emulator.
// Drives the BUILT package directly (no frontend, no platform):
//   Phase A (Minima blink): virtual-vs-wall pace accuracy over
//     GATE_VIRTUAL_SEC (default 60) at 1x, then a mid-run switch to 2x
//     for another window, then back to 1x. Gate: |error| < 1% per
//     window (steady-state, boot transient excluded by segmenting).
//   Phase B (WiFi dual-engine): compiled WiFiS3 sketch (scan/connect/
//     HTTP GET) at 1x and 2x; RPC round-trip latency distribution
//     (wall + virtual) from session stats, CPU% per worker.
// Engine throughput ceiling is measured too (max MIPS sustained), so
// a 2x miss is diagnosable as pace-loop vs engine-throughput.
// Every segment prints achieved MIPS + pace ratio + host loadavg:
// at load >= 2.5 windows are contention-invalid (shared host) and
// must not be read as pace-loop pass/fail — clean-machine MIPS is
// the ceiling evidence (48 MIPS needed for 1x, 96 MIPS for 2x).
// Env: GATE_VIRTUAL_SEC=60, R4WIFI_SKETCH_BIN, ESP32SIM_WASM.
// Exit code 0 iff all measured pace windows are within 1%.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { UnoR4BoardSession } from '../js/index.js';
import { RA_HZ } from '../js/rpc.js';

const loadStr = () => os.loadavg().map((x) => x.toFixed(2)).join('/');

const here = path.dirname(url.fileURLToPath(import.meta.url));
const npmDir = path.resolve(here, '..');
const VIRTUAL_SEC = Number(process.env.GATE_VIRTUAL_SEC || 60);
const sketchBin = process.env.R4WIFI_SKETCH_BIN || '/tmp/opencode/r4wifisketch/build/r4wifisketch.ino.bin';
const s3WasmPath = process.env.ESP32SIM_WASM
  || '/home/danish1075/Documents/simulator/sperte/esp32sim/wasm/esp32sim.wasm';
const results = [];
let gateOk = true;

function segment(label, v0, w0, v1, w1, speed) {
  const vDelta = v1 - v0, wDelta = (w1 - w0) / 1000;
  const expectedWall = vDelta / speed;
  const errPct = expectedWall > 0 ? ((wDelta - expectedWall) / expectedWall) * 100 : null;
  const ok = errPct !== null && Math.abs(errPct) < 1;
  if (!ok) gateOk = false;
  const achievedMips = wDelta > 0 ? (vDelta * RA_HZ) / wDelta / 1e6 : 0;
  const row = {
    label, speed, virtualSec: +vDelta.toFixed(3), wallSec: +wDelta.toFixed(3),
    expectedWallSec: +expectedWall.toFixed(3),
    errorPct: errPct === null ? null : +errPct.toFixed(3), pass: ok,
    achievedMips: +achievedMips.toFixed(1),
    paceRatio: wDelta > 0 ? +(vDelta / wDelta).toFixed(3) : 0,
    loadavg: loadStr()
  };
  results.push(row);
  console.log(`  ${label} @${speed}x: virtual=${row.virtualSec}s wall=${row.wallSec}s expected=${row.expectedWallSec}s error=${row.errorPct === null ? 'n/a(no virtual advance)' : row.errorPct + '%'} achieved=${row.achievedMips}MIPS ratio=${row.paceRatio} load=${row.loadavg} ${ok ? 'PASS' : 'FAIL'}`);
  return row;
}

async function waitVirtual(session, target, timeoutMs) {
  const t0 = Date.now();
  while (session.virtualSec() < target) {
    if (Date.now() - t0 > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

console.log(`== Phase A: Minima pace (blink), ${VIRTUAL_SEC}s virtual per window (load ${loadStr()}) ==`);
{
  const s = new UnoR4BoardSession({
    variant: 'minima',
    firmware: fs.readFileSync(path.join(npmDir, 'fw/r4blink.bin')),
    enumerateUsb: false,
    speed: 1,
    onSerial: () => {}, onLog: () => {}
  });
  await s.ready;
  // Boot transient excluded: segment from v=2s.
  await waitVirtual(s, 2, 20000);
  let v0 = s.virtualSec(), w0 = performance.now();
  const ok1 = await waitVirtual(s, v0 + VIRTUAL_SEC, VIRTUAL_SEC * 3000);
  segment('A1 steady 1x', v0, w0, s.virtualSec(), performance.now(), 1);
  console.log(`  (reached target: ${ok1})`);
  // Mid-run speed change 1x -> 2x (re-anchored, no jump).
  const vJump0 = s.virtualSec();
  s.setSpeed(2);
  const vJump1 = s.virtualSec();
  console.log(`  speed change 1x->2x: virtual jump = ${(vJump1 - vJump0).toFixed(4)}s (must be ~0)`);
  v0 = s.virtualSec(); w0 = performance.now();
  const ok2 = await waitVirtual(s, v0 + VIRTUAL_SEC, VIRTUAL_SEC * 3000);
  segment('A2 steady 2x (after mid-run switch)', v0, w0, s.virtualSec(), performance.now(), 2);
  console.log(`  (reached target: ${ok2})`);
  // Back to 1x.
  s.setSpeed(1);
  v0 = s.virtualSec(); w0 = performance.now();
  await waitVirtual(s, v0 + Math.min(10, VIRTUAL_SEC / 6), 60000);
  segment('A3 back to 1x', v0, w0, s.virtualSec(), performance.now(), 1);
  const st = s.getStats();
  console.log(`  engine: instr=${st.instr} raBusyPct=${st.cpu.raBusyPct.toFixed(1)}% fault=${st.faultPc}`);
  results.push({ label: 'A engine', raBusyPct: +st.cpu.raBusyPct.toFixed(1), instr: st.instr });
  await s.close();
}

console.log('== Phase B: WiFi dual-engine RPC latency (compiled sketch) ==');
if (fs.existsSync(sketchBin) && fs.existsSync(s3WasmPath)) {
  const server = http.createServer((req, res) => { res.end('hello-from-test-server'); });
  await new Promise((r) => server.listen(18765, '127.0.0.1', r));
  for (const speed of [1, 2]) {
    const serial = [];
    const s = new UnoR4BoardSession({
      variant: 'wifi',
      firmware: fs.readFileSync(sketchBin),
      s3Wasm: s3WasmPath,
      enumerateUsb: false,
      speed,
      onSerial: (t) => serial.push(t),
      onLog: () => {}
    });
    await s.ready;
    const t0 = Date.now();
    let done = false;
    while (Date.now() - t0 < 180000) {
      if (serial.join('').includes('ALL-DONE')) { done = true; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    const st = s.getStats();
    console.log(`  wifi @${speed}x: done=${done} virtual=${st.virtualSec.toFixed(2)}s wall=${((Date.now()-t0)/1000).toFixed(2)}s`);
    console.log(`    rpcWallMs=${JSON.stringify(st.rpcWallMs)} rpcVirtualMs=${JSON.stringify(st.rpcVirtualMs)}`);
    console.log(`    cpu ra=${st.cpu.raBusyPct.toFixed(1)}% s3=${st.cpu.s3BusyPct.toFixed(1)}% s3Cycles=${st.s3Cycles} queues=${JSON.stringify(st.queues)}`);
    results.push({ label: `B wifi@${speed}x`, done, rpcWallMs: st.rpcWallMs, rpcVirtualMs: st.rpcVirtualMs, cpu: st.cpu });
    if (!done) gateOk = false;
    await s.close();
  }
  server.close();
} else {
  console.log('  SKIPPED: sketch bin or esp32sim.wasm missing');
  results.push({ label: 'B wifi', skipped: true });
}

console.log(`\n== GATE SUMMARY (load ${loadStr()}; load>=2.5 windows are contention-invalid) ==`);
console.log(JSON.stringify(results, null, 1));
console.log(gateOk ? 'GATE: PASS' : 'GATE: FAIL (see segments above)');
process.exit(gateOk ? 0 : 1);

// ram-plateau.mjs — RSS plateau sampling for an idle board session.
//
// Holds a session open and samples process.memoryUsage() (RSS + heap +
// external) at wall-clock t=5,10,20,30 s after `ready`, then reports
// the first->last delta and the sample range so "RSS stabilises" is a
// measured statement, not an impression. This complements
// ram-baseline.mjs (per-cell snapshots, no plateau sampling).
//
// Usage:
//   node scripts/ram-plateau.mjs                 # Minima idle, 30 s
//   node scripts/ram-plateau.mjs --variant=wifi  # WiFi idle, 30 s
//   node scripts/ram-plateau.mjs --variant=both --seconds=30
//   node scripts/ram-plateau.mjs --seconds=10    # only t=5,10 samples
//
// RA WASM resolution (first hit wins):
//   $UNO_R4_MINIMA_WASM  (glue = sibling uno_r4_minima_wasm.js, or
//                         $UNO_R4_MINIMA_GLUE)
//   $UNO_R4_PKG_DIR/uno_r4_minima_wasm_bg.wasm
//   <npm>/pkg/uno_r4_minima_wasm_bg.wasm   (i.e. `node scripts/build.mjs`)
// When a checkout lacks a built pkg/, point UNO_R4_MINIMA_WASM at a
// read-only built pkg in another checkout instead of rebuilding, e.g.:
//   UNO_R4_MINIMA_WASM=/path/to/other/npm/pkg/uno_r4_minima_wasm_bg.wasm \
//     node scripts/ram-plateau.mjs
//
// WiFi variant fixtures: $ESP32SIM_WASM, $R4WIFI_SKETCH_BIN (candidates
// below); if either is missing the wifi plateau is skipped with a
// printed reason. A local HTTP server on 127.0.0.1:18765 is started
// when free so the wifi sketch takes its normal connect path; if the
// port is taken the sketch takes its TCP-FAIL path instead — either
// way both workers stay resident, which is what RSS plateau measures.
//
// Record the host load printed with each sample: pace/virtual-time
// readings at load >= 2.5 are contention-invalid (memory plateau is
// wall-clock RSS and is not pace-claimed).
// Exit codes: 0 = measured, 2 = RA wasm/firmware not found.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { UnoR4BoardSession } from '../js/index.js';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const npmDir = path.resolve(here, '..');
const mb = (n) => +(n / 1048576).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstExisting = (cands) => cands.find((c) => c && fs.existsSync(c)) || null;

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    return m ? [m[1], m[2] ?? true] : [a, true];
  })
);
const variant = args.variant || 'minima';
const seconds = Number(args.seconds || 30);
if (!['minima', 'wifi', 'both'].includes(variant) || !(seconds > 0)) {
  console.error(`usage: node scripts/ram-plateau.mjs [--variant=minima|wifi|both] [--seconds=N] (got variant=${variant} seconds=${seconds})`);
  process.exit(2);
}
const samplePoints = [5, 10, 20, 30].filter((t) => t <= seconds);
if (!samplePoints.includes(seconds)) samplePoints.push(seconds);

const raWasmPath = firstExisting([
  process.env.UNO_R4_MINIMA_WASM,
  process.env.UNO_R4_PKG_DIR && path.join(process.env.UNO_R4_PKG_DIR, 'uno_r4_minima_wasm_bg.wasm'),
  path.join(npmDir, 'pkg/uno_r4_minima_wasm_bg.wasm'),
]);
const raGluePath = process.env.UNO_R4_MINIMA_GLUE
  || (raWasmPath && path.join(path.dirname(raWasmPath), 'uno_r4_minima_wasm.js'));
const minimaFw = firstExisting([
  process.env.R4_FIRMWARE_BIN,
  path.join(npmDir, 'fw/r4blink.bin'),
  path.resolve(npmDir, '../core/blinky/r4blink.bin'),
]);
if (!raWasmPath || !raGluePath || !fs.existsSync(raGluePath) || !minimaFw) {
  console.error('RAM-PLATEAU-SKIP: RA wasm/glue/firmware not found ' +
    `(wasm=${raWasmPath} glue=${raGluePath} fw=${minimaFw}); ` +
    'build npm/pkg (node scripts/build.mjs) or set UNO_R4_MINIMA_WASM');
  process.exit(2);
}

function snap(label, session) {
  const m = process.memoryUsage();
  const [l1] = os.loadavg();
  let extra = '';
  if (session) {
    try {
      const st = session.getStats();
      extra = ` virtualSec=${st.virtualSec.toFixed(2)} paceErrorPct=${st.paceErrorPct.toFixed(3)}`;
    } catch { /* stats best-effort */ }
  }
  console.log(`${label}: rss=${mb(m.rss)}MB heapUsed=${mb(m.heapUsed)}MB heapTotal=${mb(m.heapTotal)}MB ` +
    `external=${mb(m.external)}MB arrayBuffers=${mb(m.arrayBuffers)}MB load1=${l1.toFixed(2)}${extra}`);
  return m;
}

async function plateau(label, makeSession) {
  const session = makeSession();
  const samples = [];
  try {
    await session.ready;
    snap(`${label} ready`, session);
    const readyAt = Date.now();
    for (const t of samplePoints) {
      const wait = readyAt + t * 1000 - Date.now();
      if (wait > 0) await sleep(wait);
      samples.push(snap(`${label} t=${t}s`, session));
    }
  } finally {
    await session.close().catch(() => {});
  }
  snap(`${label} closed`);
  if (samples.length >= 2) {
    const first = samples[0].rss, last = samples[samples.length - 1].rss;
    const lo = Math.min(...samples.map((s) => s.rss)), hi = Math.max(...samples.map((s) => s.rss));
    console.log(`${label} PLATEAU: rss first=${mb(first)}MB last=${mb(last)}MB ` +
      `delta=${mb(last - first)}MB range=${mb(hi - lo)}MB ` +
      `heapUsed first=${mb(samples[0].heapUsed)}MB last=${mb(samples[samples.length - 1].heapUsed)}MB`);
  }
  return samples;
}

console.log(`ram-plateau: variant=${variant} seconds=${seconds} raWasm=${raWasmPath}`);
console.log(`host: loadavg=${os.loadavg().map((n) => n.toFixed(2)).join('/')} totalMem=${mb(os.totalmem())}MB`);
snap('startup');

if (variant === 'minima' || variant === 'both') {
  await plateau('minima', () => new UnoR4BoardSession({
    variant: 'minima',
    firmware: fs.readFileSync(minimaFw),
    wasmUrl: new URL(`file://${raWasmPath}`).href,
    glueUrl: new URL(`file://${raGluePath}`).href,
    enumerateUsb: false,
    onSerial: () => {}, onLog: () => {},
  }));
}

if (variant === 'wifi' || variant === 'both') {
  const sketchBin = firstExisting([
    process.env.R4WIFI_SKETCH_BIN,
    '/tmp/uno-r4-e2e/wifi/uno-r4-wifi.ino.bin',
    '/tmp/opencode/r4wifisketch/build/r4wifisketch.ino.bin',
  ]);
  const s3WasmPath = process.env.ESP32SIM_WASM
    || '/home/danish1075/Documents/simulator/sperte/esp32sim/wasm/esp32sim.wasm';
  if (!sketchBin || !fs.existsSync(s3WasmPath)) {
    console.log(`wifi plateau skipped: sketch=${sketchBin} esp32sim=${s3WasmPath} (set R4WIFI_SKETCH_BIN / ESP32SIM_WASM)`);
  } else {
    const server = http.createServer((req, res) => { res.end('hello-from-test-server'); });
    const listening = await new Promise((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(18765, '127.0.0.1', () => resolve(true));
    });
    console.log(`wifi http fixture on 18765: ${listening ? 'listening' : 'unavailable (sketch TCP-FAIL path)'}`);
    try {
      await plateau('wifi', () => new UnoR4BoardSession({
        variant: 'wifi',
        firmware: fs.readFileSync(sketchBin),
        wasmUrl: new URL(`file://${raWasmPath}`).href,
        glueUrl: new URL(`file://${raGluePath}`).href,
        s3Wasm: s3WasmPath,
        enumerateUsb: false,
        onSerial: () => {}, onLog: () => {},
      }));
    } finally {
      server.close();
    }
  }
}

console.log('RAM-PLATEAU-DONE');
process.exit(0);

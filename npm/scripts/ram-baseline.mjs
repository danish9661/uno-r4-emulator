// ram-baseline.mjs — process RSS/heap baseline per session cell.
// Workers are threads in this process (Node), so per-cell deltas of
// process.memoryUsage() attribute RAM to RA vs S3 workers:
//   startup -> minima idle -> minima blink 5s -> closed
//           -> wifi idle -> wifi rpc sketch -> closed
// Run: node scripts/ram-baseline.mjs
// Constrained-heap check: NODE_OPTIONS=--max-old-space-size=256 node scripts/ram-baseline.mjs

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import url from 'node:url';
import { UnoR4BoardSession } from '../js/index.js';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const npmDir = path.resolve(here, '..');
const sketchBin = process.env.R4WIFI_SKETCH_BIN || '/tmp/opencode/r4wifisketch/build/r4wifisketch.ino.bin';
const s3WasmPath = process.env.ESP32SIM_WASM
  || '/home/danish1075/Documents/simulator/sperte/esp32sim/wasm/esp32sim.wasm';
const mb = (n) => +(n / 1048576).toFixed(1);
const snap = (label) => {
  const m = process.memoryUsage();
  console.log(`${label}: rss=${mb(m.rss)}MB heapUsed=${mb(m.heapUsed)}MB heapTotal=${mb(m.heapTotal)}MB external=${mb(m.external)}MB`);
  return m;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

snap('startup');
const s1 = new UnoR4BoardSession({
  variant: 'minima',
  firmware: fs.readFileSync(path.join(npmDir, 'fw/r4blink.bin')),
  enumerateUsb: false, onSerial: () => {}, onLog: () => {}
});
await s1.ready;
snap('minima idle (RA worker)');
await sleep(5000);
const st1 = s1.getStats();
snap(`minima blink 5s (v=${st1.virtualSec.toFixed(1)}s)`);
await s1.close();
snap('minima closed');

if (fs.existsSync(sketchBin) && fs.existsSync(s3WasmPath)) {
  const server = http.createServer((req, res) => { res.end('hello-from-test-server'); });
  await new Promise((r) => server.listen(18765, '127.0.0.1', r));
  const serial = [];
  const s2 = new UnoR4BoardSession({
    variant: 'wifi',
    firmware: fs.readFileSync(sketchBin),
    s3Wasm: s3WasmPath,
    enumerateUsb: false, speed: 4,
    onSerial: (t) => serial.push(t), onLog: () => {}
  });
  await s2.ready;
  snap('wifi idle (RA+S3 workers)');
  const t0 = Date.now();
  while (Date.now() - t0 < 60000 && !serial.join('').includes('ALL-DONE')) await sleep(100);
  const st2 = s2.getStats();
  snap(`wifi rpc sketch done=${serial.join('').includes('ALL-DONE')} v=${st2.virtualSec.toFixed(1)}s`);
  await s2.close();
  snap('wifi closed');
  server.close();
} else {
  console.log('wifi cell skipped: sketch/esp32sim fixtures missing');
}
console.log('RAM-BASELINE-DONE');
process.exit(0);

// wifi.test.mjs — dual-engine end-to-end: compiled WiFiS3 sketch on
// RA4M1 (SCI1 modem link) <-> ESP32-S3 worker (esp32sim instance +
// modem endpoint) <-> Node gateway <-> local HTTP server.
// Requires: npm/fw built + a compiled uno_r4_wifi sketch .bin:
//   arduino-cli compile --fqbn arduino:renesas_uno:unor4wifi \
//     --output-dir <out> <sketch>   (see scripts/speed-gate.mjs notes)
// Set R4WIFI_SKETCH_BIN to override the default fixture path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import url from 'node:url';
import path from 'node:path';
import { UnoR4BoardSession } from '../js/index.js';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const sketchBin = process.env.R4WIFI_SKETCH_BIN
  || '/tmp/opencode/r4wifisketch/build/r4wifisketch.ino.bin';
const s3WasmPath = process.env.ESP32SIM_WASM
  || '/home/danish1075/Documents/simulator/sperte/esp32sim/wasm/esp32sim.wasm';
const have = fs.existsSync(sketchBin) && fs.existsSync(s3WasmPath)
  && fs.existsSync(path.join(here, '../pkg/uno_r4_minima_wasm_bg.wasm'));

test('wifi sketch: scan + connect + HTTP GET over the modem link', { skip: !have && 'fixtures missing (sketch bin / esp32sim.wasm / pkg)' }, async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('hello-from-test-server');
  });
  await new Promise((r) => server.listen(18765, '127.0.0.1', r));

  const serial = [];
  const s = new UnoR4BoardSession({
    variant: 'wifi',
    firmware: fs.readFileSync(sketchBin),
    s3Wasm: s3WasmPath,
    enumerateUsb: false,
    speed: 4, // test brevity; pace accuracy is the speed gate's job
    onSerial: (t) => serial.push(t),
    onLog: (t) => console.log('[log]', t)
  });
  try {
    await s.ready;
    const t0 = Date.now();
    let done = false;
    while (Date.now() - t0 < 90000) {
      if (serial.join('').includes('ALL-DONE')) { done = true; break; }
      await new Promise((r) => setTimeout(r, 200));
    }
    const all = serial.join('');
    assert.ok(done, 'sketch reached ALL-DONE; serial so far:\n' + all.slice(-2000));
    assert.match(all, /SCAN-COUNT=[1-9]/);
    assert.match(all, /STATUS=3/);
    assert.match(all, /TCP-OK/);
    assert.match(all, /hello-from-test-server/);
    const stats = s.getStats();
    assert.ok(stats.s3Cycles > 0, 'esp32sim S3 worker ran');
    assert.ok(stats.rpcWallMs.count >= 5, `rpc ops recorded: ${stats.rpcWallMs.count}`);
    console.log('wifi stats:', JSON.stringify({
      virtualSec: +stats.virtualSec.toFixed(2), s3Cycles: stats.s3Cycles,
      rpcWallMs: stats.rpcWallMs, rpcVirtualMs: stats.rpcVirtualMs, fault: stats.faultPc
    }));
  } finally {
    await s.close();
    server.close();
  }
});

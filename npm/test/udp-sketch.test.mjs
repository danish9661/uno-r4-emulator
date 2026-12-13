// udp-sketch.test.mjs — compiled WiFiUdp sketch e2e (CELLS2 item 1):
// compiled sketch on RA4M1 (SCI1 modem link) <-> ESP32-S3 worker
// (esp32sim instance + modem endpoint) <-> NodeGateway dgram socket
// <-> local dgram echo server hosted by this test on 127.0.0.1:18888.
// The guest sketch (npm/test/fixtures/sketches/r4udp/r4udp.ino) sends
// "udp-ping" to that fixed echo port and prints UDP-ECHO:<payload>.
// Requires: npm/pkg built + esp32sim wasm + a compiled r4udp sketch .bin:
//   arduino-cli compile --fqbn arduino:renesas_uno:unor4wifi \
//     --output-dir /tmp/opencode/r4udp/build \
//     npm/test/fixtures/sketches/r4udp
// Set R4UDP_SKETCH_BIN to override the default bin path. Skip-clean
// when any fixture is absent (same pattern as wifi.test.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import dgram from 'node:dgram';
import url from 'node:url';
import path from 'node:path';
import { UnoR4BoardSession } from '../js/index.js';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const sketchBin = process.env.R4UDP_SKETCH_BIN
  || '/tmp/opencode/r4udp/build/r4udp.ino.bin';
const s3WasmPath = process.env.ESP32SIM_WASM
  || '/home/danish1075/Documents/simulator/sperte/esp32sim/wasm/esp32sim.wasm';
const have = fs.existsSync(sketchBin) && fs.existsSync(s3WasmPath)
  && fs.existsSync(path.join(here, '../pkg/uno_r4_minima_wasm_bg.wasm'));
const ECHO_PORT = 18888; // fixed in r4udp.ino (kEchoPort)

test('wifi sketch: WiFiUdp send + echo receive over the modem link', { skip: !have && 'fixtures missing (r4udp bin / esp32sim.wasm / pkg)' }, async () => {
  const echo = dgram.createSocket('udp4');
  echo.on('message', (data, rinfo) => {
    echo.send(data, rinfo.port, rinfo.address);
  });
  await new Promise((resolve, reject) => {
    echo.once('error', reject);
    echo.bind(ECHO_PORT, '127.0.0.1', resolve);
  });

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
      if (serial.join('').includes('UDP-DONE')) { done = true; break; }
      await new Promise((r) => setTimeout(r, 200));
    }
    const all = serial.join('');
    console.log('udp serial head:', all.slice(0, 2000));
    assert.ok(done, 'sketch reached UDP-DONE; serial so far:\n' + all.slice(-2000));
    assert.match(all, /STATUS=3/);
    assert.match(all, /UDP-SENT/);
    assert.ok(all.includes('UDP-ECHO:udp-ping'),
      'serial should contain UDP-ECHO:udp-ping; got:\n' + all.slice(-2000));
    const stats = s.getStats();
    assert.ok(stats.s3Cycles > 0, 'esp32sim S3 worker ran');
    console.log('udp stats:', JSON.stringify({
      virtualSec: +stats.virtualSec.toFixed(2), s3Cycles: stats.s3Cycles,
      fault: stats.faultPc
    }));
  } finally {
    await s.close();
    try { echo.close(); } catch {}
  }
});

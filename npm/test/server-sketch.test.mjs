// server-sketch.test.mjs — compiled WiFiServer sketch e2e (CELLS2 item 2):
// compiled sketch on RA4M1 (SCI1 modem link) <-> ESP32-S3 worker
// (esp32sim instance + modem endpoint) <-> NodeGateway listener
// <-> external TCP client hosted by this test.
// WiFiS3 1.6.0 WiFiServer has no port getter, and modem BEGINSERVER
// asks the gateway to bind the requested port, so the sketch uses the
// fixed high port 18080 (verified free; port 80 needs privilege and
// begin(0) would bind ephemeral with no way for the test to learn it).
// The guest prints SERVER-READY after server.begin() returns (the
// modem reply is sent only once the gateway listen callback fired),
// which is the test's cue to connect. The guest reads one request
// line, replies "server-ok", stops the client, prints SERVER-DONE.
// Requires: npm/pkg built + esp32sim wasm + a compiled r4server .bin:
//   arduino-cli compile --fqbn arduino:renesas_uno:unor4wifi \
//     --output-dir /tmp/opencode/r4server/build \
//     npm/test/fixtures/sketches/r4server
// Set R4SERVER_SKETCH_BIN to override the default bin path. Skip-clean
// when any fixture is absent (same pattern as wifi.test.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import url from 'node:url';
import path from 'node:path';
import { UnoR4BoardSession } from '../js/index.js';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const sketchBin = process.env.R4SERVER_SKETCH_BIN
  || '/tmp/opencode/r4server/build/r4server.ino.bin';
const s3WasmPath = process.env.ESP32SIM_WASM
  || '/home/danish1075/Documents/simulator/sperte/esp32sim/wasm/esp32sim.wasm';
const have = fs.existsSync(sketchBin) && fs.existsSync(s3WasmPath)
  && fs.existsSync(path.join(here, '../pkg/uno_r4_minima_wasm_bg.wasm'));
const SERVER_PORT = 18080; // fixed in r4server.ino WiFiServer(18080)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('wifi sketch: WiFiServer accept + reply over the modem link', { skip: !have && 'fixtures missing (r4server bin / esp32sim.wasm / pkg)' }, async () => {
  // Preflight: fail clearly (not hang) if the fixed port is taken.
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(SERVER_PORT, '127.0.0.1', resolve);
  }).catch((e) => assert.fail(`fixed server port ${SERVER_PORT} unavailable: ${e.message}`));
  await new Promise((r) => probe.close(r));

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
  let client = null;
  try {
    await s.ready;
    // Wait for the guest's modem BEGINSERVER reply (gateway listening).
    let ready = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 90000) {
      if (serial.join('').includes('SERVER-READY')) { ready = true; break; }
      await sleep(200);
    }
    assert.ok(ready, 'sketch reached SERVER-READY; serial so far:\n' + serial.join('').slice(-2000));

    // External TCP client -> gateway listener -> guest WiFiServer.
    const received = [];
    client = net.connect({ host: '127.0.0.1', port: SERVER_PORT });
    client.on('data', (d) => received.push(d.toString()));
    await new Promise((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    client.write('ping-from-client\n');

    const t1 = Date.now();
    while (Date.now() - t1 < 60000) {
      if (received.join('').includes('server-ok') && serial.join('').includes('SERVER-DONE')) break;
      await sleep(200);
    }
    const all = serial.join('');
    console.log('server serial head:', all.slice(0, 2000));
    console.log('server client received:', received.join(''));
    assert.ok(received.join('').includes('server-ok'),
      `external client should receive "server-ok", got: ${received.join('')}; serial:\n` + all.slice(-2000));
    assert.match(all, /STATUS=3/);
    assert.match(all, /SERVER-CLIENT/);
    assert.ok(all.includes('SERVER-REQ:ping-from-client'),
      'guest should have read the request line; serial:\n' + all.slice(-2000));
    assert.ok(all.includes('SERVER-DONE'), 'sketch reached SERVER-DONE; serial:\n' + all.slice(-2000));
    const stats = s.getStats();
    assert.ok(stats.s3Cycles > 0, 'esp32sim S3 worker ran');
    console.log('server stats:', JSON.stringify({
      virtualSec: +stats.virtualSec.toFixed(2), s3Cycles: stats.s3Cycles,
      fault: stats.faultPc
    }));
  } finally {
    if (client) client.destroy();
    await s.close();
  }
});

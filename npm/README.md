# @danish9661/uno-r4-emulator

Arduino UNO R4 emulator: the RA4M1 (Cortex-M4F @ 48 MHz) engine, plus
the **UNO R4 WiFi dual-engine session** — RA4M1 and an ESP32-S3
coprocessor instance (from the `esp32sim` package) running in
**separate workers**, quantum-synchronised over a virtual UART link
carrying the WiFiS3 modem protocol.

- Minima: one board class (`UnoR4Minima`) + the full component API
  (GPIO, CAN, SPI/I2C exchange, DMA/DTC polls, SCI/WDT/RTC polls,
  USB-CDC virtual host, ADC/CTSU jigs, LED-matrix trace). See
  `../unor4api.md` in the repo for the complete surface.
- WiFi: `UnoR4BoardSession` with `variant: 'wifi'` adds the ESP32-S3
  worker (real `esp32sim` instance, bare board `none` @ 240 MHz,
  optional host-supplied coprocessor firmware images) and the modem
  endpoint the guest's WiFiS3 library speaks to (scan/connect/TCP).

## Install / build

```bash
node scripts/build.mjs   # cargo + wasm-bindgen -> pkg/, fw/ (36 proof bins)
```

Requires cargo (wasm32-unknown-unknown target), wasm-bindgen CLI
matching Cargo.lock (0.2.128), Node ≥ 20. The ESP32-S3 engine is an
external peer dependency (see below); its WASM is supplied by the
host at session creation and is **not** vendored here.

## Dual-engine session API

```js
import { UnoR4BoardSession } from '@danish9661/uno-r4-emulator';

const session = new UnoR4BoardSession({
  variant: 'wifi',                    // 'minima' | 'wifi'
  firmware: sketchBin,                // RA4M1 app .bin (Uint8Array, base 0x4000)
  appBase: 0x4000,
  s3Wasm: esp32simBytes,              // esp32sim.wasm (host-supplied, see below)
  s3Firmware: [{ kind: 3, data: appBin }], // optional coprocessor images
  gateway: myGateway,                 // optional; Node default: real TCP+DNS
  speed: 1,                           // pace multiplier (mid-run changeable)
  onSerial: (text, channel) => {},    // 'usb' | 'sci0'...'sci9'
  onLog: (text) => {}
});
await session.ready;
session.injectSerial('…', { channel: 'sci2' });
session.setAnalog(0, 8192);           // ADC channel override (14-bit)
session.setSpeed(2);                  // re-anchored, no virtual jump
const poll = await session.poll();    // { pins[20], dac[[v,en],[v,en]], matrix, pc }
const frame = session.matrixFrame();  // Uint8Array(96), LED-index order
const stats = session.getStats();     // pace error, RPC latency, CPU%, queues
await session.close();
```

Gateway interface (host owns real networking; the S3 worker relays
calls): `{ scan(), connect(sock,host,port), send(sock,bytes),
available(sock), recv(sock,max), close(sock), dns(host) }` — all may
be async, byte arrays as `Uint8Array`/number[]. `js/gateway-node.js`
is the reference Node implementation (real TCP/DNS + canned scan).

## Synchronisation design (`uno-r4-rpc/1`, pinned)

- **Workers:** RA4M1 (Rust WASM; global engine state ⇒ one board per
  worker) and ESP32-S3 (`esp32sim.wasm`) never share a thread.
- **Quantum sync:** host pace loop sends `runUntil(virtualTarget)`
  (RA: instructions @48 MHz; S3: cycles @240 MHz). RA executes in
  48k-instruction slices (≈1 ms virtual), flushing SCI/USB output
  per slice; bursts capped at 480k RA instructions / 480k S3 cycles
  per message so RX replies are never starved behind catch-up work.
  S3 catches up to the same virtual timestamp; replies are consumed
  by the RA guest at the next slice boundary. No per-cycle lockstep.
- **Bounded queues:** 1 MiB each way on the modem link, 64 gateway
  calls in flight; backpressure stalls the RA guest at a slice
  boundary (counted in `stats.queues`) instead of growing memory.
- **Timestamps:** every modem byte batch carries the virtual time of
  the slice that produced it; RPC latency is reported in both wall
  and virtual milliseconds.

## ESP32-S3 dependency (pinned pair)

| side | version |
|---|---|
| RA4M1 guest | ArduinoCore-renesas **1.6.0**, FQBNs `arduino:renesas_uno:minima` / `arduino:renesas_uno:unor4wifi`, WiFiS3 modem protocol over SCI1 (Serial2 = _UART3_, P501/P502) |
| S3 engine | `esp32sim` workspace **0.4.0** (`esp32sim.wasm`, sha256 `82a557c9…e9`), board `none` (bare ESP32-S3 @240 MHz) |
| link | `uno-r4-rpc/1` (this package) |

No coprocessor firmware binary ships in ArduinoCore-renesas 1.6.0 or
in esp32sim, so the S3-side modem endpoint is implemented in this
package (`js/modem.js`) next to the live esp32sim instance. If
Arduino publishes the S3 coprocessor image, load it with
`s3Firmware: [{kind, data}…]` (esp32sim kinds: 0 rom / 1 bootloader /
2 ptable / 3 app / 4 elf / 5 flash) and the guest-executed path takes
over. User sketches always target the RA4M1 only.

Peer dependency declaration: `"esp32sim": "0.4.0"` (optional peer).
For local development, point `s3Wasm` at a built `esp32sim.wasm`
(e.g. a file: dependency on your esp32sim checkout's `wasm/` output).

## LED matrix

12×8 charlieplex matrix is GPIO-rendered (not a peripheral).
`session.poll().matrix` carries raw trace words;
`session.matrixFrame()` returns the persisted 96-LED bitmap in
Arduino_LED_Matrix index order; `js/matrix.js` exposes
`decodeTrace`/`libraryWords` for hosts rendering by library words.

## Verified behaviour / known gaps

- Rust proofs: 94 small-core (`core/ra4m1-core`) + 131 snapshot
  (`core/ra4m1-periph-wasm`), single-threaded. Includes per-channel
  SCI TX capture, DAC12 poll (A0/A1 `analogWrite` path), SCI FIFO
  mode (FCR strobes self-clear; FTDRHL/FTDRL TX; FRDRHL/FDR RX) —
  the FIFO path is what FSP UART opens use on the WiFi variant.
- Pace: see `scripts/speed-gate.mjs` output in the release notes.
  Engine throughput after the AGT bulk-advance fix + LTO:
  ~59 MIPS sustained (host-dependent) ⇒ 1× realtime with margin;
  2× is bounded by interpreter throughput, not the pace loop.
- CAN: classic CAN 2.0B mailbox + RX/TX FIFO + loopback proven;
  **CAN FD frames are not modelled** (8-byte payloads).
- TLS (`WiFiSSLClient`) and server sockets (`WiFiServer`) modem
  commands answer `ERROR` (guest takes its failure path) — not yet
  modelled. BLE (`+HCI*` passthrough) likewise unmodelled.
- The modem endpoint uses the sized-response form
  (`+CMD: <len>|<bytes>OK`) for scan/receive exactly as the guest
  parser requires; scan rows are `SSID | BSSID | RSSI | CH | ENC`.

## Layout

```
js/index.js        UnoR4BoardSession facade (pace loop, queues, stats)
js/ra-worker.js    RA4M1 worker (step quanta, USB enumeration, taps)
js/s3-worker.js    ESP32-S3 worker (esp32sim instance + modem endpoint)
js/modem.js        WiFiS3 modem protocol server (pure, unit-tested)
js/rpc.js          uno-r4-rpc/1 constants + bounded queues
js/pacing.js       virtual-clock PaceController (pure, unit-tested)
js/matrix.js       12x8 charlieplex decode
js/gateway-node.js reference Node gateway (TCP/DNS/scan)
pkg/               built RA4M1 WASM glue (scripts/build.mjs)
fw/                vendored proof firmware (r4*.bin)
test/              node:test suites (modem, pace, session, wifi)
scripts/           build.mjs, speed-gate.mjs
```

License: see repository LICENSE / README in the source repo.

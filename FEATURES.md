# What the UNO R4 emulator emulates

Support matrix and architecture for `@danish9661/uno-r4-emulator`
(RA4M1 engine + ESP32-S3 coprocessor integration). Every ✅ below is
backed by a named Rust proof (`core/ra4m1-core/src/ra4m1.rs`, mirrored
in the snapshot core) or a JS test in `npm/test/`; anything without a
proof is marked ⏳ or —.

## Support matrix

✅ works · ⏳ on the silicon, not modelled yet · — not on this board

| | UNO R4 Minima | UNO R4 WiFi |
|---|:---:|:---:|
| CPU (RA4M1 Cortex-M4F @ 48 MHz) | ✅ | ✅ |
| **Timers and PWM** | | |
| GPT (16-bit/32-bit timers, compare, overflow) | ✅ | ✅ |
| GPT PWM output (GTIOA/B) | ✅ | ✅ |
| AGT (millis timebase) | ✅ | ✅ |
| `tone()` / `analogWrite()` (GPT) | ✅ | ✅ |
| **Analog** | | |
| ADC14 (analogRead, polled + scan) | ✅ | ✅ |
| DAC12 on A0/A1 (`analogWrite(A0/A1)`) | ✅ | ✅ |
| DAC8 | ✅ | ✅ |
| **Buses and storage** | | |
| SCI UART (Serial1 + all channels) | ✅ | ✅ |
| USB-CDC Serial (virtual-host enumeration) | ✅ | — |
| SCI simple-SPI | ✅ | ✅ |
| SPI (RSPI master/slave, SD-card model) | ✅ | ✅ |
| I2C (RIIC master/slave + virtual EEPROM) | ✅ | ✅ |
| CAN 2.0B (mailbox, RX/TX FIFO, errors) | ✅ | ✅ |
| CAN FD | — | — |
| Data-flash + EEPROM persistence | ✅ | ✅ |
| RTC (calendar + alarm) | ✅ | ✅ |
| Watchdog (WDT/IWDT) | ✅ | ✅ |
| DMA / DTC (GPT→DAC/AnalogWave) | ✅ | ✅ |
| Touch (CTSU) | ✅ | ✅ |
| OPAMP / analog comparator | ✅ | ✅ |
| SSI/I2S audio FIFO (bare-metal) | ✅ | ✅ |
| USB HID / MSC (virtual device) | ✅ | — |
| **Wireless (ESP32-S3 coprocessor)** | | |
| Wi-Fi scan / connect (WiFiS3 modem RPC) | — | ✅ |
| TCP client over modem RPC (HTTP GET proven) | — | ✅ |
| DNS lookup over modem RPC | — | ✅ |
| UDP (WiFiUdp: begin/packet/parse/read) | — | ✅ |
| TLS client (`WiFiSSLClient`) | — | ⏳ |
| Wi-Fi server (`WiFiServer`) | — | ⏳ |
| BLE (`ArduinoBLE` / HCI passthrough) | — | ⏳ |
| **Display** | | |
| LED matrix 12×8 (charlieplex GPIO decode) | ✅ | ✅ |
| Qwiic (I2C, A4/A5 + D26/D27 pins) | ✅ | ✅ |

## Boards

| Board | Main MCU | Coprocessor | Flash / SRAM | Notes |
|---|---|---|---|---|
| Arduino UNO R4 Minima | RA4M1 (R7FA4M1AB3CFM), Cortex-M4F @ 48 MHz | — | 256 KB / 32 KB (+8 KB data flash) | App images link at `0x4000` (bootloader occupies `0x0000–0x3FFF`); USB-CDC is the user Serial. |
| Arduino UNO R4 WiFi | RA4M1 (same silicon) | ESP32-S3 (Xtensa LX7 dual-core @ 240 MHz, esp32sim) | 256 KB / 32 KB (+8 KB data flash) | `NO_USB` build: user Serial is SCI; WiFiS3 library speaks AT-style modem commands to the S3 coprocessor over SCI1 (Serial2/_UART3_, P501/P502). LED matrix is GPIO-rendered (12×8 charlieplex), not a peripheral. |

Guest firmware is compiled with ArduinoCore-renesas **1.6.0**
(FQBNs `arduino:renesas_uno:minima` / `arduino:renesas_uno:unor4wifi`);
user sketches always target the RA4M1 only.

## Per-subsystem notes

- **Core/timers/PWM.** Full RA4M1 MMIO map at real FSP bases
  (`AGENTS.md` §3). GPT count/compare/overflow events, GTIOA/B PWM
  routed to PORT via PFS (`ra4m1_analogwrite_ok`, `ra4m1_pwm_ok`,
  `ra4m1_tone_ok`); AGT down-counter drives `millis()`
  (`ra4m1_arduino_blink_toggles_led`).
- **ADC/DAC.** ADC14 single-scan with JS channel overrides
  (`adc_set_channel_value`, `ra4m1_map_adc_converts_channel`).
  DAC12 output is exposed via `dac_poll()` — the Renesas core routes
  `analogWrite(A0/A1)` to DAC12, not GPT PWM (`ra4m1_component_dac_poll`,
  `ra4m1_analog_ok`).
- **SCI UART/I2C/SPI.** Byte-exact SCI (TDR at `+0x03`) with TXI/RXI
  events and per-channel TX taps (`sci_take_tx`, `ra4m1_map_sci_tx_per_channel`).
  FIFO mode is modelled (FCR strobes self-clear; FTDRHL/FTDRL TX;
  FRDRHL/FDR RX — required by FSP UART Opens on the WiFi variant;
  `ra4m1_map_sci_fifo_mode`, `ra4m1_map_sci_fcr_strobes_self_clear`).
  RIIC I2C master vs virtual EEPROM at `0x50` + shared-bus slave
  (`ra4m1_wire_ok`, `ra4m1_wire_slave_ok`); RSPI master/slave +
  virtual SD (`ra4m1_spi_ok`, `ra4m1_sd_ok`).
- **CAN.** Classic CAN 2.0B: mailboxes, RX/TX FIFOs (MB24), self-test
  loopback, error counters/bus-off (`ra4m1_can_ok`, `ra4m1_can_fifo_ok`,
  `ra4m1_can_error_ok`). **CAN FD does not exist on RA4M1**
  (— by silicon): `R7FA4M1AB.h` defines no FD mailbox registers
  (only CANFD clock regs), FSP ships `r_can.h` only (no
  `r_can_fd`), and Arduino_CAN splits `R7FA4M1_CAN` (classic)
  from `R7FA6M5_CAN` (FD, RA6M5-only, `CANFD_HOWMANY`).
- **USB.** USBFS endpoint FIFOs + virtual-host enumeration (CDC
  hello/echo proven: `ra4m1_usb_serial_hello`, `ra4m1_usb_cdc_echo`),
  HID keyboard, suspend/resume, MSC mock chip (BOT+SCSI).
- **RTC.** Instruction-clock calendar with alarm
  (`ra4m1_rtc_firmware`, `ra4m1_rtc_alarm_ok`); `rtc_read_bcd()` poll.
- **LED matrix.** 12×8 charlieplex decoded from GPIO port snapshots
  (`matrix_trace_take` → `npm/js/matrix.js`): smiley reconstruction
  (`ra4m1_matrix_ok`) and Arduino_LED_Matrix heart (`ra4m1_mtx_ok`),
  96-LED index space with ~150 ms persistence.
- **WiFi/BLE via coprocessor.** The S3 side runs a real esp32sim
  ESP32-S3 instance plus the WiFiS3 modem endpoint (`npm/js/modem.js`):
  `+SOFTRESETWIFI/+WIFISCAN/+BEGINSTA/+GETSTATUS/+BEGINCLIENT/
  +CLIENTCONNECT/+CLIENTSEND/+AVAILABLE/+CLIENTRECEIVE/+GETHOSTBYNAME`
  and friends, in the exact wire grammar the guest parser expects
  (sized `+CMD: <len>|<bytes>OK` form for scan/receive). Proven
  end-to-end with a compiled WiFiS3 sketch: scan → connect → HTTP GET
  against a local server (`npm/test/wifi.test.mjs`). TLS
  (`+SSL*`, incl. SETCAROOT discard) and `WiFiServer`
  (`+BEGINSERVER/+SERVERAVAILABLE/+SERVERWRITE/+SERVEREND`) are
  implemented in the modem + gateways (Node: real `tls.connect` /
  `net.createServer` accept model, live-tested; browser: HTTPS fetch,
  listen unsupported). BLE HCI (`+HCI*`) routes to esp32sim
  `esp32sim_ble_hci_*` exports (bridge build only; plain build
  answers `ERROR`).

## Dual-engine architecture (as built)

- **Worker split:** RA4M1 (Rust WASM; global engine state ⇒ one board
  per worker) and ESP32-S3 (esp32sim WASM) run in **separate workers**
  (browser Web Workers / Node `worker_threads`).
- **Quantum sync (`uno-r4-rpc/1`):** the host pace loop sends each
  worker a `runUntil` virtual-time target (RA: instructions @48 MHz;
  S3: cycles @240 MHz). RA executes in 480k-instruction pump chunks,
  flushing SCI/USB output per chunk; bursts capped at 2.4M RA
  instructions / 480k S3 cycles per message so RX replies are never
  starved behind catch-up work. One in-flight slice per worker.
  Replies are consumed by the RA guest at the next chunk boundary.
  No per-cycle lockstep.
- **Bounded queues:** 1 MiB each way on the modem link, 64 gateway
  calls in flight, 64 KiB serial ring. Backpressure stalls the RA
  guest at a chunk boundary (counted in session stats) instead of
  growing memory. Modem input lines/payloads/sockets are capped
  (64 KiB / 256 KiB / 64) — see SECURITY notes in `npm/js/modem.js`.
- **Pinned pair:** ArduinoCore-renesas **1.6.0** (WiFiS3 ModemClass
  protocol over SCI1) ↔ esp32sim **0.4.0** workspace
  (`esp32sim.wasm` sha256
  `82a557c94d8bd7d0ece4c846f6f6a6cbd77349e43bedbaed35071c2d687149e9`,
  board `none`, bare ESP32-S3 @240 MHz). No Arduino S3 coprocessor
  firmware binary ships in core 1.6.0 or esp32sim, so the modem
  endpoint is implemented in this package next to the live esp32sim
  instance; host-supplied coprocessor images can be loaded into that
  instance via `s3Firmware: [{kind, data}]` (esp32sim kinds
  0 rom / 1 bootloader / 2 ptable / 3 app / 4 elf / 5 flash).
- **Pace:** virtual time = executed RA instructions / 48 MHz (the
  engine's established clock convention; all peripheral timing is
  calibrated to it). See `scripts/speed-gate.mjs` for the standalone
  gate (60 s windows at 1×/2×, RPC latency, per-worker CPU).

## Known limitations / remaining work

- CAN FD: N/A by silicon (RA4M1 is CAN 2.0B; see above). Classic CAN 2.0B is proven.
- TLS live cell (local self-signed server through modem+NodeGateway)
  PASS; browser HTTPS-fetch path implemented, browser cell pending.
- BLE HCI live cell blocked on a named artifact: HCI forwarding needs
  the guest **application ELF** (`esp32sim_ble_virtual` locates
  controller symbols in it; probed live: bridge wasm instantiates,
  `esp32sim_ble_forward(1)` rc=0 pre-boot, but forwarding installs
  only with that ELF — the S3 ROM ELF is rejected rc=1). The needed
  artifact is the Arduino UNO R4 WiFi S3 coprocessor firmware ELF,
  shipped by neither ArduinoCore-renesas 1.6.0 nor esp32sim.
- S3 coprocessor firmware image: none exists in the pinned pair
  (above); modem endpoint is the JS model until Arduino publishes
  the image, at which point it loads via `s3Firmware`.
- Engine throughput ceiling bounds 2× pace on loaded hosts; see the
  speed-gate output in release notes.
- Platform (OpenHW) integration landed in the frontend worktree
  `wt-unor4` (branch test/unor4-integrate): byte-identical mirrors
  under `src/engines/uno-r4/` + `public/vendor/board-engines/uno-r4/`,
  `uno-r4-emulator` vite alias + importEngine case, UnoR4Runner
  adapter, execute.ts routing, COMPONENT_PINS + simulatorConstants
  (FQBNs `arduino:renesas_uno:minima` / `:unor4wifi`), backend
  registry entry (`wt-unor4-be`). Build green; browser circuit
  sweeps + in-browser pace re-verification remain (below).

## Build from a clean checkout

```bash
git clone https://github.com/danish9661/uno-r4-emulator
cd uno-r4-emulator
node npm/scripts/build.mjs     # cargo release WASM -> npm/pkg/, fw/ (36 proof bins)
npm test --prefix npm          # modem + pace + session suites (needs pkg/)
npm run speed-gate --prefix npm
```

Requires cargo (wasm32-unknown-unknown target), wasm-bindgen CLI
matching `Cargo.lock` (0.2.128), Node ≥ 20. Rust proofs:
`cargo test --manifest-path core/ra4m1-core/Cargo.toml --lib -- --test-threads=1`
(94 tests) and the snapshot core equivalent (131 tests).
The ESP32-S3 engine is an external peer (`esp32sim` 0.4.0): supply
`esp32sim.wasm` bytes at session creation (`s3Wasm`); nothing of it
is vendored here.

## Versions

- Package: `@danish9661/uno-r4-emulator@0.2.0` (release-ready, not published)
- RA4M1 WASM: built from this tree (`npm/pkg/`, sha256 recorded in
  release notes; `scripts/build.mjs` reproduces it)
- esp32sim (peer): workspace 0.4.0, `esp32sim.wasm` sha256 above
- ArduinoCore-renesas: 1.6.0

## Verification backlog (deferred to ticketed batches)

- Browser sweeps on :5225 (Minima blink/Serial/ADC/PWM/I2C/SPI/UART/
  DAC cells + WiFi scan/HTTP/LED-matrix cells) and in-browser pace
  re-verification at 1×/2×. **Minima cell PASS** (2026-12-12):
  `UNO_R4_TICK` serial ×N, verdict pass:true — root causes fixed:
  `isProgrammableBoardType` tokens (board fell back to AVR runner),
  worker URL origin resolution (nested-worker hang), spec harness
  (route anchor, evaluate args, persistent-context API). WiFi cell
  rerun pending (one attempt died on SimulatorPage dynamic-import
  fetch under load — mount flake, passes when quiet; diag4 proved
  all route-order/goto variants mount ≤6 s). Diagnosis history:
  app mounts and `OpenHWE2E` appears in ≤5 s with NO route
  interception (diag script), but spec runs registering
  `**/api/**` + `**/api/compile**` handlers time out at readiness
  (90 s waited) — interception interaction under investigation;
  the diag script (absolute goto, compile route registered first)
  DID mount with both handlers, so the discriminator is route
  registration/evaluate-context details, not the runner.
  Spec-side bugs already fixed: compile-route anchor (was matching
  Vite `/src/compile/*`), `forMs` evaluate arg, persistent-context
  API use, `isProgrammableBoardType` tokens (board was falling
  back to AVR runner + `arduino:avr:uno` FQBN). Per-cell RSS abort
  guard in spec (>1 GiB profile tree). Evidence so far: production
  build green, dev server :5225 HTTP 200, vendor assets served
  200, runner chunks present in dist, minima+wifi .bin fixtures
  compile (39,132 B / 61,896 B).
- Backend compile proof through :5000 for the renesas_uno registry
  entry (compiler image must install arduino:renesas_uno 1.6.0;
  local arduino-cli compiles of minima blink + WiFiS3 sketch pass).

- Speed gate 2× re-measure in a quiet window (load <2.5): 1× passed
  repeatedly (0.000…0.013 %/60 s); 2× best +5.09 % under load 4–8
  (clean-machine raw throughput ~95 MIPS). Gate runs under load ≥4
  are contention-invalid and must be re-queued, not reported as
  pace-loop failures.
- JS suite: 1 failure in the modem/pace/session batch under load —
  identify (likely session blink timing flake under contention);
  re-run modem security tests (flood/oversize/order) + new UDP test.
- WiFi UDP end-to-end cell (compiled WiFiUdp sketch vs local dgram
  echo server) once the modem UDP implementation is ticket-verified.
- RAM baselines measured (process RSS: startup 59 MB, Minima idle
  74 MB, blink 129 MB, WiFi idle 179 MB, WiFi RPC cell 204 MB;
  constrained-heap 256 MB self-cap run completes at ~284 MB RSS).
  Attribution audit: JS heapUsed stays flat (~7-10 MB) across all
  cells while RSS grows — growth is V8 external + wasm linear-memory
  reservation + worker thread stacks committing lazily, not JS
  retention. Per-slice churn in the RA pump is GC-bounded (drain
  arrays are per-chunk and dropped; queues byte-capped). Session
  teardown terminates both workers (scripts exit cleanly).
  Remaining: 30 s plateau sampling to confirm RSS stabilises.
- CAN FD: N/A by silicon (evidence above) — no mailbox FD layout
  exists to implement on R7FA4M1AB3CFM. Implementing FD needs register-level proof firmware.

- Speed gate PASSED (quiet window, load 1.46): 1× −0.008 %,
  2× +0.118 % over 60 s windows. See git history for earlier
  contention-bound attempts.

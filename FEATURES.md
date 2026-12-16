# What the UNO R4 emulator emulates

Support matrix and architecture for `@danish9661/uno-r4-emulator`
(RA4M1 engine + ESP32-S3 coprocessor integration). Every ✅ below is
backed by a named Rust proof (`core/ra4m1-core/src/ra4m1.rs`, mirrored
in the snapshot core) or a JS test in `npm/test/`; anything without a
proof is marked <span style="color:red">✗</span> or N/A.

## Support matrix

✅ works · <span style="color:red">✗</span> on the silicon, not (fully) emulated · N/A not present on this board/chip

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
| SoftwareSerial (bit-banged, GPT+DMAC+ELC soft wire) | ✅ | ✅ |
| USB-CDC Serial (virtual-host enumeration) | ✅ | N/A |
| SCI simple-SPI | ✅ | ✅ |
| SPI (RSPI master/slave, SD-card model) | ✅ | ✅ |
| I2C (RIIC master/slave + virtual EEPROM) | ✅ | ✅ |
| CAN 2.0B (mailbox, RX/TX FIFO, errors) | ✅ | ✅ |
| CAN FD | N/A | N/A |
| Data-flash + EEPROM persistence | ✅ | ✅ |
| RTC (calendar + alarm) | ✅ | ✅ |
| Watchdog (WDT/IWDT) | ✅ | ✅ |
| DMA / DTC (GPT→DAC/AnalogWave) | ✅ | ✅ |
| Touch (CTSU) | ✅ | ✅ |
| OPAMP / analog comparator | ✅ | ✅ |
| SSI/I2S audio FIFO (bare-metal) | ✅ | ✅ |
| USB HID / MSC (virtual device) | ✅ | N/A |
| **Wireless (ESP32-S3 coprocessor)** | | |
| Wi-Fi scan / connect (WiFiS3 modem RPC) | N/A | ✅ |
| TCP client over modem RPC (HTTP GET proven) | N/A | ✅ |
| DNS lookup over modem RPC | N/A | ✅ |
| UDP (WiFiUdp: begin/packet/parse/read) | N/A | ✅ |
| TLS client (`WiFiSSLClient`) | N/A | ✅ |
| Wi-Fi server (`WiFiServer`) | N/A | ✅ |
| BLE (`ArduinoBLE` advertise / HCI passthrough) | N/A | ✅ |
| BLE connection (peripheral accept + ATT) / central scan | N/A | ✅ |
| BLE guest-central ATT (connect-out GATT client) | N/A | ✅ |
| BLE pairing / encryption / extended adv+scan | N/A | <span style="color:red">✗</span> |
| **Display** | | |
| LED matrix 12×8 (charlieplex GPIO decode) | ✅ | ✅ |
| Qwiic (I2C, A4/A5 + D26/D27 pins) | ✅ | ✅ |

Register-level extras proven by Rust cells but with no Arduino consumer
(not separate matrix rows): KINT key interrupt (`ra4m1_kint_ok`),
SLCDC segment-LCD registers + 64 B display RAM (`ra4m1_map_slcdc`),
TSN temperature-sensor calibration (`ra4m1_map_tsn`), GPT OPS/POEG
safety stubs + R_DMA module-activation stub (`ra4m1_map_gpt_protect_dma`),
SSI1 second channel (`ra4m1_map_ssi1`), DAC8 (`ra4m1_dac8_ok`).
Component-level JS hooks (`ra4m1_component_*`): GPIO pin snapshot, CAN
frame, SSI bridge, SPI/I2C exchange, DMA queue, SCI/WDT/RTC polls.

## Boards

| Board | Main MCU | Coprocessor | Flash / SRAM | Notes |
|---|---|---|---|---|
| Arduino UNO R4 Minima | RA4M1 (R7FA4M1AB3CFM), Cortex-M4F @ 48 MHz | — | 256 KB / 32 KB (+8 KB data flash) | App images link at `0x4000` (bootloader occupies `0x0000–0x3FFF`); USB-CDC is the user Serial. |
| Arduino UNO R4 WiFi | RA4M1 (same silicon) | ESP32-S3 (Xtensa LX7 dual-core @ 240 MHz, esp32sim) | 256 KB / 32 KB (+8 KB data flash) | `NO_USB` build: user Serial is SCI; WiFiS3 library speaks AT-style modem commands to the S3 coprocessor over SCI1 (Serial2/_UART3_, P501/P502). LED matrix is GPIO-rendered (12×8 charlieplex), not a peripheral. |
| Arduino UNO R4 WiFi (EK target) | RA4M1, zero-boot image | — | 256 KB / 32 KB | Same silicon; `load_firmware_at` loads EK images at `0x0000_0000` (`ra4m1_ek_ra4m1_zero_boot_p106_led`, P106 LED). |

Guest firmware is compiled with ArduinoCore-renesas **1.6.0**
(FQBNs `arduino:renesas_uno:minima` / `arduino:renesas_uno:unor4wifi`);
user sketches always target the RA4M1 only.

## Per-subsystem notes

- **Core/timers/PWM.** Full RA4M1 MMIO map at real FSP bases
  (`AGENTS.md` §3). GPT count/compare/overflow events, GTIOA/B PWM
  routed to PORT via PFS (`ra4m1_analogwrite_ok`, `ra4m1_pwm_ok`,
  `ra4m1_tone_ok`); AGT down-counter drives `millis()`
  (`ra4m1_arduino_blink_toggles_led`). AGTs running are advanced at
  the CPU's publishing points (4096-instruction cadence, like
  DMAC-linked GPTs), so 1 ms underflow IRQs are delivered per period instead of
  coalescing into one NVIC pending bit across a 480k-instruction
  pump chunk (which made guest `millis()`/`delay()` lag ~10× under
  catch-up bursts; found and fixed 2026-12-13). GPT timers get the
  same exact-phase advance while running (compare/wrap IRQs
  delivered per period instead of coalescing across coarse chunks;
  periods below the 64-instruction cadence still coalesce, as on
  the DMAC-listened path). CAN mailbox TX
  completion is likewise delivered promptly on register reads, so
  millis-based driver timeouts no longer expire before TX completes.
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
  implemented in the modem + gateways, with host-dependent proof
  tiers. Node: the `net.createServer` accept model is live-tested
  end-to-end through the modem grammar (`BEGINSERVER` →
  `SERVERAVAILABLE` → accepted-client `AVAILABLE`/`CLIENTRECEIVE`
  → `SERVERWRITE` → `SERVEREND`, external TCP client in both
  directions; test `gateway: live WiFiServer round-trip through
  modem grammar + NodeGateway`) — WiFiS3 has no `+SERVERRECEIVE`:
  `WiFiServer::available()` returns a `WiFiClient` on the accepted
  sock and its reads use the client commands. That tier is now also
  proven with a compiled sketch (`npm/test/server-sketch.test.mjs`:
  `r4server` on `unor4wifi` at fixed port 18080 — WiFiS3
  `WiFiServer` has no port getter, so the test connects to the
  `SERVER-READY` cue port — external TCP client receives
  `server-ok`, guest serial `SERVER-REQ:ping-from-client` +
  `SERVER-DONE`). UDP is likewise live at Node level
  (`gateway: live UDP echo through modem grammar + NodeGateway
  dgram`: `UDPBEGIN`/`UDPWRITE`/`UDPENDPACKET` → `UDPPARSE`/
  `UDPREAD` sized + remote IP/port against a local dgram echo
  server) and now at compiled-sketch tier
  (`npm/test/udp-sketch.test.mjs`: `r4udp` sends `udp-ping` to a
  test-hosted echo server on 127.0.0.1:18888, serial
  `UDP-PARSE=8` + `UDP-ECHO:udp-ping` + `UDP-DONE`). TLS has a
  committed live socket test (`gateway: live TLS through modem
  grammar + NodeGateway tls.connect`: openssl-generated self-signed
  cert in /tmp — skip-clean without openssl — real
  `tls.createServer` sees the plaintext, guest receives the sized
  `tls-ok:hello-tls` reply), and DNS a committed live test
  (`gateway: live DNS localhost through +GETHOSTBYNAME grammar +
  NodeGateway.dns`: real `dns.lookup`, loopback answer in either
  family). Browser: TLS goes over HTTPS fetch (cell PASS,
  below), but listen is unsupported — a browser page cannot open a
  listening TCP socket, so the host-supplied `FetchGateway` cannot
  implement `serverListen`/`serverAccept`. A browser WiFiServer
  cell would need an external relay holding the listen socket and
  bridging accepted-client bytes to the page over a
  WebSocket/data channel (incl. port allocation + auth); until
  such a relay exists, browser-hosted `WiFiServer` remains
  unsupported even though the Node-hosted compiled-sketch tier is
  proven. BLE has two tiers:
  (1) **JS-endpoint tier** (default): `+HCI*` routes to esp32sim
  `esp32sim_ble_hci_*` exports (bridge build only; the plain build
  answers `ERROR`). Opts `s3BleElf` + `bleForward` (0|1|2, default 1
  with an ELF) call `esp32sim_ble_virtual` + `esp32sim_ble_forward`
  pre-boot; ready fields `{bleVirtualRc, bleForwardRc, bleForwarding,
  guestUart}` surface as `session.s3Ble` (`npm/test/ble.test.mjs`).
  (2) **Guest-executed tier** (opt-in `s3GuestUart`): the real Arduino
  S3 coprocessor firmware (`uno-r4-wifi-usb-bridge` 0.6.1, built from
  source with a `_bt_controller_bss_*` linker patch; fetched by
  `npm/scripts/fetch-s3-firmware.sh`, `BLE-ARTIFACT.md` §5–§6)
  terminates SCI1 itself over its UART1; the worker bridges RA modem
  bytes in as `{t:bytes,src:uart1,hex}` frames (with a boot-race hold)
  and guest UART1 output back as `modemTx`, and answers guest VHCI
  commands as the HCI controller (Command Complete via
  `esp32sim_ble_hci_rx_push`). A compiled `ArduinoBLE` advertise
  sketch reaches `BLE-ADVERTISING` end to end (ble.test guest-UART
  cell). Connection tier: on LE advertising enable the responder
  emits LE Connection Complete (peripheral role) and a scripted ATT
  client reads Battery Level 2A19 from the guest peripheral; on
  scan enable it emits a legacy LE Advertising Report for one
  declared virtual device (`R4Virtual`). Guest-central tier: on
  LE Create Connection to that device the responder emits Command
  Status + LE Connection Complete (central role — the peer address
  is at HCI param offset 10, probed) and acts as ATT server for
  `R4Virtual` (same 180F/2A19 layout, value handle 12): a compiled
  central sketch discovers the service/characteristic/descriptor,
  reads 84, writes 87, and reads 87 back (ble.test guest-central
  cell, `BLE-ARTIFACT.md` §7.6). Pairing/encryption and extended
  adv/scan are not modelled. UART1 frames that split a
  multi-byte UTF-8 sequence are lossy (`hex` only on invalid UTF-8
  chunks) — see `BLE-ARTIFACT.md` §7.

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
  protocol over SCI1) ↔ esp32sim. Sessions run our fork's bridge
  build (`danish9661/esp32sim`, sha256 `857960dcd74b…`, superset of
  the upstream plain build `82a557c94d8b…`: same core ABI plus
  `esp32sim_ble_forward*`/`ble_hci_*` exports the BLE tiers need;
  verified export superset + WiFi sketch cell + browser WiFi cell
  on it, 2026-12-13). The build is **vendored** at
  `esp32sim/esp32sim-bridge.wasm` (repo root; see `esp32sim/README.md`)
  and used by default — no runtime download; an explicit `s3Wasm`
  host value overrides it. Board `none`, bare ESP32-S3 @240 MHz. The
  modem endpoint is implemented in this package next to the live
  esp32sim instance; host-supplied coprocessor images can be loaded
  into that instance via `s3Firmware: [{kind, data}]` (esp32sim
  kinds 0 rom / 1 bootloader / 2 ptable / 3 app / 4 elf / 5 flash),
  and guest-executed mode (`s3GuestUart`) replaces the JS endpoint
  with the real firmware's UART1 (see BLE tiers above).
- **Pace:** virtual time = executed RA instructions / 48 MHz (the
  engine's established clock convention; all peripheral timing is
  calibrated to it). See `scripts/speed-gate.mjs` for the standalone
  gate (60 s windows at 1×/2×, RPC latency, per-worker CPU; the gate
  reports host loadavg per window — ratios at load ≥2.5 are
  contention-invalid). Pump paths are allocation-lean (shared codecs,
  chunk-list drains, single-chunk queue handover, no-op S3 slice
  skip; `509a55c`): at load 7–12 the optimized build reached
  82–96 MIPS at 2× vs 44–67 MIPS baseline in comparable windows.
  Valid-window verdict (2026-12-13, load 1.4–2.0, standalone speed
  gate): 1× ratio 1.000 (0 %), **2× ratio 1.998 (0.083 % error,
  95.9 MIPS)**, back to 1× 1.000 (0.003 %). In-browser dual-engine
  (WiFi variant, both engines): 1× 0.977–1.0, 2× 1.92 after the AGT
  exact-phase fix (was 0.14 under catch-up bursts at load ~4–5;
  windows at load ≥2.5 stay contention-invalid).

## Session API (as built)

`UnoR4BoardSession` / `createMinimaSession` / `createWifiSession`:

- **Options:** `variant` (`minima`|`wifi`), `firmware` (RA4M1 app image,
  base `appBase` default `0x4000`; `load_firmware_at` covers EK images
  at 0), `appBase`, `s3Wasm` (esp32sim bridge bytes/path/URL),
  `s3Board`, `s3FlashMb`, `s3Firmware: [{kind, data}]` (esp32sim kinds
  0 rom / 1 bootloader / 2 ptable / 3 app / 4 elf / 5 flash),
  `s3BleElf`, `bleForward` (0|1|2), `s3GuestUart`, `s3Console`,
  `mac`, `gateway`, `enumerateUsb`, `speed`, `onSerial`, `onLog`,
  `onEvent`, `wasmBytes`/`glueUrl`/`wasmUrl`/`raWorkerUrl`/
  `s3WorkerUrl` overrides.
- **Controls:** `setSpeed` (re-anchored mid-run), `injectSerial`
  (USB-CDC on Minima; SCI9 on WiFi; `channel: sci1|sci2|sci3` or
  `modem`), `setAnalog`, `setPinInput` (PIDR drive), `buttonPress`
  (ICU line edge), `poll()` (pins/DAC/matrix), `matrixFrame()`
  (96-LED frame), `virtualSec()`, `getStats()`, `close()`.
- **Stats:** pace error/ratio, RPC wall+virtual latency, queue depths
  and drops, backpressure ticks, per-worker busy %, `faultPc`
  (`-1` = worker error sentinel), bounded pump counters
  (`slices/sciChunks/sciBytes/modemChunks/modemBytes/polls`),
  `s3Ble` (BLE setup rcs + `guestUart`).
- **Gateway surface** (host-side, whitelisted): `scan, connect, send,
  available, recv, close, dns, udpBegin, udpPoll, udpSend, udpClose,
  tlsConnect, serverListen, serverAccept, serverEnd`.
- **Worker protocol note:** non-empty `sci`, `modemTx` and `serialUsb`
  slice payloads are `Uint8Array` (were number arrays).
- **Browser demo** (`demo/`, 26 live tabs) exercises the package
  through `WasmCpu` free functions (`gpio_*`, `can_*`, `dma_*`,
  `sci/wdt/rtc` polls, `ssi/spi/i2c_exchange`, `matrix_trace_take`,
  `adc_set_channel_value`, SD/SPI helpers).

## Known limitations / remaining work

- CAN FD: N/A by silicon (RA4M1 is CAN 2.0B; see above). Classic CAN 2.0B is proven.
- TLS live cell (local self-signed server through modem+NodeGateway)
  PASS, now committed (`gateway: live TLS through modem grammar +
  NodeGateway tls.connect` in `npm/test/modem.test.mjs`:
  openssl-generated self-signed cert in /tmp, skip-clean without
  openssl, server-side plaintext + sized guest reply asserted;
  committed coverage also includes the modem-grammar stub test +
  the SETCAROOT regression below); browser cell PASS (2026-12-12, FetchGateway HTTPS, 3/3 with the
  Minima+WiFi cells on the production preview). The cell exposed an
  engine bug — no-size `AT+SETCAROOT=<sock>` (default CA bundle) was
  answered `ERROR` — fixed engine-side (`873ca9c`/`6547e4f`, regression
  test in `npm/test/modem.test.mjs`); the browser cell passes with no
  CA cert configured in the sketch.
- WiFiServer: Node level proven end-to-end through the modem grammar
  to a real `NodeGateway` listening socket, and now also with a
  compiled sketch (`npm/test/server-sketch.test.mjs`: external TCP
  client receives `server-ok`, guest `SERVER-DONE`; see subsystem
  notes). Browser listen is impossible without a relay: no browser
  API opens a listening TCP socket, so a relay process would have
  to hold the listen socket and bridge accepted-client bytes to
  the page over WebSocket (port allocation + auth) — that relay
  remains the only missing tier.
- BLE connection tier (guest-UART): peripheral-accept proven end to
  end — responder-synthesized LE Connection Complete + scripted ATT
  client (MTU, 180F/2A19 discovery, read = 84) with guest serial
  `BLE-CONNECTED addr=02:53:49:00:00:02`; central scan likewise
  (`BLE-FOUND name=R4Virtual addr=c1:22:11:ee:ff:33`); and
  guest-central ATT proven end to end — a central sketch connects
  out to `R4Virtual` (Command Status + LE Connection Complete),
  discovers 180F/2A19 + CCCD via the responder's ATT server, reads
  84, writes 87, reads 87 back (`BLE-CENTRAL-READ=84`,
  `BLE-CENTRAL-WRITE-READBACK=87`) — ble.test cells,
  `BLE-ARTIFACT.md` §7.6. Not modelled: extended
  advertising/scan, pairing/encryption, CCCD notification proof
  (CCCD writes are stored; no sketch subscribes).
  The esp32sim built-in peer session is unreachable in HCI
  forwarding modes 1/2 (orphaned link queues, probed §7), so the
  responder owns radio events itself.
- Browser WiFiServer: no browser API opens a listening TCP socket;
  a relay process holding the listen socket and bridging accepted
  client bytes over WebSocket (port allocation + auth) is required
  (see subsystem notes). Node-hosted WiFiServer is fully proven.
- S3 coprocessor firmware: Arduino publishes it as
  `uno-r4-wifi-usb-bridge` 0.6.1 (source + release; not in the
  pinned pair above). It loads via `s3Firmware` (kind 0 ROM +
  kind 5 whole-flash) with the patched ELF as `s3BleElf`;
  `npm/scripts/fetch-s3-firmware.sh` documents the build/fetch.
  No binaries are vendored (fixture-gated tests).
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
npm test --prefix npm          # modem + pace + session suites (session needs pkg/; ble/wifi suites are fixture-gated, run separately)
npm run speed-gate --prefix npm
```

Requires cargo (wasm32-unknown-unknown target), wasm-bindgen CLI
matching `Cargo.lock` (0.2.128), Node ≥ 20. Rust proofs:
`cargo test --manifest-path core/ra4m1-core/Cargo.toml --lib -- --test-threads=1`
(94 R4 proofs in `src/ra4m1.rs`; the snapshot core mirrors the same
`ra4m1.rs` proof set).
The ESP32-S3 engine is an external peer (`esp32sim` 0.4.0): supply
`esp32sim.wasm` bytes at session creation (`s3Wasm`); nothing of it
is vendored here.

## Versions

- Package: `@danish9661/uno-r4-emulator@0.2.0` (release-ready, not published)
- RA4M1 WASM: built from this tree (`npm/pkg/`, sha256 recorded in
  release notes; `scripts/build.mjs` reproduces it)
- esp32sim (peer): our fork `danish9661/esp32sim` bridge build
  `857960dcd74b…` (superset of upstream plain `82a557c94d8b…`)
- ArduinoCore-renesas: 1.6.0

## Verification backlog (deferred to ticketed batches)

- Browser sweeps on :5225 (Minima blink/Serial/ADC/PWM/I2C/SPI/UART/
  DAC cells + WiFi scan/HTTP/LED-matrix cells) and in-browser pace
  re-verification at 1×/2×. **Minima cell PASS** (2026-12-12):
  `UNO_R4_TICK` serial ×N, verdict pass:true — root causes fixed:
  `isProgrammableBoardType` tokens (board fell back to AVR runner),
  worker URL origin resolution (nested-worker hang), spec harness
  (route anchor, evaluate args, persistent-context API). WiFi cell
  PASS on the production preview (scan→connect→HTTP GET;
  `OPENHW-INTEGRATION-STATUS.md`) — done, superseding an earlier
  pending rerun (one attempt died on SimulatorPage dynamic-import
  fetch under load — mount flake, passes when quiet; diag4 proved
  all route-order/goto variants mount ≤6 s). Full component sweeps
  beyond these smoke cells remain deferred (user directive, see
  OPENHW status), as does in-browser pace (load <2.5 gate).
  Diagnosis history:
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
- Backend compile proof: PASS on the wt-unor4-be backend (:5007
  compiled `arduino:renesas_uno:minima` 39,132 B + `:unor4wifi`
  61,952 B, HTTP 200 — see `OPENHW-INTEGRATION-STATUS.md`), and
  **PASS through the shared :5000 instance** (2026-12-13: async
  compile jobs for both FQBNs done, minima 39,132 B / wifi 61,968 B,
  SP `0x20007f00` + Thumb reset in-app, `bin+elf` artifacts; the
  FE's current `hex+elf` payload also works — renesas core emits
  `.hex` at the same vectors). The shared instance already carries
  the registry commit and a local `arduino-cli` with renesas_uno
  1.6.0. Remaining prod-image gap: `Dockerfile.compiler` did not
  install the renesas core (fix drafted uncommitted in wt-unor4-be:
  install `arduino:renesas_uno@1.6.0` + prewarm both boards).
- Speed gate: **PASSED in a quiet window (load 1.46): 1× −0.008 %,
  2× +0.118 % over 60 s windows** (earlier under-load runs, incl.
  2× best +5.09 % at load 4–8 with ~95 MIPS raw throughput, are
  contention-invalid by the load <2.5 rule and must be re-queued,
  not reported as pace-loop failures). In-browser pace windows
  remain deferred under the same load gate.
- JS suite flake: identified and fixed test-side (2026-12-12). The
  failure was the session blink test asserting pace <5 % at
  toggle-detection time: the sketch's first HIGH is immediate, so
  both D13 levels are seen during the startup pace transient
  (measured −40 % at ~0.4 s wall, <0.5 % by ~0.7 s), and under load
  ≥2.5 the cumulative pace error is contention regardless (measured
  −22…−32 % at virtual >3 s, load 12–16). The test now waits for
  virtual >3 s and only asserts pace <5 % when load1 <2.5 (skipped
  + labelled otherwise); modem security tests
  (flood/oversize/order) pass in the same runs. Specified batch
  (`modem+ble+pace+session`): 20 pass / 3 skip (session tier w/o
  `npm/pkg`, BLE session tier w/o env pkg), 0 fail — twice at load
  ~6–12; session suite with a borrowed built pkg: 3/3 pass with
  pace assert skipped-labelled under load 13–16.
- WiFi UDP/Server/TLS/DNS cells DONE (2026-12-12, CELLS2): UDP
  Node-level live cell (`gateway: live UDP echo through modem
  grammar + NodeGateway dgram`) plus compiled-sketch e2e
  (`npm/test/udp-sketch.test.mjs`, `UDP-ECHO:udp-ping`);
  WiFiServer compiled-sketch e2e (`npm/test/server-sketch.test.mjs`,
  `server-ok`/`SERVER-DONE`); committed live TLS and live DNS
  tests in `npm/test/modem.test.mjs`. Suites at host load ~7:
  modem+ble+pace 23 pass / 1 skip (BLE session tier fixtures) /
  0 fail; wifi+udp+server sketch cells 3/3 pass.
- RAM baselines measured (process RSS: startup 59 MB, Minima idle
  74 MB, blink 129 MB, WiFi idle 179 MB, WiFi RPC cell 204 MB;
  constrained-heap 256 MB self-cap run completes at ~284 MB RSS).
  Attribution audit: JS heapUsed stays flat (~7-10 MB) across all
  cells while RSS grows — growth is V8 external + wasm linear-memory
  reservation + worker thread stacks committing lazily, not JS
  retention. Per-slice churn in the RA pump is GC-bounded (drain
  arrays are per-chunk and dropped; queues byte-capped). Session
  teardown terminates both workers (scripts exit cleanly).
  30 s plateau sampling DONE (`npm/scripts/ram-plateau.mjs`,
  2026-12-12; host load 8.5–11.1 during the runs, so the printed
  pace readings are contention-invalid and are not claimed — the
  plateau claim is RSS/heap only): Minima idle RSS t=5/10/20/30 s =
  159.4/153.6/154.7/154.7 MB (first→last −4.7 MB, sample range
  5.8 MB; heapUsed 8.2→6.6 MB); WiFi idle (RA+S3, scan sketch)
  RSS = 185.0/182.6/186.1/186.7 MB (first→last +1.7 MB, range
  4.1 MB; heapUsed 10.0→7.2 MB). RSS stabilises after t=5 s in
  both cells; remaining RAM item is per-slice allocation counts in
  the RA pump (attribution above is done, counts pending).
- CAN FD: N/A by silicon (evidence above) — no mailbox FD layout
  exists to implement on R7FA4M1AB3CFM. Implementing FD needs register-level proof firmware.

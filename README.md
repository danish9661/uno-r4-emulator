# UNO R4 Emulator — `@danish9661/uno-r4-emulator`

Emulator for the **Arduino UNO R4 Minima** and **Arduino UNO R4 WiFi**
(RA4M1 `R7FA4M1AB3CFM`, Cortex-M4F @ 48 MHz), with the WiFi board's
**ESP32-S3 coprocessor** running as a second, independent engine.
Full support matrix, architecture notes and proof inventory:
**[FEATURES.md](FEATURES.md)**. Integration state:
[OPENHW-INTEGRATION-STATUS.md](OPENHW-INTEGRATION-STATUS.md).

## Dual-engine architecture

Both engines run **in their own worker threads** (Web Workers in the
browser, `worker_threads` in Node) for maximum parallel performance:

- **RA4M1 engine** (`core/ra4m1-core`, Rust → WASM): CPU + all board
  peripherals (GPT/PWM, ADC/DAC, SCI/I2C/SPI, CAN 2.0B, USB-CDC/HID/MSC
  on Minima, RTC, DMA/DTC, touch, SSI, data-flash/EEPROM).
- **ESP32-S3 engine** (esp32sim WASM, vendored in [`esp32sim/`](esp32sim/)):
  the coprocessor side — WiFiS3 modem protocol, TCP/UDP/TLS/DNS,
  WiFiServer, and BLE HCI passthrough.
- **Host session** (`npm/js/index.js`): pace loop + routing only.
  Quantum sync (`uno-r4-rpc/1`): each worker receives a `runUntil`
  virtual-time target (RA: instructions @48 MHz; S3: cycles @240 MHz);
  replies are consumed at slice boundaries. Measured: 1× at 0 % error
  and **2× at ratio 1.998 (95.9 MIPS)** in a valid speed-gate window.

Two S3 modes: the default JS modem endpoint (`npm/js/modem.js`, real
network via host gateways) and **guest-executed** mode
(`s3GuestUart`), where the real Arduino S3 coprocessor firmware
terminates SCI1 itself — see [BLE-ARTIFACT.md](BLE-ARTIFACT.md).

## ESP32-S3 engine (our fork)

The S3 engine is our fork:

- **Fork repository: <https://github.com/danish9661/esp32sim>**
- Vendored build: [`esp32sim/esp32sim-bridge.wasm`](esp32sim/)
  (sha256 `857960dcd74b…`) — a superset of the upstream plain build
  (same core ABI plus `esp32sim_ble_forward*`/`ble_hci_*` exports).
  Details, hashes and rebuild instructions:
  [`esp32sim/README.md`](esp32sim/README.md).
- Default at runtime: sessions load the vendored file (no download);
  an explicit `s3Wasm` host value overrides it.

Upstream origin credited in `esp32sim/README.md` (mikroverk/esp32sim;
authors Joakim Eriksson, Alice, Mattia Fiumara). MIT licensed — see
`esp32sim/LICENSE-esp32sim`.

## Quick start

```js
import { createMinimaSession, createWifiSession } from '@danish9661/uno-r4-emulator';

const minima = createMinimaSession({
  firmware: blinkBin,                 // RA4M1 app image (.bin @ 0x4000)
  onSerial: (text) => console.log(text),
});
await minima.ready;
minima.setSpeed(2);

// WiFi: S3 engine loads from the bundled esp32sim/ build by default.
const wifi = createWifiSession({ firmware: wifiBin, onSerial: (t) => {} });
await wifi.ready;
console.log(wifi.getStats());         // pace, RPC latency, pump counters, s3Ble
```

Guest firmware: ArduinoCore-renesas **1.6.0**
(`arduino:renesas_uno:minima` / `:unor4wifi`); sketches target RA4M1.

## Boards

| Board | Main MCU | Coprocessor | Notes |
|---|---|---|---|
| UNO R4 Minima | RA4M1 @ 48 MHz | — | USB-CDC is the user Serial; app links at `0x4000`. |
| UNO R4 WiFi | RA4M1 @ 48 MHz | ESP32-S3 @ 240 MHz (esp32sim) | `NO_USB` build; user Serial is SCI9; WiFiS3 modem over SCI1. LED matrix is GPIO-rendered. |
| UNO R4 WiFi (EK target) | RA4M1, zero-boot | — | Same silicon; EK images load at `0x0000_0000` (`load_firmware_at`). |

## Support highlights

Full matrix with per-feature proofs: **[FEATURES.md](FEATURES.md)**.

- **Timers/PWM/analog:** GPT (compare/PWM output), AGT (`millis()`),
  `tone()`/`analogWrite()`, ADC14, DAC12/DAC8.
- **Buses/storage:** SCI UART (+FIFO mode), SCI simple-SPI, RSPI
  master/slave + virtual SD, RIIC master/slave + virtual EEPROM,
  CAN 2.0B (mailbox/FIFO/errors/bus-off; CAN FD is N/A by silicon),
  data-flash + EEPROM persistence, RTC + alarm, WDT/IWDT,
  DMA/DTC, touch (CTSU), OPAMP/comparator, SSI audio FIFO,
  SoftwareSerial, LED matrix (12×8 charlieplex decode), Qwiic.
- **USB (Minima):** USBFS with virtual-host enumeration — CDC
  serial (hello/echo proven), HID keyboard, MSC mock chip,
  suspend/resume.
- **Wireless (WiFi board, S3 side):** WiFi scan/connect, TCP client,
  DNS, UDP, TLS (`WiFiSSLClient`, incl. default-CA `+SETCAROOT`),
  WiFiServer (Node tier + browser relay tier), BLE advertising,
  connection with ATT read, and central scan (guest-executed tier).
- **Browser/OpenHW:** production-preview cells pass for Minima
  serial, WiFi scan→HTTP, TLS-over-HTTPS (FetchGateway) and
  WiFiServer-over-relay; see
  [OPENHW-INTEGRATION-STATUS.md](OPENHW-INTEGRATION-STATUS.md).

## Wireless modes

| Mode | S3 side | Network | BLE |
|---|---|---|---|
| Default (JS modem) | `modem.js` in the S3 worker + bare esp32sim | Host gateways: Node = real sockets/TLS/DNS; browser = HTTPS fetch + WS relay for listen sockets | `+HCI*` via `esp32sim_ble_hci_*` (bridge build) |
| Guest-executed (`s3GuestUart`) | Real Arduino S3 firmware (built from `uno-r4-wifi-usb-bridge` 0.6.1 + linker patch) running on esp32sim | Firmware's own stack on the simulated ESP WiFi | Guest HCI passthrough with page-as-controller responder; advertise/connect/scan proven, connections/ATT modelled for one virtual device |

Copies of the S3 firmware artifacts are produced by
`npm/scripts/fetch-s3-firmware.sh` (deterministic SHA-256, not
vendored); probe tooling: `npm/scripts/ble-probe.mjs`,
`npm/scripts/ble-fw-probe.mjs`. Full artifact spec and probe
evidence: [BLE-ARTIFACT.md](BLE-ARTIFACT.md).

## Verification

| Suite | Result |
|---|---|
| Rust small core (`core/ra4m1-core`) | 94/94 R4 proofs |
| Rust snapshot core (`core/ra4m1-periph-wasm`) | 131/131 (37 legacy + 94 R4) |
| JS (`npm/test`: modem/ble/pace/session/wifi/udp/server sketches) | 28/28 with built `npm/pkg` (0 skip) |
| Speed gate (valid window, load <2.5) | 1× 0 %, **2× ratio 1.998** (0.083 %) |
| Browser cells (production preview) | Minima ✓ · WiFi ✓ · TLS ✓ · WiFiServer relay ✓ |

Resource use: RSS plateau ~155 MB (Minima idle) / ~187 MB (WiFi idle)
flat to 30 s (`npm/scripts/ram-plateau.mjs`); JS heap 6–10 MB
GC-bound. Both workers are torn down on session close.

## Repository layout

```
core/ra4m1-core/        SMALL R4-only core (top-workspace member)
core/ra4m1-periph-wasm/ snapshot core (isolated workspace)
wasm-minima/            Minima WASM bindings (UnoR4Minima + WasmCpu)
npm/                    JS dual-engine package (workers, modem, gateways)
npm/vendor/             (see esp32sim/ below)
esp32sim/               vendored ESP32-S3 engine WASM (our fork build)
demo/                   browser demo (26 live tabs)
crates/wifi-link/       WifiModule trait + NoWifi (WiFi parked)
FEATURES.md             support matrix + architecture (read this)
BLE-ARTIFACT.md         S3 firmware/BLE artifact spec + probe evidence
OPENHW-INTEGRATION-STATUS.md  platform integration state + resume steps
AGENTS.md               engine map, bus rules, proof inventory
```

## Build & test

```bash
node npm/scripts/build.mjs        # cargo release WASM -> npm/pkg/, fw/
npm test --prefix npm             # modem + pace + session suites
npm run speed-gate --prefix npm   # 60 s pace windows at 1x/2x
cargo test --manifest-path core/ra4m1-core/Cargo.toml --lib -- --test-threads=1
```

Requires cargo (`wasm32-unknown-unknown` target), `wasm-bindgen` CLI
matching `Cargo.lock` (0.2.128), Node ≥ 20.

## Versions

- Package: `@danish9661/uno-r4-emulator@0.2.0` (not yet published)
- RA4M1 WASM: built from this tree (`npm/pkg/`)
- ESP32-S3 engine: fork bridge build, vendored in `esp32sim/`
- ArduinoCore-renesas: 1.6.0

## License

MIT. The vendored ESP32-S3 engine (`esp32sim/`) is MIT licensed by
its upstream authors (Joakim Eriksson, Alice, Mattia Fiumara) — full
text in [`esp32sim/LICENSE-esp32sim`](esp32sim/LICENSE-esp32sim) and
credits in [`esp32sim/README.md`](esp32sim/README.md).

# Vendored ESP32-S3 engine — `esp32sim-bridge.wasm`

This directory vendors the ESP32-S3 engine WASM used by
`@danish9661/uno-r4-emulator`'s dual-engine session. It is loaded
**from this repo at runtime — nothing is downloaded** when a session
starts. An explicit host-supplied `s3Wasm` session option always
overrides the bundled file.

## Source (our fork)

- **Fork repository: <https://github.com/danish9661/esp32sim>**
  (ESP32-S3 / ESP32-family simulator — Xtensa LX7 + RISC-V cores,
  peripherals, VHCI Bluetooth controller, host device bridge).
- This artifact was built from the fork's bridge line
  (commit `655110ae`, "esp32sim OpenHW integration: … WASM 857960dc")
  in a local fork checkout (`sperte/esp32sim`, branch `md`).
- Upstream origin: the mikroverk/esp32sim project. We take the
  **fork**, not upstream, because the fork carries the fixes this
  integration depends on (bridge exports, GPIO/SPI bridge framing,
  VHCI forwarding modes) that upstream has not yet picked up.

## Artifact

| File | Bytes | SHA-256 | MD5 |
|---|---|---|---|
| `esp32sim-bridge.wasm` | 6,584,718 | `857960dcd74b152c5072015b57366c33640b7d5c88a4cb7adec14a2b89a610b8` | `3b8c7c436a6dbdf2e95d1f57b008c003` |

Verify a copy with:

```bash
sha256sum esp32sim/esp32sim-bridge.wasm
node npm/scripts/ble-probe.mjs scan esp32sim/esp32sim-bridge.wasm
```

## Why the bridge build (not the plain build)

The upstream plain build (`esp32sim.wasm`, sha256
`82a557c94d8b…`) is a *superset-compatible subset* for the modem
tier, but it has **no** `esp32sim_ble_forward*` / `esp32sim_ble_hci_*`
exports, so BLE forwarding cannot install on it. Our fork's bridge
build is a strict superset (verified by export scan): same core ABI
(`esp32sim_new/load/load_at/boot/run/cycles/out_take/out_kind/out_ptr/
out_len/in_text/in_bin/alloc/free/cpu_hz/set_jit`, …) **plus** the
BLE forwarding exports (`ble_forward`, `ble_forward_mode`,
`ble_forwarding`, `ble_hci_take/ptr/len/rx_push/rx_fragments`,
`ble_virtual`, `ble_virtual_command`, `ble_virtual_take`,
`ble_nearby`, …) and the host-device bridge exports
(`esp32sim_new_bridge`, `esp32sim_bridge_gpio_*`, `…_i2c_*`,
`…_spi_*`, `…_pwm_*`, `…_adc_*`, `…_i2s_pcm`).

The module is unified (all ESP32-family chips in one WASM); the
chip/board is selected at runtime. UNO R4 sessions use board
`none` (bare ESP32-S3, Xtensa LX7 dual-core @ 240 MHz, 4 MB flash).

## How it is used here

- `npm/js/index.js`: when `opts.s3Wasm` is not supplied, the bundled
  file is loaded (`../../esp32sim/esp32sim-bridge.wasm` relative to the
  module (`npm/js/` → repo root) — `fs.readFileSync` in Node, `fetch` in browser) and sent
  to the S3 worker as the `init` message `wasm` bytes. Failure to
  load degrades to the previous behaviour (no S3 WASM).
- `npm/js/s3-worker.js`: instantiates it with
  `env.host_log/host_jit_compile/host_jit_release` imports, creates
  the machine (`esp32sim_new`), optionally loads coprocessor images
  (`s3Firmware` kinds 0 rom / 1 bootloader / 2 ptable / 3 app /
  4 elf / 5 flash), installs BLE forwarding
  (`esp32sim_ble_virtual` + `esp32sim_ble_forward`, pre-boot) when
  `s3BleElf`/`bleForward` are given, boots, then runs cycle slices
  driven by the host pace loop (`runUntil`).
- Modes: **JS modem** (default — `modem.js` terminates the WiFiS3
  protocol in the worker next to this instance) and **guest-UART**
  (`s3GuestUart` — the real Arduino S3 coprocessor firmware runs on
  this engine and terminates SCI1 itself; see `BLE-ARTIFACT.md`).
- The OpenHW frontend (`wt-unor4`) serves the identical build from
  `public/wasm/esp32sim-bridge.wasm` (same SHA-256) and fetches it
  for browser sessions; the engine package and the frontend must
  not drift — update both together.

## Rebuilding from the fork

From a checkout of <https://github.com/danish9661/esp32sim>
(bridge-line commit), per its `OPENHW_INTEGRATION.md`:

```bash
. ./tools/wasm-rustflags.sh \
  && cargo build --release --target wasm32-unknown-unknown -p esp32sim-wasm \
  && cp target/wasm32-unknown-unknown/release/esp32sim_wasm.wasm wasm/esp32sim-bridge.wasm \
  && wasm-opt -O3 -g -o wasm/esp32sim-bridge.wasm wasm/esp32sim-bridge.wasm
```

Then copy the result here, re-verify the export scan
(`npm/scripts/ble-probe.mjs scan`), update the SHA-256/byte counts
in this README and in `FEATURES.md` (Pinned pair / Versions), and
re-run `node --test npm/test/ble.test.mjs npm/test/wifi.test.mjs`.

## License & credits

**License: MIT** — see the full text below (identical to the fork
repository's `LICENSE` file).

**Credits**

- **This fork repository: <https://github.com/danish9661/esp32sim>**
  — the maintained fork this artifact is built from. It carries the
  OpenHW integration work this vendoring depends on: the host device
  bridge (`esp32sim_new_bridge`, GPIO/I2C/SPI/PWM/ADC/I2S host
  devices), BLE VHCI forwarding modes and `esp32sim_ble_hci_*`
  exports, and the bridge WASM build line (`esp32sim-bridge.wasm`,
  rebuilt per commit and mirrored into the OpenHW frontend).
- Upstream project: **mikroverk/esp32sim** — the original ESP32
  family simulator (all chips in one WASM module) this fork derives
  from.
- Upstream authors: **Joakim Eriksson (@joakimeriksson)**,
  **Alice (@aliceisjustplaying)** and **Mattia Fiumara (@mfiumara)**.

This vendored binary is a generated artifact of the fork above,
kept here so sessions never depend on a network fetch or on an
externally installed package.

### MIT License

```
MIT License

Copyright (c) 2026 Joakim Eriksson (@joakimeriksson), Alice (@aliceisjustplaying) and Mattia Fiumara (@mfiumara)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

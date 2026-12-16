# BLE artifact spec — what `esp32sim_ble_virtual` needs, and what the UNO R4 WiFi S3 coprocessor firmware would additionally have to be

Status: **wiring landed; real coprocessor firmware obtained,
built, and proven (§5, §7): guest-UART ArduinoBLE advertise,
peripheral connection + ATT, central scan, and guest-central
ATT all pass in-session (`npm/test/ble.test.mjs`).** `s3BleElf`/`bleForward` session options install
real HCI forwarding in the S3 worker when handed a suitable
application ELF (proven with the esp32sim `s3-ble-server`
fixture, `npm/test/ble.test.mjs`). The Arduino UNO R4 WiFi S3
coprocessor firmware (`uno-r4-wifi-usb-bridge` 0.6.1) exists
upstream (§5.1) but not in any pinned tree searched (§4); its
stock ELF is rejected by `esp32sim_ble_virtual`, a
`_bt_controller_bss_*` linker patch makes it install forwarding
and execute `+HCI*` passthrough in esp32sim (§5.4), while an
`ArduinoBLE` sketch in-session still fails at `BLE.begin()`
because RA↔guest UART1 bridging was not wired (§5.5; since
closed by the guest-UART tier). The §7 connection/scan tier is now
proven end to end (peripheral accept + ATT read, central scan),
guest-central ATT proven in §7.6. FEATURES.md BLE rows
updated accordingly.

Reproduce the evidence: `node npm/scripts/ble-probe.mjs scan|probe …`
(one probe case per process; fresh emu per case).

## 1. What `esp32sim_ble_virtual(emu, ptr, len)` expects

Source of truth (pinned peer, read-only reference):
`esp32sim/wasm/src/ble.rs::esp32sim_ble_virtual`,
`esp-soc/src/ble/vhci.rs::Ble::enable`/`install`,
`esp-soc/src/elf.rs::parse`, `esp32s3/src/ble.rs` (S3 `Abi`).

- **Kind of file:** an ELF32 little-endian application ELF (Xtensa
  guest). `elf::parse` requires ≥52 bytes, `\x7fELF`,
  `EI_CLASS=1`, `EI_DATA=1`, validates every header table before
  reading fields, requires segment `filesz ≤ memsz`, and bounds
  copied payload+names to 256 MiB. It returns the symbol map
  (`by_name`), symbol sizes, segments and sections; nothing
  Xtensa-specific is checked at parse time — the *symbols* (§2)
  are what make an ELF usable.
- **When:** strictly **before boot** (`booted ⇒ rc=1`, reason to
  `host_log`). Returns 0 on success, 1 on a bad ELF / unusable ELF
  / wrong chip, reason via `host_log`.
- **Same bytes, second use:** for packets to actually flow, the
  same ELF bytes should also be loaded into the emulated S3 with
  `esp32sim_load(emu, kind=4 /* elf */, …)` before boot (the
  session test does both). `esp32sim_ble_virtual` itself only
  *reads the ELF argument* to locate controller symbols; it does
  not load code. With only a kind-4 ELF and no ROM,
  `esp32sim_boot` boots the app directly (observed:
  `boot: no mask ROM loaded … boot ok`).
- **Forwarding order:** `esp32sim_ble_forward(emu, mode)` (mode
  0 off / 1 external-only / 2 Bluedroid-compat; `>2 ⇒ rc=1`;
  after boot ⇒ rc=1) and `esp32sim_ble_virtual` work in **either
  order**: a forward request made first is remembered in
  `emu.ble_forward` and applied by `ble_virtual` once the ELF is
  accepted (`ble.rs:82-87`). `esp32sim_ble_forwarding(emu)` is 1
  **only after** the ELF has been accepted **and** forwarding was
  requested. Verified live both orders (§3, cases 3–4).
  Forwarding with no ELF: `ble_forward(1)` returns 0 but
  `forwarding()` stays 0 (request remembered, nothing installed).
- **Packet limits** (forwarding path): guest→host H4 packets are
  taken via `esp32sim_ble_hci_take/len/ptr` (type byte included);
  host→guest via `esp32sim_ble_hci_rx_push` rejects empty,
  >1024-byte, or unknown-H4-type packets (rc=1). VHCI sends from
  the guest are limited to `BUFFER_SIZE-16 = 496` bytes in DRAM.

## 2. Required and optional symbols

`Ble::enable(symbols, init_size, abi)` (`vhci.rs:261-309`), where
`init_size` is the ELF symbol size of `esp_bt_controller_init`
(0 if the symbol is absent). Constants (`vhci.rs:5-9,22`):
`INIT=48`, `TASK=112`, `POLL=176`, `CREATED=192`,
`BUFFER_SIZE=512`, `XTENSA_CODE` = 150 bytes
⇒ trampoline footprint `INIT + code = 198` bytes.
S3 `Abi.ram = DRAM_LOW..DRAM_HIGH = 0x3FC88000..0x3FD00000`.

### Required — missing any one ⇒ rc=1 `BLE requires ELF symbol <name>`

| Symbol | Constraint |
|---|---|
| `esp_bt_controller_init` | Let `entry` be its address, `init = (entry+3) & !3`. Room check: `entry + init_size` must not overflow and `(entry+init_size) − init ≥ INIT + code = 198`, else rc=1 `BLE controller init has no room for the guest task trampoline`. At guest-init intercept, `install()` additionally requires a valid calling convention at `entry`, flash contiguity of `init+4 … init+4+198−5` if flash-mapped, then writes 8 literals at `init+4` (`xTaskCreatePinnedToCore`, `init+TASK`, `buffer+4`, `vTaskDelay`, `init+POLL`, `init+CREATED`, `buffer`, `4096` stack) and `XTENSA_CODE` at `init+INIT`. Hooks `Poll`/`Created` sit at `init+176`/`init+192`. |
| `_bt_controller_bss_start` | Must lie in `Abi.ram` (S3 DRAM above), be 4-aligned (`& 3 == 0`), and `_bt_controller_bss_end − start ≥ BUFFER_SIZE (512)` with `end ≤ ram.end`; else rc=1 `BLE controller BSS is too small or outside DRAM`. (Guest task name `vhci\0` is written at `buffer+4`.) |
| `_bt_controller_bss_end` | See above. |
| `xTaskCreatePinnedToCore` | Literal for the injected guest task. |
| `vTaskDelay` | Literal for the injected poll loop sleep. |
| `esp_bt_controller_enable` | Hooked (status/mode state machine). |
| `esp_vhci_host_register_callback` | Hooked; registers send/recv callbacks. |
| `esp_vhci_host_check_send_available` | Hooked. |
| `esp_vhci_host_send_packet` | Hooked; guest TX packets enter forwarding. |

### Optional — hooked only if present in the ELF

`esp_bt_controller_get_status`; `esp_bt_controller_rom_mem_release`,
`esp_bt_controller_mem_release`, `esp_bt_mem_release` (all
`Release`); `esp_bt_controller_disable`; `esp_bt_controller_deinit`;
`esp_ble_tx_power_get`, `esp_ble_tx_power_set`,
`esp_ble_tx_power_get_enhanced`, `esp_ble_tx_power_set_enhanced`.

## 3. What the UNO R4 WiFi S3 coprocessor firmware ELF must additionally be

Everything in §1–§2 **plus** being the real Arduino S3 guest
application: the firmware that runs on the board's ESP32-S3,
terminates the SCI1 modem link from the RA4M1, and speaks the
WiFiS3 `+CMD` grammar — including, for BLE, the HCI passthrough
commands the RA-side `WiFiS3` library issues (`+HCIBEGIN`,
`+HCIEND`, `+HCIWAIT`, `+HCIREAD`, `+HCIWRITE`, `+HCIAVAILABLE`;
`WiFiCommands.h` in ArduinoCore-renesas 1.6.0). In passthrough
the S3 firmware bridges raw HCI (H4) packets between SCI1 and
its BT controller VHCI (`esp_vhci_host_send_packet` ↔ recv
callback).

**Architectural point (explicit):** in this emulator that S3
protocol endpoint is currently *substituted by JS* —
`npm/js/modem.js` implements the whole `+CMD` grammar (WiFi,
TCP, UDP, TLS, servers, and `+HCI*` routed to
`esp32sim_ble_hci_*`), and the RA guest never talks to esp32sim
UART pins. A real coprocessor ELF would therefore **replace**
the modem.js endpoint (RA SCI1 bytes would have to be delivered
to the simulated S3 UART and modem.js retired for those
commands), or at minimum **augment** it across the
passthrough boundary exactly as the hardware firmware switches
link semantics. The two cannot both answer SCI1. Simply booting
an IDF BLE example in esp32sim does not implement `+HCI*` and
will never answer the RA guest.

## 4. Hunt evidence

### 4.1 Trees searched

| Path | Result |
|---|---|
| `~/.arduino15/packages/arduino/hardware/renesas_uno/1.6.0` | `find -iname '*.elf'` ⇒ only `bootloaders/PORTENTA_H33/dfu.elf` (a PORTENTA DFU bootloader, not S3, no BT symbols). No `*s3*`/`*esp*`/`*wifi*`/`*ble*` `.elf`/`.bin` coprocessor image anywhere in the core. |
| `…/1.6.0/libraries/WiFiS3` | RA-side sources only (`src/*.cpp|h`, examples). `grep HCI` ⇒ only the `_HCI_*` command defines in `WiFiCommands.h` and generic passthrough in `Modem.cpp`. No firmware blob, no S3 source. S3 coprocessor firmware for UNO R4 WiFi is a factory-flashed Arduino binary, not shipped in or built by core 1.6.0 (sketches target RA4M1 only). |
| `~/.arduino15` (broader) | Name matches for `*s3*elf*` are the esp32 Xtensa toolchain binaries (`xtensa-esp32s3-elf-*`), not firmware. |
| `esp32sim` (`sperte/`, `wt-esp32-eng/`, `wt-mcp-eng/`) `wasm/openhw-probe/fw/` | Standalone ESP-IDF fixture apps only: `s3-ble-server/app.elf`, `s3-ble-scan/app.elf` (~11 MB each), `s3/rom.elf` (949,552 B), plus C3/C6/classic equivalents and `web/wasm/fw/public/s3-ble-candle.symbols.elf` (symbols fixture). None implements the Arduino SCI1 modem protocol. |

### 4.2 Export scan (`WebAssembly.Module.exports`, both bridges)

Imports (all three wasms): `env.host_log`, `env.host_jit_compile`,
`env.host_jit_release` — exactly the `s3-worker.js` host imports.

| wasm | bytes | sha256 | BLE exports |
|---|---|---|---|
| `wt-esp32-eng/wasm/esp32sim-bridge.wasm` | 5,954,276 | `2165ce9496cb8f…e0ad2` | 18: `ble_command`, `ble_forward`, `ble_forward_mode`, `ble_forwarding`, `ble_full`, `ble_hci_len`, `ble_hci_ptr`, `ble_hci_rx_fragments`, `ble_hci_rx_push`, `ble_hci_take`, `ble_nearby`, `ble_ptr`, `ble_scan`, `ble_take`, `ble_virtual`, `ble_virtual_command`, `ble_virtual_take` (all `esp32sim_`-prefixed) |
| `wt-mcp-eng/wasm/esp32sim-bridge.wasm` | 5,154,463 | `fa58f4368dfacd…e3c10` | identical 18 |
| `sperte/esp32sim/wasm/esp32sim.wasm` (plain, for contrast) | 4,868,280 | `82a557c94d8bd7…49e9` | only 9: `ble_command`, `ble_full`, `ble_nearby`, `ble_ptr`, `ble_scan`, `ble_take`, `ble_virtual`, `ble_virtual_command`, `ble_virtual_take` — **no** `ble_forward*`/`ble_forwarding`, **no** `ble_hci_*`. On the plain build the modem HCI ops throw and answer `ERROR` (pre-existing documented behaviour). |

### 4.3 Probe rc table (pre-boot, `esp32sim_new('none')`, `flashMb=4`)

ELF identities: ROM `s3/rom.elf` = `web/wasm/fw/esp32s3_rev0_rom.elf`
= wt-esp32-eng `s3/rom.elf`, 949,552 B,
sha256 `c0ce0f338d1de1…34cfd`; app `s3-ble-server/app.elf`
(sperte = wt-esp32-eng = wt-mcp-eng bytes), 11,022,188 B,
sha256 `a9b31a7919c6cc…820de`.

| # | bridge | ELF | order | virtual rc | forward(1) rc | forwarding after |
|---|---|---|---|---|---|---|
| 1 | wt-esp32-eng | none | forward only | — | 0 | **0** (request remembered, nothing installed) |
| 2 | wt-esp32-eng | S3 ROM ELF | virtual → forward | 1 (`BLE requires ELF symbol esp_bt_controller_init`) | 0 | 0 |
| 3 | wt-esp32-eng | s3-ble-server app.elf | virtual → forward | 0 | 0 | **1** |
| 4 | wt-esp32-eng | s3-ble-server app.elf | forward-first → virtual | 0 | 0 | **1** |
| 5 | wt-mcp-eng | S3 ROM ELF | virtual → forward | 1 (same log) | 0 | 0 |
| 6 | wt-mcp-eng | s3-ble-server app.elf | virtual → forward | 0 | 0 | **1** |
| 7 | wt-esp32-eng | `s3-ble-candle.symbols.elf` (235,100 B, symbols-only) | virtual → forward | 0 | 0 | **1** |
| 8 | wt-esp32-eng | `s3-ble-tx-power-conn.symbols.elf` (231,380 B, symbols-only) | virtual → forward | 0 | 0 | **1** |
| 9 | wt-esp32-eng | `c6-ble-tx-power.elf` (C6 app ELF on S3 emu) | virtual → forward | 1 (`BLE controller BSS is too small or outside DRAM`) | 0 | 0 |

Rows 7–8 (2026-12-12, sperte `web/wasm/fw/public/`): a **symbols-only**
ESP32-S3 ELF (~235 KB) installs forwarding with no guest firmware
loaded — `esp32sim_ble_virtual` needs symbol addresses/sizes, not
loadable segments. Session-level: `npm/test/ble.test.mjs`
"s3-worker: symbols-only ELF installs forwarding without guest
firmware" PASS (ready `{bleVirtualRc:0, bleForwardRc:0,
bleForwarding:1, booted:true}`). This still does not unblock
ArduinoBLE in a UNO R4 session: forwarding hooks patch guest code
at the ELF's symbol addresses, and the bare-ROM S3 guest contains
no VHCI host stack to call them — packets pushed via
`esp32sim_ble_hci_rx_push` have no consumer. A real artifact per
§3 remains required.

Marker scan (2026-12-12): every S3 artifact under sperte
`wasm/openhw-probe/fw/s3*` and `web/wasm/fw/public/s3-*` was byte-
scanned for `SETCAROOT`, `SOFTRESETWIFI`, `WIFISCAN`, `+HCI`,
`ModemClass`, `UNO_R4`, `uno-r4`, `WiFiS3` — **0 hits**. The
esp32sim demo/probe firmwares are generic ESP-IDF apps
(hello/wifi-station/ble-candle/ble-tx-power/…); none speaks the
UNO R4 SCI1 modem protocol. (The `*-hosted-*` firmwares are
ESP-Hosted for C6-on-P4, a different coprocessor protocol.)

Session-level confirmation (`npm/test/ble.test.mjs`, real
`s3-worker.js`): `ready {bleVirtualRc:0, bleForwardRc:0,
bleForwarding:1, booted:true}`; full-session run surfaces
`session.s3Ble === {0,0,1}` in `getStats().s3Ble` too.

### 4.4 Conclusion

- **The UNO R4 artifact does not exist in the pinned trees and
  cannot be built from them.** ArduinoCore-renesas 1.6.0 ships
  only the RA-side host library; the S3 coprocessor firmware
  binary/source is not in the core, not built by
  `arduino-cli compile` (sketches target RA4M1), and not in
  esp32sim (whose BLE ELFs are standalone ESP-IDF test apps).
  Building a real artifact means obtaining Arduino's S3
  firmware or writing a new ESP-IDF passthrough app (SCI1
  `+HCI*` framing ↔ VHCI, satisfying §2) — a separate firmware
  project, not a rebuild of pinned sources.
- **What the fixture app ELF proves:** bridge-wasm VHCI symbol
  discovery + trampoline-room/BSS acceptance, forwarding
  install (`forwarding()===1`) in either call order on both
  bridge builds, and the new `s3BleElf`/`bleForward` session
  wiring (worker ready fields, `session.s3Ble`, stats).
- **What it does not prove:** any RA-guest BLE traffic —
  `ArduinoBLE` scan/connect/GATT over `+HCI*`, passthrough
  mode switching, or HCI packet round-trips through a real
  coprocessor protocol endpoint. BLE remains ⏳ until a real
  coprocessor ELF (per §3) runs end-to-end against a compiled
  ArduinoBLE sketch.

## 5. Arduino `uno-r4-wifi-usb-bridge` hunt (2026-12-12, wt-ble2)

Source obtained: `github.com/arduino/uno-r4-wifi-usb-bridge` at
`0.6.1` == HEAD `ee9783e380b6f8e33df580d28a9cac09820a9dd9`
("Publish 0.6.1"), shallow-cloned to
`/tmp/opencode/uno-r4-wifi-usb-bridge` (never committed; see
`npm/scripts/fetch-s3-firmware.sh`). Host at probe time: load
8–14 (contention; timing claims below are guest-cycle counts,
not wall speeds), RAM avail 6.8–8.3 GB, `/tmp` avail 5.4–6.2 GB,
home disk 1.9 GB free (all build work kept in `/tmp`).

### 5.1 Source findings: it IS the §3 firmware

- **Modem protocol: yes, complete.** `UNOR4USBBridge/at_handler.cpp:142-152`
  registers command tables: esp-generic (`cmds_esp_generic.h`:
  `+SOFTRESETWIFI:297`, `+FWVERSION`, …), wifi-station
  (`cmds_wifi_station.h`: `+WIFISCAN:11`, `+BEGINSTA:257`,
  `+GETSTATUS`, …), softAP, SSL (`cmds_wifi_SSL.h`:
  `+SETCAROOT:53`, …), netif (TCP client/server), UDP, OTA,
  preferences, secure-element. Grammar defines in
  `UNOR4USBBridge/commands.h:21-123`. This is the same
  `+CMD` endpoint `npm/js/modem.js` models.
- **HCI passthrough: yes.** `UNOR4USBBridge/cmds_ble_bridge.h`
  (`add_cmds_ble_bridge`, registered `at_handler.cpp:149`):
  `+HCIBEGIN`→`HCIVirtualTransport.begin()` (:13-25),
  `+HCIEND`→`.end()` (:28-38), `+HCIWAIT=<ms>`→`.wait()` (:41-60),
  `+HCIAVAILABLE?`→`.available()` (:63-75), `+HCIREAD` (:78-100),
  `+HCIWRITE=<size>` + transparent raw payload (:103-155).
  Framing is byte-identical to `modem.js`: prompt is
  `"<command>: "` (`server.cpp:221-225`), HCIREAD writes
  `"<n>|" + vec8` then the server appends `OK\r\n`
  (`server.cpp:215-219`, do_parse OK path) ⇒
  `+HCIREAD: <len>|<bytes>OK\r\n` == `modem.js:sized()` (:41-49);
  HCIWRITE consumes exactly `<size>` raw bytes via
  `srv.inhibit_read()` before answering (== `payloadKind:'hci'`).
- **VHCI registration (ArduinoBLE submodule pin `56dbfb3`,**
  `libraries/ArduinoBLE/src/utility/HCIVirtualTransport.cpp`):
  only on `+HCIBEGIN` — `begin()` (:66-91) does
  `btStarted()`, creates 258-byte stream buffers,
  `esp_bt_controller_mem_release(ESP_BT_MODE_CLASSIC_BT)` (:86),
  `esp_bt_controller_init()` (:87), `esp_bt_controller_enable(BLE)`
  (:88), then spawns `bleTask` (:89) which calls
  `esp_vhci_host_register_callback(&vhci_host_cb)` (:46);
  guest→host packets arrive in `notify_host_recv` (:33-37) →
  rec_buffer (read out by `+HCIREAD`); host→guest drains
  send_buffer → `esp_vhci_host_check_send_available()` +
  `esp_vhci_host_send_packet()` (:52-53). So nothing registers
  VHCI at boot; forwarding can only be exercised after the RA
  guest issues `+HCIBEGIN` (ArduinoBLE `begin()` on the RA side).
- **UART:** AT server is `SERIAL_AT == Serial1` at 115200,
  `begin(115200, SERIAL_8N1, 6, 5)` (rx=GPIO6, tx=GPIO5,
  `UNOR4USBBridge.ino:27,160`) — the SCI1/P501/P502 link to the
  RA4M1 (115200 in `modem.js:5-6`). (With `DEBUG_AT` it would be
  USBSerial instead, :25.) User Serial is TinyUSB CDC; a second
  internal UART bridges GPIO44/43↔USB (`loop()`, :157,199-214).

### 5.2 Release artifacts (0.6.1 zip, sha256, in /tmp)

`unor4wifi-0.6.1-release.zip` 13,181,762 B,
sha256 `874b10713b53657e52db0e4a7d4597f63f86476cbb34ca15ba4a7f6a580bc7c2`
(GitHub release asset; contains the full `compile.sh`+`export.sh`
build dir). Extracted members (prefix
`UNOR4USBBridge/build/esp32-patched.esp32.arduino_unor4wifi_usb_bridge/`):

| file | bytes | sha256 |
|---|---|---|
| `UNOR4USBBridge.ino.elf` | 24,817,204 | `6558a5be76f114db…fc57c` |
| `UNOR4USBBridge.ino.bin` (app) | 1,180,800 | `cba79ef53f26b384…780f` |
| `UNOR4USBBridge.ino.bootloader.bin` | 15,040 | `8f401de6c83a704c…7354` |
| `UNOR4USBBridge.ino.partitions.bin` | 3,072 | `b41d2befdcbf59d1…80219` |
| `S3-ALL.bin` (full 4 MB flash) | 4,194,304 | `dd8fc1f1ef434f8e…c5` |
| `S3-BOOT-APP.bin` | 1,966,080 | `dd38cf282990cef5…fc6148` |
| `S3-APP.bin` | 1,908,736 | `04d3fb2b2eb7e791…980219` |

Partition table (parsed): otadata@0x9000, cert@0xb000,
**app0@0x50000 size 0x190000**, app1@0x1e0000, spiffs@0x370000,
nvs@0x3f0000 (matches `combine.py` offsets). Note esp32sim
kind-3 app loads at fixed **0x10000** (`esp-soc/src/load.rs:71`)
— wrong for this scheme; use kind-5 whole-flash or
`esp32sim_load_at(app, 0x50000)`.

ELF symbol check (`nm`, Tensilica Xtensa, entry 0x40377150):
`esp_bt_controller_init`@0x42053540 size 0x25e (606 ≥ 198
trampoline room ✓), `esp_vhci_host_register_callback`,
`…_check_send_available`, `…_send_packet`,
`esp_bt_controller_enable/disable/deinit/get_status`,
`esp_bt_controller_mem_release`, `xTaskCreatePinnedToCore`,
`vTaskDelay` all present. **Missing:**
`_bt_controller_bss_start`/`_bt_controller_bss_end` — this
IDF-4.4-era link (patched arduino-esp32 2.0.9) instead defines
`_bt_bss_start`==`_bt_bss_end`==0x3fca74b0 (empty markers from
`libbt.a(bt.c.obj)`, per `.map`; no `.bss.bt` section, BT BSS
lives in `.dram0.bss`). Per §2 that makes
`esp32sim_ble_virtual` reject this ELF (probe §5.3).

### 5.3 Probe: stock 0.6.1 firmware in esp32sim bridge wasm

Probe script (one emu per process, bridge =
`wt-esp32-eng/wasm/esp32sim-bridge.wasm` 5,954,276 B,
`2165ce94…e0ad2`): `esp32sim_new('none',4MB)` → loads →
`esp32sim_ble_virtual(elf)` → `esp32sim_ble_forward(1)` →
`esp32sim_boot` → run cycles, drain `esp32sim_out_take`
(kind 1) + `esp32sim_ble_hci_take`. Host load 8.3–8.5.

| mode | loads (rc) | virtual rc | fwd rc / forwarding | boot rc | run | guest console |
|---|---|---|---|---|---|---|
| `elf4` (kind4 elf only, 24M cyc) | kind4=0 | **1** `BLE requires ELF symbol _bt_controller_bss_start` | 0 / 0 | 0 | 24M | none (no ROM: `boot: no mask ROM loaded…`) — stats only |
| `bins0123` (rom0+boot1+ptab2+app3, 240M) | all 0 | **1** (same) | 0 / 0 | 0 | 240M | ROM→bootloader `entry 0x403c98d4` then **reset loop** ~1/ms (`RTC_SW_SYS_RESET`) — kind3 placed app at 0x10000, partition app0@0x50000 empty |
| `binsAt` (rom0+boot1+ptab2+`load_at` app@0x50000, 240M) | all 0 | **1** (same) | 0 / 0 | 0 | 240M | ROM boot banner ×1, `E (101) esp_core_dump_flash: No core dump partition found!` ×2, then idle (57 out msgs incl stats); **no reset loop** |
| `flash50` (rom0+kind5 `S3-ALL.bin`, 240M) | kind0=0 kind5=0 | **1** (same) | 0 / 0 | 0 | 240M | identical to `binsAt` |

Reading: the stock firmware **boots and runs idle** in
esp32sim via kind-5 (or `load_at` @0x50000) — the app reaches
its idle loops (AT task on Serial1 GPIO6/5 + USB-CDC bridge
loop are silent at `DBG_ERROR`; no banner by design). Zero HCI
packets on `ble_hci_take` (expected: VHCI only registers after
`+HCIBEGIN`, and the AT UART is not yet being fed). The BLE
blocker is exactly one symbol pair: `_bt_controller_bss_*`
absent (empty `_bt_bss_*` instead) in the 2.0.9-based link.
A sim-compatible build needs that pair to bracket a ≥512 B
DRAM region (real BT-controller BSS in newer IDF, or a
dedicated scratch section) — see §5.4/build notes when proven.

### 5.4 Build from source + one-symbol linker patch (proven)

Recipe (all in `/tmp/opencode/uno-r4-wifi-usb-bridge`, load
1.7–5.9 during builds, RAM avail ≥4.1 GB, `/tmp` avail ≥1.7 GB):

```bash
git clone --depth 1 https://github.com/arduino/uno-r4-wifi-usb-bridge.git
cd uno-r4-wifi-usb-bridge
git submodule update --init --depth 1 --no-single-branch
cd hardware/esp32-patched/esp32/tools && ./get.py && cd ../../../..
./compile.sh        # stock build: SUCCEEDS (~2 min)
```

Pitfall (hit + fixed): `get.py` unpacks into the **current
directory** (`unpack(local_path, '.')`), so it must be run from
`tools/` as its README says. Running
`python3 tools/get.py` from the platform root drops every tool
at the platform root and the build dies in prebuild hook 4:
`tools/esptool/esptool.py: No such file or directory`
(exit status 2, log preserved in /tmp). Moving the extracted
dirs (`esptool/`, `xtensa-esp32s3-elf/`, …) into `tools/` fixes
it; no source change needed.

Stock-build artifacts (fresh vs release): bootloader
`8f401de6…7354` and partitions `b41d2bef…80219` are
**byte-identical to the 0.6.1 release**, app differs only by
build nondeterminism (`UNOR4USBBridge.ino.elf` 24,694,288 B
sha256 `cdbfc3ad69fc27a7…bd31`, `.bin` 1,180,544 B
`a2ea5acf79cad3cb…437a`). Symbols identical to release
(incl. missing `_bt_controller_bss_*`) — structural, not a
build-environment difference.

**Sim-compat linker patch** (in the /tmp clone only, never
committed upstream; 6 files `tools/sdk/esp32s3/*/sections.ld`):
inside `.dram0.bss`, after the empty `_bt_bss_end` marker:

```ld
    . = ALIGN(4);
    _bt_controller_bss_start = ABSOLUTE(.);
    . += 1024;
    _bt_controller_bss_end = ABSOLUTE(.);
```

That reserves a dedicated 1024 B DRAM scratch region (guest
code never references it; esp32sim's VHCI trampoline uses it
as its packet buffer, §2) and brackets it with the symbol pair
esp32sim requires. Rebuild (`rm -rf UNOR4USBBridge/build
~/.cache/arduino/sketches/* && ./compile.sh`): elf 24,694,368 B
sha256 `ad24b6037466ba7e…d4c0`, bin 1,180,544 B
`0acc575b225ee25e…d8d2`, symbols
`_bt_controller_bss_start`=0x3fca74b0
`_bt_controller_bss_end`=0x3fca78b0. Full-flash image assembled
by `combine.py` offsets (bootloader@0, partitions@0x8000,
boot_app0@0x9000, certs@0xb000 from the release bundle,
app@0x50000, spiffs@0x370000): `S3-ALL.bin` 4,194,304 B sha256
`46b29034834e32b4…161e` (in /tmp, not committed).

Patched-firmware probe rows (bridge wasm as §5.3;
`npm/scripts/ble-fw-probe.mjs`, committed):

| case | virtual rc | forwarding | guest AT over UART1 injection |
|---|---|---|---|
| pre-boot only (`ble-probe.mjs`) | **0** | **1** | — |
| `binsAt` + `AT+GMR,AT+HCIBEGIN,AT+HCIAVAILABLE?,PUSH:01030c00,AT+HCIAVAILABLE?,AT+HCIREAD,AT+HCIAVAILABLE?` | **0** | **1** (stays 1 after boot/run) | `+HCIBEGIN: OK` (stock: no reply ≥0.8 s guest time — stuck in BT init); `+HCIAVAILABLE: 0`; after `rx_push(rc=0)`: `+HCIAVAILABLE: 4`, `+HCIREAD: 4\|<01 03 0c 00>OK`, back to 0 |
| `binsAt` + `AT+HCIBEGIN` + `BYTES:AT+HCIWRITE=4\r\n<01 03 0c 00>` | **0** | **1** | guest answers `OK`; `esp32sim_ble_hci_take` yields packet `01 03 0c 00` (guest→host via `esp_vhci_host_send_packet` hook) |
| `flash50` (kind0+kind5 patched `S3-ALL.bin`) same AT seq | **0** | **1** | identical replies |

So with the one-symbol-pair patch the **stock guest firmware
executes the full HCI passthrough in esp32sim, both
directions**: host→guest `rx_push` → guest VHCI recv callback
→ `rec_buffer` → `+HCIREAD` sized reply; guest→host
`+HCIWRITE` raw payload → `bleTask` →
`esp_vhci_host_send_packet` hook → host HCI queue. UART1
injection uses esp32sim's web JSON protocol
(`{"t":"serial","src":"uart1","line":…}` /
`{"t":"bytes","src":"uart1","hex":…}` →
`bus.uart_input(1, …)`, `esp-soc/src/machine/web.rs`);
responses arrive as `{"t":"serial","src":"uart1",…}` outbox
messages. (No `esp32sim_in_uart` export exists; this JSON path
is the injection API.)

### 5.5 Session wiring + ArduinoBLE sketch outcome (honest negative)

Session test (`npm/test/ble.test.mjs`, new):
`s3Firmware=[{kind:0,rom},{kind:5,patched S3-ALL}] +
s3BleElf=patched elf + bridge wasm` in a wifi
`UnoR4BoardSession` ⇒ ready `s3Ble={bleVirtualRc:0,
bleForwardRc:0, bleForwarding:1}` (PASS, with borrowed RA pkg
via `UNO_R4_MINIMA_WASM`; skip-clean without
`BLE_FW_ELF/BLE_FW_FLASH`). Hook addresses in the patched ELF
are identical to the release flash code (same
`esp_bt_controller_init`@0x42053540 etc.), so the pairing is
sound. This proves install/boot in-session only.

ArduinoBLE sketch end-to-end: **fails**. Minimal advertise
sketch compiled for `arduino:renesas_uno:unor4wifi`
(ArduinoBLE 2.1.1, bin 82,996 B, in /tmp) run once in the
above session; serial verbatim:

```
BLE-START
BLE-BEGIN-FAIL
```

**Why (integration point, exact):** in `npm/js/s3-worker.js`
the SCI1 endpoint is unconditionally `WifiS3ModemServer`
(modem.js): `modemRx` → `modem.feed()` (:255), replies via
`onTx`→`modemTx`. The loaded guest firmware's UART1
(GPIO6/5, its AT server) receives nothing — there is no
SCI1↔UART1 bridging, and `drainConsole` (:70-89) only
forwards outbox text lines to the host console, never parsing
`src:"uart1"` serial frames back toward the RA guest.
Consequences in the sketch run: RA `+HCIWRITE` → modem.js →
`esp32sim_ble_hci_rx_push` lands in the guest's VHCI
`rec_buffer` (guest AT layer would only drain it on a
`+HCIREAD` it never receives), while RA `+HCIREAD` polls the
guest→host HCI queue which stays empty (guest sends only in
answer to UART1 `+HCIWRITE`, also never fed) ⇒ no HCI Reset
completion ⇒ `BLE.begin()` fails. The two endpoints cannot
both answer SCI1 (§3), so no partial rewire is safe.

**What guest-executed wiring would need** (documented, NOT
done): a session/worker opt that, when the S3 guest firmware
is the endpoint, (1) does not construct `WifiS3ModemServer`
for the bridged link (the guest firmware implements the
whole `+CMD` grammar itself, §5.1 — replacing, not augmenting,
modem.js); (2) forwards `modemRx` bytes to the guest via
`esp32sim_in_text` JSON `{"t":"bytes","src":"uart1","hex":…}`
(chunked; esp32sim hex path caps 64 KiB/message,
`esp-soc/src/machine/web.rs`); (3) in `drainConsole`, parses
outbox `{"t":"serial","src":"uart1","data":…}` frames and
emits their bytes as `modemTx` toward RA SCI1 (keeping
usb/uart0 console frames out of that path, and deduping the
usb+uart0 mirrors); (4) pace/reply-timestamp handling for
guest-generated replies (currently `reqVtimeUs` comes from
modem requests). WiFi data-plane commands would then execute
in guest code against esp32sim's own WiFi/NAT model instead
of the host gateway — a separate validation. Until that
opt-in path exists, in-session BLE stays modem.js-only and
`ArduinoBLE` sketches fail at `begin()` as above. (That opt-in
path has since landed — §7.)

## 7. Connection + scan tier (2026-12-13, BLE-CONNECTIONS)

Question: can the guest-UART tier (§5.4 firmware + bridge) prove a
BLE *connection* or a central *scan* against a real ArduinoBLE
sketch, or is there a precise blocker? Answer: **both proven**,
with the page HCI responder (`npm/js/s3-worker.js`, forwarding
mode 1) synthesizing the radio events itself. The esp32sim
built-in peer session turned out to be unusable behind forwarding
(probe below), so no `esp32sim_ble_virtual_command`/`ble_nearby`
traffic reaches the guest; the responder owns the controller role
end to end, in the event byte shapes esp32sim's built-in
controller emits (`esp-soc/src/ble.rs` `Controller::connect` /
`LinkAction::Report`). No success is synthesized without guest
serial evidence: both cells below assert sketch-printed lines.

Host at probe time: RAM avail 6.5–8.7 GB (gate ≥3 GB), load 1.4 at
start (spiked ~11 only during the firmware rebuild). The patched
firmware artifacts in `/tmp/opencode/ble-fw-artifacts/patched/`
had been wiped with `/tmp` (host reboot); rebuilt per §5.4
(fetch 0.6.1 zip, `sections.ld` `_bt_controller_bss_*` patch,
`compile.sh`, app spliced into the release `S3-ALL.bin` at
0x50000): patched ELF sha256 `ad24b603…d4c0` and flash
`46b29034…161e` — **byte-identical hashes to §5.4**, and the
committed `npm/scripts/ble-fw-probe.mjs flash50` probe reproduces
the §5.4 row verbatim (`+HCIBEGIN: OK`, rx_push → `+HCIREAD:
4|<01 03 0c 00>OK`).

### 7.1 Probe: esp32sim peer session is orphaned in forwarding modes

Direct wasm-level probe (bridge wasm `wt-esp32-eng`, symbols ELF
installs forwarding, bare ROM guest, 24M cycles per phase):
`esp32sim_ble_nearby('name=R4Virtual,…')`,
`esp32sim_ble_virtual_command('connect')`, `…('discover')`, then
drain `ble_hci_take` / `ble_virtual_take`:

| forward mode | nearby rc | virtual_command rc | HCI packets to guest | `[ble]` lines |
|---|---|---|---|---|
| 1 (external) | 0 | 0 (`connect`, `discover`) | **none, any phase** | **none** |
| 2 (compat) | 0 | 0 | **none, any phase** | **none** |

Source reason (read-only predates the probe): `Session::
forward_hci_mode` (`esp-soc/src/ble/peer.rs:900`) replaces the
session controller with `ForwardingController`; the `Peer` keeps
the original `Link`, whose `to_peer` queue only the built-in
`Controller` fills and whose `to_controller` actions only a
built-in `Controller::advance_to` consumes — the forwarding
controller's `advance_to` is a no-op and it never emits link
events (`esp-soc/src/ble.rs:85-109`). `connect` therefore queues
forever waiting for `peer.advertising`, which forwarding never
sets. A pushed synthetic LE Connection Complete event was
accepted by `esp32sim_ble_hci_rx_push` (rc=0, fragment count
0→1) in the same probe — the page→guest direction works; only
the built-in-peer direction is dead. Mixing (`connect` via the
peer + page-synthesized events) is therefore not a viable design
here and was not used.

### 7.2 Responder implementation (mode 1, `s3-worker.js`)

`serviceGuestHci` now also:

- **Scan:** `LE Set Scan Parameters` (0x200B) records
  active/passive; `LE Set Scan Enable` (0x200C) on ⇒ Command
  Complete + legacy LE Advertising Report (event type 2,
  `ADV_SCAN_IND`) for the one declared virtual device — static
  random `c1:22:11:ee:ff:33`, type 1, adv = flags + complete
  name `R4Virtual` + 16-bit service list `180F`, RSSI −50; active
  scan adds an empty `SCAN_RSP` report (type 4), mirroring
  esp32sim's `Report` handling.
- **Peripheral accept:** `LE Set Advertising Enable` (0x200A)
  on ⇒ Command Complete + LE Connection Complete (status 0,
  handle 1, role 1 = peripheral, peer type 0 / peer
  `02:53:49:00:00:02` — the wire address esp32sim's built-in
  peer uses), then an ATT Exchange MTU Request ACL. The page
  acts as the central that heard the advertisement.
- **ATT client script** (page → guest GATT server, CID 4,
  L2CAP reassembly on guest ACL): Exchange MTU (128) → Read By
  Group Type primary-service discovery, find `180F` → Read By
  Type characteristic discovery in range, find `2A19` → Read.
  Each step logs a `ble-link …` line via the worker log channel
  (`session.onLog` as `s3: ble-link …`). Guest MTU requests are
  answered; indications are confirmed. Cordio quirk (probed):
  its Read-By-Group-Type response items are 6 bytes
  `[startH][endH][uuid16]`, not the spec's 4-byte
  `[endH][uuid]` — the parser accepts both. Its characteristic
  items are the spec `[declH][props][valueH][uuid]`.
- **Guest-central connect:** `LE Create Connection` (0x200D) to
  the declared virtual address ⇒ Command Status + LE Connection
  Complete (role 0); other addresses ⇒ Command Status `0x12`.
  The guest-central ATT server side was added 2026-12-13
  (§7.6): CID-4 ACL is routed by `linkRole` — `'central'`
  answers from the virtual-device ATT server, `'peripheral'`
  drives the scripted ATT client above — so the two roles
  never answer each other.
- `Disconnect` (0x0406) ⇒ Command Status + Disconnection
  Complete; `Host Number Of Completed Packets` (0x0C35) ⇒ no
  event (real controllers send none); HCI Reset clears link
  state. Host Number Of Completed Packets previously got a
  bare Command Complete from the first-cut responder; the
  advertise path was probed unaffected by the change.

Pre-change probe of the guest command sequences (current
responder, `R4_GUESTUART_DEBUG=1`, scratch sketches §7.4):
central uses legacy scan only — `0x200B` type=1 (active),
`0x200C` `[01 01]`; peripheral ends bring-up with `0x200A`
`[01]` after adv-data/scan-response seconds. No extended
scan/advertising opcodes appear on either path.

### 7.3 Evidence (verbatim)

Peripheral sketch (`r4bleconn`, Battery service, level = 84),
probe then committed cell (`R4BLECONN_BIN`):

```
s3: ble-link connected handle=0x0001 role=peripheral peer=02:53:49:00:00:02
s3: ble-link att mtu response server=128
s3: ble-link att service 180F range 10..13, discovering characteristics
s3: ble-link att characteristic 2A19 value handle=12, reading
s3: ble-link att read handle=12 value=54
BLE-CONN-START
BLE-ADVERTISING
BLE-CONNECTED addr=02:53:49:00:00:02
```

Raw guest ACL (debug log): MTU rsp `03 80 00`; service rsp
items `1800`@1..5, `1801`@6..9, `180f`@10..13; char item
`0b 00 12 0c 00 19 2a` (decl 11, props 0x12 read|notify, value
handle 12, UUID 2A19); read rsp `0b 54` — 84, the sketched
value. The sketch-side line is Cordio accepting the synthesized
connection event; the read traverses guest GATT server → ACL →
page over `rx_push`/`hci_take` both ways.

Central sketch (`r4blescan`), probe then committed cell
(`R4BLESCAN_BIN`):

```
s3: ble-link scan report name=R4Virtual (virtual device, active=true)
BLE-SCAN-START
BLE-FOUND name=R4Virtual addr=c1:22:11:ee:ff:33
BLE-SCAN-PASS
```

Committed cells in `npm/test/ble.test.mjs` (guest-UART fixtures
as in §5, skip-clean): "peripheral accepts a connection and
ATT-reads Battery Level" and "central scan finds the declared
virtual device". Suite after the change: ble 6 pass / 1 skip
(advertise cell fixture restored, see below) — re-run at §7
close gave the two new cells PASS with the serial lines above.

### 7.4 Sketch sources (rebuild fixtures)

Advertise sketch was recreated to the §5.5 serial markers
(`BLE-START`/`BLE-BEGIN-FAIL`/`BLE-ADVERTISING`, bin at
`/tmp/opencode/ble-fw-artifacts/r4ble/build/r4ble.ino.bin`,
sha256 `c8b81146…e760`) so the pre-existing advertise cell runs
again. The two §7 sketches (compiled
`arduino:renesas_uno:unor4wifi`, ArduinoBLE 2.1.1 user lib):

`r4bleconn` (bin `04fa8a9c…be0fc`):

```cpp
#include <ArduinoBLE.h>
BLEService batteryService("180F");
BLEUnsignedCharCharacteristic batteryLevelChar("2A19", BLERead | BLENotify);
void setup() {
  Serial.begin(115200);
  Serial.println("BLE-CONN-START");
  if (!BLE.begin()) { Serial.println("BLE-BEGIN-FAIL"); while (1) { delay(1000); } }
  BLE.setLocalName("R4Peripheral");
  BLE.setAdvertisedService(batteryService);
  batteryService.addCharacteristic(batteryLevelChar);
  BLE.addService(batteryService);
  batteryLevelChar.writeValue(84);
  BLE.advertise();
  Serial.println("BLE-ADVERTISING");
}
void loop() {
  BLEDevice central = BLE.central();
  if (central) {
    Serial.print("BLE-CONNECTED addr=");
    Serial.println(central.address());
    while (central.connected()) { delay(50); }
    Serial.println("BLE-DISCONNECTED");
  }
  delay(50);
}
```

`r4blescan` (bin `cba36b71…67`):

```cpp
#include <ArduinoBLE.h>
void setup() {
  Serial.begin(115200);
  Serial.println("BLE-SCAN-START");
  if (!BLE.begin()) { Serial.println("BLE-BEGIN-FAIL"); while (1) { delay(1000); } }
  BLE.scan();
}
void loop() {
  BLEDevice dev = BLE.available();
  if (dev) {
    Serial.print("BLE-FOUND name=");
    Serial.print(dev.localName());
    Serial.print(" addr=");
    Serial.println(dev.address());
    Serial.println("BLE-SCAN-PASS");
    BLE.stopScan();
    while (1) { delay(1000); }
  }
  delay(10);
}
```

### 7.6 Guest-central ATT tier (2026-12-13, BLE-CENTRAL-ATT)

Question: can a compiled ArduinoBLE **central** sketch connect
out to `R4Virtual` and read a characteristic? Answer: **yes,
proven**, with the responder acting as ATT server for the
virtual device. The probe first found the real blocker was
earlier than ATT:

- **Pre-fix probe** (central sketch below, current responder,
  `R4_GUESTUART_DEBUG=1`): scan found `R4Virtual`, then
  `BLE-CONNECTING` → `BLE-CONNECT-FAIL`. Raw LE Create
  Connection from the guest:
  `01 0d 20 19 60 00 30 00 00 01 33 ff ee 11 22 c1 00 06 00
  0c 00 00 00 c8 00 04 00 06 00` — peer addr type at byte 9
  (`01`), peer address at bytes 10..15 (`33 ff ee 11 22 c1`).
  The responder read type/address at 11 / 12..18 (off by two),
  never matched the virtual address, and replied Command
  Status `04 0f 04 12 01 0d 20` (status 0x12). ArduinoBLE's
  `sendCommand` accepted the status as command completion,
  `ATT.connect` returned false, and **no ACL was ever sent** —
  so the former "ACL dropped" description (old §7.5) never actually
  occurred for a real guest packet; connect-out died at the
  HCI command. Fix: type at `cmd[9]`, address `cmd[10..16]`.
  The reply shape was already right and is unchanged: Command
  Status (0x0F, status 0) + LE Connection Complete (0x3E/01,
  role 0) — `sendCommand` completes on the status event and
  `ATT.connect` then polls for the connection-complete.

Post-fix probe sequence (raw guest ACL, handle 1, CID 4;
`02 01 00 <l2capLen> <cid=0400> <ATT…>`):

```
02 f2 00                                     Exchange MTU Req, guest MTU 242 (= 251-9)
10 01 00 ff ff 00 28  /  10 0e 00 ff ff 00 28  Read By Group 2800: 1..FFFF, then 14..FFFF
08 0a 00 0d 00 03 28  /  08 0d 00 0d 00 03 28  Read By Type 2803: 10..13, then 13..13
04 0d 00 0d 00       /  04 0e 00 0d 00          Find Information: 13..13, then 14..13
0a 0c 00                                     Read Request handle 12
12 0c 00 57                                  Write Request handle 12 = 87
0a 0c 00                                     Read Request handle 12 (readback)
```

Each discovery loop terminates on the responder's Error
Response for the first request past the last handle
(`ATTR_NOT_FOUND` 0x0A with the request opcode/handle) — the
guest client's loops exit on any non-response opcode. All
ATT PDUs arrived as single ACL packets (PB=2); the existing
L2CAP reassembly in `guestAclPacket` handles fragments if
the negotiated MTU ever requires them. No L2CAP signalling
(CID 5), security-manager, connection-parameter-update, or
extended-scan (0x201x/0x204x) traffic appeared: the Cordio/
ArduinoBLE central path is legacy scan + ATT only. Host
Number Of Completed Packets (0x0C35 command, or an H4 event
0x13 if ever sent) needs no reply and gets none.

Implementation (`s3-worker.js`, `guestCentralAtt`): on
`linkRole='central'` (set by the fixed LE Create Connection
match; peripheral-accept sets `'peripheral'`), CID-4 ACL is
routed to an ATT server over the VBATT table — handles mirror
the peripheral-scripted device (service 180F 10..13, char
decl 11, value 12, CCCD 13) so both roles see one device.
Response shapes mirror ArduinoBLE's own ATT server (its
client parses them): Read-By-Group items 6 B
`[startH][endH][uuid16]`; Read-By-Type char items 7 B
`[declH][props][valueH][uuid16]`; Find-Information format 1.
Exchange MTU answers `min(guest, 128)` (guest peer MTU then
128; its request MTU is 242). Read handle 12 returns the
stored byte (initial 84); Write Request/Command to 12 stores
(new writes read back); CCCD (13) writes are stored+logged,
no notification is emitted (the proof sketch does not
subscribe — a notification needs a server-side change to
report); declarations read back their decl bytes; unknown
handles get Error 0x0A (handle 0: 0x01), writes to decl
handles 0x03, other bad writes 0x01, unsupported opcodes
0x06, truncated PDUs 0x04. Value props are Read|Write|Notify
(0x1A) vs the peripheral sketch's Read|Notify (0x12) — the
added Write bit is what makes the write+readback leg
exercisable; layout/UUIDs/initial value are identical.
Pairing/encryption and extended adv/scan remain unmodelled
(not exercised by this path, see §7.7).

Evidence (committed cell `R4BLECENTRAL_BIN`, bin sha256
`20e11126…d5b3`, sketch below):

```
s3: ble-link connected handle=0x0001 role=central peer=c1:22:11:ee:ff:33 (guest-central ATT server active)
s3: ble-link att-server mtu request guest=242 negotiated=128
s3: ble-link att-server read-by-group start=1 end=65535 type=0x2800 -> service 180F range 10..13
s3: ble-link att-server error req=0x10 handle=0xe code=0xa
s3: ble-link att-server read-by-type start=10 end=13 type=2803 -> char 2A19 decl=11 valueHandle=12 props=0x1a
s3: ble-link att-server error req=0x8 handle=0xd code=0xa
s3: ble-link att-server find-info start=13 end=13 -> handles 13..13
s3: ble-link att-server error req=0x4 handle=0xe code=0xa
s3: ble-link att-server read handle=12 value=54
s3: ble-link att-server write handle=12 value=57
s3: ble-link att-server read handle=12 value=57
BLE-CENTRAL-START
BLE-FOUND name=R4Virtual addr=c1:22:11:ee:ff:33
BLE-CONNECTING
BLE-CENTRAL-CONNECTED
BLE-DISCOVERED
BLE-SERVICE-FOUND
BLE-CENTRAL-READ=84
BLE-CENTRAL-WROTE
BLE-CENTRAL-WRITE-READBACK=87
```

`r4blecentral` (compiled `arduino:renesas_uno:unor4wifi`):

```cpp
#include <ArduinoBLE.h>
void setup() {
  Serial.begin(115200);
  Serial.println("BLE-CENTRAL-START");
  if (!BLE.begin()) { Serial.println("BLE-BEGIN-FAIL"); while (1) { delay(1000); } }
  BLE.scan();
}
void loop() {
  BLEDevice dev = BLE.available();
  if (dev && dev.localName() == "R4Virtual") {
    Serial.print("BLE-FOUND name="); Serial.print(dev.localName());
    Serial.print(" addr="); Serial.println(dev.address());
    BLE.stopScan();
    BLEDevice peripheral = dev;
    Serial.println("BLE-CONNECTING");
    if (!peripheral.connect()) { Serial.println("BLE-CONNECT-FAIL"); while (1) { delay(1000); } }
    Serial.println("BLE-CENTRAL-CONNECTED");
    if (!peripheral.discoverService("180F")) { Serial.println("BLE-DISCOVER-FAIL"); while (1) { delay(1000); } }
    Serial.println("BLE-DISCOVERED");
    BLEService service = peripheral.service("180F");
    if (!service) { Serial.println("BLE-SERVICE-MISSING"); while (1) { delay(1000); } }
    Serial.println("BLE-SERVICE-FOUND");
    BLECharacteristic chr = service.characteristic("2A19");
    if (!chr) { Serial.println("BLE-CHAR-MISSING"); while (1) { delay(1000); } }
    uint8_t value = 0;
    if (!chr.canRead() || chr.readValue(value) != 1) { Serial.println("BLE-READ-FAIL"); while (1) { delay(1000); } }
    Serial.print("BLE-CENTRAL-READ="); Serial.println(value);
    if (!chr.canWrite() || !chr.writeValue((uint8_t)87)) { Serial.println("BLE-WRITE-FAIL"); while (1) { delay(1000); } }
    Serial.println("BLE-CENTRAL-WROTE");
    uint8_t back = 0;
    if (chr.readValue(back) != 1) { Serial.println("BLE-READBACK-FAIL"); while (1) { delay(1000); } }
    Serial.print("BLE-CENTRAL-WRITE-READBACK="); Serial.println(back);
    while (1) { delay(1000); }
  }
  delay(10);
}
```

Fixture recreation note (2026-12-13): `/tmp` had been wiped
(host reboot), so artifacts were rebuilt: release 0.6.1 zip
sha256 verified, §5.4 source rebuild reproduced the patched
ELF **byte-identical** (`ad24b603…d4c0`); patched flash is
the §7 splice (built app bin `0acc575b…d8d2` written over the
release `S3-ALL.bin` at 0x50000, sha256 `62786525…f9e1`).
The advertise/conn/scan sketch bins rebuilt byte-identical
(`c8b81146…e760`, `04fa8a9c…be0fc`, `cba36b71…67`).

### 7.7 Limits / residuals (exact)

- **Guest-central ATT proven (§7.6):** connect-out + discovery
  + read + write/readback against the virtual device. Still
  not modelled on this role: pairing/encryption, extended
  adv/scan, CCCD notification delivery (CCCD writes stored,
  nothing notified — no sketch here subscribes), and any
  service/characteristic other than 180F/2A19.
- One declared virtual device; adv/scan reports are one-shot
  on enable (no periodic re-reporting, no duplicate-filter or
  extended-advertising (0x204x) handling — the probed Cordio
  paths are legacy-only).
- ATT client script is intentionally minimal: it discovers
  `180F`/`2A19` specifically and stops after the read (link
  stays up). CCCD subscribe / notification delivery is handled
  in code (indication confirm) but **not exercised** by any
  sketch here. No pairing/encryption (controller answers LE
  Encrypt as bare CC on the command path; unexercised).
- Peripheral-accept fires on the advertising-enable Command
  Complete; repeated enable cycles reconnect (stage resets),
  probed single-shot only.
- The esp32sim peer orphaning (§7.1) is an upstream-shaped
  limitation of forwarding modes, documented not worked
  around; `ble_nearby`/`ble_virtual_command` have no guest
  effect in guest-UART mode.

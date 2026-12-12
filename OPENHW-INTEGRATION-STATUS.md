# OpenHW integration status — UNO R4 (engine-first delivery)

State at halt (2026-12-12). All work local; main session merges. Nothing pushed by this session.

## HEAD commits per repo

| Repo | Branch / worktree | HEAD | Notes |
|---|---|---|---|
| Engine (`wt-unor4-eng`, owner `/home/danish1075/Documents/uno r4`) | `test/unor4-engine` | `0dbdd6b` docs(FEATURES): TLS live PASS, WiFiServer implemented, BLE bridge/ELF evidence, RAM plateau flat | Tip chain: `f6f13a1` TLS/server/HCI + tests, `98a0aa7` RAM audit, `9ae2472`, `a8fcb40` worker-URL origin fix, `c1585ab` engine+package. Master at `0dbdd6b` per main session (pushed). |
| Frontend (`wt-unor4`, OpenHW-studio-frontend) | `test/unor4-integrate` | `2b70023a` test(uno-r4): TLS browser-cell fixture sketch | |
| Backend (`wt-unor4-be`, openhw-studio-backend) | `test/unor4-integrate` | `1a86fbb` feat(compiler): register arduino:renesas_uno board | Single commit on `5de7410`. |

## Integrated status

- **FE md `e91c69e5`** (Merge md (Uno integration `07db37e3`) into test/unor4-integrate) **contains** the core Uno R4 integration: engine mirrors (`src/engines/uno-r4/` + `public/vendor/board-engines/uno-r4/`, byte-identical, wasm sha256 `f270617a…`), vite alias + `importEngine` case, `UnoR4Runner`, execute routing, COMPONENT_PINS, simulatorConstants FQBNs, visibility entries, `isProgrammableBoardType` + `normalizeBoardKind` fixes.
- **Engine master `0dbdd6b` pushed** (per main session).
- **Not yet merged to FE md** (on `test/unor4-integrate` after `e91c69e5`, precisely):
  - `b6abc6d2` test(uno-r4): TLS browser cell (FetchGateway HTTPS) — run deferred to quiet window
  - `2b70023a` test(uno-r4): TLS browser-cell fixture sketch (WiFiSSLClient GET)
  - (Earlier spec-fix commits `38bfaa9d` RSS guard / `ab727c54` persistent-context / route-anchor / forMs fixes are ancestors of `e91c69e5` via `07db37e3` — verify at merge time.)

## Working & proven

- **Speed gate PASS (standalone, quiet window load 1.46):** 1× −0.008 %, 2× +0.118 % over 60 s windows; mid-run switch jump 0.0000 s. RPC wall p50 0–1 ms / p95 10–11 ms.
- **Browser cells PASS** (production preview, :5225): Minima serial ticks (`UNO_R4_TICK`), WiFi scan→connect→HTTP GET→`ALL-DONE` (`hello-from-test-server` via FetchGateway). Root causes fixed: `isProgrammableBoardType` tokens, worker-URL origin resolution, spec route anchor.
- **Backend proof PASS:** wt-unor4-be backend on :5007 compiled `arduino:renesas_uno:minima` (39,132 B bin) and `:unor4wifi` (61,952 B bin), HTTP 200, vector magic verified.
- **TLS live PASS:** self-signed HTTPS server → modem `+SSL*` grammar → NodeGateway `tls.connect` → body received sized, clean close.
- **WiFiServer proven:** listen/accept/write/end grammar + live TCP round-trip (`npm/test/modem.test.mjs`, 12/12 with TLS + security suites).
- **RAM plateau:** RSS flat 114.7 MB (t=5 s→30 s), JS heap 6–8 MB GC-bound; WiFi cell peak 204 MB; constrained-heap (256 MB) run completes ~284 MB RSS. Budgets met (≪1.5 GB combined).
- **Rust suites:** small-core 94/94, snapshot 131/131 (final code).
- **CAN FD:** proven N/A-by-silicon (no FD registers in `R7FA4M1AB.h`; FSP `r_can.h` only; Arduino_CAN FD driver is RA6M5-only). Closed.

## Missing features — NEXT

- **BLE bridge-build cell:** bridge wasm verified runnable in-package (`esp32sim_ble_forward(1)` rc=0 pre-boot; all `ble_hci_*` exports present), but forwarding installs only with the guest **application ELF** (`esp32sim_ble_virtual` symbol location; S3 ROM ELF rejected rc=1, probed). Missing artifact: Arduino UNO R4 WiFi S3 coprocessor firmware ELF — shipped by neither ArduinoCore-renesas 1.6.0 nor esp32sim. Until it exists, HCI commands answer `ERROR` (plain build) — evidence recorded, not stubbed.
- **Browser TLS cell:** implemented (FetchGateway HTTPS), run deferred to a quiet window (needs `uno-r4-tls.ino` compile + cert fixtures in /tmp).
- **In-browser pace 60 s windows:** deferred by rule until load <2.5 (attempt under load ~5 read 0.502× — contention-invalid). Millis-stamp diag ready.
- **RAM audit leftovers:** 30 s+ plateau for WiFi cell; per-slice allocation counts in RA pump (attribution done, counts pending).

## Deferred testing

- **Component re-test deferred until engine mature** (user directive): full Minima/WiFi component sweeps (ADC/PWM/I2C/SPI/UART/DAC/CAN/RTC/touch cells in-browser) are **not** run yet by design; engine-level proofs for those peripherals are green in Rust (94+131) and the dual-engine session is proven in Node + browser smoke.

## Exact resume steps

1. RAM gate: `free -m` avail ≥3 GB (≥4 GB preferred for browser cells); log value per spawn. Check `uptime` load.
2. Browser cells: compile fixtures (`arduino-cli compile` minima/wifi/tls sketches → `/tmp/uno-r4-e2e/{minima,wifi,tls}`), `npm run build` in wt-unor4 if sources changed, `vite preview --port 5225` inside the run, CORS server :18765 for WiFi/TLS cells, `PW_BASE_URL=http://localhost:5225 npx playwright test tests/e2e/uno-r4.spec.js --workers=1`. Kill vite + servers after (PID via `ss`). RSS guard (`38bfaa9d`) aborts cells >1 GiB.
3. In-browser pace (only load <2.5): `/tmp/opencode/pace.mjs` pattern — millis-stamp sketch, 60 s windows at 1× (and 2× via UI speed control hunt).
4. Backend proof on shared :5000: restart backend from wt-unor4-be (needs `SESSION_SECRET` env; degraded DB mode OK) or merge `1a86fbb` first; compiler image must carry `arduino:renesas_uno` 1.6.0 (`arduino-cli core install arduino:renesas_uno` if missing — pinpointed blocker if absent).
5. BLE: only when the S3 coprocessor firmware ELF artifact exists (supply via `s3Firmware` + bridge wasm as `s3Wasm`); then HCI cell = ArduinoBLE advertise/connect sketch.
6. Checkpoint-commit per item on the same branches; main merges.

## Blockers

- **Missing S3 coprocessor firmware ELF (BLE):** `esp32sim_ble_virtual` requires the guest application ELF to locate controller symbols; probed live — bridge wasm instantiates, `ble_forward(1)` rc=0, `ble_forwarding()` stays 0, ROM ELF rejected rc=1. The needed artifact (UNO R4 WiFi S3 firmware ELF) is absent from ArduinoCore-renesas 1.6.0 and esp32sim probe firmwares. Everything else (modem grammar, gateway, ABI wiring) is implemented and documented.
- No other blockers. CAN FD is closed N/A-by-silicon (evidence above).

# OpenHW integration status — UNO R4 (engine-first delivery)

State at halt (2026-12-13). All work local; main session merges. Nothing pushed. The 40 unpushed engine commits were squashed into one (`63df133`). BLE end-to-end: real Arduino S3 coprocessor firmware built from `uno-r4-wifi-usb-bridge` 0.6.1 (+ linker patch) and the guest-UART bridge (`s3GuestUart`) + HCI responder landed — compiled ArduinoBLE reaches `BLE-ADVERTISING`, plus a proven connection (ATT read of Battery 2A19) and central scan (`BLE-FOUND`). AGT+GPT exact-phase delivery fixed (guest `millis()/delay()` and GPT IRQ lag under catch-up bursts) plus prompt CAN TX completion; valid-window speed gate PASS: 1× 0 %, 2× ratio 1.998 (0.083 %), in-browser 2× 1.92 at load ~4 (clean <2.5 browser window still owed). Browser TLS cell PASS; `SETCAROOT` default-CA fixed. Browser WiFiServer proven via a new authenticated WS relay (backend `unoR4WifiRelayService` + FE FetchGateway listen/accept/send). Uncommitted: engine AGT/GPT/CAN fix + BLE responder + docs; FE mirrors (wasm+js) + relay runner; backend relay service.

## HEAD commits per repo

| Repo | Branch / worktree | HEAD | Notes |
|---|---|---|---|
| Engine (`wt-unor4-eng`, owner `/home/danish1075/Documents/uno r4`) | `test/unor4-engine` | fast-forwarded to master tip (`6547e4f` + this docs commit) | Tip chain: `f6f13a1` TLS/server/HCI + tests, `98a0aa7` RAM audit, `9ae2472`, `a8fcb40` worker-URL origin fix, `c1585ab` engine+package. |
| Engine master (this checkout) | `master` | `63df133` UNO R4 emulator delivery (squashed from 40 commits) | 1 ahead of origin (unpushed). Post-squash JS batch: 28 pass / 0 fail / 0 skip with `npm/pkg`. Rust: small-core 94/94 with the uncommitted AGT/CAN fix; snapshot suite re-run in progress. |
| Frontend (`wt-unor4`, OpenHW-studio-frontend) | `test/unor4-integrate` | `04c779e2` chore(uno-r4): sync perf mirrors (parent `a7980c3e` fresh-START speed fix, `6affe976` fixture, `e2af3d80` mirror sync, `a1ddf70d` TLS green) | On top of `93a817ca` (md merge incl. `b6abc6d2`/`2b70023a`). Not yet merged to FE md; main session merges. |
| Backend (`wt-unor4-be`, openhw-studio-backend) | `test/unor4-integrate` | `1a86fbb` feat(compiler): register arduino:renesas_uno board | Single commit on `5de7410`. |

## Integrated status

- **FE md `e91c69e5`** (Merge md (Uno integration `07db37e3`) into test/unor4-integrate) **contains** the core Uno R4 integration: engine mirrors (`src/engines/uno-r4/` + `public/vendor/board-engines/uno-r4/`, byte-identical, wasm sha256 `f270617a…`), vite alias + `importEngine` case, `UnoR4Runner`, execute routing, COMPONENT_PINS, simulatorConstants FQBNs, visibility entries, `isProgrammableBoardType` + `normalizeBoardKind` fixes.
- **Engine master `0dbdd6b` pushed** (per main session).
- **Not yet merged to FE md** (on `test/unor4-integrate` after `e91c69e5`, precisely):
  - `b6abc6d2` test(uno-r4): TLS browser cell (FetchGateway HTTPS) — **now PASS, see below**
  - `2b70023a` test(uno-r4): TLS browser-cell fixture sketch (WiFiSSLClient GET)
  - `a1ddf70d` TLS cell green (compile-cache/cert/CORS fixes + sized-path fixture workaround)
  - `e2af3d80` mirror sync (BLE `s3BleElf` wiring + SETCAROOT fix, byte-identical both mirror trees)
  - `6affe976` fixture workaround dropped (engine fix landed; no-size path proven in-browser)
  - (Earlier spec-fix commits `38bfaa9d` RSS guard / `ab727c54` persistent-context / route-anchor / forMs fixes are ancestors of `e91c69e5` via `07db37e3` — verify at merge time.)

## Working & proven

- **Speed gate PASS (standalone, quiet window load 1.46):** 1× −0.008 %, 2× +0.118 % over 60 s windows; mid-run switch jump 0.0000 s. RPC wall p50 0–1 ms / p95 10–11 ms.
- **Browser cells PASS** (production preview, :5225): Minima serial ticks (`UNO_R4_TICK`), WiFi scan→connect→HTTP GET→`ALL-DONE` (`hello-from-test-server` via FetchGateway). Root causes fixed: `isProgrammableBoardType` tokens, worker-URL origin resolution, spec route anchor.
- **Browser TLS cell PASS** (2026-12-12, 3/3 in 2.4 min, twice: TLS sub-agent run on prior mirrors with the `setCACert` sized-path workaround, then main-session run on synced mirrors `e2af3d80` with the workaround removed — `TLS-BEGIN STATUS=3 TLS-OK tls-browser-okTLS-BROWSER-OK`). Engine `SETCAROOT` no-size/size=0 now answers OK (`873ca9c`/`6547e4f`).
- **Backend proof PASS:** wt-unor4-be backend on :5007 compiled `arduino:renesas_uno:minima` (39,132 B bin) and `:unor4wifi` (61,952 B bin), HTTP 200, vector magic verified.
- **TLS live PASS:** self-signed HTTPS server → modem `+SSL*` grammar → NodeGateway `tls.connect` → body received sized, clean close. Now committed (`gateway: live TLS through modem grammar + NodeGateway tls.connect`, openssl-generated cert in /tmp, skip-clean without openssl; CELLS2-3).
- **WiFiServer proven (Node level + compiled sketch):** listen/accept/write/end grammar (stub ops) + live TCP round-trip through the modem grammar to a real `NodeGateway` listening socket, external client both directions (`gateway: live WiFiServer round-trip through modem grammar + NodeGateway`) + direct-gateway echo test, and compiled-sketch e2e (`npm/test/server-sketch.test.mjs`: `r4server` 61,296 B bin, fixed port 18080, external client receives `server-ok`, serial `SERVER-REQ:ping-from-client`/`SERVER-DONE`; CELLS2-2). Browser listen still impossible without an external relay (FEATURES.md) — that relay is the only remaining WiFiServer tier.
- **RAM plateau:** measured by `npm/scripts/ram-plateau.mjs` (2026-12-12, load 8.5–11.1 — pace readings contention-invalid, RSS/heap only): Minima idle RSS 159.4→154.7 MB at t=5→30 s (range 5.8 MB), WiFi idle 185.0→186.7 MB (range 4.1 MB), JS heapUsed ~7–10 MB flat GC-bound; WiFi cell peak 204 MB; constrained-heap (256 MB) run completes ~284 MB RSS. Budgets met (≪1.5 GB combined).
- **Rust suites:** small-core 94/94 R4 proofs; snapshot 131 total harness tests (37 legacy CPU/system + the same 94 R4 proofs in `ra4m1.rs`).
- **WiFiServer live PASS (Node tier + compiled sketch):** real modem grammar → real NodeGateway listener → external TCP client round-trip (`npm/test/modem.test.mjs`, 2026-12-12), plus compiled-sketch cell above.
- **Browser WiFiServer PASS (2026-12-13, relay tier):** backend `src/services/unoR4WifiRelayService.js` (`/api/uno-r4-wifi-relay/ws`, verify-before-upgrade auth, one listen socket per WS, ≤16 clients) + FE `FetchGateway` relay-backed listen/accept/send/recv (`uno-r4-runner.ts`). Browser cell: external TCP client → relay → guest `SERVER-DONE`, body `server-ok` (script `tests/e2e/uno-r4-relay-cell.mjs` in wt-unor4; backend harness incl. 401-without-token checks). Residuals: one WiFiServer per session; busy requested port falls back to ephemeral (guest-invisible, WiFiS3 has no port getter); production auth uses the same-site `jwt` cookie.
- **WiFi UDP live PASS (Node tier + compiled sketch):** real dgram echo through modem grammar + NodeGateway (`npm/test/modem.test.mjs`), plus compiled-sketch e2e (`npm/test/udp-sketch.test.mjs`: `r4udp` 60,780 B bin → test-hosted echo on 127.0.0.1:18888, serial `UDP-PARSE=8`/`UDP-ECHO:udp-ping`/`UDP-DONE`; CELLS2-1).
- **WiFi DNS live PASS (committed):** real `NodeGateway.dns` (`node:dns.lookup`) for `localhost` through the `+GETHOSTBYNAME` grammar, loopback answer in either family (`gateway: live DNS localhost through +GETHOSTBYNAME grammar + NodeGateway.dns`; CELLS2-4).
- **CELLS2 suites (2026-12-12, host load ~7, RAM avail ~7 GB):** modem+ble+pace 23 pass / 1 skip (BLE session tier fixtures absent) / 0 fail; wifi+udp+server compiled-sketch cells 3/3 pass (wifi bin 61,896 B). No engine (`npm/js/*`) changes were needed or made.
- **RAM plateau measured:** minima RSS ~154 MB flat t=5→30 s, WiFi ~186 MB flat (`npm/scripts/ram-plateau.mjs`); JS heap 6–10 MB.
- **Perf lane (`509a55c`):** pump-path CPU/alloc optimizations in index/ra-worker/s3-worker/rpc (shared codecs, chunk-list drains, single-chunk BoundedBytes handover, no-op S3 slice skip); speed-gate now reports load+MIPS per window. All windows contention-invalid (load 7–17): 2× reached 82–96 MIPS optimized vs 44–67 baseline at comparable load; clean-machine verdict owed. FE mirrors synced (`04c779e2`), FE fresh-START speed bug fixed (`a7980c3e`: UI 2× was silently 1× on restart).
- **Stale-pkg trap (perf finding):** a Sep-20 `demo/pkg` lacks `sci_take_tx`; the RA worker throws on first `runUntil`, no slice returns, session wedges at instr=0 with the error only in `onLog`. Rebuild `npm/pkg` from this tree via the cargo lane before relying on fresh-checkout sessions; consider surfacing worker `runUntil` errors instead of wedging.
- **CAN FD:** proven N/A-by-silicon (no FD registers in `R7FA4M1AB.h`; FSP `r_can.h` only; Arduino_CAN FD driver is RA6M5-only). Closed.

## Missing features — NEXT

- **BLE (advertise/connect/scan proven 2026-12-13):** guest-executed tier works end to end — real Arduino S3 coprocessor firmware (built from `uno-r4-wifi-usb-bridge` 0.6.1 + `_bt_controller_bss_*` patch, `npm/scripts/fetch-s3-firmware.sh`) terminates SCI1 over UART1 via the `s3GuestUart` bridge; page HCI responder answers commands and models one virtual device: compiled sketches reach `BLE-ADVERTISING`, `BLE-CONNECTED` with ATT Battery read (`2A19` = 84), and central `BLE-FOUND`/`BLE-SCAN-PASS` (`npm/test/ble.test.mjs` 7/7). Remaining BLE tier: guest-central ATT, pairing/encryption, extended advertising/scan (residuals in `BLE-ARTIFACT.md` §7.5).
- **Browser TLS cell: PASS** (2026-12-12). Root causes: compile-cache collision between wifi/TLS cells (identical stub code → cached WiFi firmware; TLS cell now passes the real sketch text), self-signed cert (`ignoreHTTPSErrors`), CORS (`Access-Control-Allow-Origin` on the in-spec HTTPS server). The cell also exposed an engine bug — no-size `AT+SETCAROOT` answered `ERROR` — fixed in `873ca9c`/`6547e4f` (regression test); final run passes with **no** `setCACert` in the sketch. FE commits `a1ddf70d` (spec/fixture), `e2af3d80` (mirror sync), `6affe976` (workaround dropped), all on `test/unor4-integrate`, unmerged to FE md. Fixtures: `/tmp/uno-r4-e2e/{minima 39,132 B, wifi 61,896 B, tls 63,056 B}`, certs `/tmp/uno-tls-{key,cert}.pem`.
- **In-browser pace 60 s windows:** deferred by rule until load <2.5 (attempt under load ~5 read 0.502× — contention-invalid; main-session dual-engine attempt 2026-12-12 at load 3.8→6.6 read 0.688×/0.846×, also invalid; FE lane load 9.2→11.6, deferred). Ready script: `/tmp/opencode/pace-wifi-2x.mjs` (wifi dual-engine 1×-A/B + UI 2× hunt, per-window load gate; needs FE fresh-START speed fix `a7980c3e` — built). Run on the first load<2.5 window: `vite preview --port 5225` in wt-unor4, `node /tmp/opencode/pace-wifi-2x.mjs`, kill preview.
- **RAM audit leftovers:** 30 s plateau DONE for Minima + WiFi cells (`npm/scripts/ram-plateau.mjs`, numbers above); remaining: per-slice allocation counts in RA pump (attribution done, counts pending).

## Deferred testing

- **Component re-test deferred until engine mature** (user directive): full Minima/WiFi component sweeps (ADC/PWM/I2C/SPI/UART/DAC/CAN/RTC/touch cells in-browser) are **not** run yet by design; engine-level proofs for those peripherals are green in Rust (94+131) and the dual-engine session is proven in Node + browser smoke.

## Exact resume steps

1. RAM gate: `free -m` avail ≥3 GB (≥4 GB preferred for browser cells); log value per spawn. Check `uptime` load.
2. Browser cells: compile fixtures (`arduino-cli compile` minima/wifi/tls sketches → `/tmp/uno-r4-e2e/{minima,wifi,tls}`), `npm run build` in wt-unor4 if sources changed, `vite preview --port 5225` inside the run, CORS server :18765 for WiFi/TLS cells, `PW_BASE_URL=http://localhost:5225 npx playwright test tests/e2e/uno-r4.spec.js --workers=1`. Kill vite + servers after (PID via `ss`). RSS guard (`38bfaa9d`) aborts cells >1 GiB.
3. In-browser pace (only load <2.5): `/tmp/opencode/pace.mjs` pattern — millis-stamp sketch, 60 s windows at 1× (and 2× via UI speed control hunt).
4. Backend proof on shared :5000: **PASS closed 2026-12-13** — the running instance (openhw-studio-backend `md` @ `1a86fbb`, byte-identical registry to wt-unor4-be) compiled minima (39,132 B) + unor4wifi (61,968 B) via async jobs, FE `hex+elf` payload also 200; host `arduino-cli` has renesas_uno 1.6.0. Remaining: prod compiler-worker image — `Dockerfile.compiler` lacked the renesas core (uncommitted fix in wt-unor4-be: install + prewarm; rebuild/redeploy worker, then re-run both compiles).
5. BLE: artifacts via `npm/scripts/fetch-s3-firmware.sh` (patched ELF + kind5 flash into `/tmp/opencode/ble-fw-artifacts/`); set `BLE_FW_ELF`/`BLE_FW_FLASH`/`BLE_FW_ROM`/`R4BLE_BIN` for the fixture-gated cells.
6. Checkpoint-commit per item on the same branches; main merges.

## Blockers

- **BLE residual tiers (not blockers for advertise/connect/scan/central-ATT):** no pairing/encryption; one-shot legacy advertising reports only (no extended adv/scan); CCCD notification delivery coded but unexercised; guest-central ATT proven for the modelled 180F/2A19 device only (connect-out to arbitrary services unmodelled); the esp32sim built-in peer is orphaned in forwarding modes 1–2 (upstream-shaped, documented in `BLE-ARTIFACT.md` §7.6–§7.7).
- No other blockers. CAN FD is closed N/A-by-silicon (evidence above).

// ble.test.mjs — BLE virtual-controller forwarding install, end to end
// through the real session wiring (no ArduinoBLE sketch claim: this
// proves esp32sim_ble_virtual + esp32sim_ble_forward install
// forwarding=1 in the S3 worker, nothing about guest HCI traffic).
//
// Fixtures (all external, skip-clean when absent, like wifi.test.mjs):
//   bridge wasm : $ESP32SIM_BRIDGE_WASM, else the wt-esp32-eng /
//                 wt-mcp-eng esp32sim-bridge.wasm builds (the plain
//                 sperte esp32sim.wasm has no ble_forward/hci exports
//                 and is deliberately NOT a candidate).
//   app ELF     : $BLE_APP_ELF, else s3-ble-server/app.elf in those
//                 same esp32sim trees (standalone ESP-IDF BLE app,
//                 ~11 MB; see BLE-ARTIFACT.md for what it does and
//                 does not prove).
//   RA pkg      : ../pkg/uno_r4_minima_wasm_bg.wasm, or
//                 $UNO_R4_MINIMA_WASM (glue = sibling .js). Absent =>
//                 the full-session test skips; the worker-level test
//                 still runs.
//   sketch bin  : $R4WIFI_SKETCH_BIN, else npm/fw/r4blink.bin /
//                 core/blinky/r4blink.bin if present, else empty RA
//                 firmware (forwarding install does not need a guest).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const firstExisting = (cands) => cands.find((c) => c && fs.existsSync(c)) || null;

const SIM = '/home/danish1075/Documents/simulator';
const bridgeWasmPath = firstExisting([
  process.env.ESP32SIM_BRIDGE_WASM,
  `${SIM}/wt-esp32-eng/wasm/esp32sim-bridge.wasm`,
  `${SIM}/wt-mcp-eng/wasm/esp32sim-bridge.wasm`,
  // Vendored superset bridge (repo esp32sim/, sha256 857960dc…;
  // FEATURES.md pinned pair) + sperte tree, for checkouts where the
  // wt-* worktrees are absent. Both probed with forwarding=1.
  path.join(here, '../../esp32sim/esp32sim-bridge.wasm'),
  `${SIM}/sperte/esp32sim/wasm/esp32sim-bridge.wasm`,
]);
const bleElfPath = firstExisting([
  process.env.BLE_APP_ELF,
  `${SIM}/wt-esp32-eng/wasm/openhw-probe/fw/s3-ble-server/app.elf`,
  `${SIM}/wt-mcp-eng/wasm/openhw-probe/fw/s3-ble-server/app.elf`,
  `${SIM}/sperte/esp32sim/wasm/openhw-probe/fw/s3-ble-server/app.elf`,
]);
const haveS3 = bridgeWasmPath && bleElfPath;
const s3Skip = !haveS3 && `fixtures missing (bridge wasm / s3-ble-server app.elf; set ESP32SIM_BRIDGE_WASM / BLE_APP_ELF): bridge=${bridgeWasmPath} elf=${bleElfPath}`;
// Symbols-only ELF (~235 KB, web demo asset): esp32sim_ble_virtual
// accepted it on the bridge wasm 2026-12-12 (virtualRc=0, forwarding=1)
// with NO guest firmware loaded — it installs the VHCI hooks from
// symbols alone. Still no guest host stack in a UNO R4 session, so
// this proves install only, not ArduinoBLE traffic (BLE-ARTIFACT.md).
const bleSymbolsElfPath = firstExisting([
  process.env.BLE_SYMBOLS_ELF,
  `${SIM}/sperte/esp32sim/web/wasm/fw/public/s3-ble-candle.symbols.elf`,
  `${SIM}/wt-esp32-eng/wasm/openhw-probe/fw/s3-ble-candle.symbols.elf`,
]);
const symbolsSkip = !(bridgeWasmPath && bleSymbolsElfPath) && `fixtures missing (bridge wasm / s3 symbols ELF; set ESP32SIM_BRIDGE_WASM / BLE_SYMBOLS_ELF): bridge=${bridgeWasmPath} symbolsElf=${bleSymbolsElfPath}`;

test('s3-worker: ble_virtual(elf) + ble_forward(1) install forwarding=1', { skip: s3Skip }, async () => {
  const { Worker } = await import('node:worker_threads');
  const elf = fs.readFileSync(bleElfPath);
  const worker = new Worker(new URL('../js/s3-worker.js', import.meta.url), { type: 'module' });
  try {
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('s3-worker ready timeout (60s)')), 60000);
      worker.on('message', (m) => {
        if (m.type === 'ready') { clearTimeout(timer); resolve(m); }
        if (m.type === 'log') console.log('[s3]', m.text);
      });
      worker.on('error', reject);
    });
    worker.postMessage({
      type: 'init',
      wasm: fs.readFileSync(bridgeWasmPath).buffer,
      board: 'none', flashMb: 4,
      firmware: [{ kind: 4, data: elf }],
      s3BleElf: elf,
      bleForward: 1,
    });
    const m = await ready;
    console.log('s3-worker ready:', JSON.stringify({
      booted: m.booted, firmwareLoaded: m.firmwareLoaded,
      bleVirtualRc: m.bleVirtualRc, bleForwardRc: m.bleForwardRc, bleForwarding: m.bleForwarding,
    }));
    assert.equal(m.bleVirtualRc, 0, 'esp32sim_ble_virtual accepted the app ELF');
    assert.equal(m.bleForwardRc, 0, 'esp32sim_ble_forward(1) rc');
    assert.equal(m.bleForwarding, 1, 'forwarding installed');
  } finally {
    worker.terminate();
  }
});

test('s3-worker: symbols-only ELF installs forwarding without guest firmware', { skip: symbolsSkip }, async () => {
  const { Worker } = await import('node:worker_threads');
  const elf = fs.readFileSync(bleSymbolsElfPath);
  const worker = new Worker(new URL('../js/s3-worker.js', import.meta.url), { type: 'module' });
  try {
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('s3-worker ready timeout (60s)')), 60000);
      worker.on('message', (m) => {
        if (m.type === 'ready') { clearTimeout(timer); resolve(m); }
        if (m.type === 'log') console.log('[s3]', m.text);
      });
      worker.on('error', reject);
    });
    worker.postMessage({
      type: 'init',
      wasm: fs.readFileSync(bridgeWasmPath).buffer,
      board: 'none', flashMb: 4,
      s3BleElf: elf,
      bleForward: 1,
    });
    const m = await ready;
    console.log('s3-worker symbols ready:', JSON.stringify({
      booted: m.booted, bleVirtualRc: m.bleVirtualRc,
      bleForwardRc: m.bleForwardRc, bleForwarding: m.bleForwarding,
    }));
    assert.equal(m.bleVirtualRc, 0, 'esp32sim_ble_virtual accepted the symbols ELF');
    assert.equal(m.bleForwardRc, 0, 'esp32sim_ble_forward(1) rc');
    assert.equal(m.bleForwarding, 1, 'forwarding installed from symbols alone');
  } finally {
    worker.terminate();
  }
});

const raWasmPath = firstExisting([
  process.env.UNO_R4_MINIMA_WASM,
  path.join(here, '../pkg/uno_r4_minima_wasm_bg.wasm'),
]);
const raGluePath = raWasmPath
  ? path.join(path.dirname(raWasmPath), 'uno_r4_minima_wasm.js')
  : null;
const haveSession = haveS3 && raWasmPath && raGluePath && fs.existsSync(raGluePath);
const sessionSkip = !haveSession && `fixtures missing for full session (bridge=${bridgeWasmPath} elf=${bleElfPath} raWasm=${raWasmPath} raGlue=${raGluePath}); build npm/pkg or set UNO_R4_MINIMA_WASM`;

test('session: wifi variant with s3BleElf surfaces s3Ble.bleForwarding===1', { skip: sessionSkip }, async () => {
  const { UnoR4BoardSession } = await import('../js/index.js');
  const elf = fs.readFileSync(bleElfPath);
  const sketchBin = firstExisting([
    process.env.R4WIFI_SKETCH_BIN,
    '/tmp/opencode/r4wifisketch/build/r4wifisketch.ino.bin',
    path.join(here, '../fw/r4blink.bin'),
    path.join(here, '../../core/blinky/r4blink.bin'),
  ]);
  const s = new UnoR4BoardSession({
    variant: 'wifi',
    firmware: sketchBin ? fs.readFileSync(sketchBin) : new Uint8Array(0),
    wasmUrl: new URL(`file://${raWasmPath}`).href,
    glueUrl: new URL(`file://${raGluePath}`).href,
    s3Wasm: bridgeWasmPath,
    s3Firmware: [{ kind: 4, data: elf }],
    s3BleElf: elf,
    bleForward: 1,
    enumerateUsb: false,
    speed: 4,
    onLog: (t) => console.log('[log]', t),
  });
  try {
    await s.ready;
    const t0 = Date.now();
    while (!s.s3Ble && Date.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 100));
    console.log('session s3Ble:', JSON.stringify(s.s3Ble), 'stats.s3Ble:', JSON.stringify(s.getStats().s3Ble));
    assert.ok(s.s3Ble, 'session.s3Ble populated from S3 ready');
    assert.equal(s.s3Ble.bleVirtualRc, 0);
    assert.equal(s.s3Ble.bleForwardRc, 0);
    assert.equal(s.s3Ble.bleForwarding, 1);
    assert.deepEqual(s.getStats().s3Ble, s.s3Ble);
  } finally {
    await s.close();
  }
});

// Real Arduino UNO R4 WiFi S3 coprocessor firmware (uno-r4-wifi-usb-bridge
// 0.6.1, sim-compat linker patch — see BLE-ARTIFACT.md §5.4): stock ELF is
// rejected by esp32sim_ble_virtual (missing _bt_controller_bss_start), the
// patched build installs forwarding and the guest answers +HCIBEGIN.
// Fixtures via env BLE_FW_ELF / BLE_FW_FLASH / BLE_FW_ROM (defaults:
// /tmp/opencode/ble-fw-artifacts/patched/ crafted by
// npm/scripts/fetch-s3-firmware.sh + the §5.4 rebuild; ROM defaults to
// the sperte esp32sim s3/rom.elf). Skip-clean when absent, like above.
const bleFwElfPath = firstExisting([
  process.env.BLE_FW_ELF,
  '/tmp/opencode/ble-fw-artifacts/patched/UNOR4USBBridge.ino.elf',
]);
const bleFwFlashPath = firstExisting([
  process.env.BLE_FW_FLASH,
  '/tmp/opencode/ble-fw-artifacts/patched/S3-ALL.bin',
]);
const bleFwRomPath = firstExisting([
  process.env.BLE_FW_ROM,
  `${SIM}/sperte/esp32sim/wasm/openhw-probe/fw/s3/rom.elf`,
]);
const haveFwSession = bridgeWasmPath && bleFwElfPath && bleFwFlashPath && bleFwRomPath
  && raWasmPath && raGluePath && fs.existsSync(raGluePath);
const fwSessionSkip = !haveFwSession && `fixtures missing for coprocessor-fw session (bridge=${bridgeWasmPath} fwElf=${bleFwElfPath} fwFlash=${bleFwFlashPath} rom=${bleFwRomPath} raWasm=${raWasmPath}); set BLE_FW_ELF/BLE_FW_FLASH/BLE_FW_ROM + build npm/pkg or UNO_R4_MINIMA_WASM (BLE-ARTIFACT.md §5.4)`;

test('session: real S3 coprocessor fw (rom+flash5+patched elf) installs forwarding', { skip: fwSessionSkip }, async () => {
  const { UnoR4BoardSession } = await import('../js/index.js');
  const elf = fs.readFileSync(bleFwElfPath);
  const flash = fs.readFileSync(bleFwFlashPath);
  const rom = fs.readFileSync(bleFwRomPath);
  const sketchBin = firstExisting([
    process.env.R4WIFI_SKETCH_BIN,
    path.join(here, '../fw/r4blink.bin'),
    path.join(here, '../../core/blinky/r4blink.bin'),
  ]);
  const s = new UnoR4BoardSession({
    variant: 'wifi',
    firmware: sketchBin ? fs.readFileSync(sketchBin) : new Uint8Array(0),
    wasmUrl: new URL(`file://${raWasmPath}`).href,
    glueUrl: new URL(`file://${raGluePath}`).href,
    s3Wasm: bridgeWasmPath,
    // kind5 whole-flash carries this firmware's app0@0x50000 layout;
    // kind3 would load the app at 0x10000 and the guest reset-loops.
    s3Firmware: [{ kind: 0, data: rom }, { kind: 5, data: flash }],
    s3BleElf: elf,
    bleForward: 1,
    enumerateUsb: false,
    speed: 4,
    onLog: (t) => console.log('[log]', t),
  });
  try {
    await s.ready;
    const t0 = Date.now();
    while (!s.s3Ble && Date.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 100));
    console.log('coprocessor-fw session s3Ble:', JSON.stringify(s.s3Ble), 'stats.s3Ble:', JSON.stringify(s.getStats().s3Ble));
    assert.ok(s.s3Ble, 'session.s3Ble populated from S3 ready');
    assert.equal(s.s3Ble.bleVirtualRc, 0, 'esp32sim_ble_virtual accepted the coprocessor ELF');
    assert.equal(s.s3Ble.bleForwardRc, 0, 'esp32sim_ble_forward(1) rc');
    assert.equal(s.s3Ble.bleForwarding, 1, 'forwarding installed on the real coprocessor guest');
    assert.deepEqual(s.getStats().s3Ble, s.s3Ble);
  } finally {
    await s.close();
  }
});

// Guest-executed coprocessor, end to end: the real patched Arduino S3
// firmware terminates SCI1 itself (s3GuestUart bridges RA<->guest
// UART1, modem.js replaced); a compiled ArduinoBLE advertise sketch
// on the RA guest must reach BLE-ADVERTISING. Fixtures: BLE_FW_*
// (above) + $R4BLE_BIN (default the ble-fw-artifacts r4ble build;
// see BLE-ARTIFACT.md §5 + npm/scripts/fetch-s3-firmware.sh).
const r4bleBinPath = firstExisting([
  process.env.R4BLE_BIN,
  '/tmp/opencode/ble-fw-artifacts/r4ble/build/r4ble.ino.bin',
]);
const haveGuestUart = haveFwSession && r4bleBinPath;
const guestUartSkip = !haveGuestUart && `fixtures missing for guest-UART ArduinoBLE cell (fw=${haveFwSession} r4bleBin=${r4bleBinPath}); set BLE_FW_ELF/BLE_FW_FLASH/BLE_FW_ROM + UNO_R4_MINIMA_WASM + R4BLE_BIN`;

test('session: ArduinoBLE advertises through guest-executed S3 coprocessor (guest-UART bridge)', { skip: guestUartSkip, timeout: 180000 }, async () => {
  const { UnoR4BoardSession } = await import('../js/index.js');
  const elf = fs.readFileSync(bleFwElfPath);
  const flash = fs.readFileSync(bleFwFlashPath);
  const rom = fs.readFileSync(bleFwRomPath);
  const serial = [];
  const s = new UnoR4BoardSession({
    variant: 'wifi',
    firmware: fs.readFileSync(r4bleBinPath),
    wasmUrl: new URL(`file://${raWasmPath}`).href,
    glueUrl: new URL(`file://${raGluePath}`).href,
    s3Wasm: bridgeWasmPath,
    s3Firmware: [{ kind: 0, data: rom }, { kind: 5, data: flash }],
    s3BleElf: elf,
    bleForward: 1,
    s3GuestUart: true,
    enumerateUsb: false,
    speed: 4, // test brevity; pace accuracy is the speed gate's job
    onSerial: (t) => serial.push(t),
    onLog: (t) => console.log('[log]', t),
  });
  try {
    await s.ready;
    assert.equal(s.s3Ble.guestUart, true, 'guest-UART bridge active');
    assert.equal(s.s3Ble.bleForwarding, 1, 'VHCI forwarding installed on coprocessor guest');
    const t0 = Date.now();
    let verdict = 'TIMEOUT';
    while (Date.now() - t0 < 120000) {
      const all = serial.join('');
      if (all.includes('BLE-ADVERTISING')) { verdict = 'ADVERTISING'; break; }
      if (all.includes('BLE-BEGIN-FAIL')) { verdict = 'BEGIN-FAIL'; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    console.log('guest-uart ArduinoBLE verdict:', verdict);
    console.log('serial:\n' + serial.join(''));
    assert.equal(verdict, 'ADVERTISING', 'ArduinoBLE sketch reached advertising via guest coprocessor');
  } finally {
    await s.close();
  }
});

// BLE connection tier (guest-UART mode, BLE-ARTIFACT.md §7): the page
// HCI responder (s3-worker.js) synthesizes LE Connection Complete
// when the guest enables advertising (page acts as central) and then
// drives a scripted ATT client against the guest's GATT server
// (MTU -> service 180F -> characteristic 2A19 -> read). The esp32sim
// built-in peer session is NOT used: in forwarding mode its link
// queues lose their consumer (virtual_command('connect') queues
// silently, probed modes 1+2), so the responder owns the radio
// events itself. Fixtures: BLE_FW_* (above) + $R4BLECONN_BIN
// (default the ble-fw-artifacts r4bleconn build: Battery service
// peripheral, level characteristic = 84).
const r4bleconnBinPath = firstExisting([
  process.env.R4BLECONN_BIN,
  '/tmp/opencode/r4bleconn/build/r4bleconn.ino.bin',
]);
const haveConn = haveFwSession && r4bleconnBinPath;
const connSkip = !haveConn && `fixtures missing for BLE connection cell (fw=${haveFwSession} r4bleconnBin=${r4bleconnBinPath}); set BLE_FW_ELF/BLE_FW_FLASH/BLE_FW_ROM + UNO_R4_MINIMA_WASM + R4BLECONN_BIN`;

test('session: ArduinoBLE peripheral accepts a connection and ATT-reads Battery Level (guest-UART bridge)', { skip: connSkip, timeout: 180000 }, async () => {
  const { UnoR4BoardSession } = await import('../js/index.js');
  const elf = fs.readFileSync(bleFwElfPath);
  const flash = fs.readFileSync(bleFwFlashPath);
  const rom = fs.readFileSync(bleFwRomPath);
  const serial = [];
  const logs = [];
  const s = new UnoR4BoardSession({
    variant: 'wifi',
    firmware: fs.readFileSync(r4bleconnBinPath),
    wasmUrl: new URL(`file://${raWasmPath}`).href,
    glueUrl: new URL(`file://${raGluePath}`).href,
    s3Wasm: bridgeWasmPath,
    s3Firmware: [{ kind: 0, data: rom }, { kind: 5, data: flash }],
    s3BleElf: elf,
    bleForward: 1,
    s3GuestUart: true,
    enumerateUsb: false,
    speed: 4,
    onSerial: (t) => serial.push(t),
    onLog: (t) => { logs.push(t); console.log('[log]', t); },
  });
  try {
    await s.ready;
    assert.equal(s.s3Ble.guestUart, true, 'guest-UART bridge active');
    assert.equal(s.s3Ble.bleForwarding, 1, 'VHCI forwarding installed on coprocessor guest');
    const t0 = Date.now();
    let verdict = 'TIMEOUT';
    while (Date.now() - t0 < 120000) {
      const all = serial.join('');
      const attRead = logs.some((l) => l.includes('ble-link att read'));
      if (all.includes('BLE-CONNECTED') && attRead) { verdict = 'CONNECTED+ATT'; break; }
      if (all.includes('BLE-BEGIN-FAIL')) { verdict = 'BEGIN-FAIL'; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    console.log('guest-uart BLE connection verdict:', verdict);
    console.log('serial:\n' + serial.join(''));
    console.log('ble-link logs:\n' + logs.filter((l) => l.includes('ble-link')).join('\n'));
    assert.equal(verdict, 'CONNECTED+ATT', 'peripheral sketch saw the central connect and the ATT read completed');
    // Guest-side serial evidence: Cordio accepted the synthesized
    // LE Connection Complete with the page-central peer address.
    assert.ok(serial.join('').includes('BLE-CONNECTED addr=02:53:49:00:00:02'), 'sketch printed the connected central address');
    // Page-side ATT evidence: Battery Level (2A19) read back 84 (0x54),
    // the value the sketch wrote — discovery + read traversed the
    // guest GATT server over ACL routed through rx_push/hci_take.
    assert.ok(
      logs.some((l) => l.includes('ble-link att read') && l.includes('value=54')),
      'ATT client read Battery Level = 84 (0x54) from the guest peripheral',
    );
  } finally {
    await s.close();
  }
});

// BLE central-scan tier (same responder, BLE-ARTIFACT.md §7): when
// the guest enables (active) scanning, the responder emits a legacy
// LE Advertising Report for the one declared virtual device
// (R4Virtual, static-random c1:22:11:ee:ff:33). Fixtures: BLE_FW_*
// + $R4BLESCAN_BIN (default the ble-fw-artifacts r4blescan build).
const r4blescanBinPath = firstExisting([
  process.env.R4BLESCAN_BIN,
  '/tmp/opencode/r4blescan/build/r4blescan.ino.bin',
]);
const haveScan = haveFwSession && r4blescanBinPath;
const scanSkip = !haveScan && `fixtures missing for BLE scan cell (fw=${haveFwSession} r4blescanBin=${r4blescanBinPath}); set BLE_FW_ELF/BLE_FW_FLASH/BLE_FW_ROM + UNO_R4_MINIMA_WASM + R4BLESCAN_BIN`;

test('session: ArduinoBLE central scan finds the declared virtual device (guest-UART bridge)', { skip: scanSkip, timeout: 180000 }, async () => {
  const { UnoR4BoardSession } = await import('../js/index.js');
  const elf = fs.readFileSync(bleFwElfPath);
  const flash = fs.readFileSync(bleFwFlashPath);
  const rom = fs.readFileSync(bleFwRomPath);
  const serial = [];
  const logs = [];
  const s = new UnoR4BoardSession({
    variant: 'wifi',
    firmware: fs.readFileSync(r4blescanBinPath),
    wasmUrl: new URL(`file://${raWasmPath}`).href,
    glueUrl: new URL(`file://${raGluePath}`).href,
    s3Wasm: bridgeWasmPath,
    s3Firmware: [{ kind: 0, data: rom }, { kind: 5, data: flash }],
    s3BleElf: elf,
    bleForward: 1,
    s3GuestUart: true,
    enumerateUsb: false,
    speed: 4,
    onSerial: (t) => serial.push(t),
    onLog: (t) => { logs.push(t); console.log('[log]', t); },
  });
  try {
    await s.ready;
    assert.equal(s.s3Ble.guestUart, true, 'guest-UART bridge active');
    assert.equal(s.s3Ble.bleForwarding, 1, 'VHCI forwarding installed on coprocessor guest');
    const t0 = Date.now();
    let verdict = 'TIMEOUT';
    while (Date.now() - t0 < 120000) {
      const all = serial.join('');
      if (all.includes('BLE-SCAN-PASS')) { verdict = 'FOUND'; break; }
      if (all.includes('BLE-BEGIN-FAIL')) { verdict = 'BEGIN-FAIL'; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    console.log('guest-uart BLE scan verdict:', verdict);
    console.log('serial:\n' + serial.join(''));
    console.log('ble-link logs:\n' + logs.filter((l) => l.includes('ble-link')).join('\n'));
    assert.equal(verdict, 'FOUND', 'central sketch scan callback fired for the virtual device');
    assert.ok(
      serial.join('').includes('BLE-FOUND name=R4Virtual addr=c1:22:11:ee:ff:33'),
      'sketch printed the virtual device name and address from the synthesized report',
    );
  } finally {
    await s.close();
  }
});

// BLE guest-central tier (same responder, BLE-ARTIFACT.md §7.6): the
// guest scans, finds the declared virtual device, LE Create
// Connections to it (Command Status + LE Connection Complete), and
// the responder then acts as ATT SERVER for that device (MTU ->
// Read By Group 180F -> Read By Type 2A19 -> Find Information ->
// Read 84 -> Write 87 -> Read back 87). Fixtures: BLE_FW_* (above)
// + $R4BLECENTRAL_BIN (default the r4blecentral build in /tmp,
// see BLE-ARTIFACT.md §7.6 for the sketch source).
const r4blecentralBinPath = firstExisting([
  process.env.R4BLECENTRAL_BIN,
  '/tmp/opencode/r4blecentral/build/r4blecentral.ino.bin',
]);
const haveCentral = haveFwSession && r4blecentralBinPath;
const centralSkip = !haveCentral && `fixtures missing for BLE guest-central cell (fw=${haveFwSession} r4blecentralBin=${r4blecentralBinPath}); set BLE_FW_ELF/BLE_FW_FLASH/BLE_FW_ROM + UNO_R4_MINIMA_WASM + R4BLECENTRAL_BIN`;

test('session: ArduinoBLE central connects out to the virtual device and ATT read/write-readback (guest-UART bridge)', { skip: centralSkip, timeout: 180000 }, async () => {
  const { UnoR4BoardSession } = await import('../js/index.js');
  const elf = fs.readFileSync(bleFwElfPath);
  const flash = fs.readFileSync(bleFwFlashPath);
  const rom = fs.readFileSync(bleFwRomPath);
  const serial = [];
  const logs = [];
  const s = new UnoR4BoardSession({
    variant: 'wifi',
    firmware: fs.readFileSync(r4blecentralBinPath),
    wasmUrl: new URL(`file://${raWasmPath}`).href,
    glueUrl: new URL(`file://${raGluePath}`).href,
    s3Wasm: bridgeWasmPath,
    s3Firmware: [{ kind: 0, data: rom }, { kind: 5, data: flash }],
    s3BleElf: elf,
    bleForward: 1,
    s3GuestUart: true,
    enumerateUsb: false,
    speed: 4,
    onSerial: (t) => serial.push(t),
    onLog: (t) => { logs.push(t); console.log('[log]', t); },
  });
  try {
    await s.ready;
    assert.equal(s.s3Ble.guestUart, true, 'guest-UART bridge active');
    assert.equal(s.s3Ble.bleForwarding, 1, 'VHCI forwarding installed on coprocessor guest');
    const t0 = Date.now();
    let verdict = 'TIMEOUT';
    while (Date.now() - t0 < 120000) {
      const all = serial.join('');
      if (all.includes('BLE-CENTRAL-WRITE-READBACK=87')) { verdict = 'CENTRAL+ATT'; break; }
      if (/BLE-(BEGIN|CONNECT|DISCOVER|READ|WRITE|READBACK)-FAIL|BLE-(SERVICE|CHAR)-MISSING/.test(all)) { verdict = 'FAIL-MARKER'; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    console.log('guest-uart BLE guest-central verdict:', verdict);
    console.log('serial:\n' + serial.join(''));
    console.log('ble-link logs:\n' + logs.filter((l) => l.includes('ble-link')).join('\n'));
    assert.equal(verdict, 'CENTRAL+ATT', 'central sketch connected out, discovered 180F/2A19, read and wrote the virtual characteristic');
    const all = serial.join('');
    assert.ok(all.includes('BLE-CENTRAL-CONNECTED'), 'sketch printed the connect-out success');
    // Guest-side serial evidence: initial value 84 (0x54), then the
    // written 87 (0x57) read back from the responder's ATT server.
    assert.ok(all.includes('BLE-CENTRAL-READ=84'), 'sketch read Battery Level = 84 from the virtual device');
    assert.ok(all.includes('BLE-CENTRAL-WRITE-READBACK=87'), 'sketch wrote 87 and read it back');
    // Page-side ATT-server evidence: guest MTU request 242
    // (LE Read Buffer Size 251 - 9) negotiated to the server's 128;
    // read/write of value handle 12 traversed ACL both ways.
    assert.ok(
      logs.some((l) => l.includes('ble-link att-server mtu request guest=242 negotiated=128')),
      'ATT server: Exchange MTU guest=242 negotiated=128',
    );
    assert.ok(
      logs.some((l) => l.includes('ble-link att-server read handle=12 value=54')),
      'ATT server: Read handle 12 returned 84 (0x54)',
    );
    assert.ok(
      logs.some((l) => l.includes('ble-link att-server write handle=12 value=57')),
      'ATT server: Write Request handle 12 stored 87 (0x57)',
    );
  } finally {
    await s.close();
  }
});

// ble-fw-probe.mjs — boot a real Arduino UNO R4 WiFi S3 coprocessor
// firmware image set in esp32sim (bridge wasm) and exercise its
// WiFiS3 modem + HCI passthrough over the simulated UART1.
//
// Usage:
//   node scripts/ble-fw-probe.mjs <bridge.wasm> <mode> [cycles] [atSeq] [hciHex]
//     mode    : elf4 | bins123 | bins0123 | binsAt | flash5 | flash50
//               (binsAt = rom + bootloader + ptable + app via
//                esp32sim_load_at(app, 0x50000) — this firmware's
//                app0 partition offset; kind3 wrongly loads 0x10000)
//     cycles  : guest cycles before AT injection (default 120000000)
//     atSeq   : comma list executed in order, 40 slices of 4.8M
//               guest cycles after each step:
//                 AT+...            -> {"t":"serial","src":"uart1","line":...}
//                 BYTES:<hex>       -> {"t":"bytes","src":"uart1","hex":...}
//                 PUSH:<hex>        -> esp32sim_ble_hci_rx_push(bytes)
//     hciHex  : optional trailing HCI packet to rx_push after atSeq
// Env ART_DIR: dir holding UNOR4USBBridge.ino.elf/.bin/.bootloader.bin/
//              .partitions.bin/S3-ALL.bin (default: the fetch-s3-firmware
//              extraction under /tmp/opencode/ble-fw-artifacts/...).
// Env ROM_ELF: mask-ROM ELF (default sperte s3/rom.elf).
// Prints one JSON object: load/virtual/forward/boot rcs, forwarding,
// drained uart1 answers, guest->host HCI packets, host logs.
// See BLE-ARTIFACT.md §5 for interpreted results. No binaries in git.

import fs from 'node:fs';

const [wasmPath, mode, cyclesArg, atArg, hciArg] = process.argv.slice(2);
const TOTAL = BigInt(cyclesArg || '120000000');
const ART = process.env.ART_DIR
  || '/tmp/opencode/ble-fw-artifacts/UNOR4USBBridge/build/esp32-patched.esp32.arduino_unor4wifi_usb_bridge';
const ROM = process.env.ROM_ELF
  || '/home/danish1075/Documents/simulator/sperte/esp32sim/wasm/openhw-probe/fw/s3/rom.elf';
const read = (p) => fs.readFileSync(p);
const elf = read(`${ART}/UNOR4USBBridge.ino.elf`);
const bytes = read(wasmPath);
const mod = await WebAssembly.compile(bytes);
let wasm = null;
const logs = [];
const imports = { env: {
  host_log: (p, n) => { try { const t = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, p, n)); if (logs.length < 300) logs.push(t); } catch {} },
  host_jit_compile: () => 0, host_jit_release: () => {},
} };
const inst = await WebAssembly.instantiate(mod, imports);
wasm = inst.exports;
const put = (b) => { const p = wasm.esp32sim_alloc(b.length); new Uint8Array(wasm.memory.buffer, p, b.length).set(b); return p; };
const withBytes = (b, f) => { const p = put(b); try { return f(p, b.length); } finally { wasm.esp32sim_free(p, b.length); } };
const emu = withBytes(new TextEncoder().encode('none'), (p, n) => wasm.esp32sim_new(p, n, 4, 0));
const out = { mode, artDir: ART, emuOk: !!emu, totalCycles: TOTAL.toString() };
if (!emu) { console.log(JSON.stringify({ ...out, logs }, null, 2)); process.exit(0); }
const load = (kind, data, name) => { const rc = withBytes(data, (p, n) => wasm.esp32sim_load(emu, kind, p, n)); out[`load_${name}_kind${kind}_rc`] = rc; return rc; };
out.fwdBefore = wasm.esp32sim_ble_forwarding ? wasm.esp32sim_ble_forwarding(emu) : null;
if (mode === 'elf4') load(4, elf, 'elf');
else if (mode === 'flash5' || mode === 'flash50') {
  if (mode === 'flash50') load(0, read(ROM), 'rom');
  load(5, read(`${ART}/S3-ALL.bin`), 'flash');
} else if (mode === 'binsAt') {
  load(0, read(ROM), 'rom');
  load(1, read(`${ART}/UNOR4USBBridge.ino.bootloader.bin`), 'bootloader');
  load(2, read(`${ART}/UNOR4USBBridge.ino.partitions.bin`), 'ptable');
  out.loadAt_app_0x50000_rc = withBytes(read(`${ART}/UNOR4USBBridge.ino.bin`), (p, n) => wasm.esp32sim_load_at(emu, 0x50000, p, n));
} else {
  if (mode.startsWith('bins0')) load(0, read(ROM), 'rom');
  load(1, read(`${ART}/UNOR4USBBridge.ino.bootloader.bin`), 'bootloader');
  load(2, read(`${ART}/UNOR4USBBridge.ino.partitions.bin`), 'ptable');
  load(3, read(`${ART}/UNOR4USBBridge.ino.bin`), 'app');
}
out.virtualRc = withBytes(elf, (p, n) => wasm.esp32sim_ble_virtual(emu, p, n));
out.fwdAfterVirtual = wasm.esp32sim_ble_forwarding(emu);
out.forwardRc = wasm.esp32sim_ble_forward(emu, 1);
out.forwarding = wasm.esp32sim_ble_forwarding(emu);
out.bootRc = wasm.esp32sim_boot(emu, 0);
out.forwardingAfterBoot = wasm.esp32sim_ble_forwarding(emu);
const consoleLines = [];
const kindCounts = {};
let hciPkts = [];
const drain = () => {
  const n = wasm.esp32sim_out_take(emu) || 0;
  for (let i = 0; i < n; i++) {
    const k = wasm.esp32sim_out_kind(emu, i), p = wasm.esp32sim_out_ptr(emu, i), len = wasm.esp32sim_out_len(emu, i);
    kindCounts[k] = (kindCounts[k] || 0) + 1;
    if (k === 1 && p && len && consoleLines.length < 600) {
      consoleLines.push(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, p, Math.min(len, 2000))));
    }
  }
  if (wasm.esp32sim_ble_hci_take) {
    const hn = wasm.esp32sim_ble_hci_take(emu) || 0;
    for (let i = 0; i < hn; i++) {
      const len = wasm.esp32sim_ble_hci_len(emu, i), p = wasm.esp32sim_ble_hci_ptr(emu, i);
      if (p && len && hciPkts.length < 20) {
        hciPkts.push([...new Uint8Array(wasm.memory.buffer, p, Math.min(len, 40))].map((x) => x.toString(16).padStart(2, '0')).join(' '));
      }
    }
    if (hn) kindCounts.hciPackets = (kindCounts.hciPackets || 0) + hn;
  }
};
const runSlices = (count) => { for (let i = 0; i < count; i++) { wasm.esp32sim_run(emu, 4800000, Date.now()); drain(); } };
drain();
for (let done = 0n; done < TOTAL; done += 4800000n) { wasm.esp32sim_run(emu, 4800000, Date.now()); drain(); }
out.atInjected = [];
for (const line of (atArg || '').split(',').filter(Boolean)) {
  if (line.startsWith('PUSH:')) {
    const hb = Uint8Array.from(line.slice(5).match(/../g).map((x) => parseInt(x, 16)));
    out['hciRxPushRc_' + line.slice(5)] = withBytes(hb, (p, n) => wasm.esp32sim_ble_hci_rx_push(emu, p, n));
    out.atInjected.push(line);
    runSlices(40);
    continue;
  }
  const isBytes = line.startsWith('BYTES:');
  const msg = isBytes
    ? JSON.stringify({ t: 'bytes', src: 'uart1', hex: line.slice(6) })
    : JSON.stringify({ t: 'serial', src: 'uart1', line });
  withBytes(new TextEncoder().encode(msg), (p, n) => wasm.esp32sim_in_text(emu, p, n));
  out.atInjected.push(line);
  runSlices(40);
}
if (hciArg) {
  const hb = Uint8Array.from(hciArg.match(/../g).map((x) => parseInt(x, 16)));
  out.hciRxPushRc = withBytes(hb, (p, n) => wasm.esp32sim_ble_hci_rx_push(emu, p, n));
  out.hciRxPushed = hciArg;
  runSlices(40);
}
out.cycles = wasm.esp32sim_cycles ? wasm.esp32sim_cycles(emu) : null;
out.forwardingFinal = wasm.esp32sim_ble_forwarding ? wasm.esp32sim_ble_forwarding(emu) : null;
out.outKindCounts = kindCounts;
out.uart1Lines = consoleLines.filter((l) => l.includes('"src":"uart1"'));
out.consoleLinesNonStat = consoleLines.filter((l) => !l.includes('"t":"stat"'));
out.hciPktsHead = hciPkts;
out.logs = logs;
console.log(JSON.stringify(out, null, 2));

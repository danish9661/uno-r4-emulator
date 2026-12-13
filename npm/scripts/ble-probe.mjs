// ble-probe.mjs — export scan + live pre-boot probe for esp32sim BLE HCI.
//
// Usage (one case per process, so each wasm instance / emu is fresh):
//   node scripts/ble-probe.mjs scan <bridge.wasm>
//   node scripts/ble-probe.mjs probe <bridge.wasm> [--elf <path>] [--forward-first]
//
// `probe` instantiates the wasm with the same host imports as
// js/s3-worker.js (env.host_log / host_jit_compile / host_jit_release),
// creates a bare `none` ESP32-S3 emu, then exercises, pre-boot:
//   esp32sim_ble_forward(emu,1)           (rc + esp32sim_ble_forwarding)
//   esp32sim_ble_virtual(emu, elf)        (rc, if --elf given)
// in the order requested (default: virtual first, then forward;
// --forward-first reverses). Prints one JSON line. No boot is attempted.

import fs from 'node:fs';
import crypto from 'node:crypto';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isBleExport = (name) =>
  name.startsWith('esp32sim_ble') || name.startsWith('esp32sim_') && /hci/.test(name);

async function scan(wasmPath) {
  const bytes = fs.readFileSync(wasmPath);
  const mod = await WebAssembly.compile(bytes);
  const all = WebAssembly.Module.exports(mod).map((e) => e.name);
  return {
    case: 'scan', wasm: wasmPath, bytes: bytes.length, sha256: sha256(bytes),
    esp32simExports: all.filter((n) => n.startsWith('esp32sim_')).sort(),
    bleExports: all.filter(isBleExport).sort(),
    imports: WebAssembly.Module.imports(mod),
  };
}

async function probe(wasmPath, { elfPath = null, forwardFirst = false } = {}) {
  const bytes = fs.readFileSync(wasmPath);
  const mod = await WebAssembly.compile(bytes);
  const logs = [];
  let wasm = null;
  const imports = { env: {
    host_log: (p, n) => {
      try {
        const t = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, p, n));
        if (logs.length < 40) logs.push(t);
      } catch {}
    },
    host_jit_compile: () => 0,
    host_jit_release: () => {},
  }};
  const inst = await WebAssembly.instantiate(mod, imports);
  wasm = inst.exports;
  const put = (b) => {
    const p = wasm.esp32sim_alloc(b.length);
    new Uint8Array(wasm.memory.buffer, p, b.length).set(b);
    return p;
  };
  const withBytes = (b, f) => {
    const p = put(b);
    try { return f(p, b.length); } finally { wasm.esp32sim_free(p, b.length); }
  };
  const board = new TextEncoder().encode('none');
  const emu = withBytes(board, (p, n) => wasm.esp32sim_new(p, n, 4, 0));
  const out = {
    case: 'probe', wasm: wasmPath, sha256: sha256(bytes), emuOk: !!emu,
    elf: elfPath, forwardFirst,
    bleExports: Object.keys(wasm).filter(isBleExport).sort(),
  };
  if (!emu) { out.logs = logs; return out; }
  const forwarding = () => (typeof wasm.esp32sim_ble_forwarding === 'function'
    ? wasm.esp32sim_ble_forwarding(emu) : null);
  const doForward = () => {
    out.forwardBefore = forwarding();
    out.forwardRc = typeof wasm.esp32sim_ble_forward === 'function'
      ? wasm.esp32sim_ble_forward(emu, 1) : null;
    out.forwardAfter = forwarding();
  };
  const doVirtual = () => {
    const elf = fs.readFileSync(elfPath);
    out.elfBytes = elf.length;
    out.elfSha256 = sha256(elf);
    out.virtualBefore = forwarding();
    out.virtualRc = typeof wasm.esp32sim_ble_virtual === 'function'
      ? withBytes(elf, (p, n) => wasm.esp32sim_ble_virtual(emu, p, n)) : null;
    out.virtualAfter = forwarding();
  };
  if (forwardFirst) { doForward(); if (elfPath) doVirtual(); }
  else { if (elfPath) doVirtual(); doForward(); }
  out.bleForwardingFinal = forwarding();
  out.logs = logs;
  return out;
}

const [cmd, wasmPath, ...rest] = process.argv.slice(2);
if (!cmd || !wasmPath) {
  console.error('usage: ble-probe.mjs scan|probe <wasm> [--elf <path>] [--forward-first]');
  process.exit(2);
}
const elfIdx = rest.indexOf('--elf');
const opts = {
  elfPath: elfIdx >= 0 ? rest[elfIdx + 1] : null,
  forwardFirst: rest.includes('--forward-first'),
};
const result = cmd === 'scan' ? await scan(wasmPath) : await probe(wasmPath, opts);
console.log(JSON.stringify(result, null, 2));

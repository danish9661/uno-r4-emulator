// ra-worker.js — RA4M1 side of the dual-engine board session.
// Runs in its own Worker (browser) / worker_thread (Node): the engine
// keeps global state (SYS, instruction clock, UART buffers), so one
// board per worker is the isolation unit — exactly what the quantum
// sync design needs.
//
// Host protocol (uno-r4-rpc/1):
//   in : {type:'init', glueUrl, wasm:ArrayBuffer, firmware:ArrayBuffer,
//         appBase} | {type:'runUntil', target} | {type:'injectSerial',
//         bytes} (user serial, variant-appropriate channel) |
//        {type:'injectModem', bytes} (SCI1 replies from the S3 worker) |
//        {type:'adc', channel, value} | {type:'button', line, falling} |
//        {type:'poll'} | {type:'enumerateUsb'} | {type:'close'}
//   out: {type:'ready'} | {type:'slice', executed, instr, busyMs,
//         serialUsb, sci:{ch:[...]}, modemTx, fault} |
//        {type:'pollResult', pins, dac, matrix} | {type:'log', text}

import { RA_QUANTUM, SCI_BASE, SCI_MODEM, SCI_SERIAL1 } from './rpc.js';

const isNode = typeof process !== 'undefined' && !!process.versions?.node && typeof WorkerGlobalScope === 'undefined';
let port = null;
let onPortMessage = null;
if (isNode) {
  const { parentPort } = await import('node:worker_threads');
  port = parentPort;
  port.on('message', (m) => onPortMessage && onPortMessage(m));
} else {
  port = self;
  self.onmessage = (e) => onPortMessage && onPortMessage(e.data);
}
if (isNode && process.env.R4DBG) globalThis.__R4DBG = true;
function send(m) { if (isNode) port.postMessage(m); else port.postMessage(m); }

let G = null;      // wasm-bindgen glue module
let board = null;  // UnoR4Minima (or WasmCpu fallback shape)
let executed = 0;  // cumulative executed instructions (virtual clock)
let busyMs = 0;
let faulted = false;
let usbOutPipe = 1; // discovered by enumerateUsb (bulk OUT pipe)
let inboxSerial = []; // user serial bytes awaiting injection (usb path)
let inboxModem = [];  // modem reply bytes awaiting SCI1 injection
let inboxSci = new Map(); // ch -> bytes (explicit SCI injection)

const nowMs = () => (isNode ? performance.now() : performance.now());

function pump(n) {
  const t0 = nowMs();
  const ran = board.step(n);
  executed += ran;
  G.tick_peripherals();
  busyMs += nowMs() - t0;
  return ran;
}

function drainRx() {
  if (inboxModem.length) {
    const all = concat(inboxModem); inboxModem = [];
    let okCount = 0;
    for (const b of all) { if (G.uart_rx_byte(SCI_BASE(SCI_MODEM), b)) okCount++; }
    if (globalThis.__R4DBG) send({ type: 'log', text: `drainRx modem ${all.length}B ok=${okCount}` });
  }
  for (const [ch, chunks] of inboxSci) {
    const all = concat(chunks);
    for (const b of all) G.uart_rx_byte(SCI_BASE(ch), b);
  }
  inboxSci.clear();
  if (inboxSerial.length && usbOutPipe !== null) {
    const all = concat(inboxSerial); inboxSerial = [];
    try { G.usb_rx_inject(usbOutPipe, all); } catch { /* pipe not enumerated yet: bytes held by caller retry */ }
  }
}

function concat(chunks) {
  const n = chunks.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** Step the guest to an instruction target, one quantum at a time,
 *  flushing RX/TX at slice boundaries (the quantum-sync point). */
function runUntil(target) {
  const t0 = nowMs();
  const sci = {};
  let modemTx = [];
  let serialUsb = [];
  // Cap one burst at 50 ms virtual: pace targets can run far ahead of
  // the engine when the guest outpaces host MIPS at >1x speeds, and an
  // uncapped burst would starve RX injection (and host messages) for
  // seconds. The host re-sends immediately on slice reply. 50 ms is
  // still ≪ guest modem timeouts (500 ms virtual), and keeps worker
  // duty cycle near 100% at 2x (burst-boundary gaps amortised).
  const capped = Math.min(target, executed + 2400000);
  while (executed < capped && !faulted) {
    drainRx();
    // Pump chunk 480k instr (10 ms virtual): per-chunk drains/ticks at
    // 48k cost ~30% session throughput; RX injection still lands at
    // chunk boundaries (≤10 ms virtual, ≪ guest modem timeouts), and
    // tick-only models (RTC/CAN/CTSU) service within 10 ms virtual.
    const chunk = Math.min(480000, capped - executed);
    const ran = pump(chunk);
    if (ran === 0) {
      // Sleeping (WFI) or faulted: advance the virtual clock without
      // executing so pacing stays honest, unless we actually faulted.
      const f = board.fault_pc();
      if (f !== 0xFFFFFFFF) { faulted = true; break; }
      G.tick_n(chunk);
      executed += chunk;
      if (board.sleeping && board.sleeping()) board.wake && board.wake();
    }
    // Drain this slice's outputs.
    const usb = G.usb_take_tx();
    if (usb.length) serialUsb.push(...usb);
    for (let ch = 0; ch < 10; ch++) {
      const bytes = G.sci_take_tx(SCI_BASE(ch));
      if (!bytes.length) continue;
      if (ch === SCI_MODEM) modemTx.push(...bytes);
      else (sci[ch] ||= []).push(...bytes);
    }
    const fc = board.fault_pc();
    if (fc !== 0xFFFFFFFF) { faulted = true; break; }
  }
  busyMs += 0; // pump() already accounted
  return {
    type: 'slice',
    executed,
    instr: executed,
    busyMs: Math.round(busyMs * 10) / 10,
    wallMs: nowMs() - t0,
    serialUsb,
    sci,
    modemTx,
    fault: faulted ? board.fault_pc() : null
  };
}

/* ---- USB-CDC virtual-host enumeration, replicated from the engine
 * demo (demo/app.js enumEchoBase): attach/reset/descriptors/config/
 * line-coding/DTR, then discover bulk pipes from PIPECFG. ---- */
function usbQuiesce() {
  for (let i = 0; i < 200; i++) {
    if ((G.periph_read(0x40090000 + 0x40, 2) & (1 << 11)) === 0) return;
    pump(400000);
  }
}
function ctlIn(req, val, idx, len, want) {
  usbQuiesce();
  G.usb_host_setup(req, val, idx, len);
  const got = [];
  let guard = 0;
  while (got.length < want && guard++ < 40) {
    pump(48000);
    got.push(...G.usb_take_tx());
  }
  pump(400000);
  G.usb_host_status_done();
  pump(400000);
  got.push(...G.usb_take_tx());
  return got;
}
function ctlOut(req, val, idx, data) {
  usbQuiesce();
  G.usb_host_setup(req, val, idx, data.length);
  pump(400000);
  if (data.length) G.usb_rx_inject(0, data);
  pump(900000);
}
function enumerateUsb() {
  try {
    pump(6000000);
    G.usb_host_attach(); pump(900000);
    G.usb_host_reset(); pump(900000);
    ctlIn(0x0680, 0x0100, 0, 18, 18);
    ctlOut(0x0500, 5, 0, []);
    const cfg9 = ctlIn(0x0680, 0x0200, 0, 9, 9);
    const total = cfg9[2] | (cfg9[3] << 8);
    ctlIn(0x0680, 0x0200, 0, total, total);
    ctlOut(0x0900, 1, 0, []);
    ctlOut(0x2021, 0, 0, [0x80, 0x25, 0x00, 0x00, 0x00, 0x00, 0x08]);
    ctlOut(0x2221, 3, 0, []);
    // Discover bulk OUT pipe from PIPECFG (USBFS +0x64 select, +0x68 cfg).
    for (let n = 1; n < 10; n++) {
      G.periph_write(0x40090000 + 0x64, 2, n);
      const c = G.periph_read(0x40090000 + 0x68, 2);
      if (((c >> 14) & 3) === 1 && (c & 0xF) === 2 && !(c & (1 << 4))) usbOutPipe = n;
    }
    send({ type: 'log', text: `usb enumerated, bulk OUT pipe ${usbOutPipe}` });
  } catch (e) {
    send({ type: 'log', text: `usb enumeration failed: ${e && e.message || e}` });
  }
}

async function init(msg) {
  const glue = await import(msg.glueUrl);
  G = glue;
  const wasmBytes = new Uint8Array(msg.wasm);
  if (glue.initSync) glue.initSync({ module: wasmBytes });
  else await glue.default({ module: wasmBytes });
  G.reset_state();
  G.init_ra4m1();
  const fw = new Uint8Array(msg.firmware);
  const dv = new DataView(fw.buffer, fw.byteOffset, fw.byteLength);
  const sp = dv.getUint32(0, true), pc = dv.getUint32(4, true);
  board = new glue.UnoR4Minima(sp, pc);
  board.load_firmware_at ? board.load_firmware_at(fw, msg.appBase ?? 0x4000)
                         : board.load_firmware(fw, msg.appBase ?? 0x4000);
  board.reset_cpu(sp, pc);
  board.set_deliver_irqs(true);
  executed = 0; busyMs = 0; faulted = false;
  send({ type: 'ready', boardInfo: G.board_info ? G.board_info() : null });
}

onPortMessage = (m) => {
  try {
    switch (m.type) {
      case 'init': init(m).catch((e) => send({ type: 'log', text: 'init failed: ' + (e.stack || e) })); break;
      case 'runUntil': send(runUntil(m.target)); break;
      case 'injectSerial': inboxSerial.push(new Uint8Array(m.bytes)); break;
      case 'injectModem': inboxModem.push(new Uint8Array(m.bytes)); break;
      case 'injectSci': {
        const arr = inboxSci.get(m.channel) || [];
        arr.push(new Uint8Array(m.bytes));
        inboxSci.set(m.channel, arr);
        break;
      }
      case 'adc': G.adc_set_channel_value(m.channel, m.value); break;
      case 'pinInput': if (G.gpio_set_pin_input) G.gpio_set_pin_input(m.pin, m.level); break;
      case 'button': {
        const r = G.gpio_button_press ? G.gpio_button_press(m.line, m.falling) : -1;
        send({ type: 'buttonResult', r });
        break;
      }
      case 'enumerateUsb': enumerateUsb(); send(runUntil(executed)); break;
      case 'poll': {
        const pins = [];
        for (let p = 0; p < 20; p++) pins.push(G.gpio_read_pin(p));
        const dac = G.dac_poll ? [G.dac_poll(0), G.dac_poll(1)] : [[], []];
        const matrix = G.matrix_trace_take ? G.matrix_trace_take() : [];
        send({ type: 'pollResult', pins, dac, matrix, instr: executed, pc: board.get_pc(), ipsr: board.get_ipsr() });
        break;
      }
      case 'close': break;
    }
  } catch (e) {
    send({ type: 'log', text: 'ra-worker error: ' + (e.stack || e) });
  }
};

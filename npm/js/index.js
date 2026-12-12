// index.js — UnoR4BoardSession: the dual-engine board session facade.
//
//   const session = new UnoR4BoardSession({
//     variant: 'wifi' | 'minima',
//     firmware: Uint8Array,          // RA4M1 sketch .bin (app image, base 0x4000)
//     appBase: 0x4000,
//     // ESP32-S3 (variant 'wifi'; also allowed for 'minima' tooling):
//     s3Wasm: ArrayBuffer,           // esp32sim.wasm bytes (host-supplied)
//     s3Firmware: [{kind, data}],    // optional coprocessor images
//     gateway: {...},                // modem gateway ops (default: NodeGateway in Node)
//     onSerial: (text, channel) => {},
//     onLog: (text) => {},
//     speed: 1
//   });
//   await session.ready;
//   session.injectSerial('…');       // user RX (USB-CDC on Minima, SCI on WiFi)
//   session.setAnalog(0, 8192);      // ADC override channel 0 (A0)
//   const stats = session.getStats(); // pace error, RPC latency, CPU, queues
//   session.setSpeed(2);             // mid-run multiplier change (re-anchored)
//   await session.close();
//
// Workers: RA4M1 and ESP32-S3 run in separate workers/threads
// (js/ra-worker.js, js/s3-worker.js), synchronised by virtual-time
// quanta — see js/rpc.js. In Node this uses worker_threads; in the
// browser it uses module Web Workers (host must serve/bundle the
// worker files; the platform integration does this via Vite).

import { PaceController } from './pacing.js';
import { MatrixDecoder } from './matrix.js';
import {
  RPC_PROTOCOL, RA_HZ, S3_HZ, SCI_BASE, SCI_MODEM, SCI_SERIAL1,
  QUEUE_LIMITS, BoundedBytes, latencyStats
} from './rpc.js';
// NOTE: gateway-node.js (node:net/dns) is imported lazily in Node
// only — a static import would break browser module loading.

export { RPC_PROTOCOL, RA_HZ, S3_HZ, SCI_BASE, SCI_MODEM, SCI_SERIAL1 };
export { PaceController, MatrixDecoder };

const GW_METHODS = new Set(['scan', 'connect', 'send', 'available', 'recv', 'close', 'dns', 'udpBegin', 'udpPoll', 'udpSend', 'udpClose', 'tlsConnect', 'serverListen', 'serverAccept', 'serverEnd']);

const isNode = typeof process !== 'undefined' && !!process.versions?.node && typeof Worker !== 'undefined' ? false
  : typeof process !== 'undefined' && !!process.versions?.node;

let WorkerCtor = null;
async function makeWorker(url, name) {
  if (!isNode) {
    return { postMessage: (m) => worker.postMessage(m), terminate: () => worker.terminate(), onmessage: null, _set: (fn) => { worker.onmessage = (e) => fn(e.data); } };
  }
  if (!WorkerCtor) {
    const wt = await import('node:worker_threads');
    WorkerCtor = wt.Worker;
  }
  const worker = new WorkerCtor(new URL(url), { type: 'module' });
  return {
    postMessage: (m) => worker.postMessage(m),
    terminate: () => worker.terminate(),
    _set: (fn) => worker.on('message', fn)
  };
}
// Browser path needs a real Worker; construct directly there.
function makeBrowserWorker(url) {
  // Resolve against the ORIGIN, not the ambient base: inside a blob
  // or bundled worker the base URL is a blob:/chunk URL and an
  // absolute-path Worker URL fails to construct ("not a valid URL",
  // proven live 2026-12-12). Origin-absolute http(s) always resolves.
  const abs = new URL(url, (typeof self !== 'undefined' && self.location?.origin) ? self.location.origin + '/' : undefined).href;
  const worker = new Worker(abs, { type: 'module' });
  return {
    postMessage: (m) => worker.postMessage(m),
    terminate: () => worker.terminate(),
    _set: (fn) => { worker.onmessage = (e) => fn(e.data); }
  };
}

const urlOf = (rel) => new URL(rel, import.meta.url);

export class UnoR4BoardSession {
  constructor(opts = {}) {
    this.variant = opts.variant || 'minima';
    this.speed = opts.speed ?? 1;
    this.onSerial = opts.onSerial || (() => {});
    this.onLog = opts.onLog || (() => {});
    this.onEvent = opts.onEvent || (() => {});
    this.enumerateUsbOnStart = opts.enumerateUsb !== false && this.variant === 'minima';
    this.gateway = opts.gateway || null; // Node default resolved in _initWorkers
    this.hasS3 = this.variant === 'wifi' || !!opts.s3Wasm;

    this.pace = new PaceController({ speed: this.speed });
    this.instr = 0;         // RA virtual instruction position
    this.s3Cycles = 0;
    this.wallStart = null;
    this.raBusyMs = 0; this.s3BusyMs = 0;
    this.raWallMs = 0; this.s3WallMs = 0;
    this.faultPc = null;
    this.matrix = new MatrixDecoder();

    this.modemTxQ = new BoundedBytes(QUEUE_LIMITS.modemTxBytes); // RA->S3 pending
    this.modemRxQ = new BoundedBytes(QUEUE_LIMITS.modemRxBytes); // S3->RA pending
    this.rpcWall = [];      // wall ms per modem command
    this.rpcVirtual = [];   // virtual ms per modem command (req->reply stamp)
    this.rpcEvents = [];
    this.serialTail = '';   // last user-serial text (bounded)
    this.lastPoll = null;
    this._pollWaiters = [];
    this._closed = false;
    this._timer = null;
    this._readyResolve = null;
    this.ready = new Promise((res) => { this._readyResolve = res; });

    this._opts = opts;
    this._initWorkers(opts).catch((e) => { this.onLog('session init failed: ' + (e.stack || e)); this._readyResolve && this._readyResolve(this); });
  }

  async _initWorkers(opts) {
    if (isNode && !this.gateway) {
      const { NodeGateway } = await import('./gateway-node.js');
      this.gateway = new NodeGateway();
    }
    const glueUrl = opts.glueUrl || urlOf('../pkg/uno_r4_minima_wasm.js').href;
    const wasmUrl = opts.wasmUrl || urlOf('../pkg/uno_r4_minima_wasm_bg.wasm').href;
    let wasmBytes;
    if (opts.wasmBytes) wasmBytes = opts.wasmBytes;
    else if (isNode) { const fs = await import('node:fs'); wasmBytes = fs.readFileSync(new URL(wasmUrl)).buffer; }
    else wasmBytes = await (await fetch(wasmUrl)).arrayBuffer();

    const raUrl = opts.raWorkerUrl || urlOf('./ra-worker.js').href;
    this.ra = isNode ? await makeWorker(raUrl, 'ra') : makeBrowserWorker(raUrl);
    this.ra._set((m) => this._onRa(m));
    this.ra.postMessage({
      type: 'init', glueUrl,
      wasm: wasmBytes,
      firmware: opts.firmware ? new Uint8Array(opts.firmware) : new Uint8Array(0),
      appBase: opts.appBase ?? 0x4000
    });

    if (this.hasS3) {
      const s3Url = opts.s3WorkerUrl || urlOf('./s3-worker.js').href;
      this.s3 = isNode ? await makeWorker(s3Url, 's3') : makeBrowserWorker(s3Url);
      this.s3._set((m) => this._onS3(m));
      let s3Bytes = opts.s3Wasm;
      if (s3Bytes && typeof s3Bytes === 'string') {
        s3Bytes = isNode
          ? (await import('node:fs')).readFileSync(s3Bytes).buffer
          : await (await fetch(s3Bytes)).arrayBuffer();
      }
      this.s3.postMessage({
        type: 'init', wasm: s3Bytes ? new Uint8Array(s3Bytes) : null,
        board: opts.s3Board || 'none', flashMb: opts.s3FlashMb ?? 4,
        firmware: (opts.s3Firmware || []).map((f) => ({ kind: f.kind, data: new Uint8Array(f.data) })),
        mac: opts.mac
      });
    }
    this._raReady = false; this._s3Ready = !this.hasS3;
    this._maybeReady();
  }

  _maybeReady() {
    if (this._raReady && this._s3Ready && !this._readyDone) {
      this._readyDone = true;
      this.wallStart = performance.now();
      this.pace.anchor(this.wallStart, this.instr);
      if (this.enumerateUsbOnStart) this.ra.postMessage({ type: 'enumerateUsb' });
      this._startLoop();
      this._readyResolve(this);
    }
  }

  _startLoop() {
    this._timer = setInterval(() => this._tick(), 2);
    if (this._timer.unref) this._timer.unref();
  }

  _tick() {
    if (this._closed || !this._readyDone) return;
    const now = performance.now();
    const target = this.pace.targetAt(now);
    // Backpressure: if modem bytes are piling up, hold the RA guest at
    // a slice boundary rather than growing queues (counted in stats).
    if (this.modemTxQ.length >= QUEUE_LIMITS.modemTxBytes * 0.9) { this._bpTicks = (this._bpTicks || 0) + 1; return; }
    // One in-flight slice per worker: bursts are synchronous in the
    // worker, so queueing runUntil faster than completion lets the
    // backlog (and modem reply latency) grow without bound.
    if (!this._raInFlight && target > this.instr) {
      this._raInFlight = true;
      this.ra.postMessage({ type: 'runUntil', target });
    }
    if (this.hasS3 && !this._s3InFlight) {
      this._s3InFlight = true;
      const vSec = this.instr / RA_HZ;
      this.s3.postMessage({ type: 'runUntil', targetCycles: Math.floor(vSec * S3_HZ) });
    }
  }

  _onRa(m) {
    switch (m.type) {
      case 'ready':
        this._raReady = true; this.boardInfo = m.boardInfo; this._maybeReady(); break;
      case 'slice': {
        this._raInFlight = false;
        this.instr = m.instr;
        // Kick the next slice immediately when behind pace: waiting
        // for the 2ms tick would idle the worker between bursts and
        // cap sustained MIPS below the 48MIPS realtime floor.
        queueMicrotask(() => this._tick());
        this.raBusyMs = m.busyMs; this.raWallMs += m.wallMs || 0;
        if (m.fault !== null && m.fault !== undefined) this.faultPc = m.fault;
        if (m.serialUsb && m.serialUsb.length) this._serial(m.serialUsb, 'usb');
        if (m.sci) for (const [ch, bytes] of Object.entries(m.sci)) this._serial(bytes, 'sci' + ch);
        if (m.modemTx && m.modemTx.length) {
          const bytes = new Uint8Array(m.modemTx);
          if (!this.modemTxQ.push(bytes)) this.onLog(`modemTx queue full, dropped ${bytes.length}B`);
          this._flushModemToS3();
        }
        break;
      }
      case 'pollResult':
        this.lastPoll = m;
        this.matrix.feedWords(m.matrix || [], this.virtualSec() * 1000);
        for (const w of this._pollWaiters.splice(0)) w(m);
        break;
      case 'buttonResult': break;
      case 'log': this.onLog('ra: ' + m.text); break;
    }
  }

  _onS3(m) {
    switch (m.type) {
      case 'ready': this._s3Ready = true; this.s3Hz = m.hz; this._maybeReady(); break;
      case 'slice': this._s3InFlight = false; this.s3Cycles = m.cycles; this.s3BusyMs = m.busyMs; queueMicrotask(() => this._tick()); break;
      case 'console': break;
      case 'modemTx': {
        const bytes = new Uint8Array(m.bytes);
        const reqV = m.reqVtimeUs || 0;
        const vNowUs = (this.instr / RA_HZ) * 1e6;
        // Virtual RPC latency: request stamp -> reply stamp.
        this.rpcVirtual.push(Math.max(0, (vNowUs - reqV) / 1000));
        if (this.rpcVirtual.length > 8192) this.rpcVirtual.splice(0, 4096);
        if (!this.modemRxQ.push(bytes)) this.onLog(`modemRx queue full, dropped ${bytes.length}B`);
        // Replies are consumed by the RA guest at its next slice.
        const all = this.modemRxQ.takeAll();
        if (all.length) this.ra.postMessage({ type: 'injectModem', bytes: all });
        break;
      }
      case 'rpc':
        this.rpcWall.push(m.wallMs || 0);
        if (this.rpcWall.length > 8192) this.rpcWall.splice(0, 4096);
        this.rpcEvents.push(m);
        if (this.rpcEvents.length > 512) this.rpcEvents.shift();
        break;
      case 'gwCall': this._gwCall(m); break;
      case 'log': this.onLog('s3: ' + m.text); break;
    }
  }

  async _gwCall(m) {
    const gw = this.gateway;
    const reply = (ok, value, error) => this.s3.postMessage({ type: 'gwResult', id: m.id, ok, value, error });
    // Method whitelist: the S3 worker is our own code, but the RPC
    // surface must never become a generic host-object dispatch
    // (e.g. method='closeAll' or 'constructor' must not resolve).
    if (!gw || !GW_METHODS.has(m.method) || typeof gw[m.method] !== 'function') {
      return reply(false, null, 'gateway method not allowed: ' + m.method);
    }
    try {
      const v = await gw[m.method](...m.args);
      reply(true, v);
    } catch (e) {
      reply(false, null, String(e && e.message || e));
    }
  }

  _flushModemToS3() {
    if (!this.hasS3) return;
    const all = this.modemTxQ.takeAll();
    if (!all.length) return;
    // Virtual timestamp of this flush = current RA virtual position.
    const vtimeUs = Math.floor((this.instr / RA_HZ) * 1e6);
    this.s3.postMessage({ type: 'modemRx', bytes: all, vtimeUs });
  }

  _serial(bytes, channel) {
    if (!bytes.length) return;
    const text = new TextDecoder().decode(new Uint8Array(bytes));
    this.serialTail = (this.serialTail + text).slice(-QUEUE_LIMITS.serialRingBytes);
    try { this.onSerial(text, channel); } catch {}
  }

  /* ---------------- public controls ---------------- */

  virtualSec() { return this.instr / RA_HZ; }

  setSpeed(speed) {
    this.speed = speed;
    this.pace.setSpeed(speed, performance.now(), this.instr);
  }

  /** Inject user RX. Minima: USB-CDC bulk OUT (needs enumeration,
   *  which runs on start) — falls back to SCI Serial1 channel if the
   *  caller passes {channel:'sci2'}. WiFi: variant Serial is SCI9. */
  injectSerial(data, { channel } = {}) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
    if (channel === 'sci1' || channel === 'sci2' || channel === 'sci3') {
      const ch = { sci1: 1, sci2: 2, sci3: 3 }[channel];
      this.ra.postMessage({ type: 'injectSci', channel: ch, bytes });
    } else if (channel === 'modem') {
      this.s3 && this.s3.postMessage({ type: 'modemRx', bytes, vtimeUs: Math.floor(this.virtualSec() * 1e6) });
    } else if (this.variant === 'minima' && !channel) {
      this.ra.postMessage({ type: 'injectSerial', bytes });
    } else {
      // WiFi user Serial (_UART1_ on UNOWIFIR4, pins D22/D23) is SCI9
      // in the FSP config — proven by trace (SCAN-BEGIN lands on sci9).
      this.ra.postMessage({ type: 'injectSci', channel: 9, bytes });
    }
  }

  setAnalog(channel, value14) { this.ra.postMessage({ type: 'adc', channel, value: value14 }); }
  /** Drive a digital input level (PIDR): pin = Arduino D/A number. */
  setPinInput(pin, level) { this.ra.postMessage({ type: 'pinInput', pin, level: !!level }); }
  buttonPress(line, falling = true) { this.ra.postMessage({ type: 'button', line, falling }); }

  /** Poll pins/DAC/matrix now (resolves with the worker's pollResult). */
  poll() {
    return new Promise((res) => {
      const waiter = (v) => res(v);
      this._pollWaiters.push(waiter);
      this.ra.postMessage({ type: 'poll' });
      setTimeout(() => {
        const i = this._pollWaiters.indexOf(waiter);
        if (i >= 0) { this._pollWaiters.splice(i, 1); res(this.lastPoll); }
      }, 2000);
    });
  }

  /** Current LED-matrix frame: Uint8Array(96) LED-index order. */
  matrixFrame() { return this.matrix.frame(this.virtualSec() * 1000); }

  getStats() {
    const now = performance.now();
    const wallSec = this.wallStart ? (now - this.wallStart) / 1000 : 0;
    const vSec = this.virtualSec();
    return {
      protocol: RPC_PROTOCOL,
      variant: this.variant,
      speed: this.speed,
      instr: this.instr,
      s3Cycles: this.s3Cycles,
      virtualSec: vSec,
      wallSec,
      paceErrorPct: this.pace ? this.pace.errorPct(now, this.instr) : 0,
      paceRatio: wallSec > 0 ? vSec / wallSec : 0,
      rpcWallMs: latencyStats(this.rpcWall),
      rpcVirtualMs: latencyStats(this.rpcVirtual),
      rpcEvents: this.rpcEvents.slice(-8),
      queues: {
        modemTxBytes: this.modemTxQ.length,
        modemRxBytes: this.modemRxQ.length,
        modemTxDropped: this.modemTxQ.dropped,
        modemRxDropped: this.modemRxQ.dropped,
        backpressureTicks: this._bpTicks || 0
      },
      cpu: {
        raBusyMs: this.raBusyMs,
        s3BusyMs: this.s3BusyMs,
        raBusyPct: wallSec > 0 ? (this.raBusyMs / 1000 / wallSec) * 100 : 0,
        s3BusyPct: wallSec > 0 ? (this.s3BusyMs / 1000 / wallSec) * 100 : 0
      },
      faultPc: this.faultPc,
      serialTail: this.serialTail
    };
  }

  async close() {
    this._closed = true;
    if (this._timer) clearInterval(this._timer);
    try { this.ra && this.ra.postMessage({ type: 'close' }); this.ra && this.ra.terminate(); } catch {}
    try { this.s3 && this.s3.postMessage({ type: 'close' }); this.s3 && this.s3.terminate(); } catch {}
    if (this.gateway && this.gateway.closeAll) { try { this.gateway.closeAll(); } catch {} }
  }
}

/** Minima-only convenience (no S3 worker). */
export function createMinimaSession(opts = {}) {
  return new UnoR4BoardSession({ variant: 'minima', ...opts });
}
/** WiFi convenience: RA4M1 + ESP32-S3 coprocessor workers. */
export function createWifiSession(opts = {}) {
  return new UnoR4BoardSession({ variant: 'wifi', ...opts });
}

// rpc.js — uno-r4-rpc/1: the quantum-sync link between the RA4M1 worker,
// the ESP32-S3 worker, and the host session facade.
//
// Design (pinned for @danish9661/uno-r4-emulator 0.2.x):
//  - Separate workers/threads: RA4M1 (Rust WASM, global state — one
//    instance per worker by construction) and ESP32-S3 (esp32sim WASM)
//    never share a thread.
//  - Quantum sync: the host pace loop sends each worker a `runUntil`
//    target in *virtual* cycles. The RA worker executes in slices of
//    RA_QUANTUM cycles, flushing SCI/USB output after every slice; the
//    S3 worker catches up to the same virtual timestamp. RPC replies
//    are consumed by the RA guest at the next slice boundary. No
//    per-cycle lockstep, no shared locks.
//  - Every byte crossing the modem link carries the *virtual*
//    timestamp of the slice that produced it, so round-trip latency
//    is measurable in virtual time as well as wall time.
//  - Bounded queues both ways (byte credits): if the host falls
//    behind, the RA worker stalls at a slice boundary instead of
//    growing memory. Backpressure is reported in session stats.

export const RPC_PROTOCOL = 'uno-r4-rpc/1';

export const RA_HZ = 48e6;        // RA4M1 @ 48 MHz (engine instruction clock)
export const S3_HZ = 240e6;       // ESP32-S3 @ 240 MHz (esp32sim cpu_hz)
export const RA_QUANTUM = 48_000; // instr per slice ≈ 1 ms virtual
export const S3_SLICE = 2_000_000; // esp32sim cycles per run call (≈8.3 ms virtual)

// SCI bases (RA4M1): 0x40070000 + ch*0x20.
export const SCI_BASE = (ch) => 0x4007_0000 + ch * 0x20;
export const SCI_MODEM = 1; // WiFi variant: Serial2/_UART3_ -> P501/P502 -> SCI1
export const SCI_SERIAL1 = 2; // Minima Serial1 (D0/D1) proven on SCI2

export const QUEUE_LIMITS = {
  modemTxBytes: 1 << 20,   // RA -> host -> S3 in flight
  modemRxBytes: 1 << 20,   // S3 replies awaiting RA injection
  gwInFlight: 64,          // gateway RPC calls
  serialRingBytes: 1 << 16 // host-side user-serial ring kept for polling
};

/** Bounded byte queue with byte-credit backpressure. */
export class BoundedBytes {
  constructor(limit) {
    this.limit = limit;
    this.chunks = [];
    this.bytes = 0;
    this.dropped = 0;
  }
  push(u8) {
    if (this.bytes + u8.length > this.limit) { this.dropped += u8.length; return false; }
    this.chunks.push(u8);
    this.bytes += u8.length;
    return true;
  }
  takeAll() {
    if (!this.chunks.length) return new Uint8Array(0);
    if (this.chunks.length === 1) {
      // Single-chunk fast path: hand over the chunk itself instead of
      // copying it. Ownership contract for push()ers: arrays pushed
      // here are never mutated after push (index.js creates a fresh
      // array per modem message), and takeAll drops the queue's only
      // reference — the returned array is exclusively the caller's.
      const out = this.chunks[0];
      this.chunks.length = 0;
      this.bytes = 0;
      return out;
    }
    const out = new Uint8Array(this.bytes);
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.length; }
    this.chunks.length = 0;
    this.bytes = 0;
    return out;
  }
  get length() { return this.bytes; }
}

/** Percentile over a latency sample array (ms). */
export function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.floor(p * sorted.length));
  return sorted[i];
}

export function latencyStats(samples) {
  if (!samples.length) return { count: 0, p50: 0, p95: 0, max: 0 };
  const s = [...samples].sort((a, b) => a - b);
  return {
    count: s.length,
    p50: percentile(s, 0.5),
    p95: percentile(s, 0.95),
    max: s[s.length - 1]
  };
}

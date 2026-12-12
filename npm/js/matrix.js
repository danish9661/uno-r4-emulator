// matrix.js — 12x8 charlieplex LED-matrix decode for UNO R4 WiFi/Minima.
//
// The matrix is NOT a chip peripheral: firmware bit-bangs GPIO through
// 11 rails (MP table). The engine exposes port snapshots
// (`matrix_trace_take()` → words of 12 ports, settled PCNTR1 layout:
// PDR low half, PODR high half). This module decodes snapshots/trace
// words into the Arduino_LED_Matrix 96-LED index space (the same
// mapping the engine demo proves against bare-metal smiley + Arduino
// heart firmware), with ~150 ms persistence like the demo.
//
// LED index k: x = k/8 (0..11 columns), y = k%8 (0..7 rows).
// For index-space consumers (platforms that render by LED index,
// e.g. Arduino_LED_Matrix.loadFrame words) `frameWordsFromBitmap`
// converts a 96-bit frame in index order to the library's 3 words
// (bit-reversed per the demo's HEART constant derivation: library
// word bit (31-b) holds LED 32*w+b... see `libraryWords`).

// Rail pairs per column anode index (demo MP table).
export const MP = [[0,3],[0,4],[0,11],[0,12],[0,13],[0,15],[2,4],[2,5],[2,6],[2,12],[2,13]];
// Arduino_LED_Matrix finger pairs in header order (96 LEDs).
export const PINS = [[7,3],[3,7],[7,4],[4,7],[3,4],[4,3],[7,8],[8,7],[3,8],[8,3],
  [4,8],[8,4],[7,0],[0,7],[3,0],[0,3],[4,0],[0,4],[8,0],[0,8],
  [7,6],[6,7],[3,6],[6,3],[4,6],[6,4],[8,6],[6,8],[0,6],[6,0],
  [7,5],[5,7],[3,5],[5,3],[4,5],[5,4],[8,5],[5,8],[0,5],[5,0],
  [6,5],[5,6],[7,1],[1,7],[3,1],[1,3],[4,1],[1,4],[8,1],[1,8],
  [0,1],[1,0],[6,1],[1,6],[5,1],[1,5],[7,2],[2,7],[3,2],[2,3],
  [4,2],[2,4],[8,2],[2,8],[0,2],[2,0],[6,2],[2,6],[5,2],[2,5],
  [1,2],[2,1],[7,10],[10,7],[3,10],[10,3],[4,10],[10,4],[8,10],
  [10,8],[0,10],[10,0],[6,10],[10,6],[5,10],[10,5],[1,10],[10,1],
  [2,10],[10,2],[7,9],[9,7],[3,9],[9,3],[4,9],[9,4]];

const outHi = (word, bit) => (((word & 0xFFFF) >> bit) & 1) !== 0 && (((word >>> 16) >> bit) & 1) !== 0;
const outLo = (word, bit) => (((word & 0xFFFF) >> bit) & 1) !== 0 && (((word >>> 16) >> bit) & 1) === 0;

/**
 * Decode one traced snapshot group (12 port words, settled layout)
 * into the set of LED indices lit in that instant.
 */
export function decodeSnapshot(words12) {
  const lit = [];
  const pv = (port) => words12[port] || 0;
  for (let k = 0; k < 96; k++) {
    const [af, cf] = PINS[k];
    const a = pv(MP[af][0]), ab = MP[af][1];
    const c = pv(MP[cf][0]), cb = MP[cf][1];
    if (outHi(a, ab) && outLo(c, cb)) lit.push(k);
  }
  return lit;
}

/** Decode a `matrix_trace_take()` word stream (groups of 12). */
export function decodeTrace(words) {
  const seen = new Set();
  for (let s = 0; s + 12 <= words.length; s += 12) {
    for (const k of decodeSnapshot(words.slice(s, s + 12))) seen.add(k);
  }
  return [...seen].sort((a, b) => a - b);
}

/**
 * Stateful frame decoder with persistence (demo behaviour): feed it
 * snapshots as they arrive; `frame(nowMs)` returns the 96-bit bitmap
 * (Uint8Array(96) of 0/1 in LED-index order) still within holdMs.
 */
export class MatrixDecoder {
  constructor(holdMs = 150) {
    this.holdMs = holdMs;
    this.last = new Float64Array(96).fill(-1e9);
  }
  feedWords(words, nowMs) {
    for (const k of decodeTrace(words)) this.last[k] = nowMs;
  }
  feedSnapshot(words12, nowMs) {
    for (const k of decodeSnapshot(words12)) this.last[k] = nowMs;
  }
  frame(nowMs) {
    const out = new Uint8Array(96);
    for (let k = 0; k < 96; k++) out[k] = nowMs - this.last[k] < this.holdMs ? 1 : 0;
    return out;
  }
  litCount(nowMs) { return this.frame(nowMs).reduce((a, b) => a + b, 0); }
}

/**
 * Convert an index-ordered 96-bit bitmap to Arduino_LED_Matrix
 * library words: LED index 32*w+b maps to word w bit b, then each
 * word is bit-reversed (the library ISR reverses; the demo's HEART
 * constant is stored in that reversed form).
 */
export function libraryWords(bitmap96) {
  const words = [0, 0, 0];
  for (let w = 0; w < 3; w++) {
    let v = 0;
    for (let b = 0; b < 32; b++) if (bitmap96[w * 32 + b]) v |= (1 << (31 - b));
    words[w] = v >>> 0;
  }
  return words;
}

// build.mjs — reproduce the npm package artifacts from a clean checkout:
//   1. cargo build the Minima WASM (release, wasm32-unknown-unknown)
//   2. wasm-bindgen (web target) into npm/pkg/
//   3. copy vendored proof firmware core/blinky/r4*.bin into npm/fw/
// Requires: cargo (wasm32 target installed), wasm-bindgen CLI matching
// Cargo.lock (0.2.128), node. Run from the repo root or npm/:
//   node npm/scripts/build.mjs
// ESP32-S3 side is NOT built here: esp32sim.wasm is an external
// dependency (peer, >= esp32sim 0.4.0 workspace) supplied by the host
// at session creation (opts.s3Wasm). See README "ESP32-S3 dependency".

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const npmDir = path.resolve(here, '..');
const root = path.resolve(npmDir, '..');
const pkgDir = path.join(npmDir, 'pkg');
const fwDir = path.join(npmDir, 'fw');

const run = (cmd, args) => {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
};

run('cargo', ['build', '-p', 'uno-r4-minima-wasm', '--target', 'wasm32-unknown-unknown', '--release']);
fs.mkdirSync(pkgDir, { recursive: true });
run(process.env.WASM_BINDGEN || 'wasm-bindgen', [
  path.join(root, 'target/wasm32-unknown-unknown/release/uno_r4_minima_wasm.wasm'),
  '--out-dir', pkgDir, '--target', 'web'
]);

fs.mkdirSync(fwDir, { recursive: true });
const bins = fs.readdirSync(path.join(root, 'core/blinky')).filter((f) => /^r4.*\.bin$/.test(f));
for (const b of bins) fs.copyFileSync(path.join(root, 'core/blinky', b), path.join(fwDir, b));
console.log(`npm/pkg: ${fs.readdirSync(pkgDir).join(', ')}`);
console.log(`npm/fw: ${bins.length} firmware images`);
for (const f of fs.readdirSync(pkgDir)) {
  const p = path.join(pkgDir, f);
  console.log(`  ${f} ${fs.statSync(p).size} bytes`);
}

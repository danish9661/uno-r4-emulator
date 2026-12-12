// gateway-node.js — host-side gateway for the modem coprocessor,
// Node edition: real TCP sockets + DNS, virtual WiFi scan results.
// Browsers cannot open raw TCP; browser hosts pass their own gateway
// object with the same shape (see UnoR4BoardSession options.gateway):
//   { scan(), connect(sock, host, port), send(sock, bytes),
//     available(sock), recv(sock, max), close(sock), dns(host) }
// All methods may be async. `recv` returns a Uint8Array (possibly
// empty); `available` returns bytes buffered at the gateway.

import net from 'node:net';
import dns from 'node:dns/promises';

export class NodeGateway {
  constructor({ scanResults } = {}) {
    this.scanResults = scanResults || [
      { ssid: 'test-ssid', bssid: '11:22:33:44:55:66', rssi: -55, channel: 6, encryption: 'WPA2' },
      { ssid: 'open-net', bssid: 'AA:BB:CC:DD:EE:01', rssi: -70, channel: 1, encryption: 'open' }
    ];
    this.sockets = new Map(); // sock -> {net.Socket, buf:[] chunks, len}
  }

  async scan() { return this.scanResults; }
  async dns(host) {
    try { return await dns.lookup(host).then((r) => r.address); }
    catch { return /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : null; }
  }
  connect(sock, host, port) {
    return new Promise((resolve) => {
      const s = net.createConnection({ host, port });
      const st = { s, chunks: [], len: 0, err: false };
      s.on('data', (d) => { st.chunks.push(new Uint8Array(d)); st.len += d.length; });
      s.on('error', () => { st.err = true; });
      s.on('close', () => { st.err = true; });
      const timer = setTimeout(() => { done(false); }, 5000);
      const done = (ok) => { clearTimeout(timer); if (ok) this.sockets.set(sock, st); resolve(ok); };
      s.once('connect', () => done(true));
      s.once('error', () => { try { s.destroy(); } catch {} done(false); });
    });
  }
  async send(sock, bytes) {
    const st = this.sockets.get(sock);
    if (!st) throw new Error('send: no socket ' + sock);
    await new Promise((res, rej) => st.s.write(Buffer.from(bytes), (e) => (e ? rej(e) : res())));
  }
  async available(sock) {
    const st = this.sockets.get(sock);
    return st ? st.len : 0;
  }
  async recv(sock, max) {
    const st = this.sockets.get(sock);
    if (!st || st.len === 0) return new Uint8Array(0);
    const out = new Uint8Array(Math.min(max, st.len));
    let o = 0;
    while (o < out.length) {
      const c = st.chunks[0];
      const n = Math.min(c.length, out.length - o);
      out.set(c.subarray(0, n), o);
      o += n;
      if (n === c.length) st.chunks.shift(); else st.chunks[0] = c.subarray(n);
    }
    st.len -= o;
    return out;
  }
  async close(sock) {
    const st = this.sockets.get(sock);
    if (st) { try { st.s.destroy(); } catch {} this.sockets.delete(sock); }
  }
  closeAll() {
    for (const st of this.sockets.values()) { try { st.s.destroy(); } catch {} }
    this.sockets.clear();
  }
}

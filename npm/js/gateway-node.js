// gateway-node.js — host-side gateway for the modem coprocessor,
// Node edition: real TCP sockets + DNS, virtual WiFi scan results.
// Browsers cannot open raw TCP; browser hosts pass their own gateway
// object with the same shape (see UnoR4BoardSession options.gateway):
//   { scan(), connect(sock, host, port), send(sock, bytes),
//     available(sock), recv(sock, max), close(sock), dns(host) }
// All methods may be async. `recv` returns a Uint8Array (possibly
// empty); `available` returns bytes buffered at the gateway.

import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';

export class NodeGateway {
  constructor({ scanResults } = {}) {
    this.scanResults = scanResults || [
      { ssid: 'test-ssid', bssid: '11:22:33:44:55:66', rssi: -55, channel: 6, encryption: 'WPA2' },
      { ssid: 'open-net', bssid: 'AA:BB:CC:DD:EE:01', rssi: -70, channel: 1, encryption: 'open' }
    ];
    this.sockets = new Map(); // sock -> {net.Socket, buf:[] chunks, len}
    this.udpSockets = new Map(); // sock -> {dgram.Socket, queue:[], bytes}
    this.servers = new Map(); // sock -> {srv, pending:[clientStates]}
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
  udpBegin(sock, port, addr) {
    return new Promise((resolve) => {
      const type = addr && addr.includes(':') ? 'udp6' : 'udp4';
      const s = dgram.createSocket({ type, reuseAddr: true });
      const st = { s, queue: [], bytes: 0 };
      s.on('message', (data, rinfo) => {
        // Bounded queue: excess datagrams drop (UDP semantics).
        if (st.queue.length >= 64 || st.bytes + data.length > 262144) return;
        st.queue.push({ data: new Uint8Array(data), ip: rinfo.address, port: rinfo.port });
        st.bytes += data.length;
      });
      s.on('error', () => { this.udpSockets.delete(sock); try { s.close(); } catch {} });
      const timer = setTimeout(() => { try { s.close(); } catch {} resolve(false); }, 5000);
      s.once('error', () => { clearTimeout(timer); resolve(false); });
      s.bind(port, addr || undefined, () => {
        clearTimeout(timer);
        if (addr && /^(224\.|239\.|ff)/i.test(addr)) {
          try { s.addMembership(addr); } catch { /* multicast join best-effort */ }
        }
        this.udpSockets.set(sock, st);
        resolve(true);
      });
    });
  }
  async udpPoll(sock) {
    const st = this.udpSockets.get(sock);
    if (!st || !st.queue.length) return null;
    const pkt = st.queue.shift();
    st.bytes -= pkt.data.length;
    return pkt;
  }
  udpSend(sock, host, port, bytes) {
    return new Promise((resolve) => {
      const st = this.udpSockets.get(sock);
      if (!st) return resolve(false);
      st.s.send(Buffer.from(bytes), port, host, (e) => resolve(!e));
    });
  }
  async udpClose(sock) {
    const st = this.udpSockets.get(sock);
    if (st) { try { st.s.close(); } catch {} this.udpSockets.delete(sock); }
  }
  tlsConnect(sock, host, port) {
    return new Promise((resolve) => {
      const s = tls.connect({ host, port, rejectUnauthorized: false });
      const st = { s, chunks: [], len: 0, err: false };
      s.on('data', (d) => { st.chunks.push(new Uint8Array(d)); st.len += d.length; });
      s.on('error', () => { st.err = true; });
      s.on('close', () => { st.err = true; });
      const timer = setTimeout(() => { try { s.destroy(); } catch {} done(false); }, 10000);
      const done = (ok) => { clearTimeout(timer); if (ok) this.sockets.set(sock, st); resolve(ok); };
      s.once('secureConnect', () => done(true));
      s.once('error', () => { try { s.destroy(); } catch {} done(false); });
    });
  }
  serverListen(sock, port) {
    return new Promise((resolve) => {
      const srv = net.createServer();
      const st = { srv, pending: [] };
      srv.on('connection', (c) => {
        const cst = { s: c, chunks: [], len: 0, err: false };
        c.on('data', (d) => { cst.chunks.push(new Uint8Array(d)); cst.len += d.length; });
        c.on('error', () => { cst.err = true; });
        c.on('close', () => { cst.err = true; });
        if (st.pending.length < 16) st.pending.push(cst);
        else c.destroy();
      });
      srv.once('error', () => resolve(false));
      srv.listen(port, '0.0.0.0', () => { this.servers.set(sock, st); resolve(true); });
    });
  }
  async serverAccept(srvSock, clientSock) {
    const st = this.servers.get(srvSock);
    if (!st || !st.pending.length) return false;
    const cst = st.pending.shift();
    this.sockets.set(clientSock, cst);
    return true;
  }
  async serverEnd(sock) {
    const st = this.servers.get(sock);
    if (st) { try { st.srv.close(); } catch {} this.servers.delete(sock); }
  }
  closeAll() {
    for (const st of this.sockets.values()) { try { st.s.destroy(); } catch {} }
    this.sockets.clear();
    for (const st of this.udpSockets.values()) { try { st.s.close(); } catch {} }
    this.udpSockets.clear();
    for (const st of this.servers.values()) { try { st.srv.close(); } catch {} }
    this.servers.clear();
  }
}

// modem.js — ESP32-S3 coprocessor model for the UNO R4 WiFi modem link.
//
// The real hardware pair is: RA4M1 sketch (ArduinoCore-renesas 1.6.0,
// WiFiS3 library, ModemClass) <-> ESP32-S3 coprocessor firmware speaking
// AT-style `+COMMAND` frames over UART (Serial2 = _UART3_ = SCI1 on
// P501/P502, 115200 baud). No coprocessor firmware binary ships in
// ArduinoCore-renesas 1.6.0 or in esp32sim, so this package implements
// the S3-side protocol endpoint here (protocol version uno-r4-rpc/1
// over the wire format below) and runs a real esp32sim ESP32-S3
// instance alongside it in the same worker. If/when Arduino publishes
// the S3 firmware image, it can be loaded into that esp32sim instance
// (opts.s3Firmware) and this model retired for the guest-executed path.
//
// Wire format (from WiFiS3 Modem.cpp buf_read — reproduced exactly):
//   request : "AT+CMD\r\n" | "AT+CMD=arg,…\r\n" | "AT+CMD?\r\n"
//             (+CLIENTSEND is followed by exactly <size> raw bytes)
//   response: "+CMD: <data>\r\nOK\r\n"        (spaces trimmed by guest)
//             "+CMD: <len>|<bytes>OK\r\n"     (sized/binary-safe form)
//             "OK\r\n" | "ERROR\r\n"          (passthrough replies)
// Guest timeouts are generous (10 s virtual default), and every
// response here is generated at a slice boundary with the virtual
// timestamp of the request that triggered it.

const enc = new TextEncoder();
const dec = new TextDecoder();
const u8 = (s) => enc.encode(s);
const CRLF = '\r\n';

// Guest-triggerable bounds (a malformed sketch must not OOM the S3
// worker or exhaust host sockets): unterminated lines, CLIENTSEND
// payloads and concurrent sockets are all capped; excess is answered
// ERROR (guest takes its failure path) instead of buffering forever.
export const MODEM_LIMITS = { maxLine: 65536, maxPayload: 262144, maxSockets: 64 };

function ok(cmd, data = '') {
  return u8(`+${cmd}: ${data}${CRLF}OK${CRLF}`);
}
function err() {
  return u8(`ERROR${CRLF}`);
}
function sized(cmd, bytes) {
  // "+CMD: <len>|<raw>OK\r\n" — the guest's Sized state consumes
  // exactly <len> bytes then expects OK.
  const head = u8(`+${cmd}: ${bytes.length}|`);
  const tail = u8(`OK${CRLF}`);
  const out = new Uint8Array(head.length + bytes.length + tail.length);
  out.set(head, 0); out.set(bytes, head.length); out.set(tail, head.length + bytes.length);
  return out;
}

/**
 * WifiS3ModemServer — feed() guest bytes, get coprocessor bytes back.
 *
 * ops (all async; in the S3 worker these are RPCs to the host gateway):
 *   scan()                       -> [{ssid,bssid,rssi,channel,encryption}]
 *   connect(sock, host, port)    -> bool
 *   send(sock, bytes)            -> void
 *   available(sock)              -> number (bytes waiting at gateway)
 *   recv(sock, max)              -> Uint8Array (up to max bytes; may be empty)
 *   close(sock)                  -> void
 *   dns(host)                    -> string|null
 * onTx(bytes, reqVtimeUs)        -> emit reply bytes toward the RA guest
 * onEvent(evt)                   -> observability (rpc latency, ops)
 */
export class WifiS3ModemServer {
  constructor(ops, { onTx, onEvent, mac = 'AA:BB:CC:DD:EE:FF', localIp = '192.168.1.50' } = {}) {
    this.ops = ops;
    this.onTx = onTx || (() => {});
    this.onEvent = onEvent || (() => {});
    this.mac = mac;
    this.localIp = localIp;
    this.buf = [];            // received byte chunks not yet parsed
    this.bufLen = 0;
    this.payloadExpect = 0;   // bytes of CLIENTSEND payload still owed
    this.payloadFor = null;   // {sock, vtimeUs}
    this.sockets = new Map(); // sock -> {host, port, rx:Uint8Array(consumed buffer)}
    this.nextSock = 0;
    this.staConnected = false;
    this.ssid = '';
    this.softap = false;
    this.pending = 0;         // async ops in flight (diagnostics)
    this.busy = false;        // one command at a time (sequential modem)
    this.lastVtimeUs = 0;
  }

  feed(bytes, vtimeUs = 0) {
    if (bytes.length) { this.buf.push(bytes); this.bufLen += bytes.length; }
    this.lastVtimeUs = vtimeUs;
    this.pump();
  }

  take(n) {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const c = this.buf[0];
      const need = Math.min(c.length, n - o);
      out.set(c.subarray(0, need), o);
      o += need;
      if (need === c.length) this.buf.shift(); else this.buf[0] = c.subarray(need);
    }
    this.bufLen -= n;
    return out;
  }

  // Sequential pump: at most one command (or CLIENTSEND payload) is in
  // flight, matching the real coprocessor firmware and bounding
  // pipelined-guest work to one gateway op at a time.
  pump() {
    if (this.busy) return;
    const reqV = this.lastVtimeUs || 0;
    if (this.payloadExpect > 0) {
      if (this.bufLen < this.payloadExpect) return;
      const payload = this.take(this.payloadExpect);
      const { sock, vtimeUs: pReqV } = this.payloadFor;
      this.payloadExpect = 0; this.payloadFor = null;
      this.busy = true;
      this.track((async () => {
        if (this.payloadKind === 'udp') {
          const st = this.sockState(sock);
          st.txBuf.push(payload);
          st.txLen += payload.length;
          if (st.txLen > MODEM_LIMITS.maxPayload) { st.txBuf = []; st.txLen = 0; this.onTx(err(), pReqV); }
          else this.onTx(u8(`OK${CRLF}`), pReqV);
          return;
        }
        if (this.payloadKind === 'discard') { this.onTx(u8(`OK${CRLF}`), pReqV); return; }
        if (this.payloadKind === 'server') {
          const st = this.sockState(sock);
          const client = st.lastClient;
          if (client === null || client === undefined) { this.onTx(err(), pReqV); return; }
          try { await this.ops.send(client, payload); this.onTx(u8(`OK${CRLF}`), pReqV); }
          catch { this.onTx(err(), pReqV); }
          return;
        }
        if (this.payloadKind === 'hci') {
          try { await this.ops.bleHciWrite(payload); this.onTx(u8(`OK${CRLF}`), pReqV); }
          catch { this.onTx(err(), pReqV); }
          return;
        }
        try { await this.ops.send(sock, payload); this.onTx(u8(`OK${CRLF}`), pReqV); }
        catch { this.onTx(err(), pReqV); }
      })().finally(() => { this.busy = false; this.payloadKind = 'tcp'; this.pump(); }));
      return;
    }
    let nl = -1;
    {
      let off = 0;
      for (const c of this.buf) {
        const i = c.indexOf(10);
        if (i >= 0) { nl = off + i; break; }
        off += c.length;
      }
    }
    if (nl < 0) {
      if (this.bufLen > MODEM_LIMITS.maxLine) {
        this.buf.length = 0; this.bufLen = 0;
        this.onTx(err(), reqV);
        this.onEvent({ op: 'line-too-long', vtimeUs: reqV });
      }
      return;
    }
    if (nl > MODEM_LIMITS.maxLine) {
      this.take(nl + 1);
      this.onTx(err(), reqV);
      this.onEvent({ op: 'line-too-long', vtimeUs: reqV });
      this.pump();
      return;
    }
    const line = dec.decode(this.take(nl + 1)).replace(/\r?\n$/, '');
    this.busy = true;
    this.track(this.handleLine(line, reqV).finally(() => { this.busy = false; this.pump(); }));
  }

  track(p) {
    this.pending++;
    Promise.resolve(p).finally(() => { this.pending--; });
  }

  reply(cmd, data, reqV) { this.onTx(ok(cmd, data), reqV); }
  replySized(cmd, bytes, reqV) { this.onTx(sized(cmd, bytes), reqV); }
  replyErr(reqV) { this.onTx(err(), reqV); }

  sockState(sock) {
    if (!this.sockets.has(sock)) {
      this.sockets.set(sock, {
        host: '', port: 0, rx: new Uint8Array(0),
        udp: null, txBuf: [], txLen: 0, txDest: null,
        server: null, lastClient: null, tls: false
      });
    }
    return this.sockets.get(sock);
  }

  udpState(sock) {
    const st = this.sockState(sock);
    if (!st.udp) st.udp = { queue: [], current: null, offset: 0, localPort: 0, localAddr: '', lastRemote: null };
    return st.udp;
  }

  async udpNext(sock) {
    const u = this.udpState(sock);
    if (u.current) return u.current;
    const pkt = await this.ops.udpPoll(sock);
    if (!pkt) return null;
    u.current = { data: new Uint8Array(pkt.data), ip: pkt.ip || '0.0.0.0', port: pkt.port || 0 };
    u.offset = 0;
    u.lastRemote = { ip: u.current.ip, port: u.current.port };
    return u.current;
  }

  async handleLine(line, reqV) {
    const m = /^AT(?:\+([A-Z0-9]+))?(?:([?&=])(.*))?$/.exec(line);
    if (!m) { this.replyErr(reqV); return; }
    const cmd = m[1] || '';
    const sep = m[2] || '';
    const arg = m[3] || '';
    const args = arg ? arg.split(',') : [];
    const t0 = Date.now();
    const evt = (extra) => this.onEvent({ cmd, vtimeUs: reqV, wallMs: Date.now() - t0, ...extra });
    try {
      switch (cmd) {
        case '': this.replyErr(reqV); break; // bare AT: guest never sends it bare
        case 'SOFTRESETWIFI':
          this.staConnected = false; this.sockets.clear();
          this.reply(cmd, '', reqV); evt({ op: 'reset' }); break;
        case 'RESET': case 'GMR': case 'EXIT':
          this.reply(cmd, cmd === 'GMR' ? 'uno-r4-wifi-nina 0.4.0' : '', reqV); break;
        case 'GETTIME': this.reply(cmd, '0', reqV); break;
        case 'WIFISCAN': {
          const aps = await this.ops.scan();
          const text = aps.map((a) =>
            `${a.ssid} | ${a.bssid} | ${a.rssi} | ${a.channel} | ${a.encryption}`).join('\r\n');
          this.replySized(cmd, u8(text ? text + '\r\n' : ''), reqV);
          evt({ op: 'scan', aps: aps.length }); break;
        }
        case 'BEGINSTA':
          this.ssid = args[0] || '';
          this.staConnected = true; this.softap = false;
          this.reply(cmd, '', reqV); evt({ op: 'beginSta', ssid: this.ssid }); break;
        case 'BEGINSOFTAP':
          this.softap = true; this.staConnected = true;
          this.reply(cmd, '', reqV); evt({ op: 'beginSoftAP' }); break;
        case 'GETSTATUS': this.reply(cmd, this.staConnected ? '3' : '6', reqV); break;
        case 'DISCONNECT': this.staConnected = false; this.reply(cmd, '', reqV); break;
        case 'RECONNECT': case 'AUTOCONNECT': this.reply(cmd, '', reqV); break;
        case 'WIFIMODE': this.reply(cmd, this.softap ? '2' : '1', reqV); break;
        case 'MACSTA': this.reply(cmd, this.mac, reqV); break;
        case 'MACSOFTAP': this.reply(cmd, this.mac, reqV); break;
        case 'GETSSID': this.reply(cmd, this.ssid, reqV); break;
        case 'GETSOFTAPSSID': this.reply(cmd, this.softap ? this.ssid : '', reqV); break;
        case 'GETBSSID': this.reply(cmd, '11:22:33:44:55:66', reqV); break;
        case 'GETRSSI': this.reply(cmd, '-55', reqV); break;
        case 'IPSTA': case 'IPSOFTAP': this.reply(cmd, this.localIp, reqV); break;
        case 'HOSTNAME': this.reply(cmd, args[0] ? '' : 'uno-r4-wifi', reqV); break;
        case 'GETHOSTBYNAME': {
          const ip = await this.ops.dns(args[0]);
          if (ip) this.reply(cmd, ip, reqV); else this.replyErr(reqV);
          evt({ op: 'dns', host: args[0] }); break;
        }
        case 'BEGINCLIENT': {
          if (this.sockets.size >= MODEM_LIMITS.maxSockets) {
            this.replyErr(reqV); evt({ op: 'sockets-full' }); break;
          }
          const sock = this.nextSock++;
          this.sockState(sock);
          this.reply(cmd, String(sock), reqV); evt({ op: 'beginClient', sock }); break;
        }
        case 'UDPBEGIN': case 'UDPBEGINMULTI': {
          if (this.sockets.size >= MODEM_LIMITS.maxSockets) { this.replyErr(reqV); evt({ op: 'udp-sockets-full' }); break; }
          const sock = this.nextSock++;
          const port = parseInt(args[0], 10);
          const addr = args[1] || '';
          const good = await this.ops.udpBegin(sock, port, addr);
          if (good) {
            const u = this.udpState(sock);
            u.localPort = port; u.localAddr = addr;
            this.reply(cmd, String(sock), reqV);
          } else this.replyErr(reqV);
          evt({ op: 'udpBegin', sock, port }); break;
        }
        case 'UDPSTOP': {
          const sock = parseInt(args[0], 10);
          await this.ops.udpClose(sock).catch(() => {});
          this.sockets.delete(sock);
          this.reply(cmd, '', reqV); evt({ op: 'udpStop', sock }); break;
        }
        case 'UDPBEGINPACKETIP': {
          const [sock, port, ip] = [parseInt(args[0], 10), parseInt(args[1], 10), args[2]];
          this.sockState(sock).txDest = { host: ip, port };
          this.reply(cmd, '', reqV); evt({ op: 'udpBeginPacket', sock, ip, port }); break;
        }
        case 'UDPBEGINPACKETADD': {
          const [sock, port, host] = [parseInt(args[0], 10), parseInt(args[1], 10), args[2]];
          this.sockState(sock).txDest = { host, port };
          this.reply(cmd, '', reqV); evt({ op: 'udpBeginPacket', sock, host, port }); break;
        }
        case 'BEGINPACKETMULTI': {
          const sock = parseInt(args[0], 10);
          const st = this.sockState(sock);
          const addr = st.udp ? st.udp.localAddr : '';
          st.txDest = { host: addr, port: st.udp ? st.udp.localPort : 0 };
          this.reply(cmd, '', reqV); evt({ op: 'udpBeginMulticastPacket', sock }); break;
        }
        case 'UDPENDPACKET': {
          const sock = parseInt(args[0], 10);
          const st = this.sockState(sock);
          const total = st.txLen;
          const bytes = new Uint8Array(total);
          let o = 0;
          for (const c of st.txBuf) { bytes.set(c, o); o += c.length; }
          st.txBuf = []; st.txLen = 0;
          const dest = st.txDest;
          if (!dest) { this.replyErr(reqV); break; }
          const good = await this.ops.udpSend(sock, dest.host, dest.port, bytes).catch(() => false);
          if (good) this.reply(cmd, '', reqV); else this.replyErr(reqV);
          evt({ op: 'udpEndPacket', sock, n: total }); break;
        }
        case 'UDPWRITE': {
          const sock = parseInt(args[0], 10);
          const size = parseInt(args[1], 10);
          if (!Number.isFinite(size) || size < 0 || size > MODEM_LIMITS.maxPayload) {
            this.replyErr(reqV); evt({ op: 'udpWriteTooLarge', sock, size }); break;
          }
          this.payloadExpect = size;
          this.payloadFor = { sock, vtimeUs: reqV };
          this.payloadKind = 'udp';
          evt({ op: 'udpWriteBegin', sock, size }); break;
        }
        case 'UDPPARSE': {
          const sock = parseInt(args[0], 10);
          const cur = await this.udpNext(sock);
          this.reply(cmd, cur ? String(cur.data.length - this.udpState(sock).offset) : '0', reqV);
          evt({ op: 'udpParse', sock, n: cur ? cur.data.length : 0 }); break;
        }
        case 'UDPAVAILABLE': {
          const sock = parseInt(args[0], 10);
          const cur = await this.udpNext(sock);
          this.reply(cmd, cur ? String(cur.data.length - this.udpState(sock).offset) : '0', reqV);
          break;
        }
        case 'UDPREAD': {
          const sock = parseInt(args[0], 10);
          const size = parseInt(args[1], 10);
          const u = this.udpState(sock);
          const cur = await this.udpNext(sock);
          if (!cur) { this.replySized(cmd, new Uint8Array(0), reqV); break; }
          const takeN = Math.min(size, cur.data.length - u.offset);
          const payload = cur.data.subarray(u.offset, u.offset + takeN);
          u.offset += takeN;
          if (u.offset >= cur.data.length) u.current = null;
          this.replySized(cmd, payload, reqV);
          evt({ op: 'udpRead', sock, n: takeN }); break;
        }
        case 'UDPPEEK': {
          const sock = parseInt(args[0], 10);
          const u = this.udpState(sock);
          const cur = await this.udpNext(sock);
          if (!cur || u.offset >= cur.data.length) this.replyErr(reqV);
          else this.reply(cmd, String(cur.data[u.offset]), reqV);
          break;
        }
        case 'UDPFLUSH': {
          const sock = parseInt(args[0], 10);
          const u = this.udpState(sock);
          u.queue = []; u.current = null; u.offset = 0;
          this.reply(cmd, '', reqV); break;
        }
        case 'UDPREMOTEIP': {
          const sock = parseInt(args[0], 10);
          const u = this.udpState(sock);
          const cur = u.current || (await this.udpNext(sock));
          const remote = cur ? { ip: cur.ip } : u.lastRemote;
          if (remote) this.reply(cmd, remote.ip, reqV); else this.replyErr(reqV);
          break;
        }
        case 'UDPREMOTEPORT': {
          const sock = parseInt(args[0], 10);
          const u = this.udpState(sock);
          const cur = u.current || (await this.udpNext(sock));
          const remote = cur ? { port: cur.port } : u.lastRemote;
          if (remote) this.reply(cmd, String(remote.port), reqV); else this.replyErr(reqV);
          break;
        }
        case 'CLIENTCONNECT': case 'CLIENTCONNECTNAME': {
          const [sock, host, port] = [parseInt(args[0], 10), args[1], parseInt(args[2], 10)];
          const good = await this.ops.connect(sock, host, port);
          if (good) { const s = this.sockState(sock); s.host = host; s.port = port; this.reply(cmd, '', reqV); }
          else this.replyErr(reqV);
          evt({ op: 'connect', sock, host, port, good }); break;
        }
        case 'CLIENTSEND': {
          const sock = parseInt(args[0], 10);
          const size = parseInt(args[1], 10);
          if (!Number.isFinite(size) || size < 0 || size > MODEM_LIMITS.maxPayload) {
            this.replyErr(reqV); evt({ op: 'send-too-large', sock, size }); break;
          }
          this.payloadExpect = size;
          this.payloadFor = { sock, vtimeUs: reqV };
          this.payloadKind = 'tcp';
          // pump() (via handleLine's finally) consumes the payload next.
          evt({ op: 'sendBegin', sock, size }); break;
        }
        case 'AVAILABLE': {
          const sock = parseInt(args[0], 10);
          const s = this.sockState(sock);
          const n = s.rx.length + await this.ops.available(sock);
          this.reply(cmd, String(n), reqV); evt({ op: 'available', sock, n }); break;
        }
        case 'CLIENTRECEIVE': {
          const sock = parseInt(args[0], 10);
          const size = parseInt(args[1], 10);
          const s = this.sockState(sock);
          if (s.rx.length === 0) {
            const chunk = await this.ops.recv(sock, size);
            if (chunk && chunk.length) s.rx = chunk;
          }
          const takeN = Math.min(size, s.rx.length);
          const payload = s.rx.subarray(0, takeN);
          s.rx = s.rx.subarray(takeN);
          this.replySized(cmd, payload, reqV);
          evt({ op: 'receive', sock, n: takeN }); break;
        }
        case 'CLIENTCLOSE': {
          const sock = parseInt(args[0], 10);
          await this.ops.close(sock).catch(() => {});
          this.sockets.delete(sock);
          this.reply(cmd, '', reqV); evt({ op: 'close', sock }); break;
        }
        case 'FLUSH': this.reply(cmd, '', reqV); break;
        case 'CLIENTCONNECTED': {
          const sock = parseInt(args[0], 10);
          const s = this.sockets.get(sock);
          this.reply(cmd, s ? '1' : '0', reqV); break;
        }
        case 'CLIENTSTATE': this.reply(cmd, '0', reqV); break;
        case 'REMOTEIP': {
          const s = this.sockets.get(parseInt(args[0], 10));
          this.reply(cmd, s ? s.host : '0.0.0.0', reqV); break;
        }
        case 'REMOTEPORT': {
          const s = this.sockets.get(parseInt(args[0], 10));
          this.reply(cmd, String(s ? s.port : 0), reqV); break;
        }
        case 'SSLBEGINCLIENT': {
          if (this.sockets.size >= MODEM_LIMITS.maxSockets) { this.replyErr(reqV); evt({ op: 'sockets-full' }); break; }
          const sock = this.nextSock++;
          const st = this.sockState(sock);
          st.tls = true;
          this.reply(cmd, String(sock), reqV); evt({ op: 'sslBeginClient', sock }); break;
        }
        case 'SSLCLIENTCONNECT': case 'SSLCLIENTCONNECTNAME': case 'SSLCLIENTCONNECTIP': {
          const [sock, host, port] = [parseInt(args[0], 10), args[1], parseInt(args[2], 10)];
          const good = await this.ops.tlsConnect(sock, host, port);
          if (good) { const st = this.sockState(sock); st.host = host; st.port = port; st.tls = true; this.reply(cmd, '', reqV); }
          else this.replyErr(reqV);
          evt({ op: 'tlsConnect', sock, host, port, good }); break;
        }
        case 'SSLCLIENTSEND': {
          const sock = parseInt(args[0], 10);
          const size = parseInt(args[1], 10);
          if (!Number.isFinite(size) || size < 0 || size > MODEM_LIMITS.maxPayload) {
            this.replyErr(reqV); evt({ op: 'send-too-large', sock, size }); break;
          }
          this.payloadExpect = size;
          this.payloadFor = { sock, vtimeUs: reqV };
          this.payloadKind = 'tcp';
          evt({ op: 'tlsSendBegin', sock, size }); break;
        }
        case 'SSLCLIENTRECEIVE': {
          const sock = parseInt(args[0], 10);
          const size = parseInt(args[1], 10);
          const st = this.sockState(sock);
          if (st.rx.length === 0) {
            const chunk = await this.ops.recv(sock, size);
            if (chunk && chunk.length) st.rx = chunk;
          }
          const takeN = Math.min(size, st.rx.length);
          const payload = st.rx.subarray(0, takeN);
          st.rx = st.rx.subarray(takeN);
          this.replySized(cmd, payload, reqV);
          evt({ op: 'tlsReceive', sock, n: takeN }); break;
        }
        case 'SSLAVAILABLE': {
          const sock = parseInt(args[0], 10);
          const st = this.sockState(sock);
          const n = st.rx.length + await this.ops.available(sock);
          this.reply(cmd, String(n), reqV); break;
        }
        case 'SSLCLIENTCLOSE': {
          const sock = parseInt(args[0], 10);
          await this.ops.close(sock).catch(() => {});
          this.sockets.delete(sock);
          this.reply(cmd, '', reqV); evt({ op: 'tlsClose', sock }); break;
        }
        case 'SSLCLIENTCONNECTED': {
          const sock = parseInt(args[0], 10);
          this.reply(cmd, this.sockets.get(sock) ? '1' : '0', reqV); break;
        }
        case 'SSLCLIENTSTATE': this.reply(cmd, '0', reqV); break;
        case 'SSLIPCLIENT': {
          // One-shot connect variant: behaves like BEGINCLIENT+CONNECT.
          if (this.sockets.size >= MODEM_LIMITS.maxSockets) { this.replyErr(reqV); break; }
          const sock = this.nextSock++;
          const st = this.sockState(sock);
          st.tls = true;
          const [host, port] = [args[0], parseInt(args[1], 10)];
          const good = await this.ops.tlsConnect(sock, host, port);
          if (good) { st.host = host; st.port = port; this.reply(cmd, String(sock), reqV); }
          else { this.sockets.delete(sock); this.replyErr(reqV); }
          evt({ op: 'sslIpClient', sock, host, port, good }); break;
        }
        case 'SETCAROOT': {
          const sock = parseInt(args[0], 10);
          // No-size form (WiFiSSLClient::connect with _root_ca==nullptr,
          // WiFiS3 1.6.0): "configure default root ca bundle" — the real
          // coprocessor answers OK with no payload following. Answering
          // ERROR here made every default-CA WiFiSSLClient::connect()
          // wait out its 10 s timeout and fail before SSLCLIENTCONNECT.
          const size = args[1] === undefined ? 0 : parseInt(args[1], 10);
          if (size === 0) {
            this.reply(cmd, '', reqV); evt({ op: 'setCaRootDefault', sock }); break;
          }
          if (!Number.isFinite(size) || size < 0 || size > MODEM_LIMITS.maxPayload) {
            this.replyErr(reqV); evt({ op: 'caroot-too-large', sock, size }); break;
          }
          this.payloadExpect = size;
          this.payloadFor = { sock, vtimeUs: reqV };
          this.payloadKind = 'discard';
          evt({ op: 'setCaRoot', sock, size }); break;
        }
        case 'BEGINSERVER': {
          if (this.sockets.size >= MODEM_LIMITS.maxSockets) { this.replyErr(reqV); evt({ op: 'sockets-full' }); break; }
          const sock = this.nextSock++;
          const port = parseInt(args[0], 10);
          const good = await this.ops.serverListen(sock, port);
          if (good) {
            const st = this.sockState(sock);
            st.server = { port };
            this.reply(cmd, String(sock), reqV);
          } else this.replyErr(reqV);
          evt({ op: 'beginServer', sock, port, good }); break;
        }
        case 'SERVERAVAILABLE': case 'SERVERACCEPT': {
          const srv = parseInt(args[0], 10);
          const st = this.sockState(srv);
          if (st.lastClient !== null && st.lastClient !== undefined && this.sockets.has(st.lastClient)) {
            this.reply(cmd, String(st.lastClient), reqV);
            evt({ op: 'serverAcceptCached', srv, client: st.lastClient }); break;
          }
          const clientSock = this.nextSock;
          const good = await this.ops.serverAccept(srv, clientSock);
          if (good) {
            this.nextSock++;
            this.sockState(clientSock);
            st.lastClient = clientSock;
            this.reply(cmd, String(clientSock), reqV);
          } else this.reply(cmd, '-1', reqV);
          evt({ op: 'serverAccept', srv, client: good ? clientSock : -1 }); break;
        }
        case 'SERVERWRITE': {
          const sock = parseInt(args[0], 10);
          const size = parseInt(args[1], 10);
          if (!Number.isFinite(size) || size < 0 || size > MODEM_LIMITS.maxPayload) {
            this.replyErr(reqV); evt({ op: 'serverWriteTooLarge', sock, size }); break;
          }
          this.payloadExpect = size;
          this.payloadFor = { sock, vtimeUs: reqV };
          this.payloadKind = 'server';
          evt({ op: 'serverWriteBegin', sock, size }); break;
        }
        case 'SERVEREND': {
          const sock = parseInt(args[0], 10);
          await this.ops.serverEnd(sock).catch(() => {});
          this.sockets.delete(sock);
          this.reply(cmd, '', reqV); evt({ op: 'serverEnd', sock }); break;
        }
        case 'HCIBEGIN': case 'HCIEND': case 'HCIWAIT':
          this.reply(cmd, '', reqV); evt({ op: 'hciControl', cmd }); break;
        case 'HCIAVAILABLE': {
          const n = await this.ops.bleHciAvailable().catch(() => 0);
          this.reply(cmd, String(n || 0), reqV); break;
        }
        case 'HCIREAD': {
          const size = parseInt(args[0], 10) || 1024;
          const bytes = await this.ops.bleHciRead(Math.min(size, MODEM_LIMITS.maxPayload)).catch(() => new Uint8Array(0));
          this.replySized(cmd, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []), reqV);
          evt({ op: 'hciRead', n: bytes ? bytes.length : 0 }); break;
        }
        case 'HCIWRITE': {
          const size = parseInt(args[0], 10);
          if (!Number.isFinite(size) || size < 0 || size > MODEM_LIMITS.maxPayload) {
            this.replyErr(reqV); evt({ op: 'hciWriteTooLarge', size }); break;
          }
          this.payloadExpect = size;
          this.payloadFor = { sock: -1, vtimeUs: reqV };
          this.payloadKind = 'hci';
          evt({ op: 'hciWriteBegin', size }); break;
        }
        default:
          // Unknown +CMD: real firmware answers ERROR. Never hang a guest.
          this.replyErr(reqV); evt({ op: 'unknown', cmd }); break;
      }
    } catch (e) {
      this.onEvent({ cmd, op: 'error', error: String(e && e.message || e) });
      this.replyErr(reqV);
    }
  }
}

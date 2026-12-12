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
  }

  feed(bytes, vtimeUs = 0) {
    if (bytes.length) { this.buf.push(bytes); this.bufLen += bytes.length; }
    this.drain(vtimeUs);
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

  drain(vtimeUs) {
    // CLIENTSEND raw payload state: consume exactly payloadExpect bytes.
    if (this.payloadExpect > 0) {
      if (this.bufLen < this.payloadExpect) return;
      const payload = this.take(this.payloadExpect);
      const { sock, vtimeUs: reqV } = this.payloadFor;
      this.payloadExpect = 0; this.payloadFor = null;
      const done = async () => {
        try { await this.ops.send(sock, payload); this.onTx(u8(`OK${CRLF}`), reqV); }
        catch { this.onTx(err(), reqV); }
      };
      this.track(done());
      return;
    }
    // Line state: wait for a full \n-terminated request line.
    let nl = -1;
    {
      let off = 0;
      outer: for (const c of this.buf) {
        const i = c.indexOf(10);
        if (i >= 0) { nl = off + i; break outer; }
        off += c.length;
      }
    }
    if (nl < 0) return;
    const reqV = vtimeUs;
    const line = dec.decode(this.take(nl + 1)).replace(/\r?\n$/, '');
    this.handleLine(line, reqV);
    // A line may have armed a payload expectation that the same chunk
    // already satisfies (common: header+payload in one guest burst).
    if (this.payloadExpect > 0 || this.bufLen) this.drain(vtimeUs);
  }

  track(p) {
    this.pending++;
    Promise.resolve(p).finally(() => { this.pending--; });
  }

  reply(cmd, data, reqV) { this.onTx(ok(cmd, data), reqV); }
  replySized(cmd, bytes, reqV) { this.onTx(sized(cmd, bytes), reqV); }
  replyErr(reqV) { this.onTx(err(), reqV); }

  sockState(sock) {
    if (!this.sockets.has(sock)) this.sockets.set(sock, { host: '', port: 0, rx: new Uint8Array(0) });
    return this.sockets.get(sock);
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
          const sock = this.nextSock++;
          this.sockState(sock);
          this.reply(cmd, String(sock), reqV); evt({ op: 'beginClient', sock }); break;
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
          this.payloadExpect = size;
          this.payloadFor = { sock, vtimeUs: reqV };
          this.drain(reqV); // payload may already be buffered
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
        case 'SSLBEGINCLIENT': case 'SSLCLIENTCONNECT': case 'SSLCLIENTCONNECTNAME':
        case 'SSLCLIENTCONNECTIP': case 'SSLCLIENTSEND': case 'SSLCLIENTRECEIVE':
        case 'SSLCLIENTCLOSE': case 'SSLIPCLIENT': case 'SSLCLIENTSTATE':
        case 'BEGINSERVER': case 'CLIENTCONNECTEDSERVER':
          // TLS/server sockets are not modelled by the coprocessor
          // endpoint yet (documented gap); answer ERROR so guest code
          // takes its failure path instead of hanging.
          this.replyErr(reqV); evt({ op: 'unsupported', cmd }); break;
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

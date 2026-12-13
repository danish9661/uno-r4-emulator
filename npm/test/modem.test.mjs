// modem.test.mjs — WiFiS3 modem protocol endpoint, pure (no workers).
// Frames here are byte-checked against Modem.cpp's buf_read grammar:
//   "+CMD: <data>\r\nOK\r\n" and sized "+CMD: <len>|<bytes>OK\r\n".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WifiS3ModemServer } from '../js/modem.js';

const dec = new TextDecoder();
const enc = new TextEncoder();

function rig(ops = {}) {
  const out = [];
  const events = [];
  const sockets = new Map();
  const server = new WifiS3ModemServer({
    scan: ops.scan || (async () => [
      { ssid: 'test-ssid', bssid: '11:22:33:44:55:66', rssi: -55, channel: 6, encryption: 'WPA2' }
    ]),
    connect: ops.connect || (async (sock) => { sockets.set(sock, { rx: enc.encode('HTTP/1.0 200 OK\r\n\r\nhello-modem') }); return true; }),
    send: ops.send || (async () => {}),
    available: ops.available || (async (sock) => (sockets.get(sock)?.rx.length || 0)),
    recv: ops.recv || (async (sock, max) => {
      const s = sockets.get(sock);
      if (!s) return new Uint8Array(0);
      const chunk = s.rx.subarray(0, max);
      s.rx = s.rx.subarray(chunk.length);
      return chunk;
    }),
    close: ops.close || (async () => {}),
    dns: ops.dns || (async (h) => (h === 'example.test' ? '93.184.216.34' : null)),
    udpBegin: ops.udpBegin || (async () => true),
    udpPoll: ops.udpPoll || (async () => null),
    udpSend: ops.udpSend || (async () => true),
    udpClose: ops.udpClose || (async () => {}),
    tlsConnect: ops.tlsConnect || (async () => true),
    serverListen: ops.serverListen || (async () => true),
    serverAccept: ops.serverAccept || (async () => false),
    serverEnd: ops.serverEnd || (async () => {}),
    bleHciAvailable: ops.bleHciAvailable || (async () => 0),
    bleHciRead: ops.bleHciRead || (async () => new Uint8Array(0)),
    bleHciWrite: ops.bleHciWrite || (async () => {})
  }, {
    onTx: (bytes, reqV) => out.push({ text: dec.decode(bytes), bytes, reqV }),
    onEvent: (e) => events.push(e)
  });
  return { server, out, events, text: () => out.map((o) => o.text).join('') };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

test('soft reset + status flow', async () => {
  const { server, text } = rig();
  server.feed(enc.encode('AT+SOFTRESETWIFI\r\n'), 1000);
  await tick();
  assert.match(text(), /^\+SOFTRESETWIFI: \r\nOK\r\n/);
  server.feed(enc.encode('AT+GETSTATUS?\r\n'), 2000);
  await tick();
  assert.match(text(), /\+GETSTATUS: 6\r\nOK\r\n/);
  server.feed(enc.encode('AT+BEGINSTA=test-ssid,secret\r\n'), 3000);
  await tick();
  server.feed(enc.encode('AT+GETSTATUS?\r\n'), 4000);
  await tick();
  assert.match(text(), /\+GETSTATUS: 3\r\nOK\r\n/);
});

test('scan uses sized payload with guest-parseable rows', async () => {
  const { server, out } = rig();
  server.feed(enc.encode('AT+WIFISCAN\r\n'), 1000);
  await tick();
  const payload = 'test-ssid | 11:22:33:44:55:66 | -55 | 6 | WPA2\r\n';
  const expect = `+WIFISCAN: ${enc.encode(payload).length}|${payload}OK\r\n`;
  assert.equal(out.map((o) => o.text).join(''), expect);
  assert.equal(out[0].reqV, 1000, 'reply carries request virtual timestamp');
});

test('client connect/send/receive/close round trip', async () => {
  const sent = [];
  const { server, text } = rig({ send: async (sock, bytes) => sent.push(bytes) });
  const feed = async (s, v) => { server.feed(enc.encode(s), v); await tick(); };
  await feed('AT+BEGINCLIENT\r\n', 1000);
  assert.match(text(), /\+BEGINCLIENT: 0\r\nOK\r\n/);
  await feed('AT+CLIENTCONNECT=0,127.0.0.1,8765,5000\r\n', 2000);
  assert.match(text(), /\+CLIENTCONNECT: \r\nOK\r\n/);
  // CLIENTSEND header + raw payload in one burst, then OK passthrough.
  const req = 'GET / HTTP/1.0\r\n\r\n';
  server.feed(enc.encode(`AT+CLIENTSEND=0,${req.length}\r\n${req}`), 3000);
  await tick();
  assert.equal(dec.decode(sent[0]), req);
  assert.match(text(), /OK\r\n$/);
  await feed('AT+AVAILABLE=0\r\n', 4000);
  assert.match(text(), /\+AVAILABLE: 30\r\nOK\r\n/);
  await feed('AT+CLIENTRECEIVE=0,64\r\n', 5000);
  assert.ok(text().includes('|HTTP/1.0 200 OK\r\n\r\nhello-modemOK\r\n'), text());
  await feed('AT+CLIENTCLOSE=0\r\n', 6000);
  assert.match(text(), /\+CLIENTCLOSE: \r\nOK\r\n/);
});

test('unknown commands error instead of hanging', async () => {
  const { server, text } = rig();
  server.feed(enc.encode('AT+NOPECMD\r\n'), 1000);
  await tick();
  assert.equal((text().match(/ERROR/g) || []).length, 1);
});

test('dns lookup', async () => {
  const { server, text } = rig();
  server.feed(enc.encode('AT+GETHOSTBYNAME=example.test\r\n'), 1000);
  await tick();
  assert.match(text(), /\+GETHOSTBYNAME: 93\.184\.216\.34\r\nOK\r\n/);
});

test('security: unterminated flood is dropped with ERROR, memory bounded', async () => {
  const { server, out, events } = rig();
  server.feed(new Uint8Array(200000).fill(65), 1000); // 'A'*200k, no newline
  await tick();
  assert.equal(server.bufLen, 0, 'buffer cleared after cap');
  assert.ok(out.some((o) => o.text.includes('ERROR')));
  assert.ok(events.some((e) => e.op === 'line-too-long'));
  // Server still answers the next well-formed command.
  server.feed(enc.encode('AT+GETSTATUS?\r\n'), 2000);
  await tick();
  assert.match(out.map((o) => o.text).join(''), /\+GETSTATUS: 6/);
});

test('security: oversized CLIENTSEND is refused, not buffered', async () => {
  const { server, text, events } = rig();
  server.feed(enc.encode('AT+CLIENTSEND=0,999999999\r\n'), 1000);
  await tick();
  assert.match(text(), /ERROR/);
  assert.ok(events.some((e) => e.op === 'send-too-large'));
  assert.equal(server.payloadExpect, 0);
});

test('security: pipelined commands are answered in request order', async () => {
  const { server, text } = rig();
  // Two commands in one burst; replies must keep request order even
  // though the first op is async (dns lookup stub).
  server.feed(enc.encode('AT+GETHOSTBYNAME=example.test\r\nAT+GETSTATUS?\r\n'), 1000);
  await tick(); await tick();
  const body = text();
  const dnsAt = body.indexOf('+GETHOSTBYNAME');
  const statusAt = body.indexOf('+GETSTATUS');
  assert.ok(dnsAt >= 0 && statusAt > dnsAt, body);
});

test('udp: begin/send/parse/read/remote round trip', async () => {
  const sent = [];
  let pollN = 0;
  const { server, text } = rig({
    udpPoll: async () => (++pollN === 1
      ? { data: enc.encode('hello-udp'), ip: '10.0.0.9', port: 5353 }
      : null),
    udpSend: async (sock, host, port, bytes) => { sent.push({ host, port, text: dec.decode(bytes) }); return true; }
  });
  const feed = async (str, v) => { server.feed(enc.encode(str), v); await tick(); };
  await feed('AT+UDPBEGIN=9999\r\n', 1000);
  assert.match(text(), /\+UDPBEGIN: 0\r\nOK\r\n/);
  await feed('AT+UDPBEGINPACKETIP=0,8888,10.0.0.2\r\n', 2000);
  assert.match(text(), /\+UDPBEGINPACKETIP: \r\nOK\r\n/);
  server.feed(enc.encode('AT+UDPWRITE=0,5\r\nping!'), 3000);
  await tick();
  await feed('AT+UDPENDPACKET=0\r\n', 4000);
  assert.deepEqual(sent, [{ host: '10.0.0.2', port: 8888, text: 'ping!' }]);
  await feed('AT+UDPPARSE=0\r\n', 5000);
  assert.match(text(), /\+UDPPARSE: 9\r\nOK\r\n/);
  await feed('AT+UDPREAD=0,64\r\n', 6000);
  assert.ok(text().includes('|hello-udpOK'), text());
  await feed('AT+UDPREMOTEIP=0\r\n', 7000);
  assert.match(text(), /\+UDPREMOTEIP: 10\.0\.0\.9/);
});

test('tls: begin/connect/send/receive/close over the modem grammar', async () => {
  const sent = [];
  const { server, text } = rig({
    tlsConnect: async () => true,
    send: async (sock, bytes) => sent.push(bytes),
    recv: async () => enc.encode('tls-body'),
    available: async () => 8
  });
  const feed = async (str, v) => { server.feed(enc.encode(str), v); await tick(); };
  await feed('AT+SSLBEGINCLIENT\r\n', 1000);
  assert.match(text(), /\+SSLBEGINCLIENT: 0\r\nOK\r\n/);
  await feed('AT+SSLCLIENTCONNECT=0,secure.test,443,5000\r\n', 2000);
  assert.match(text(), /\+SSLCLIENTCONNECT: \r\nOK\r\n/);
  server.feed(enc.encode('AT+SSLCLIENTSEND=0,4\r\nGET '), 3000);
  await tick();
  assert.equal(dec.decode(sent[0]), 'GET ');
  await feed('AT+SSLAVAILABLE=0\r\n', 4000);
  assert.match(text(), /\+SSLAVAILABLE: 8\r\nOK\r\n/);
  await feed('AT+SSLCLIENTRECEIVE=0,64\r\n', 5000);
  assert.ok(text().includes('|tls-bodyOK'), text());
  await feed('AT+SSLCLIENTCLOSE=0\r\n', 6000);
  assert.match(text(), /\+SSLCLIENTCLOSE: \r\nOK\r\n/);
});

test('tls: SETCAROOT no-size (default CA) OK, sized payload discarded OK', async () => {
  // WiFiSSLClient::connect (WiFiS3 1.6.0): _root_ca==nullptr sends
  // AT+SETCAROOT=<sock> with NO size/payload ("default root ca bundle")
  // and modem.write() parses the +SETCAROOT reply expecting OK.
  // Sized form (<sock>,<size>) is followed by raw passthrough bytes.
  const { server, text, events } = rig();
  const feed = async (str, v) => { server.feed(enc.encode(str), v); await tick(); };
  await feed('AT+SETCAROOT=0\r\n', 1000);
  assert.match(text(), /\+SETCAROOT: \r\nOK\r\n/);
  assert.ok(events.some((e) => e.op === 'setCaRootDefault' && e.sock === 0), JSON.stringify(events));
  await feed('AT+SETCAROOT=0,0\r\n', 1500);
  assert.equal((text().match(/\+SETCAROOT: \r\nOK\r\n/g) || []).length, 2, text());
  server.feed(enc.encode('AT+SETCAROOT=1,5\r\nHELLO'), 2000);
  await tick();
  assert.equal((text().match(/\+SETCAROOT: \r\nOK\r\n/g) || []).length, 2, text());
  assert.match(text(), /OK\r\nOK\r\n$/);
  // Oversize sized form still rejected.
  await feed('AT+SETCAROOT=2,999999999\r\n', 3000);
  assert.match(text(), /ERROR\r\n/);
});

test('server: listen/accept/write/end over the modem grammar', async () => {
  const sentTo = [];
  let accepted = false;
  const { server, text } = rig({
    serverAccept: async () => { accepted = true; return true; },
    send: async (sock, bytes) => sentTo.push({ sock, text: dec.decode(bytes) })
  });
  const feed = async (str, v) => { server.feed(enc.encode(str), v); await tick(); };
  await feed('AT+BEGINSERVER=80\r\n', 1000);
  assert.match(text(), /\+BEGINSERVER: 0\r\nOK\r\n/);
  await feed('AT+SERVERAVAILABLE=0\r\n', 2000);
  assert.match(text(), /\+SERVERAVAILABLE: 1\r\nOK\r\n/);
  assert.equal(accepted, true);
  server.feed(enc.encode('AT+SERVERWRITE=0,5\r\nhello'), 3000);
  await tick();
  assert.deepEqual(sentTo, [{ sock: 1, text: 'hello' }]);
  await feed('AT+SERVEREND=0\r\n', 4000);
  assert.match(text(), /\+SERVEREND: \r\nOK\r\n/);
});

test('gateway: live WiFiServer round-trip through modem grammar + NodeGateway', async () => {
  // Item-2 gap this closes: the stub-ops test above proves the grammar
  // against fake ops, and the direct-gateway test below proves
  // NodeGateway sockets, but neither chained the real modem endpoint
  // (WifiS3ModemServer) to a real NodeGateway listening socket.
  // WiFiS3 (WiFiServer.cpp, ArduinoCore-renesas 1.6.0) has no
  // +SERVERRECEIVE command: available()/accept() return a WiFiClient
  // bound to the accepted client sock, and that client's reads use
  // +AVAILABLE/+CLIENTRECEIVE — exactly the path exercised here.
  const net = await import('node:net');
  const { NodeGateway } = await import('../js/gateway-node.js');
  const gw = new NodeGateway();
  const out = [];
  const server = new WifiS3ModemServer({
    scan: () => gw.scan(),
    connect: (s, h, p) => gw.connect(s, h, p),
    send: (s, b) => gw.send(s, b),
    available: (s) => gw.available(s),
    recv: (s, m) => gw.recv(s, m),
    close: (s) => gw.close(s),
    dns: (h) => gw.dns(h),
    serverListen: (s, p) => gw.serverListen(s, p),
    serverAccept: (srv, c) => gw.serverAccept(srv, c),
    serverEnd: (s) => gw.serverEnd(s)
  }, { onTx: (bytes) => out.push(dec.decode(bytes)), onEvent: () => {} });
  const text = () => out.join('');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Bounded wait: feed `cmd` (once per attempt) until a reply since
  // `mark` contains `needle`; fail with the transcript, never hang.
  async function feedUntil(cmd, needle, timeoutMs = 5000) {
    const t0 = Date.now();
    for (;;) {
      const mark = text().length;
      server.feed(enc.encode(cmd), 1000 + (Date.now() - t0));
      const hit = await (async () => {
        while (Date.now() - t0 < timeoutMs) {
          if (text().slice(mark).includes(needle)) return true;
          await sleep(20);
        }
        return false;
      })();
      if (hit) return text().slice(mark);
      assert.ok(Date.now() - t0 < timeoutMs, `timed out waiting for ${needle} after ${cmd}; transcript:\n${text()}`);
    }
  }
  let client = null;
  try {
    // Free TCP port (probe, then release for the gateway to listen on).
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));

    // BEGINSERVER -> gateway really listens on `port`.
    await feedUntil(`AT+BEGINSERVER=${port}\r\n`, '+BEGINSERVER: 0\r\nOK\r\n');

    // External TCP client connects to the gateway listener and speaks.
    client = net.connect({ host: '127.0.0.1', port });
    const receivedByClient = [];
    client.on('data', (d) => receivedByClient.push(dec.decode(d)));
    await new Promise((r, rej) => { client.once('connect', r); client.once('error', rej); });
    client.write('ping-from-client');

    // SERVERAVAILABLE performs the accept inside the gateway pending
    // queue (modem allocates client sock 1); poll bounded until it lands.
    let accepted = false;
    for (let i = 0; i < 100 && !accepted; i++) {
      const mark = text().length;
      server.feed(enc.encode('AT+SERVERAVAILABLE=0\r\n'), 2000 + i);
      await sleep(30);
      accepted = text().slice(mark).includes('+SERVERAVAILABLE: 1\r\nOK\r\n');
    }
    assert.equal(accepted, true, 'SERVERAVAILABLE accepted client sock 1; transcript:\n' + text());

    // Client -> guest: AVAILABLE on the accepted sock, then sized receive.
    // (Polled like SERVERAVAILABLE: early replies may legitimately be 0
    // while the client's bytes are still in flight to the gateway.)
    let avail = false;
    for (let i = 0; i < 100 && !avail; i++) {
      const mark = text().length;
      server.feed(enc.encode('AT+AVAILABLE=1\r\n'), 2500 + i);
      await sleep(30);
      avail = text().slice(mark).includes('+AVAILABLE: 16\r\nOK\r\n');
    }
    assert.equal(avail, true, 'AVAILABLE=1 reported the 16 client bytes; transcript:\n' + text());
    const recvReply = await feedUntil('AT+CLIENTRECEIVE=1,64\r\n', '|ping-from-clientOK\r\n');
    assert.ok(recvReply.includes('|ping-from-clientOK'), recvReply);

    // Guest -> client: SERVERWRITE on the server sock routes (modem
    // lastClient) to the accepted gateway socket; the external
    // client must receive the bytes on its real TCP connection.
    server.feed(enc.encode('AT+SERVERWRITE=0,5\r\nhello'), 3000);
    const t0 = Date.now();
    while (Date.now() - t0 < 5000 && !receivedByClient.join('').includes('hello')) await sleep(20);
    assert.ok(receivedByClient.join('').includes('hello'),
      `external client should receive SERVERWRITE bytes, got: ${receivedByClient.join('')}`);

    await feedUntil('AT+SERVEREND=0\r\n', '+SERVEREND: \r\nOK\r\n');
  } finally {
    if (client) client.destroy();
    gw.closeAll();
  }
});

test('gateway: live TCP server accept + echo via NodeGateway', async () => {
  const net = await import('node:net');
  const { NodeGateway } = await import('../js/gateway-node.js');
  const gw = new NodeGateway();
  // Find a free port, then let the GATEWAY listen on it (the modem
  // server is the listener; the external client connects to it).
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const srv = { close: () => {} };
  try {
    assert.equal(await gw.serverListen(10, port), true);
    const client = net.connect({ host: '127.0.0.1', port });
    await new Promise((r) => client.once('connect', r));
    client.write('ping');
    // Wait for gateway pending queue to fill.
    let ok = false;
    for (let i = 0; i < 50 && !ok; i++) {
      ok = await gw.serverAccept(10, 11);
      if (!ok) await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(ok, true);
    let got = '';
    for (let i = 0; i < 50; i++) {
      const chunk = await gw.recv(11, 64);
      got += dec.decode(chunk);
      if (got.includes('ping')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(got.includes('ping'), got);
    await gw.send(11, enc.encode('echo:ping'));
    let back = '';
    for (let i = 0; i < 50; i++) {
      back += dec.decode(await new Promise((r) => {
        const chunks = [];
        client.once('data', (d) => r(new Uint8Array(d)));
        setTimeout(() => r(new Uint8Array(0)), 100);
      }));
      if (back.includes('echo:ping')) break;
    }
    assert.ok(back.includes('echo:ping'), back);
    await gw.serverEnd(10);
    client.destroy();
  } finally {
    srv.close();
    gw.closeAll();
  }
});

test('gateway: live UDP echo through modem grammar + NodeGateway dgram', async () => {
  // Node-level proof cell (item 3): the stub-ops test above proves the
  // UDP grammar against fake ops; this chains the real modem endpoint
  // to NodeGateway's real dgram socket and a local dgram echo server:
  // UDPBEGIN -> UDPBEGINPACKETIP -> UDPWRITE -> UDPENDPACKET ->
  // (echo datagram back) -> UDPPARSE -> UDPREAD (sized) + remote addr.
  // A compiled WiFiUdp sketch e2e cell remains a separate backlog item.
  const dgram = await import('node:dgram');
  const { NodeGateway } = await import('../js/gateway-node.js');
  const gw = new NodeGateway();
  const out = [];
  const server = new WifiS3ModemServer({
    scan: () => gw.scan(),
    connect: (s, h, p) => gw.connect(s, h, p),
    send: (s, b) => gw.send(s, b),
    available: (s) => gw.available(s),
    recv: (s, m) => gw.recv(s, m),
    close: (s) => gw.close(s),
    dns: (h) => gw.dns(h),
    udpBegin: (s, p, a) => gw.udpBegin(s, p, a),
    udpPoll: (s) => gw.udpPoll(s),
    udpSend: (s, h, p, b) => gw.udpSend(s, h, p, b),
    udpClose: (s) => gw.udpClose(s)
  }, { onTx: (bytes) => out.push(dec.decode(bytes)), onEvent: () => {} });
  const text = () => out.join('');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Single-shot command: feed once, bounded-wait for the reply.
  async function feedOnce(cmd, needle, timeoutMs = 5000) {
    const mark = text().length;
    server.feed(enc.encode(cmd), 1000 + mark);
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (text().slice(mark).includes(needle)) return text().slice(mark);
      await sleep(20);
    }
    assert.fail(`timed out waiting for ${needle} after ${cmd}; transcript:\n${text()}`);
  }
  // Polling command (UDPPARSE may legitimately answer 0 until the echo
  // datagram lands in the gateway queue): re-feed bounded until needle.
  async function feedPoll(cmd, needle, timeoutMs = 5000) {
    const mark = text().length;
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      server.feed(enc.encode(cmd), 2000 + (Date.now() - t0));
      await sleep(30);
      if (text().slice(mark).includes(needle)) return text().slice(mark);
    }
    assert.fail(`timed out polling for ${needle} after ${cmd}; transcript:\n${text()}`);
  }

  // Local dgram echo server on an ephemeral port.
  const echo = dgram.createSocket('udp4');
  echo.on('message', (data, rinfo) => {
    echo.send(`echo:${data.toString()}`, rinfo.port, rinfo.address);
  });
  await new Promise((r) => echo.bind(0, '127.0.0.1', r));
  const echoPort = echo.address().port;
  // Free UDP port for the modem socket (probe, then release).
  const probe = dgram.createSocket('udp4');
  await new Promise((r) => probe.bind(0, '127.0.0.1', r));
  const localPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  try {
    await feedOnce(`AT+UDPBEGIN=${localPort}\r\n`, '+UDPBEGIN: 0\r\nOK\r\n');
    await feedOnce(`AT+UDPBEGINPACKETIP=0,${echoPort},127.0.0.1\r\n`, '+UDPBEGINPACKETIP: \r\nOK\r\n');
    server.feed(enc.encode('AT+UDPWRITE=0,5\r\nping!'), 3000);
    await feedOnce('AT+UDPENDPACKET=0\r\n', '+UDPENDPACKET: \r\nOK\r\n');

    await feedPoll('AT+UDPPARSE=0\r\n', '+UDPPARSE: 10\r\nOK\r\n');
    const readReply = await feedOnce('AT+UDPREAD=0,64\r\n', '|echo:ping!OK\r\n');
    assert.ok(readReply.includes('|echo:ping!OK'), readReply);
    const ipReply = await feedOnce('AT+UDPREMOTEIP=0\r\n', '+UDPREMOTEIP: 127.0.0.1\r\nOK\r\n');
    assert.ok(ipReply.includes('127.0.0.1'), ipReply);
    const portReply = await feedOnce('AT+UDPREMOTEPORT=0\r\n', `+UDPREMOTEPORT: ${echoPort}\r\nOK\r\n`);
    assert.ok(portReply.includes(String(echoPort)), portReply);

    await feedOnce('AT+UDPSTOP=0\r\n', '+UDPSTOP: \r\nOK\r\n');
  } finally {
    gw.closeAll();
    try { echo.close(); } catch {}
  }
});

test('gateway: live TLS through modem grammar + NodeGateway tls.connect', async (t) => {
  // Live TLS socket cell (CELLS2 item 3): chains the real modem
  // endpoint (+SSL* grammar) to NodeGateway's real tls.connect
  // (rejectUnauthorized:false) against a local self-signed TLS server
  // generated fresh in /tmp via openssl. Skips cleanly when openssl
  // is unavailable. Flow mirrors the real WiFiSSLClient guest
  // sequence: SETCAROOT (no-size default CA) -> SSLBEGINCLIENT ->
  // SSLCLIENTCONNECT -> SSLCLIENTSEND (raw passthrough) ->
  // SSLAVAILABLE -> SSLCLIENTRECEIVE (sized) -> SSLCLIENTCLOSE.
  const tls = await import('node:tls');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { NodeGateway } = await import('../js/gateway-node.js');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uno-tls-live-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    await promisify(execFile)('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=localhost'
    ], { timeout: 30000 });
  } catch (e) {
    if (e && e.code === 'ENOENT') return t.skip('openssl unavailable: cannot generate self-signed TLS fixture');
    assert.fail(`openssl cert generation failed: ${e.message}\n${e.stderr || ''}`);
  }

  const serverSeen = [];
  const tlsServer = tls.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (sock) => {
      sock.on('data', (d) => {
        serverSeen.push(d.toString());
        sock.write(`tls-ok:${d.toString()}`);
      });
      sock.on('error', () => {});
    }
  );
  tlsServer.on('error', () => {});
  await new Promise((r) => tlsServer.listen(0, '127.0.0.1', r));
  const port = tlsServer.address().port;

  const gw = new NodeGateway();
  const out = [];
  const server = new WifiS3ModemServer({
    scan: () => gw.scan(),
    connect: (s, h, p) => gw.connect(s, h, p),
    send: (s, b) => gw.send(s, b),
    available: (s) => gw.available(s),
    recv: (s, m) => gw.recv(s, m),
    close: (s) => gw.close(s),
    dns: (h) => gw.dns(h),
    tlsConnect: (s, h, p) => gw.tlsConnect(s, h, p)
  }, { onTx: (bytes) => out.push(dec.decode(bytes)), onEvent: () => {} });
  const text = () => out.join('');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function feedOnce(cmd, needle, timeoutMs = 10000) {
    const mark = text().length;
    server.feed(enc.encode(cmd), 1000 + mark);
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (text().slice(mark).includes(needle)) return text().slice(mark);
      await sleep(20);
    }
    assert.fail(`timed out waiting for ${needle} after ${cmd}; transcript:\n${text()}`);
  }
  try {
    await feedOnce('AT+SETCAROOT=0\r\n', '+SETCAROOT: \r\nOK\r\n');
    await feedOnce('AT+SSLBEGINCLIENT\r\n', '+SSLBEGINCLIENT: 0\r\nOK\r\n');
    await feedOnce(`AT+SSLCLIENTCONNECT=0,127.0.0.1,${port},5000\r\n`, '+SSLCLIENTCONNECT: \r\nOK\r\n');

    const payload = 'hello-tls';
    server.feed(enc.encode(`AT+SSLCLIENTSEND=0,${payload.length}\r\n${payload}`), 4000);
    // Payload passthrough is acked once consumed; the TLS server's
    // reply may land before/after that OK, so bound-wait on the
    // server having seen the plaintext instead of a fixed reply.
    let sentOk = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      if (serverSeen.join('').includes(payload)) { sentOk = true; break; }
      await sleep(20);
    }
    assert.ok(sentOk, `TLS server should see plaintext ${payload}, saw: ${serverSeen.join('')}`);

    // Poll SSLAVAILABLE until the sized reply bytes are buffered.
    let avail = 0;
    const t1 = Date.now();
    while (Date.now() - t1 < 10000 && avail === 0) {
      const mark = text().length;
      server.feed(enc.encode('AT+SSLAVAILABLE=0\r\n'), 5000 + (Date.now() - t1));
      await sleep(30);
      const m = text().slice(mark).match(/\+SSLAVAILABLE: (\d+)\r\nOK\r\n/);
      if (m) avail = parseInt(m[1], 10);
    }
    assert.ok(avail > 0, `SSLAVAILABLE should report reply bytes; transcript:\n${text()}`);

    const recvReply = await feedOnce('AT+SSLCLIENTRECEIVE=0,64\r\n', '|tls-ok:hello-tlsOK\r\n');
    assert.ok(recvReply.includes('|tls-ok:hello-tlsOK'), recvReply);
    await feedOnce('AT+SSLCLIENTCLOSE=0\r\n', '+SSLCLIENTCLOSE: \r\nOK\r\n');
  } finally {
    gw.closeAll();
    try { tlsServer.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('gateway: live DNS localhost through +GETHOSTBYNAME grammar + NodeGateway.dns', async () => {
  // Live DNS cell (CELLS2 item 4): the stub-ops 'dns lookup' test
  // above proves the grammar against a fake resolver; this chains
  // the real modem endpoint to NodeGateway.dns (node:dns.lookup)
  // for 'localhost'. The resolved family is host-dependent
  // (127.0.0.1 or ::1), so assert a loopback address either way.
  const { NodeGateway } = await import('../js/gateway-node.js');
  const gw = new NodeGateway();
  const out = [];
  const server = new WifiS3ModemServer({
    dns: (h) => gw.dns(h)
  }, { onTx: (bytes) => out.push(dec.decode(bytes)), onEvent: () => {} });
  const text = () => out.join('');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    server.feed(enc.encode('AT+GETHOSTBYNAME=localhost\r\n'), 1000);
    const t0 = Date.now();
    while (Date.now() - t0 < 10000 && !text().includes('+GETHOSTBYNAME:')) await sleep(20);
    const body = text();
    assert.match(body, /\+GETHOSTBYNAME: (127\.0\.0\.1|::1)\r\nOK\r\n/,
      `expected loopback (127.0.0.1 or ::1) for localhost; transcript:\n${body}`);
  } finally {
    gw.closeAll();
  }
});

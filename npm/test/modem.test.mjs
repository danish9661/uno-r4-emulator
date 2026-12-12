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

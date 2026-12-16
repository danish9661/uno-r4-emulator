// s3-worker.js — ESP32-S3 coprocessor side of the dual-engine session.
// Runs in its own Worker (browser) / worker_thread (Node):
//   1. a real esp32sim ESP32-S3 instance (bare board `none`, 240 MHz),
//      optionally loaded with host-supplied coprocessor firmware
//      images (bootloader/partitions/app kinds per esp32sim_load), and
//   2. the WiFiS3 modem protocol endpoint (js/modem.js) that the RA
//      guest's WiFiS3 library actually speaks to over SCI1.
// Gateway operations (scan/TCP/DNS) are relayed to the host session,
// which owns real sockets (Node) or a platform gateway (browser).
//
// Host protocol (uno-r4-rpc/1):
//   in : {type:'init', wasm:ArrayBuffer, board?, flashMb?, firmware?:
//         [{kind,data}], s3BleElf?, bleForward?, s3Console?} |
//        {type:'runUntil', targetCycles} |
//        {type:'modemRx', bytes, vtimeUs} | {type:'gwResult', id, ok,
//         value} | {type:'console', text} | {type:'close'}
//   out: {type:'ready', hz, booted, firmwareLoaded, bleVirtualRc,
//         bleForwardRc, bleForwarding} |
//        {type:'slice', cycles, busyMs, console} |
//        {type:'modemTx', bytes, reqVtimeUs} |
//        {type:'gwCall', id, method, args} | {type:'log', text} |
//        {type:'rpc', cmd, vtimeUs, wallMs, op}

import { S3_SLICE, S3_HZ } from './rpc.js';
import { WifiS3ModemServer } from './modem.js';

const isNode = typeof process !== 'undefined' && !!process.versions?.node && typeof WorkerGlobalScope === 'undefined';
let port = null;
let onPortMessage = null;
if (isNode) {
  const { parentPort } = await import('node:worker_threads');
  port = parentPort;
  port.on('message', (m) => onPortMessage && onPortMessage(m));
} else {
  port = self;
  self.onmessage = (e) => onPortMessage && onPortMessage(e.data);
}
function send(m) { port.postMessage(m); }

let wasm = null, emu = 0, hz = S3_HZ;
let busyMs = 0;
let s3Console = false; // init opt (default false): decode+ship console lines
let modem = null;
// Guest-executed coprocessor mode (opt-in, init msg guestUart): the
// real S3 firmware image (loaded via s3Firmware) terminates the SCI1
// modem protocol itself over its UART1 (GPIO5/6 = RA SCI1 link), so
// modem.js is NOT instantiated. modemRx bytes are bridged to the
// guest UART1 input (esp32sim_in_text {"t":"bytes","src":"uart1",
// "hex":…}) and guest UART1 output frames from the outbox
// ({"t":"serial","src":"uart1","data":…,"hex":…} — hex present when
// the chunk is not valid UTF-8) are bridged back as modemTx. Both
// endpoints must never answer SCI1 at once, hence replacement, not
// augmentation. See BLE-ARTIFACT.md §5.
let guestUart = false;
let lastModemVtimeUs = 0;
let uart1Queue = [], uart1QueueBytes = 0;
// Boot-race hold: the RA guest starts executing immediately and its
// first modem commands (SOFTRESETWIFI…) arrive while the S3 guest is
// still in ROM/bootloader — the guest UART driver flushes RX on init,
// so early bytes would be lost and the RA parser would time out.
// Hold modemRx bytes until the guest has run ~1 s of cycles (or its
// first UART1 output arrives), then replay the stream in order.
let guestUartReleased = false;
let uart1Hold = [], uart1HoldBytes = 0;
const GUEST_UART_RELEASE_CYCLES = 240000000; // 1 s @ 240 MHz
function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const v = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
  }
  return out;
}
const GUDBG = (typeof process !== 'undefined' && !!process.env?.R4_GUESTUART_DEBUG);
const guHexHead = (b, n = 24) => [...b.subarray(0, n)].map((x) => x.toString(16).padStart(2, '0')).join(' ');
// Minimal HCI controller responder for guest-UART mode.
// In forwarding mode 1 the page IS the external controller: guest
// VHCI packets arrive via esp32sim_ble_hci_take and controller replies
// must be pushed back via esp32sim_ble_hci_rx_push. (Mode 2's
// built-in answers were probed silent on the Dec-12 bridge build —
// replies strand in the compat controller — so guest-UART sessions
// use mode 1 + this responder.)
//
// The esp32sim built-in peer session cannot be reused here: in
// forwarding mode the session controller is replaced by the H4 pipe
// (esp-soc ble/peer.rs Session::forward_hci_mode), the peer's link
// queues lose their consumer, and ble_virtual_command('connect')
// queues silently with no HCI packets and no [ble] lines (probed on
// the bridge wasm, modes 1 and 2 alike — BLE-ARTIFACT.md §7). So this
// responder synthesizes the radio/controller events itself, in the
// same byte shapes esp32sim's built-in Controller emits
// (esp-soc ble.rs connect/report):
//   - LE Set Scan Enable on -> legacy LE Advertising Report(s) for
//     the one declared virtual device (name R4Virtual), after the
//     Command Complete.
//   - LE Set Advertising Enable on -> LE Connection Complete
//     (peripheral role, handle 1, page-central peer address), i.e.
//     the page acts as the central that heard the advertisement;
//     then a scripted ATT client drives the guest's GATT server:
//     Exchange MTU -> Read By Group Type (primary services, find
//     180F) -> Read By Type (characteristic declarations, find
//     2A19) -> Read. Each step is logged as a `ble-link ...` line.
//   - LE Create Connection to the declared virtual device address ->
//     Command Status + LE Connection Complete (central role), then
//     the responder acts as the ATT SERVER for that virtual device
//     over CID 4 (see guestCentralAtt below): Exchange MTU -> Read
//     By Group Type (180F) -> Read By Type (2A19 declarations) ->
//     Find Information (descriptors) -> Read / Write (stored value)
//     against a one-service attribute table mirroring the
//     peripheral-scripted device (service 10..13, value handle 12,
//     initial value 84). Each step logs a `ble-link att-server ...`
//     line.
//   - Disconnect -> Command Status + Disconnection Complete.
//   - Host Number Of Completed Packets (0x0C35) -> no event, as on a
//     real controller (it has no completion event).
// Everything else: HCI command -> Command Complete with the
// return-parameter shapes ArduinoBLE/Cordio issues during
// BLE.begin/advertise (probed shapes kept from the first cut).
const HCI_BDADDR = [0x55, 0x44, 0x33, 0x22, 0x11, 0x00]; // wire order
// Declared virtual nearby device (scan reports), HCI wire order:
// printed address C1:22:11:EE:FF:33 (static random), type 1 (random).
const BLE_VIRTUAL_ADDR = [0x33, 0xFF, 0xEE, 0x11, 0x22, 0xC1];
const BLE_VIRTUAL_ADDR_TYPE = 1;
const BLE_VIRTUAL_NAME = 'R4Virtual';
const BLE_VIRTUAL_ADV = (() => {
  const name = [...BLE_VIRTUAL_NAME].map((c) => c.charCodeAt(0));
  // flags (02 01 06) + complete local name + 16-bit service list (180F)
  return [2, 0x01, 0x06, name.length + 1, 0x09, ...name, 3, 0x03, 0x0F, 0x18];
})();
// Page-central peer for the peripheral-accept path: the same wire
// address esp32sim's built-in peer uses (printed 02:53:49:00:00:02).
const BLE_PEER_ADDR = [2, 0, 0, 0x49, 0x53, 2];
const BLE_PEER_ADDR_TYPE = 0;
const BLE_HANDLE = 1;
// Virtual-device (guest-central peer) ATT server table. Handle
// layout mirrors the peripheral-scripted guest device probed in
// §7 (service range 10..13, characteristic declaration 11, value
// handle 12, CCCD 13) so both roles expose the same device.
// Properties add Write (0x08) to the peripheral's Read|Notify
// (0x12): the virtual battery value is writable so a central
// write+readback can be proven; handle/UUID layout is unchanged.
const VBATT_SVC_START = 10, VBATT_SVC_END = 13;
const VBATT_CHAR_DECL = 11, VBATT_VALUE_HANDLE = 12, VBATT_CCCD_HANDLE = 13;
const VBATT_PROPS = 0x1A; // Read | Write | Notify
const VBATT_MTU = 128; // server MTU precedent (peripheral script)
const bleLink = {
  emu: 0, scanning: false, scanActive: false, connected: false,
  attStage: 0, svcStart: 0, svcEnd: 0, charValueHandle: 0,
  aclBuf: null,
  // 'peripheral': guest is GATT server, page scripted ATT client.
  // 'central': guest is GATT client, page is ATT server (below).
  linkRole: null, attMtu: 23,
  battValue: new Uint8Array([84]), cccdValue: new Uint8Array([0, 0]),
};
function resetVirtualAtt() {
  bleLink.attMtu = 23;
  bleLink.battValue = new Uint8Array([84]);
  bleLink.cccdValue = new Uint8Array([0, 0]);
}
function bleLinkReset() {
  bleLink.scanning = false; bleLink.scanActive = false; bleLink.connected = false;
  bleLink.attStage = 0; bleLink.svcStart = 0; bleLink.svcEnd = 0; bleLink.charValueHandle = 0;
  bleLink.aclBuf = null;
  bleLink.linkRole = null;
  resetVirtualAtt();
}
const bleW16 = (b, o) => b[o] | (b[o + 1] << 8);
function hciEvent(code, params) {
  return new Uint8Array([4, code, params.length, ...params]);
}
function hciCC(cmd, ret) {
  return new Uint8Array([4, 0x0E, 4 + ret.length, 0x01, cmd[1], cmd[2], 0x00, ...ret]);
}
function hciCmdStatus(opcode, status) {
  return hciEvent(0x0F, [status, 1, opcode & 0xFF, (opcode >> 8) & 0xFF]);
}
// LE Connection Complete (0x3E subevent 1), byte shape of esp32sim's
// Controller::connect: status, handle, role (0 central / 1 peripheral),
// peer addr type, peer addr, interval 24, latency 0, timeout 500, acc 0.
function leConnectionComplete(role, addrType, addr) {
  return hciEvent(0x3E, [1, 0, BLE_HANDLE & 0xFF, (BLE_HANDLE >> 8) & 0xFF, role, addrType, ...addr, 24, 0, 0, 0, 0xF4, 0x01, 0]);
}
// Legacy LE Advertising Report (0x3E subevent 2), byte shape of
// esp32sim's LinkAction::Report handling.
function leAdvertisingReport(eventType, addrType, addr, data, rssi) {
  return hciEvent(0x3E, [2, 1, eventType, addrType, ...addr, data.length, ...data, rssi & 0xFF]);
}
function bleLog(text) { send({ type: 'log', text }); }
// One complete H4 packet to the guest (event or ACL), via rx_push;
// push_hci fragments long ACLs for the guest host stack.
function pushGuestHci(pkt) {
  const rc = withBytes(pkt, (pp, nn) => wasm.esp32sim_ble_hci_rx_push(emu, pp, nn));
  if (GUDBG && rc !== 0) send({ type: 'log', text: `gu-hci rx_push rc=${rc}` });
  return rc;
}
function guestAcl(cid, attPdu) {
  const l2capLen = 4 + attPdu.length;
  return new Uint8Array([
    2, BLE_HANDLE & 0xFF, ((BLE_HANDLE >> 8) & 0x0F) | 0x20,
    l2capLen & 0xFF, (l2capLen >> 8) & 0xFF,
    l2capLen - 4 & 0xFF, (l2capLen - 4 >> 8) & 0xFF, cid & 0xFF, (cid >> 8) & 0xFF,
    ...attPdu,
  ]);
}
function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a); out.set(b, a.length);
  return out;
}
// Scripted ATT client (page as central) against the guest's GATT
// server on the peripheral-accept link. Stage machine, one
// outstanding request at a time:
//   0 MTU exchange -> 1 primary-service discovery (find 180F) ->
//   2 characteristic discovery in the service range (find 2A19) ->
//   3 read the 2A19 value -> done (logged, link stays up).
function attAdvance(att) {
  if (!att.length) return;
  const op = att[0];
  const hx = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (op === 0x01) { // Error Response: req opcode, handle, error code
    bleLog(`ble-link att error req=0x${(att[1] || 0).toString(16)} handle=0x${bleW16(att, 2).toString(16)} code=0x${(att[4] || 0).toString(16)}`);
    return;
  }
  if (op === 0x02) { // guest's own Exchange MTU Request: answer with ours
    pushGuestHci(guestAcl(4, [0x03, 128, 0]));
    bleLog(`ble-link att mtu request from guest (client mtu=${bleW16(att, 1)}), answered 128`);
    return;
  }
  if (op === 0x03) { // Exchange MTU Response (server mtu)
    bleLog(`ble-link att mtu response server=${bleW16(att, 1)}`);
    if (bleLink.attStage === 0) {
      bleLink.attStage = 1;
      pushGuestHci(guestAcl(4, [0x10, 1, 0, 0xFF, 0xFF, 0x00, 0x28])); // Read By Group Type: primary services
    }
    return;
  }
  if (op === 0x11 && bleLink.attStage === 1) { // Read By Group Type Response
    const itemLen = att[1];
    if (!itemLen || att.length < 2 + itemLen) return;
    let start = 1;
    for (let o = 2; o + itemLen <= att.length; o += itemLen) {
      // Spec item: [endH][uuid]. Cordio (probed) uses 6-byte items
      // [startH][endH][uuid16]; accept both.
      const end = bleW16(att, o + (itemLen === 6 ? 2 : 0));
      if (itemLen === 6) start = bleW16(att, o);
      const uuid16 = itemLen === 6 ? bleW16(att, o + 4) : (itemLen >= 4 ? bleW16(att, o + 2) : 0);
      if (uuid16 === 0x180F) {
        bleLink.svcStart = start; bleLink.svcEnd = end;
        bleLink.attStage = 2;
        pushGuestHci(guestAcl(4, [0x08, start & 0xFF, (start >> 8) & 0xFF, end & 0xFF, (end >> 8) & 0xFF, 0x03, 0x28]));
        bleLog(`ble-link att service 180F range ${start}..${end}, discovering characteristics`);
        return;
      }
      start = end + 1;
    }
    bleLog('ble-link att service 180F not found in discovery response');
    return;
  }
  if (op === 0x09 && bleLink.attStage === 2) { // Read By Type Response (characteristics)
    const itemLen = att[1];
    if (!itemLen || att.length < 2 + itemLen) return;
    for (let o = 2; o + itemLen <= att.length; o += itemLen) {
      const valueHandle = itemLen >= 5 ? bleW16(att, o + 3) : 0;
      const uuid16 = itemLen >= 7 ? bleW16(att, o + 5) : 0;
      if (uuid16 === 0x2A19) {
        bleLink.charValueHandle = valueHandle;
        bleLink.attStage = 3;
        pushGuestHci(guestAcl(4, [0x0A, valueHandle & 0xFF, (valueHandle >> 8) & 0xFF])); // Read Request
        bleLog(`ble-link att characteristic 2A19 value handle=${valueHandle}, reading`);
        return;
      }
    }
    bleLog('ble-link att characteristic 2A19 not found in discovery response');
    return;
  }
  if (op === 0x0B && bleLink.attStage === 3) { // Read Response
    bleLink.attStage = 4;
    bleLog(`ble-link att read handle=${bleLink.charValueHandle} value=${hx(att.slice(1))}`);
    return;
  }
  if (op === 0x1D) { // Handle Value Indication: confirm
    pushGuestHci(guestAcl(4, [0x1E]));
    bleLog(`ble-link att indication handle=${bleW16(att, 1)} value=${hx(att.slice(3))} (confirmed)`);
    return;
  }
  if (op === 0x1B) { // Handle Value Notification
    bleLog(`ble-link att notification handle=${bleW16(att, 1)} value=${hx(att.slice(3))}`);
  }
}
// ATT server for the declared virtual device (guest-central role):
// the guest is the GATT client, so its ACL ATT requests are answered
// here against the VBATT_* table above. Response shapes mirror the
// shapes ArduinoBLE's own ATT server emits (its client parses them):
// Read-By-Group items are 6 bytes [startH][endH][uuid16] (not the
// spec's 4-byte [endH][uuid]); discovery ends when the next request
// past the last handle gets an Error Response (ATTR_NOT_FOUND
// 0x0A), which is how the guest client's loops terminate. Unknown
// handles: Read -> 0x0A (0x01 for handle 0), Write to a declaration
// -> 0x03 WRITE_NOT_PERM, Write elsewhere -> 0x01 INVALID_HANDLE.
// CCCD writes are stored+logged; no notification is emitted (the
// proof sketch does not subscribe, and a notification needs a
// server-side value change to report). Write Request/Command to
// the value handle store the bytes, so a later Read returns them.
function guestCentralAtt(att) {
  if (!att.length) return;
  const op = att[0];
  const hx = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  const attError = (reqOp, handle, code) => {
    pushGuestHci(guestAcl(4, [0x01, reqOp, handle & 0xFF, (handle >> 8) & 0xFF, code]));
    bleLog(`ble-link att-server error req=0x${reqOp.toString(16)} handle=0x${handle.toString(16)} code=0x${code.toString(16)}`);
  };
  const h16 = (o) => (att.length > o + 1 ? bleW16(att, o) : 0);
  // Attribute value bytes for Read/Read-Blob, or null if unknown.
  const valueOf = (handle) => {
    if (handle === VBATT_SVC_START) return new Uint8Array([0x0F, 0x18]);
    if (handle === VBATT_CHAR_DECL) return new Uint8Array([VBATT_PROPS, VBATT_VALUE_HANDLE & 0xFF, VBATT_VALUE_HANDLE >> 8, 0x19, 0x2A]);
    if (handle === VBATT_VALUE_HANDLE) return bleLink.battValue;
    if (handle === VBATT_CCCD_HANDLE) return bleLink.cccdValue;
    return null;
  };
  switch (op) {
    case 0x02: { // Exchange MTU Request
      const guestMtu = h16(1);
      const negotiated = Math.max(23, Math.min(guestMtu || 23, VBATT_MTU));
      bleLink.attMtu = negotiated;
      pushGuestHci(guestAcl(4, [0x03, negotiated & 0xFF, (negotiated >> 8) & 0xFF]));
      bleLog(`ble-link att-server mtu request guest=${guestMtu} negotiated=${negotiated}`);
      return;
    }
    case 0x10: { // Read By Group Type Request (primary services)
      const start = h16(1), end = h16(3), type = h16(5);
      if (att.length < 7) { attError(op, start, 0x04); return; }
      if (type !== 0x2800 && type !== 0x2801) { attError(op, start, 0x10); return; }
      if (start <= VBATT_SVC_START && end >= VBATT_SVC_START) {
        pushGuestHci(guestAcl(4, [0x11, 6, VBATT_SVC_START, 0, VBATT_SVC_END, 0, 0x0F, 0x18]));
        bleLog(`ble-link att-server read-by-group start=${start} end=${end} type=0x${type.toString(16)} -> service 180F range ${VBATT_SVC_START}..${VBATT_SVC_END}`);
      } else attError(op, start, 0x0A);
      return;
    }
    case 0x08: { // Read By Type Request
      const start = h16(1), end = h16(3), type = h16(5);
      if (att.length < 7) { attError(op, start, 0x04); return; }
      if (type === 0x2803 && start <= VBATT_CHAR_DECL && end >= VBATT_CHAR_DECL) {
        pushGuestHci(guestAcl(4, [0x09, 7, VBATT_CHAR_DECL, 0, VBATT_PROPS, VBATT_VALUE_HANDLE, 0, 0x19, 0x2A]));
        bleLog(`ble-link att-server read-by-type start=${start} end=${end} type=2803 -> char 2A19 decl=${VBATT_CHAR_DECL} valueHandle=${VBATT_VALUE_HANDLE} props=0x${VBATT_PROPS.toString(16)}`);
      } else if (type === 0x2A19 && start <= VBATT_VALUE_HANDLE && end >= VBATT_VALUE_HANDLE) {
        // By-UUID read, shape of ArduinoBLE's server: [handle][value].
        pushGuestHci(guestAcl(4, [0x09, 2 + bleLink.battValue.length, VBATT_VALUE_HANDLE, 0, ...bleLink.battValue]));
        bleLog(`ble-link att-server read-by-type-uuid start=${start} end=${end} -> handle=${VBATT_VALUE_HANDLE} value=${hx(bleLink.battValue)}`);
      } else if (type === 0x2902 && start <= VBATT_CCCD_HANDLE && end >= VBATT_CCCD_HANDLE) {
        pushGuestHci(guestAcl(4, [0x09, 2 + bleLink.cccdValue.length, VBATT_CCCD_HANDLE, 0, ...bleLink.cccdValue]));
        bleLog(`ble-link att-server read-by-type-uuid start=${start} end=${end} -> handle=${VBATT_CCCD_HANDLE} value=${hx(bleLink.cccdValue)}`);
      } else attError(op, start, 0x0A);
      return;
    }
    case 0x06: { // Find By Type Request (service by UUID)
      const start = h16(1), end = h16(3), type = h16(5);
      const isBatt = att.length >= 9 && att[7] === 0x0F && att[8] === 0x18;
      if (type === 0x2800 && isBatt && start <= VBATT_SVC_START && end >= VBATT_SVC_START) {
        pushGuestHci(guestAcl(4, [0x07, VBATT_SVC_START, 0, VBATT_SVC_END, 0]));
        bleLog(`ble-link att-server find-by-type start=${start} end=${end} -> service 180F range ${VBATT_SVC_START}..${VBATT_SVC_END}`);
      } else attError(op, start, att.length < 9 ? 0x04 : 0x0A);
      return;
    }
    case 0x04: { // Find Information Request (descriptors)
      const start = h16(1), end = h16(3);
      if (att.length < 5) { attError(op, start, 0x04); return; }
      // uuid/type per handle, format 1 (16-bit): decls carry their
      // ATT type, value/CCCD carry their UUID (guest server shape).
      const info = { 10: [0x00, 0x28], 11: [0x03, 0x28], 12: [0x19, 0x2A], 13: [0x02, 0x29] };
      const items = [];
      for (let hnd = Math.max(start, VBATT_SVC_START); hnd <= Math.min(end, VBATT_SVC_END); hnd++) {
        items.push(hnd & 0xFF, (hnd >> 8) & 0xFF, ...info[hnd]);
      }
      if (!items.length) { attError(op, start, 0x0A); return; }
      pushGuestHci(guestAcl(4, [0x05, 0x01, ...items]));
      bleLog(`ble-link att-server find-info start=${start} end=${end} -> handles ${Math.max(start, VBATT_SVC_START)}..${Math.min(end, VBATT_SVC_END)}`);
      return;
    }
    case 0x0A: { // Read Request
      const handle = h16(1);
      if (att.length < 3) { attError(op, 0, 0x04); return; }
      const value = valueOf(handle);
      if (!value) { attError(op, handle, handle === 0 ? 0x01 : 0x0A); return; }
      const body = value.slice(0, Math.max(0, bleLink.attMtu - 1));
      pushGuestHci(guestAcl(4, [0x0B, ...body]));
      bleLog(`ble-link att-server read handle=${handle} value=${hx(body)}`);
      return;
    }
    case 0x0C: { // Read Blob Request
      const handle = h16(1), offset = h16(3);
      if (att.length < 5) { attError(op, handle, 0x04); return; }
      const value = valueOf(handle);
      if (!value) { attError(op, handle, handle === 0 ? 0x01 : 0x0A); return; }
      if (offset >= value.length) { attError(op, handle, 0x07); return; }
      const body = value.slice(offset);
      pushGuestHci(guestAcl(4, [0x0D, ...body]));
      bleLog(`ble-link att-server read-blob handle=${handle} offset=${offset} value=${hx(body)}`);
      return;
    }
    case 0x12: case 0x52: { // Write Request / Write Command
      const withResponse = op === 0x12;
      const handle = h16(1);
      if (att.length < 3) { if (withResponse) attError(op, 0, 0x04); return; }
      const data = att.slice(3);
      if (handle === VBATT_VALUE_HANDLE) {
        bleLink.battValue = new Uint8Array(data);
        bleLog(`ble-link att-server write handle=${handle} value=${hx(data)}${withResponse ? '' : ' (cmd, no response)'}`);
        if (withResponse) pushGuestHci(guestAcl(4, [0x13]));
      } else if (handle === VBATT_CCCD_HANDLE) {
        if (data.length >= 2) bleLink.cccdValue = new Uint8Array(data.slice(0, 2));
        const cccd = bleLink.cccdValue[0] | (bleLink.cccdValue[1] << 8);
        bleLog(`ble-link att-server cccd write handle=${handle} value=${hx(bleLink.cccdValue)} cccd=0x${cccd.toString(16)} subscribed=${cccd !== 0}`);
        if (withResponse) pushGuestHci(guestAcl(4, [0x13]));
      } else if (withResponse) {
        attError(op, handle, (handle === VBATT_SVC_START || handle === VBATT_CHAR_DECL) ? 0x03 : 0x01);
      } else if (GUDBG) {
        send({ type: 'log', text: `gu-hci acl write-cmd handle=${handle} dropped (no response)` });
      }
      return;
    }
    case 0x01: // Error Response from the guest client: log only
      bleLog(`ble-link att-server guest error req=0x${(att[1] || 0).toString(16)} handle=0x${h16(2).toString(16)} code=0x${(att[4] || 0).toString(16)}`);
      return;
    case 0x1B: case 0x1D: case 0x1E: // notifications/indications/confirmations: not expected from a client
      bleLog(`ble-link att-server unexpected op=0x${op.toString(16)} handle=${h16(1)} (ignored)`);
      return;
    default:
      attError(op, 0, 0x06); // Request Not Supported
  }
}
// ACL from the guest: reassemble L2CAP fragments (PB flags), then
// drive the ATT client script on CID 4. Other CIDs are logged only.
function guestAclPacket(pkt) {
  if (pkt.length < 5) return;
  const pb = (pkt[2] >> 4) & 3;
  const payload = pkt.slice(5);
  if (pb === 2 || pb === 0) bleLink.aclBuf = payload.slice();
  else if (bleLink.aclBuf) bleLink.aclBuf = concatBytes(bleLink.aclBuf, payload);
  else bleLink.aclBuf = payload.slice();
  const buf = bleLink.aclBuf;
  if (!buf || buf.length < 4) return;
  const l2capPayloadLen = bleW16(buf, 0);
  if (buf.length < 4 + l2capPayloadLen) return; // incomplete L2CAP PDU
  bleLink.aclBuf = null;
  const cid = bleW16(buf, 2);
  const att = buf.slice(4, 4 + l2capPayloadLen);
  if (cid === 4 && bleLink.connected && bleLink.linkRole === 'central') guestCentralAtt(att);
  else if (cid === 4 && bleLink.connected && bleLink.attStage !== 5) attAdvance(att);
  else if (GUDBG) send({ type: 'log', text: `gu-hci acl cid=0x${cid.toString(16)} ${att.length}B ${guHexHead(att)} (no ATT role)` });
}
function hciCommandReplies(cmd) {
  if (cmd.length < 4 || cmd[0] !== 1) return null; // H4 command only
  const opcode = cmd[1] | (cmd[2] << 8);
  const params = cmd.slice(4);
  switch (opcode) {
    case 0x0C03: bleLinkReset(); return [hciCC(cmd, [])]; // Reset
    case 0x0C35: return []; // Host Number Of Completed Packets: no event
    case 0x1001: return [hciCC(cmd, [0x0B, 0x00, 0x00, 0x0B, 0xDC, 0x02, 0x00, 0x00])]; // Read Local Version (8)
    case 0x1002: return [hciCC(cmd, new Array(64).fill(0))]; // Read Local Supported Commands (64)
    case 0x1005: return [hciCC(cmd, [251, 0, 0, 16, 0])]; // Read Buffer Size: ACL len, SCO len, #ACL, #SCO
    case 0x1008: return [hciCC(cmd, new Array(8).fill(0))]; // Read Local Supported Features
    case 0x1009: return [hciCC(cmd, HCI_BDADDR.slice())]; // Read BD_ADDR
    case 0x2002: return [hciCC(cmd, [251, 0, 16])]; // LE Read Buffer Size (Cordio uses 0x2002)
    case 0x2003: return [hciCC(cmd, new Array(8).fill(0))]; // LE Read Supported States
    case 0x2004: return [hciCC(cmd, [251, 0, 16])]; // LE Read Buffer Size (legacy numbering)
    case 0x200B: // LE Set Scan Parameters: [type, interval(2), window(2), own type, filter]
      bleLink.scanActive = params[0] === 1;
      return [hciCC(cmd, [])];
    case 0x200C: { // LE Set Scan Enable: [enable, filter duplicates]
      const out = [hciCC(cmd, [])];
      if (params[0] === 1 && !bleLink.scanning) {
        bleLink.scanning = true;
        out.push(leAdvertisingReport(2, BLE_VIRTUAL_ADDR_TYPE, BLE_VIRTUAL_ADDR, BLE_VIRTUAL_ADV, -50));
        if (bleLink.scanActive) out.push(leAdvertisingReport(4, BLE_VIRTUAL_ADDR_TYPE, BLE_VIRTUAL_ADDR, [], -50));
        bleLog(`ble-link scan report name=${BLE_VIRTUAL_NAME} (virtual device, active=${bleLink.scanActive})`);
      } else if (params[0] !== 1) {
        bleLink.scanning = false;
      }
      return out;
    }
    case 0x200A: { // LE Set Advertising Enable: page-as-central accepts here
      const out = [hciCC(cmd, [])];
      if (params[0] === 1 && !bleLink.connected) {
        bleLink.connected = true; bleLink.attStage = 0; bleLink.linkRole = 'peripheral';
        resetVirtualAtt();
        out.push(leConnectionComplete(1, BLE_PEER_ADDR_TYPE, BLE_PEER_ADDR));
        const addrText = [...BLE_PEER_ADDR].reverse().map((x) => x.toString(16).padStart(2, '0')).join(':');
        bleLog(`ble-link connected handle=0x0001 role=peripheral peer=${addrText}`);
        out.push(guestAcl(4, [0x02, 128, 0])); // ATT Exchange MTU Request (client mtu 128)
      }
      return out;
    }
    case 0x200D: { // LE Create Connection (guest central): virtual device only
      // HCI LE Create Connection params (H4): opcode(3 incl. plen at
      // cmd[3]), scan interval(2) + window(2) + initiator filter(1)
      // at 4..8, peer addr type at cmd[9], peer addr at cmd[10..16].
      // (First cut read type/addr at 11/12..18 — off by two against
      // the real ArduinoBLE packet probed 2026-12-13, so every guest
      // connect got Command Status 0x12 and never reached ATT.)
      // Real controllers answer this command with Command Status
      // (0x0F), then LE Connection Complete — ArduinoBLE's
      // sendCommand accepts either CC or CS for its opcode, and
      // ATT.connect then polls for the connection-complete event.
      const peerAddrType = cmd.length > 9 ? cmd[9] : 0;
      const peerAddr = cmd.length >= 16 ? [...cmd.slice(10, 16)] : [];
      const isVirtual = peerAddr.length === 6 && peerAddr.every((b, i) => b === BLE_VIRTUAL_ADDR[i]);
      if (isVirtual && !bleLink.connected) {
        bleLink.connected = true; bleLink.attStage = 0; bleLink.linkRole = 'central';
        resetVirtualAtt();
        const addrText = [...peerAddr].reverse().map((x) => x.toString(16).padStart(2, '0')).join(':');
        bleLog(`ble-link connected handle=0x0001 role=central peer=${addrText} (guest-central ATT server active)`);
        return [hciCmdStatus(opcode, 0), leConnectionComplete(0, peerAddrType, peerAddr)];
      }
      return [hciCmdStatus(opcode, 0x12)];
    }
    case 0x0406: { // Disconnect: [handle(2), reason]
      const handle = params.length >= 2 ? bleW16(params, 0) : 0;
      const reason = params.length >= 3 ? params[2] : 0x13;
      if (bleLink.connected && handle === BLE_HANDLE) {
        bleLink.connected = false; bleLink.attStage = 0; bleLink.aclBuf = null; bleLink.linkRole = null;
        resetVirtualAtt();
        bleLog(`ble-link disconnected handle=0x${handle.toString(16)}`);
        return [hciCmdStatus(opcode, 0), hciEvent(0x05, [0, handle & 0xFF, (handle >> 8) & 0xFF, reason])];
      }
      return [hciCmdStatus(opcode, 2)]; // Unknown Connection Identifier
    }
    default: return [hciCC(cmd, [])]; // event masks, firmware setters, unknown: bare CC
  }
}
function serviceGuestHci() {
  if (!emu || typeof wasm.esp32sim_ble_hci_take !== 'function') return;
  if (bleLink.emu !== emu) { bleLink.emu = emu; bleLinkReset(); }
  const n = wasm.esp32sim_ble_hci_take(emu) || 0;
  for (let i = 0; i < n; i++) {
    const len = wasm.esp32sim_ble_hci_len(emu, i);
    const ptr = wasm.esp32sim_ble_hci_ptr(emu, i);
    if (!ptr || !len) continue;
    const pkt = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
    if (pkt[0] === 2) { // ACL from the guest
      if (GUDBG) send({ type: 'log', text: `gu-hci ${pkt.length}B ${guHexHead(pkt)} (acl)` });
      guestAclPacket(pkt);
      continue;
    }
    // Non-command packets (e.g. an H4 Number Of Completed Packets
    // event, type 0x04/0x13, if the stack ever sends one) get no
    // reply: hciCommandReplies returns null for pkt[0] !== 1.
    const replies = hciCommandReplies(pkt);
    if (GUDBG) send({ type: 'log', text: `gu-hci ${pkt.length}B ${guHexHead(pkt)}${replies && replies.length ? ' -> CC/event' : ' (no reply)'} ` });
    if (replies) for (const reply of replies) pushGuestHci(reply);
  }
}
function feedGuestUart(bytes) {
  if (!emu || !wasm.esp32sim_in_text) return;
  if (GUDBG) send({ type: 'log', text: `gu->guest ${bytes.length}B ${guHexHead(bytes)}` });
  // esp32sim hex_decode rejects raw inputs over 64 KiB/message.
  for (let off = 0; off < bytes.length; off += 32768) {
    const chunk = bytes.subarray(off, Math.min(bytes.length, off + 32768));
    let hex = '';
    for (const b of chunk) hex += b.toString(16).padStart(2, '0');
    const msg = enc.encode(JSON.stringify({ t: 'bytes', src: 'uart1', hex }));
    withBytes(msg, (p, n) => wasm.esp32sim_in_text(emu, p, n));
  }
}
const gwPending = new Map();
let gwSeq = 0;

const enc = new TextEncoder();
// Shared stateless decoder (non-streaming decode resets per call):
// drainConsole previously allocated a TextDecoder per console line.
const dec = new TextDecoder();
function put(bytes) {
  const p = wasm.esp32sim_alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, p, bytes.length).set(bytes);
  return p;
}
function withBytes(bytes, f) {
  const p = put(bytes);
  try { return f(p, bytes.length); } finally { wasm.esp32sim_free(p, bytes.length); }
}
function rpc(method, ...args) {
  return new Promise((resolve, reject) => {
    // Bounded in-flight gateway calls: a pipelining guest must not be
    // able to stack unbounded host operations behind the modem.
    if (gwPending.size >= 64) { reject(new Error('gateway in-flight cap')); return; }
    const id = ++gwSeq;
    gwPending.set(id, { resolve, reject });
    send({ type: 'gwCall', id, method, args });
  });
}

function drainConsole(out) {
  if (!emu || !wasm.esp32sim_out_take) return;
  try {
    // esp32sim_out_take is the only staging API (no peek/count export
    // exists in esp32sim.wasm), so this call per run slice stays —
    // even with s3Console off. Checked in the esp32sim source
    // (wasm/src/lib.rs esp32sim_out_take): it replaces e.out with
    // web.take_outbox(), which drains (VecDeque::drain(..)) the
    // guest outbox that send_text/send_binary push onto unboundedly
    // (esp-soc/src/web.rs). Not taking would grow guest-side memory
    // without bound; taking and discarding the batch is safe (the
    // next take replaces e.out, as the cap-break below already
    // relied on). With s3Console off we therefore still take and
    // count lines/bytes exactly as before, but skip the TextDecoder
    // decode, the string allocation, and shipping lines the host
    // would only ignore.
    const n = wasm.esp32sim_out_take(emu);
    let bytes = 0, lines = 0;
    for (let i = 0; i < n; i++) {
      const kind = wasm.esp32sim_out_kind(emu, i), p = wasm.esp32sim_out_ptr(emu, i), len = wasm.esp32sim_out_len(emu, i);
      if (kind !== 1) continue;
      // Guest-UART bridge frames are JSON text starting with '{':
      // intercept them before the console cap so bridge bytes are
      // never dropped by console-volume accounting.
      let text = null;
      if (guestUart && p && len && new Uint8Array(wasm.memory.buffer, p, 1)[0] === 0x7b) {
        try {
          text = dec.decode(new Uint8Array(wasm.memory.buffer, p, len));
          const obj = JSON.parse(text);
          if (obj.t === 'serial' && obj.src === 'uart1') {
            const raw = obj.hex ? hexToBytes(obj.hex) : enc.encode(obj.data || '');
            if (raw && raw.length && uart1QueueBytes + raw.length <= 1048576) {
              uart1Queue.push(raw); uart1QueueBytes += raw.length;
              if (GUDBG) send({ type: 'log', text: `gu<-guest ${raw.length}B ${guHexHead(raw)}` });
              guestUartReleased = true; // guest UART1 is alive: release held RX below
            }
            continue;
          }
        } catch { /* not a JSON frame: fall through to console */ text = null; }
      }
      // Cap per-drain console volume (unchanged semantics, per-call
      // counters now that lines append into the caller's array):
      // guest firmware printing unbounded output must not grow
      // worker memory between host drains.
      if (lines >= 256 || bytes + len > 65536) break;
      bytes += len; lines++;
      if (s3Console) out.push(text ?? dec.decode(new Uint8Array(wasm.memory.buffer, p, len)));
    }
  } catch { /* console drain is best-effort */ }
}

async function init(msg) {
  s3Console = !!msg.s3Console; // default false: drain w/o decode (above)
  guestUart = !!msg.guestUart; // default false: JS modem endpoint (below)
  guestUartReleased = false; uart1Hold = []; uart1HoldBytes = 0;
  uart1Queue = []; uart1QueueBytes = 0; lastModemVtimeUs = 0;
  const imports = { env: {
    host_log: (p, n) => { try { send({ type: 'log', text: dec.decode(new Uint8Array(wasm.memory.buffer, p, n)) }); } catch {} },
    host_jit_compile: () => 0,   // interpreter fallback (esp32sim runs fine)
    host_jit_release: () => {}
  }};
  const mod = await WebAssembly.compile(new Uint8Array(msg.wasm));
  const inst = await WebAssembly.instantiate(mod, imports);
  wasm = inst.exports;
  const boardName = enc.encode(msg.board || 'none');
  emu = withBytes(boardName, (p, n) => wasm.esp32sim_new(p, n, msg.flashMb ?? 4, 0));
  if (!emu) throw new Error('esp32sim_new failed for board ' + (msg.board || 'none'));
  if (wasm.esp32sim_set_jit) { try { wasm.esp32sim_set_jit(emu, 0); } catch {} }
  if (wasm.esp32sim_cpu_hz) hz = wasm.esp32sim_cpu_hz(emu) || hz;
  // BLE virtual controller (optional, host-supplied): s3BleElf is the
  // guest *application* ELF whose symbols locate the VHCI controller
  // hooks (esp32sim_ble_virtual); for packets to flow the same bytes
  // should also be loaded as a kind-4 firmware image above, but
  // forwarding installs from the ELF argument alone (probed: app ELF
  // rc=0 -> forwarding=1; ROM ELF rc=1). bleForward is the forwarding
  // mode (0 off / 1 external-only / 2 Bluedroid-compat); it defaults
  // to 1 when s3BleElf is present. With neither option the historical
  // behaviour is preserved exactly: forward(emu,1) best-effort only
  // when firmware images were loaded, silently.
  // Both calls must happen BEFORE boot; either order works in
  // esp32sim (forward-first is remembered and applied by virtual),
  // we use virtual-then-forward.
  const bleElfBytes = msg.s3BleElf ? new Uint8Array(msg.s3BleElf) : null;
  const bleMode = typeof msg.bleForward === 'number' ? msg.bleForward : (bleElfBytes ? 1 : null);
  let bleVirtualRc = null, bleForwardRc = null, bleForwarding = null;
  function setupBleForwarding(mode) {
    if (bleElfBytes) {
      if (typeof wasm.esp32sim_ble_virtual === 'function') {
        try { bleVirtualRc = withBytes(bleElfBytes, (p, n) => wasm.esp32sim_ble_virtual(emu, p, n)); }
        catch (e) { bleVirtualRc = 1; send({ type: 'log', text: 'esp32sim_ble_virtual threw: ' + (e && e.message || e) }); }
        send({ type: 'log', text: `esp32sim_ble_virtual rc=${bleVirtualRc}` });
      } else {
        send({ type: 'log', text: 'esp32sim_ble_virtual absent in this esp32sim build; BLE forwarding cannot install' });
      }
    }
    if (mode !== null && typeof wasm.esp32sim_ble_forward === 'function') {
      try { bleForwardRc = wasm.esp32sim_ble_forward(emu, mode); }
      catch { bleForwardRc = 1; /* forwarding is best-effort pre-boot */ }
      if (bleElfBytes || typeof msg.bleForward === 'number') {
        send({ type: 'log', text: `esp32sim_ble_forward(${mode}) rc=${bleForwardRc}` });
      }
    }
    if (typeof wasm.esp32sim_ble_forwarding === 'function') {
      try { bleForwarding = wasm.esp32sim_ble_forwarding(emu); } catch { /* best-effort */ }
    }
  }
  // Optional coprocessor firmware images (host-supplied; esp32sim kinds:
  // 0 rom / 1 bootloader / 2 ptable / 3 app / 4 elf / 5 flash).
  let booted = false;
  if (msg.firmware && msg.firmware.length) {
    for (const f of msg.firmware) {
      const rc = withBytes(new Uint8Array(f.data), (p, n) => wasm.esp32sim_load(emu, f.kind, p, n));
      if (rc !== 0) send({ type: 'log', text: `esp32sim_load kind=${f.kind} rc=${rc}` });
    }
    setupBleForwarding(bleMode ?? 1); // legacy: forward(1) after loads, before boot
    booted = wasm.esp32sim_boot(emu, 0) === 0;
    send({ type: 'log', text: `coprocessor firmware boot ${booted ? 'ok' : 'failed'}` });
  } else {
    if (bleElfBytes || bleMode !== null) setupBleForwarding(bleMode ?? 1);
    // Bare S3 (ROM only): cycles advance; the modem endpoint below is
    // what the RA guest talks to. Boot so run/cycles behave normally.
    try { booted = wasm.esp32sim_boot(emu, 0) === 0; } catch { booted = false; }
  }
  // HCI forwarding queue (copies out of wasm memory before next take).
  let hciQueue = [], hciQueueOff = 0, hciQueueBytes = 0;
  function hciFill() {
    const n = wasm.esp32sim_ble_hci_take(emu) || 0;
    for (let i = 0; i < n; i++) {
      const len = wasm.esp32sim_ble_hci_len(emu, i);
      const ptr = wasm.esp32sim_ble_hci_ptr(emu, i);
      if (ptr && len) {
        hciQueue.push(new Uint8Array(wasm.memory.buffer, ptr, len).slice());
        hciQueueBytes += len;
      }
    }
    if (hciQueueBytes > 262144) { hciQueue = []; hciQueueOff = 0; hciQueueBytes = 0; }
  }
  if (guestUart) {
    send({ type: 'log', text: 'guest-UART bridge active: S3 firmware terminates SCI1 modem protocol (modem.js endpoint replaced)' });
  }
  modem = guestUart ? null : new WifiS3ModemServer({
    scan: () => rpc('scan'),
    connect: (sock, host, portNo) => rpc('connect', sock, host, portNo),
    send: (sock, bytes) => rpc('send', sock, new Uint8Array(bytes)),
    available: (sock) => rpc('available', sock),
    recv: async (sock, max) => new Uint8Array(await rpc('recv', sock, max)),
    close: (sock) => rpc('close', sock),
    dns: (host) => rpc('dns', host),
    udpBegin: (sock, port, addr) => rpc('udpBegin', sock, port, addr),
    udpPoll: (sock) => rpc('udpPoll', sock),
    udpSend: (sock, host, port, bytes) => rpc('udpSend', sock, host, port, new Uint8Array(bytes)),
    udpClose: (sock) => rpc('udpClose', sock),
    tlsConnect: (sock, host, port) => rpc('tlsConnect', sock, host, port),
    serverListen: (sock, port) => rpc('serverListen', sock, port),
    serverAccept: (srv, client) => rpc('serverAccept', srv, client),
    serverEnd: (sock) => rpc('serverEnd', sock),
    // BLE HCI passthrough on the esp32sim instance (bridge builds export
    // esp32sim_ble_hci_* with indexed ptr/len after take(); the plain
    // build may not — then these throw and the modem answers ERROR, a
    // documented missing mechanism: HCI forwarding also needs the
    // virtual-controller application ELF installed via
    // esp32sim_ble_virtual + esp32sim_ble_forward(emu,mode) before
    // boot, which the host supplies via the s3BleElf session option
    // (usually the same bytes also loaded via s3Firmware kind 4);
    // see BLE-ARTIFACT.md.)
    bleHciAvailable: async () => {
      if (!emu || typeof wasm.esp32sim_ble_hci_take !== 'function') throw new Error('ble hci unavailable in this esp32sim build');
      hciFill();
      return hciQueueBytes;
    },
    bleHciRead: async (max) => {
      if (!emu || typeof wasm.esp32sim_ble_hci_take !== 'function') throw new Error('ble hci unavailable in this esp32sim build');
      hciFill();
      const out = new Uint8Array(Math.min(hciQueueBytes, max));
      let o = 0;
      while (o < out.length) {
        const head = hciQueue[0];
        const takeN = Math.min(head.length - hciQueueOff, out.length - o);
        out.set(head.subarray(hciQueueOff, hciQueueOff + takeN), o);
        o += takeN; hciQueueOff += takeN; hciQueueBytes -= takeN;
        if (hciQueueOff >= head.length) { hciQueue.shift(); hciQueueOff = 0; }
      }
      return out;
    },
    bleHciWrite: async (bytes) => {
      if (!emu || typeof wasm.esp32sim_ble_hci_rx_push !== 'function') throw new Error('ble hci unavailable in this esp32sim build');
      const rc = withBytes(new Uint8Array(bytes), (pp, nn) => wasm.esp32sim_ble_hci_rx_push(emu, pp, nn));
      if (rc !== 0) throw new Error('ble hci rx_push rejected rc=' + rc);
    }
  }, {
    mac: msg.mac,
    onTx: (bytes, reqVtimeUs) => send({ type: 'modemTx', bytes, reqVtimeUs }),
    onEvent: (e) => send({ type: 'rpc', ...e })
  });
  send({ type: 'ready', hz, booted, firmwareLoaded: !!(msg.firmware && msg.firmware.length), bleVirtualRc, bleForwardRc, bleForwarding, guestUart });
}

function runUntil(targetCycles) {
  const t0 = performance.now();
  const consoleLines = [];
  let cycles = emu ? wasm.esp32sim_cycles(emu) : 0;
  // Cap one burst at ~2 ms virtual (480k cycles @240MHz): esp32sim_run
  // blocks the worker, and modem replies must not wait behind long
  // catch-up bursts. The host re-sends on slice reply; S3 cycles may
  // lag RA virtual time at high speeds (modem timestamps come from
  // the RA clock, so the guest-facing path stays timely).
  const capped = Math.min(targetCycles, cycles + 480000);
  while (emu && cycles < capped) {
    const slice = Math.min(S3_SLICE, capped - cycles);
    wasm.esp32sim_run(emu, slice, Date.now());
    cycles = wasm.esp32sim_cycles(emu);
    drainConsole(consoleLines);
  }
  busyMs += performance.now() - t0;
  // Boot-race hold release: once the guest has booted (cycle
  // threshold or first UART1 output above), replay held modemRx
  // bytes into guest UART1 in order.
  if (guestUart) {
    if (!guestUartReleased && cycles >= GUEST_UART_RELEASE_CYCLES) guestUartReleased = true;
    if (guestUartReleased && uart1HoldBytes > 0) {
      for (const c of uart1Hold) feedGuestUart(c);
      uart1Hold = []; uart1HoldBytes = 0;
    }
  }
  // Guest-UART controller duty: answer any guest VHCI commands that
  // arrived this slice (forwarding mode 1: page is the controller).
  if (guestUart) serviceGuestHci();
  // Guest-UART bridge: flush this slice's guest UART1 output to the
  // host as one modemTx (stream order preserved; RA parser is
  // stream-based). Sent before the slice reply so the host's modem
  // queue sees bytes ahead of the pace kick.
  if (guestUart && uart1QueueBytes > 0) {
    const all = new Uint8Array(uart1QueueBytes);
    let o = 0;
    for (const c of uart1Queue) { all.set(c, o); o += c.length; }
    uart1Queue = []; uart1QueueBytes = 0;
    send({ type: 'modemTx', bytes: all, reqVtimeUs: lastModemVtimeUs });
  }
  return { type: 'slice', cycles, busyMs: Math.round(busyMs * 10) / 10, console: consoleLines };
}

onPortMessage = (m) => {
  try {
    switch (m.type) {
      case 'init': init(m).catch((e) => send({ type: 'log', text: 's3 init failed: ' + (e.stack || e) })); break;
      case 'runUntil': send(runUntil(m.targetCycles)); break;
      case 'modemRx': {
        const b = new Uint8Array(m.bytes);
        lastModemVtimeUs = m.vtimeUs || lastModemVtimeUs;
        if (guestUart && !guestUartReleased) {
          if (uart1HoldBytes + b.length <= 65536) { uart1Hold.push(b); uart1HoldBytes += b.length; }
        }
        else if (guestUart) feedGuestUart(b);
        else if (modem) modem.feed(b, m.vtimeUs || 0);
        break;
      }
      case 'gwResult': {
        const p = gwPending.get(m.id);
        if (p) { gwPending.delete(m.id); m.ok ? p.resolve(m.value) : p.reject(new Error(m.error || 'gateway error')); }
        break;
      }
      case 'console': if (emu) withBytes(enc.encode(m.text), (p, n) => wasm.esp32sim_in_text(emu, p, n)); break;
      case 'close': break;
    }
  } catch (e) {
    send({ type: 'log', text: 's3-worker error: ' + (e.stack || e) });
  }
};

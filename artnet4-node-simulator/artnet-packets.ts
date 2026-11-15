/**
 * Art-Net 4 packet encoding/decoding for the simulated node: only the
 * packets a DMX/RDM output gateway needs (ArtPoll/-Reply, ArtDmx,
 * ArtTodRequest/-Control/-Data, ArtRdm, ArtAddress). Layouts follow
 * `pixelmapper-hardware/protocol/artnet4-digest.md`.
 */

// ── Constants ──────────────────────────────────────────────────────────────

/** Art-Net UDP port (also written into ArtPollReply.Port). */
export const ARTNET_PORT = 6454;

/** OpCodes (little-endian on the wire). */
export const OP = {
  POLL: 0x2000,
  POLL_REPLY: 0x2100,
  DMX: 0x5000,
  SYNC: 0x5200,
  ADDRESS: 0x6000,
  TOD_REQUEST: 0x8000,
  TOD_DATA: 0x8100,
  TOD_CONTROL: 0x8200,
  RDM: 0x8300,
} as const;

/** ArtTodControl commands. */
export const ATC_FLUSH = 0x01;

const ID = new TextEncoder().encode('Art-Net\0');
const PROTOCOL_VERSION = 14;

// ── Header ─────────────────────────────────────────────────────────────────

/** OpCode of a datagram, or null when it is not Art-Net. */
export function opCode(buf: Uint8Array): number | null {
  if (buf.length < 10) return null;
  for (let i = 0; i < 8; i++) if (buf[i] !== ID[i]) return null;
  return buf[8]! | (buf[9]! << 8);
}

/** Allocates a packet with ID, OpCode and (except ArtPollReply) ProtVer. */
function packet(op: number, size: number): { buf: Uint8Array; view: DataView } {
  const buf = new Uint8Array(size);
  buf.set(ID, 0);
  buf[8] = op & 0xff;
  buf[9] = op >> 8;
  if (op !== OP.POLL_REPLY) buf[11] = PROTOCOL_VERSION;
  return { buf, view: new DataView(buf.buffer) };
}

/** Writes a NUL-terminated ASCII string into a fixed field. */
function writeString(buf: Uint8Array, offset: number, size: number, text: string): void {
  const bytes = new TextEncoder().encode(text).subarray(0, size - 1);
  buf.set(bytes, offset);
}

// ── ArtPollReply ───────────────────────────────────────────────────────────

/** What the node reports about itself. */
export interface NodeInfo {
  ip: [number, number, number, number];
  mac: [number, number, number, number, number, number];
  shortName: string;
  longName: string;
  /** 15-bit Port-Address of the single DMX output port. */
  portAddress: number;
  /** ArtDmx received recently (GoodOutputA bit 7). */
  outputActive: boolean;
  /** Replies sent so far (NodeReport counter). */
  replyCount: number;
}

/** OEM code "unknown"; the simulator is no Pixelmapper Node. */
const OEM_UNKNOWN = 0x00ff;
/** ESTA prototyping ID, so it never matches a real manufacturer. */
const ESTA_SIMULATOR = 0x7ffe;

/** ArtPollReply (239 bytes) for the node's one output port, BindIndex 1. */
export function encodePollReply(n: NodeInfo): Uint8Array {
  const { buf, view } = packet(OP.POLL_REPLY, 239);
  buf.set(n.ip, 10);
  view.setUint16(14, ARTNET_PORT, true);
  view.setUint16(16, 0x0100); // VersInfo 1.0
  buf[18] = (n.portAddress >> 8) & 0x7f; // NetSwitch
  buf[19] = (n.portAddress >> 4) & 0x0f; // SubSwitch
  view.setUint16(20, OEM_UNKNOWN);
  buf[23] = 0b1100_0010; // Status1: indicators normal, RDM capable
  view.setUint16(24, ESTA_SIMULATOR, true); // EstaMan is little-endian here
  writeString(buf, 26, 18, n.shortName);
  writeString(buf, 44, 64, n.longName);
  writeString(buf, 108, 64, `#0001 [${String(n.replyCount % 10000).padStart(4, '0')}] Power On Tests successful`);
  view.setUint16(172, 1); // NumPorts
  buf[174] = 0x80; // PortTypes[0]: DMX512 output
  buf[178] = 0x08; // GoodInput[0]: input disabled
  buf[182] = n.outputActive ? 0x80 : 0x00; // GoodOutputA[0]
  buf[190] = n.portAddress & 0x0f; // SwOut[0]
  buf[200] = 0x00; // Style: StNode
  buf.set(n.mac, 201);
  buf.set(n.ip, 207); // BindIp = own IP (root device)
  buf[211] = 1; // BindIndex
  buf[212] = 0b0000_1000; // Status2: 15-bit Port-Address
  buf[213] = 0b0110_0000; // GoodOutputB[0]: RDM enabled, continuous, discovery idle
  view.setUint16(226, 44); // RefreshRate
  return buf;
}

// ── ArtDmx ─────────────────────────────────────────────────────────────────

/** Decoded ArtDmx. */
export interface ArtDmx {
  portAddress: number;
  data: Uint8Array;
}

/** Decodes ArtDmx (null when too short). */
export function decodeDmx(buf: Uint8Array): ArtDmx | null {
  if (buf.length < 18) return null;
  const length = (buf[16]! << 8) | buf[17]!;
  return {
    portAddress: ((buf[15]! & 0x7f) << 8) | buf[14]!,
    data: buf.subarray(18, 18 + Math.min(length, 512)),
  };
}

// ── RDM (TOD, ArtRdm) ──────────────────────────────────────────────────────

/** Port-Addresses an ArtTodRequest asks for. */
export function decodeTodRequest(buf: Uint8Array): number[] {
  if (buf.length < 24) return [];
  const net = buf[21]! & 0x7f;
  const count = Math.min(buf[23]!, 32);
  return Array.from({ length: count }, (_, i) => (net << 8) | (buf[24 + i] ?? 0));
}

/** Port-Address and command of an ArtTodControl. */
export function decodeTodControl(buf: Uint8Array): { portAddress: number; command: number } | null {
  if (buf.length < 24) return null;
  return { portAddress: ((buf[21]! & 0x7f) << 8) | buf[23]!, command: buf[22]! };
}

/** ArtTodData packets (≤ 200 UIDs each) for one port. */
export function encodeTodData(portAddress: number, uids: Array<[number, number]>): Uint8Array[] {
  const blocks: Uint8Array[] = [];
  for (let block = 0; block === 0 || block * 200 < uids.length; block++) {
    const chunk = uids.slice(block * 200, block * 200 + 200);
    const { buf, view } = packet(OP.TOD_DATA, 28 + chunk.length * 6);
    buf[12] = 0x01; // RDM Standard V1.0
    buf[13] = 1; // Port
    buf[20] = 1; // BindIndex
    buf[21] = (portAddress >> 8) & 0x7f;
    buf[22] = 0x00; // TodFull
    buf[23] = portAddress & 0xff;
    view.setUint16(24, uids.length);
    buf[26] = block;
    buf[27] = chunk.length;
    chunk.forEach(([mfr, dev], i) => {
      view.setUint16(28 + i * 6, mfr);
      view.setUint32(30 + i * 6, dev);
    });
    blocks.push(buf);
  }
  return blocks;
}

/** Decoded ArtRdm: Port-Address and the RDM frame with its 0xCC start code restored. */
export function decodeRdm(buf: Uint8Array): { portAddress: number; frame: Uint8Array } | null {
  if (buf.length < 25) return null;
  const frame = new Uint8Array(buf.length - 24 + 1);
  frame[0] = 0xcc;
  frame.set(buf.subarray(24), 1);
  return { portAddress: ((buf[21]! & 0x7f) << 8) | buf[23]!, frame };
}

/** ArtRdm carrying an RDM frame (given with 0xCC, sent without it). */
export function encodeRdm(portAddress: number, frame: Uint8Array): Uint8Array {
  const { buf } = packet(OP.RDM, 24 + frame.length - 1);
  buf[12] = 0x01;
  buf[21] = (portAddress >> 8) & 0x7f;
  buf[22] = 0x00; // ArProcess
  buf[23] = portAddress & 0xff;
  buf.set(frame.subarray(1), 24);
  return buf;
}

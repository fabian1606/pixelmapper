/**
 * E1.20 RDM responder for the simulated devices: parses one RDM request
 * (with start code 0xCC) and builds the response frame.
 *
 * Supported PIDs are the ones a controller needs to identify, address and
 * re-mode a device; everything else answers NACK UNKNOWN_PID, which the
 * bridge treats as "not supported". Discovery is not needed: over Art-Net
 * the node proxies it and only reports the TOD.
 */
import { footprint } from './rig';
import type { SimDevice } from './rig';

// ── Constants ──────────────────────────────────────────────────────────────

export const RDM_START_CODE = 0xcc;
const RDM_SUB_START_CODE = 0x01;
const MAX_PDL = 231;

/** Command classes. */
const CC = { GET: 0x20, GET_RESPONSE: 0x21, SET: 0x30, SET_RESPONSE: 0x31 } as const;

/** Response types. */
const ACK = 0x00;
const NACK_REASON = 0x02;

/** NACK reasons. */
const NR = { UNKNOWN_PID: 0x0000, FORMAT_ERROR: 0x0001, UNSUPPORTED_COMMAND_CLASS: 0x0005, DATA_OUT_OF_RANGE: 0x0006, SUB_DEVICE_OUT_OF_RANGE: 0x0009 } as const;

/** PIDs this responder implements. */
export const PID = {
  SUPPORTED_PARAMETERS: 0x0050,
  DEVICE_INFO: 0x0060,
  DEVICE_MODEL_DESCRIPTION: 0x0080,
  MANUFACTURER_LABEL: 0x0081,
  DEVICE_LABEL: 0x0082,
  SOFTWARE_VERSION_LABEL: 0x00c0,
  DMX_PERSONALITY: 0x00e0,
  DMX_PERSONALITY_DESCRIPTION: 0x00e1,
  DMX_START_ADDRESS: 0x00f0,
  IDENTIFY_DEVICE: 0x1000,
} as const;

/** PIDs listed in SUPPORTED_PARAMETERS (the E1.20 required ones are left out, as the spec says). */
const OPTIONAL_PIDS = [
  PID.DEVICE_MODEL_DESCRIPTION, PID.MANUFACTURER_LABEL, PID.DEVICE_LABEL,
  PID.DMX_PERSONALITY, PID.DMX_PERSONALITY_DESCRIPTION,
];

const SOFTWARE_VERSION = 0x0001_0000;
const SOFTWARE_LABEL = 'Pixelmapper Simulator 1.0';

// ── Frames ─────────────────────────────────────────────────────────────────

/** A parsed RDM request. */
export interface RdmRequest {
  destManufacturer: number;
  destDevice: number;
  source: Uint8Array;
  transaction: number;
  subDevice: number;
  commandClass: number;
  pid: number;
  data: Uint8Array;
}

/** Sum of all bytes modulo 2^16 (E1.20 checksum, start code included). */
function checksum(bytes: Uint8Array): number {
  let sum = 0;
  for (const b of bytes) sum = (sum + b) & 0xffff;
  return sum;
}

/** Parses a frame starting with 0xCC; null when it is malformed. */
export function parseRdm(frame: Uint8Array): RdmRequest | null {
  if (frame.length < 26 || frame[0] !== RDM_START_CODE || frame[1] !== RDM_SUB_START_CODE) return null;
  const length = frame[2]!;
  const pdl = frame[23]!;
  if (length !== 24 + pdl || frame.length < length + 2) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (checksum(frame.subarray(0, length)) !== view.getUint16(length)) return null;
  return {
    destManufacturer: view.getUint16(3),
    destDevice: view.getUint32(5),
    source: frame.slice(9, 15),
    transaction: frame[15]!,
    subDevice: view.getUint16(18),
    commandClass: frame[20]!,
    pid: view.getUint16(21),
    data: frame.slice(24, 24 + pdl),
  };
}

/** Builds a response frame (with 0xCC) for a request. */
export function buildResponse(device: SimDevice, req: RdmRequest, responseType: number, data: Uint8Array): Uint8Array {
  const pdl = Math.min(data.length, MAX_PDL);
  const frame = new Uint8Array(26 + pdl);
  const view = new DataView(frame.buffer);
  frame[0] = RDM_START_CODE;
  frame[1] = RDM_SUB_START_CODE;
  frame[2] = 24 + pdl;
  frame.set(req.source, 3);
  view.setUint16(9, device.manufacturerId);
  view.setUint32(11, device.deviceId);
  frame[15] = req.transaction;
  frame[16] = responseType;
  frame[17] = 0; // message count: no queued messages
  view.setUint16(18, req.subDevice);
  frame[20] = req.commandClass + 1;
  view.setUint16(21, req.pid);
  frame[23] = pdl;
  frame.set(data.subarray(0, pdl), 24);
  view.setUint16(24 + pdl, checksum(frame.subarray(0, 24 + pdl)));
  return frame;
}

/** True when a request is addressed to this device (directly or by broadcast). */
export function addressedTo(device: SimDevice, req: RdmRequest): boolean {
  if (req.destDevice === 0xffffffff) return req.destManufacturer === 0xffff || req.destManufacturer === device.manufacturerId;
  return req.destManufacturer === device.manufacturerId && req.destDevice === device.deviceId;
}

/** True for all-call and vendorcast UIDs (no response allowed). */
export function isBroadcast(req: RdmRequest): boolean {
  return req.destDevice === 0xffffffff;
}

// ── Encoding helpers ───────────────────────────────────────────────────────

/** Big-endian u16. */
const u16 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
/** Big-endian u32. */
const u32 = (v: number) => [(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
/** ASCII label, at most 32 bytes, no NUL. */
const label = (s: string) => Array.from(new TextEncoder().encode(s.slice(0, 32)));

/** DEVICE_INFO (19 bytes). */
function deviceInfo(d: SimDevice): number[] {
  return [
    ...u16(0x0100), ...u16(d.modelId), ...u16(d.productCategory), ...u32(SOFTWARE_VERSION),
    ...u16(footprint(d)), d.personality, d.personalities.length, ...u16(d.startAddress),
    ...u16(0), 0,
  ];
}

// ── Handling ───────────────────────────────────────────────────────────────

/** Result of handling a request: response bytes (null = no answer) and whether state changed. */
export interface RdmResult {
  response: Uint8Array | null;
  changed: boolean;
}

/** Handles a GET; returns the ACK data or a NACK reason. */
function handleGet(d: SimDevice, req: RdmRequest): number[] | { nack: number } {
  switch (req.pid) {
    case PID.SUPPORTED_PARAMETERS: return OPTIONAL_PIDS.flatMap(u16);
    case PID.DEVICE_INFO: return deviceInfo(d);
    case PID.DEVICE_MODEL_DESCRIPTION: return label(d.modelName);
    case PID.MANUFACTURER_LABEL: return label(d.manufacturerName);
    case PID.DEVICE_LABEL: return label(d.label);
    case PID.SOFTWARE_VERSION_LABEL: return label(SOFTWARE_LABEL);
    case PID.DMX_PERSONALITY: return [d.personality, d.personalities.length];
    case PID.DMX_PERSONALITY_DESCRIPTION: {
      if (req.data.length !== 1) return { nack: NR.FORMAT_ERROR };
      const p = req.data[0]!;
      const mode = d.personalities[p - 1];
      if (!mode) return { nack: NR.DATA_OUT_OF_RANGE };
      return [p, ...u16(mode.slots.length), ...label(mode.name)];
    }
    case PID.DMX_START_ADDRESS: return u16(d.startAddress);
    case PID.IDENTIFY_DEVICE: return [d.identify ? 1 : 0];
    default: return { nack: NR.UNKNOWN_PID };
  }
}

/** Handles a SET; mutates the device and returns a NACK reason on failure. */
function handleSet(d: SimDevice, req: RdmRequest): { nack: number } | null {
  const view = new DataView(req.data.buffer, req.data.byteOffset, req.data.byteLength);
  switch (req.pid) {
    case PID.DEVICE_LABEL:
      if (req.data.length > 32) return { nack: NR.FORMAT_ERROR };
      d.label = new TextDecoder().decode(req.data).replace(/\0.*$/s, '');
      return null;
    case PID.DMX_PERSONALITY: {
      if (req.data.length !== 1) return { nack: NR.FORMAT_ERROR };
      const p = req.data[0]!;
      if (p < 1 || p > d.personalities.length) return { nack: NR.DATA_OUT_OF_RANGE };
      d.personality = p;
      return null;
    }
    case PID.DMX_START_ADDRESS: {
      if (req.data.length !== 2) return { nack: NR.FORMAT_ERROR };
      const address = view.getUint16(0);
      if (address < 1 || address + footprint(d) - 1 > 512) return { nack: NR.DATA_OUT_OF_RANGE };
      d.startAddress = address;
      return null;
    }
    case PID.IDENTIFY_DEVICE: {
      if (req.data.length !== 1) return { nack: NR.FORMAT_ERROR };
      if (req.data[0]! > 1) return { nack: NR.DATA_OUT_OF_RANGE };
      d.identify = req.data[0] === 1;
      return null;
    }
    default:
      return { nack: [PID.SUPPORTED_PARAMETERS, PID.DEVICE_INFO, PID.DEVICE_MODEL_DESCRIPTION, PID.MANUFACTURER_LABEL,
        PID.SOFTWARE_VERSION_LABEL, PID.DMX_PERSONALITY_DESCRIPTION].includes(req.pid as never)
        ? NR.UNSUPPORTED_COMMAND_CLASS
        : NR.UNKNOWN_PID };
  }
}

/** Handles one request addressed to `device` (see {@link addressedTo}). */
export function handleRdm(device: SimDevice, req: RdmRequest): RdmResult {
  const broadcast = isBroadcast(req);
  const nack = (reason: number): RdmResult => ({
    response: broadcast ? null : buildResponse(device, req, NACK_REASON, new Uint8Array(u16(reason))),
    changed: false,
  });

  if (req.subDevice !== 0 && req.subDevice !== 0xffff) return nack(NR.SUB_DEVICE_OUT_OF_RANGE);

  if (req.commandClass === CC.GET) {
    // GET to a broadcast UID is invalid and never answered.
    if (broadcast) return { response: null, changed: false };
    const result = handleGet(device, req);
    if (!Array.isArray(result)) return nack(result.nack);
    return { response: buildResponse(device, req, ACK, new Uint8Array(result)), changed: false };
  }
  if (req.commandClass === CC.SET) {
    const result = handleSet(device, req);
    if (result) return nack(result.nack);
    return { response: broadcast ? null : buildResponse(device, req, ACK, new Uint8Array()), changed: true };
  }
  // Discovery is proxied by the node over Art-Net; other classes are not answered.
  return { response: null, changed: false };
}

/** Exposed for tests. */
export const _internal = { checksum, CC };

// @vitest-environment node
/**
 * Unit tests of the Art-Net simulator layer: rig loading from the library,
 * RDM request handling, Art-Net packet layouts and the DMX → look decoding.
 * The end-to-end path (real controller ↔ simulator) is checked by hand with
 * `pmnet --bind 127.0.0.1:0 --broadcast 127.0.0.1:6455 tod` (see architecture.md).
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { encodePollReply, encodeRdm, decodeRdm, encodeTodData, opCode, OP } from './artnet-packets';
import { PID, _internal, addressedTo, handleRdm, parseRdm, RDM_START_CODE } from './rdm-responder';
import type { RdmRequest } from './rdm-responder';
import { footprint, loadRig } from './rig';
import type { SimDevice } from './rig';
import { deviceLook } from './ui/device-look';
import type { SlotRole } from './ofl-modes';

const REPO = fileURLToPath(new URL('..', import.meta.url));

/** A device from the own library (always present, no OFL clone needed). */
function xTube(): SimDevice {
  const [device] = loadRig(REPO, [{ fixture: 'botex-xb/x-tube-500', count: 1 }]);
  return device!;
}

/** Encodes a request frame (with 0xCC) to a device. */
function request(d: SimDevice, cc: number, pid: number, data: number[] = [], dest?: [number, number]): Uint8Array {
  const frame = new Uint8Array(26 + data.length);
  const view = new DataView(frame.buffer);
  frame[0] = RDM_START_CODE;
  frame[1] = 0x01;
  frame[2] = 24 + data.length;
  view.setUint16(3, dest?.[0] ?? d.manufacturerId);
  view.setUint32(5, dest?.[1] ?? d.deviceId);
  view.setUint16(9, 0x7ff0);
  view.setUint32(11, 2);
  frame[15] = 7;
  frame[16] = 1;
  frame[20] = cc;
  view.setUint16(21, pid);
  frame[23] = data.length;
  frame.set(data, 24);
  view.setUint16(24 + data.length, _internal.checksum(frame.subarray(0, 24 + data.length)));
  return frame;
}

/** Parses a request, runs it and parses the response. */
function roundTrip(d: SimDevice, frame: Uint8Array) {
  const req = parseRdm(frame) as RdmRequest;
  expect(req).not.toBeNull();
  const { response, changed } = handleRdm(d, req);
  if (!response) return { response: null, changed };
  const view = new DataView(response.buffer);
  return {
    response: { type: response[16], cc: response[20], tn: response[15], data: response.subarray(24, 24 + response[23]!), view },
    changed,
    raw: response,
  };
}

describe('rig', () => {
  it('loads a library fixture with its RDM IDs and patches it from address 1', () => {
    const d = xTube();
    expect(d.manufacturerId).toBe(0x7ff1);
    expect(d.modelId).toBe(80);
    expect(d.startAddress).toBe(1);
    expect(footprint(d)).toBe(18);
    expect(d.personalities[0]!.pixelCount).toBe(6);
  });
});

describe('rdm responder', () => {
  it('answers DEVICE_INFO with footprint, personality and address', () => {
    const d = xTube();
    const { response, raw } = roundTrip(d, request(d, _internal.CC.GET, PID.DEVICE_INFO));
    expect(response?.type).toBe(0); // ACK
    expect(response?.cc).toBe(0x21);
    expect(response?.tn).toBe(7);
    expect(response?.data.length).toBe(19);
    const info = new DataView(response!.data.buffer, response!.data.byteOffset);
    expect(info.getUint16(2)).toBe(80); // model
    expect(info.getUint16(10)).toBe(18); // footprint
    expect(info.getUint16(14)).toBe(1); // start address
    // Response checksum is valid.
    const len = raw![2]!;
    expect(new DataView(raw!.buffer).getUint16(len)).toBe(_internal.checksum(raw!.subarray(0, len)));
  });

  it('sets the start address and rejects one that overflows the universe', () => {
    const d = xTube();
    expect(roundTrip(d, request(d, _internal.CC.SET, PID.DMX_START_ADDRESS, [0x00, 0x64])).changed).toBe(true);
    expect(d.startAddress).toBe(100);
    const bad = roundTrip(d, request(d, _internal.CC.SET, PID.DMX_START_ADDRESS, [0x01, 0xff]));
    expect(bad.response?.type).toBe(2); // NACK
    expect(bad.response?.view.getUint16(24)).toBe(0x0006); // DATA_OUT_OF_RANGE
    expect(d.startAddress).toBe(100);
  });

  it('NACKs unknown PIDs and applies broadcast SETs without answering', () => {
    const d = xTube();
    expect(roundTrip(d, request(d, _internal.CC.GET, 0x0200, [0])).response?.view.getUint16(24)).toBe(0x0000);
    const frame = request(d, _internal.CC.SET, PID.IDENTIFY_DEVICE, [1], [0xffff, 0xffffffff]);
    expect(addressedTo(d, parseRdm(frame)!)).toBe(true);
    const result = roundTrip(d, frame);
    expect(result.response).toBeNull();
    expect(d.identify).toBe(true);
  });

  it('drops frames with a bad checksum', () => {
    const d = xTube();
    const frame = request(d, _internal.CC.GET, PID.DEVICE_INFO);
    frame[frame.length - 1]! ^= 0xff;
    expect(parseRdm(frame)).toBeNull();
  });
});

describe('art-net packets', () => {
  it('encodes a 239-byte ArtPollReply with the port and RDM flag', () => {
    const reply = encodePollReply({
      ip: [127, 0, 0, 1], mac: [2, 0, 0, 0, 0, 1], shortName: 'S', longName: 'L',
      portAddress: 0x0123, outputActive: true, replyCount: 0,
    });
    expect(reply.length).toBe(239);
    expect(opCode(reply)).toBe(OP.POLL_REPLY);
    expect([reply[14], reply[15]]).toEqual([0x36, 0x19]); // Port 6454, little-endian
    expect(reply[18]).toBe(0x01); // NetSwitch
    expect(reply[19]).toBe(0x02); // SubSwitch
    expect(reply[190]).toBe(0x03); // SwOut
    expect(reply[23]! & 0x02).toBe(0x02); // RDM capable
  });

  it('splits the TOD into blocks of 200 UIDs', () => {
    const uids = Array.from({ length: 250 }, (_, i) => [0x7ff1, i] as [number, number]);
    const blocks = encodeTodData(1, uids);
    expect(blocks.map(b => b[27])).toEqual([200, 50]);
    expect(blocks.map(b => b[26])).toEqual([0, 1]);
    expect(encodeTodData(1, [])).toHaveLength(1); // empty TOD is still answered
  });

  it('strips and restores the RDM start code in ArtRdm', () => {
    const frame = new Uint8Array([0xcc, 0x01, 0x18, 1, 2, 3]);
    const art = encodeRdm(0x0105, frame);
    expect(art[24]).toBe(0x01);
    expect(decodeRdm(art)).toEqual({ portAddress: 0x0105, frame });
  });
});

describe('device look', () => {
  it('colours pixels from per-pixel RGB channels', () => {
    const slots: SlotRole[] = [0, 1].flatMap(pixel => ['red', 'green', 'blue'].map(color => ({ kind: 'color' as const, color, pixel, fine: false })));
    const dmx = new Uint8Array(512);
    dmx.set([255, 0, 0, 0, 0, 255], 9);
    expect(deviceLook(slots, 2, dmx, 10).pixels).toEqual([[1, 0, 0], [0, 0, 1]]);
  });

  it('filters white with CMY, scales by dimmer and closes the shutter', () => {
    const slots: SlotRole[] = [
      { kind: 'shutter', ranges: [{ from: 0, to: 31, effect: 'closed' }, { from: 32, to: 255, effect: 'open' }] },
      { kind: 'dimmer', fine: false },
      { kind: 'color', color: 'cyan', pixel: null, fine: false },
      { kind: 'pan', fine: false, range: 540 },
    ];
    const dmx = new Uint8Array(512);
    dmx.set([255, 255, 255, 255]);
    const open = deviceLook(slots, 1, dmx, 1);
    expect(open.pixels[0]).toEqual([0, 1, 1]);
    expect(open.pan).toBe(270); // DMX 255 = end of the 540° range, measured from its centre
    dmx[0] = 0;
    expect(deviceLook(slots, 1, dmx, 1).pixels[0]).toEqual([0, 0, 0]);
  });
});

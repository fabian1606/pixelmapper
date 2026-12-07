/**
 * APC Mini mk2 driver on the platform MIDI contract (ADR 0003): input
 * mapping, LED feedback, unplug, and the no-MIDI message.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MidiApi, MidiStateChange, Platform, SharedGlobals } from '@pixelmapper/extension-api';
import { APCMiniMk2Driver } from './driver';

/** Installs a host stub that only provides `platform`. */
function stubPlatform(midi: MidiApi | null) {
  const platform: Platform = { kind: 'web', serial: null, midi, artnetBridge: null };
  globalThis.__PIXELMAPPER_SHARED__ = { vue: {}, pinia: {}, api: { platform } as unknown as SharedGlobals['api'] };
}

/** Fake MIDI with one APC input/output; exposes hooks to inject messages and state changes. */
function fakeMidi() {
  let onMessage: ((d: Uint8Array) => void) | null = null;
  let onState: ((c: MidiStateChange) => void) | null = null;
  const sent: number[][] = [];
  /** Test switches: make `send` throw. */
  const ctl = { failSend: false };
  const api: MidiApi = {
    requestAccess: async () => ({
      inputs: () => [{ id: 'in', name: 'APC mini mk2 Control', manufacturer: 'AKAI', onMessage: (cb) => { onMessage = cb; return () => { onMessage = null; }; } }],
      outputs: () => [{
        id: 'out', name: 'APC mini mk2 Control', manufacturer: 'AKAI',
        send: (d) => { if (ctl.failSend) throw new Error('port closed'); sent.push([...d]); },
      }],
      onStateChange: (cb) => { onState = cb; return () => { onState = null; }; },
    }),
  };
  return {
    api,
    sent,
    ctl,
    message: (...bytes: number[]) => onMessage?.(new Uint8Array(bytes)),
    state: (c: MidiStateChange) => onState?.(c),
    get listening() { return !!onMessage; },
  };
}

afterEach(() => {
  globalThis.__PIXELMAPPER_SHARED__ = undefined;
});

describe('APCMiniMk2Driver', () => {
  it('maps pads and faders to control events', async () => {
    const midi = fakeMidi();
    stubPlatform(midi.api);
    const d = new APCMiniMk2Driver('d1');
    const events: unknown[] = [];
    d.onInput(e => events.push(e));
    await d.connect();
    expect(d.status.value).toBe('connected');

    midi.message(0x90, 9, 127); // pad row 1, col 1
    midi.message(0xb0, 56, 127); // master fader
    expect(events).toEqual([
      { controlId: 'pad-1-1', type: 'press', value: 1 },
      { controlId: 'fader-8', type: 'value', value: 1 },
    ]);
  });

  it('sends LED feedback as note / sysex', async () => {
    const midi = fakeMidi();
    stubPlatform(midi.api);
    const d = new APCMiniMk2Driver('d2');
    await d.connect();
    d.sendFeedback({ controlId: 'scene-0', state: 'on' });
    d.sendFeedback({ controlId: 'pad-0-0', state: { type: 'rgb', r: 255, g: 0, b: 0 } });
    expect(midi.sent[0]).toEqual([0x90, 112, 1]);
    expect(midi.sent[1]!.slice(0, 11)).toEqual([0xf0, 0x47, 0x7f, 0x4f, 0x24, 0x00, 0x08, 0, 0, 1, 0x7f]);
  });

  it('lights single-color buttons (track / scene) on channel 1 only when active-bright', async () => {
    const midi = fakeMidi();
    stubPlatform(midi.api);
    const d = new APCMiniMk2Driver('d2b');
    await d.connect();
    d.sendFeedback({ controlId: 'track-0', state: { type: 'rgb', r: 255, g: 0, b: 0 } }); // active
    d.sendFeedback({ controlId: 'track-0', state: { type: 'rgb', r: 77, g: 0, b: 0 } }); // inactive "dim"
    d.sendFeedback({ controlId: 'scene-7', state: { type: 'rgb', r: 0, g: 204, b: 0 } }); // inactive "full"
    d.sendFeedback({ controlId: 'scene-7', state: 'off' });
    expect(midi.sent).toEqual([[0x90, 100, 1], [0x90, 100, 0], [0x90, 119, 1], [0x90, 119, 0]]);
  });

  it('goes disconnected when its port is unplugged', async () => {
    const midi = fakeMidi();
    stubPlatform(midi.api);
    const d = new APCMiniMk2Driver('d3');
    await d.connect();
    midi.state({ port: { id: 'in', name: 'APC mini mk2 Control', manufacturer: 'AKAI' }, direction: 'input', state: 'disconnected' });
    expect(d.status.value).toBe('disconnected');
    expect(midi.listening).toBe(false);
  });

  it('explains when the platform has no MIDI', async () => {
    stubPlatform(null);
    const d = new APCMiniMk2Driver('d4');
    await d.connect();
    expect(d.status.value).toBe('error');
    expect(d.errorMessage.value).toMatch(/desktop app/);
  });

  // ── LED writes vs device state (ADR 0005 P0) ─────────────────────────────
  const PORT = { id: 'in', name: 'APC mini mk2 Control', manufacturer: 'AKAI' };
  const RED = { type: 'rgb', r: 255, g: 0, b: 0 } as const;

  it('writes every LED it is asked to (the host dedups, the driver must not)', async () => {
    const midi = fakeMidi();
    stubPlatform(midi.api);
    const d = new APCMiniMk2Driver('d5');
    await d.connect();
    d.sendFeedback({ controlId: 'pad-0-0', state: RED });
    // A host resend after the device lost its LEDs must reach the device.
    d.sendFeedback({ controlId: 'pad-0-0', state: RED });
    expect(midi.sent).toHaveLength(2);
  });

  it('reconnects after unplug + replug, once the device has settled', async () => {
    vi.useFakeTimers();
    try {
      const midi = fakeMidi();
      stubPlatform(midi.api);
      const d = new APCMiniMk2Driver('d6');
      await d.connect();
      midi.state({ port: PORT, direction: 'input', state: 'disconnected' });
      expect(d.status.value).toBe('disconnected');

      // Input and output appear as two events: one delayed connect.
      midi.state({ port: PORT, direction: 'input', state: 'connected' });
      midi.state({ port: PORT, direction: 'output', state: 'connected' });
      expect(d.status.value).toBe('disconnected');
      await vi.advanceTimersByTimeAsync(600);
      expect(d.status.value).toBe('connected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('connects when the device is plugged in after "not found"', async () => {
    vi.useFakeTimers();
    try {
      const midi = fakeMidi();
      let present = false;
      const api: typeof midi.api = {
        requestAccess: async () => {
          const access = await midi.api.requestAccess();
          return { ...access, inputs: () => (present ? access.inputs() : []), outputs: () => (present ? access.outputs() : []) };
        },
      };
      stubPlatform(api);
      const d = new APCMiniMk2Driver('d7');
      await d.connect();
      expect(d.status.value).toBe('error');

      present = true;
      midi.state({ port: PORT, direction: 'input', state: 'connected' });
      await vi.advanceTimersByTimeAsync(600);
      expect(d.status.value).toBe('connected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconnects on demand while already connected (fresh input listener)', async () => {
    const midi = fakeMidi();
    stubPlatform(midi.api);
    const d = new APCMiniMk2Driver('d9');
    const events: unknown[] = [];
    d.onInput(e => events.push(e));
    await d.connect();
    // "Reconnect" on a controller that believes it is connected used to do nothing.
    const reconnecting = d.connect();
    expect(d.status.value).toBe('connecting');
    await reconnecting;
    expect(d.status.value).toBe('connected');
    midi.message(0x90, 0, 127);
    expect(events).toEqual([{ controlId: 'pad-0-0', type: 'press', value: 1 }]);
  });

  it('a new connect supersedes a hung one', async () => {
    const midi = fakeMidi();
    let calls = 0;
    const api: typeof midi.api = {
      // First request never answers (stuck prompt / native call), the second works.
      requestAccess: () => (++calls === 1 ? new Promise(() => {}) : midi.api.requestAccess()),
    };
    stubPlatform(api);
    const d = new APCMiniMk2Driver('d10');
    void d.connect();
    expect(d.status.value).toBe('connecting');
    await d.connect();
    expect(d.status.value).toBe('connected');
  });

  it('a late answer of a superseded connect does not override disconnect()', async () => {
    const midi = fakeMidi();
    let release!: () => void;
    const api: typeof midi.api = {
      requestAccess: () => new Promise(res => { release = () => res(midi.api.requestAccess()); }),
    };
    stubPlatform(api);
    const d = new APCMiniMk2Driver('d11');
    const pending = d.connect();
    await d.disconnect();
    release();
    await pending;
    expect(d.status.value).toBe('disconnected');
    expect(midi.listening).toBe(false);
  });

  it('throws when the write fails or there is no output, so the host retries', async () => {
    const midi = fakeMidi();
    stubPlatform(midi.api);
    const d = new APCMiniMk2Driver('d8');
    // Not connected yet: no output.
    expect(() => d.sendFeedback({ controlId: 'pad-1-1', state: RED })).toThrow();
    await d.connect();
    midi.ctl.failSend = true;
    expect(() => d.sendFeedback({ controlId: 'pad-1-1', state: RED })).toThrow();
    midi.ctl.failSend = false;
    d.sendFeedback({ controlId: 'pad-1-1', state: RED });
    expect(midi.sent).toHaveLength(1);
  });
});

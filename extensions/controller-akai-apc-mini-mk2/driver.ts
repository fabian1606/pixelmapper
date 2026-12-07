import {
  ControllerDriverBase,
  getPlatform,
  type ControlFeedback,
  type ControlInputEvent,
  type MidiAccessHandle,
  type MidiInputPort,
  type MidiOutputPort,
  type MidiStateChange,
} from '@pixelmapper/extension-api';

/**
 * AKAI APC Mini mk2 driver (MIDI via the platform: Web MIDI or native, ADR 0003).
 *
 * Control id conventions (must match the manifest):
 *   pad-<row>-<col>   r=0..7 (0 = bottom row), c=0..7 (0 = left col)  → notes  0..63
 *   track-<i>         i=0..7  → notes 100..107  (single-color row above pads)
 *   scene-<i>         i=0..7  → notes 112..119  (single-color column on the right)
 *   shift             → note 122
 *   fader-<i>         i=0..8  (0..7 = channel faders, 8 = master)  → CC 48..56
 *
 * LED feedback:
 *   Pads (RGB): sysex F0 47 7F 4F 24 00 08 <padFrom> <padTo>
 *                     <rMSB> <rLSB> <gMSB> <gLSB> <bMSB> <bLSB> F7
 *   Track (red) / Scene (green) / Shift (single-color): note_on on MIDI
 *   channel 1 (0x90); velocity 0 = off, 1 = on, 2 = blink. (The channel =
 *   brightness / palette-velocity scheme only applies to the RGB pads; on
 *   0x96 with velocity 3 these LEDs stayed dark.)
 */

const VENDOR_REGEX = /APC mini mk2/i;

/**
 * A single-color LED is on when the host's color is at least this bright
 * (0–255, brightest channel). Active pads come at full level, inactive
 * "dim" ones at ~30 % (≈ 77): so the LED shows the active state, and
 * blink / pulse looks still toggle it.
 */
const SINGLE_COLOR_ON_THRESHOLD = 128;

/** Whether a single-color LED should be lit for a host feedback state. */
function singleColorOn(state: ControlFeedback['state']): boolean {
  if (state === 'off') return false;
  if (state === 'on') return true;
  return Math.max(state.r, state.g, state.b) >= SINGLE_COLOR_ON_THRESHOLD;
}

// Pad: row (0 = bottom) and col → MIDI note number 0..63
function noteForPad(row: number, col: number): number {
  return row * 8 + col;
}
function padFromNote(note: number): { row: number; col: number } | null {
  if (note < 0 || note > 63) return null;
  return { row: Math.floor(note / 8), col: note % 8 };
}

const TRACK_NOTE_BASE = 100;
const SCENE_NOTE_BASE = 112;
const SHIFT_NOTE = 122;
const FADER_CC_BASE = 48;
const FADER_COUNT = 9;

/**
 * Wait after a hot-plug before connecting: the APC enumerates (MIDI ports
 * appear) before its firmware takes LED messages, and input / output ports
 * show up as separate events. LED writes sent earlier are lost silently.
 */
const HOTPLUG_SETTLE_MS = 600;

/** Longest wait for MIDI access before the attempt counts as failed (a new one may start anytime). */
const ACCESS_TIMEOUT_MS = 15000;

/** Rejects with `message` when `promise` takes longer than `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e: unknown) => { clearTimeout(t); reject(e); },
    );
  });
}

export class APCMiniMk2Driver extends ControllerDriverBase {
  readonly definitionKey = 'akai-apc-mini-mk2';

  private access: MidiAccessHandle | null = null;
  private input: MidiInputPort | null = null;
  private output: MidiOutputPort | null = null;
  /** Unsubscribe functions of the state-change and message listeners. */
  private offStateChange: (() => void) | null = null;
  private offMidiMessage: (() => void) | null = null;

  /** Pending auto-connect after a hot-plug (see `HOTPLUG_SETTLE_MS`). */
  private hotplugTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Bumped by every connect() / disconnect(): a connect attempt that finds
   * the counter changed after an `await` was superseded and drops its result.
   * So a hung attempt (permission prompt, stuck native call) never blocks
   * the next one.
   */
  private connectGen = 0;

  /**
   * (Re)connects. Always allowed — also while connected (the "Reconnect"
   * button, a device that went stale after a replug) and while an earlier
   * attempt still hangs: the old ports are released and the attempt starts
   * over, so the controller never needs to be removed and re-added.
   */
  async connect(): Promise<void> {
    const gen = ++this.connectGen;
    if (this.hotplugTimer) { clearTimeout(this.hotplugTimer); this.hotplugTimer = null; }
    // Start from a clean slate: the previous input listener / ports may belong to a vanished device.
    this.releasePorts();
    this.status.value = 'connecting';
    this.errorMessage.value = null;
    const midi = getPlatform().midi;
    if (!midi) {
      this.fail('MIDI needs Chrome/Edge/Firefox or the desktop app');
      return;
    }
    let access: MidiAccessHandle;
    try {
      // Sysex required for RGB pad colors. Triggers the browser permission prompt
      // on first call per origin (must be invoked from a user gesture).
      access = await withTimeout(midi.requestAccess({ sysex: true }), ACCESS_TIMEOUT_MS, 'MIDI access timed out — try again');
    } catch (err) {
      if (gen !== this.connectGen) return;
      this.fail((err as Error).message || 'MIDI access denied');
      return;
    }
    if (gen !== this.connectGen) return; // superseded by a newer connect() / disconnect()
    this.access = access;

    // Listen for hot-plug right away — also when the device is not there yet,
    // so plugging it in later connects it (drop the previous access' listener first).
    this.offStateChange?.();
    this.offStateChange = access.onStateChange(change => this.handleStateChange(change));

    const input = this.findPort(access.inputs());
    const output = this.findPort(access.outputs());
    if (!input || !output) {
      this.fail('APC Mini mk2 not found. Plug in the device — it connects automatically.');
      return;
    }

    this.input = input;
    this.output = output;
    this.deviceLabel.value = input.name || 'APC Mini mk2';
    this.offMidiMessage = input.onMessage(data => this.handleMidiMessage(data));

    this.status.value = 'connected';
    this.pushLog(`Connected to ${this.deviceLabel.value}`);
  }

  async disconnect(): Promise<void> {
    this.connectGen++;
    if (this.hotplugTimer) { clearTimeout(this.hotplugTimer); this.hotplugTimer = null; }
    this.releasePorts();
    this.offStateChange?.();
    this.offStateChange = null;
    this.access = null;
    this.status.value = 'disconnected';
    this.deviceLabel.value = null;
  }

  /** Drops the input listener and both ports (the hot-plug listener stays). */
  private releasePorts() {
    this.offMidiMessage?.();
    this.offMidiMessage = null;
    this.input = null;
    this.output = null;
  }

  /** Ends a connect attempt with an error the connections page shows. */
  private fail(message: string) {
    this.status.value = 'error';
    this.errorMessage.value = message;
    this.pushLog(message);
  }

  /**
   * Writes one control's LED. No dedup here: the host's LED cache
   * (`createLedFeedbackCache`) already diffs, and a second cache in the
   * driver could not be told when the device lost its LEDs. A failing port
   * write throws, so the host does not count the LED as sent and retries.
   */
  sendFeedback(fb: ControlFeedback): void {
    if (!this.output) throw new Error('APC Mini mk2: no output port');
    this.writeFeedback(fb);
  }

  /** Writes one control's LED; returns whether the control has an LED (throws when the port write fails). */
  private writeFeedback(fb: ControlFeedback): boolean {
    if (fb.controlId.startsWith('pad-')) {
      const m = /^pad-(\d+)-(\d+)$/.exec(fb.controlId);
      if (!m) return false;
      const note = noteForPad(parseInt(m[1]!, 10), parseInt(m[2]!, 10));
      return this.sendPadFeedback(note, fb);
    }
    if (fb.controlId.startsWith('track-')) {
      const i = parseInt(fb.controlId.slice('track-'.length), 10);
      return Number.isFinite(i) && this.sendSingleColorNote(TRACK_NOTE_BASE + i, singleColorOn(fb.state));
    }
    if (fb.controlId.startsWith('scene-')) {
      const i = parseInt(fb.controlId.slice('scene-'.length), 10);
      return Number.isFinite(i) && this.sendSingleColorNote(SCENE_NOTE_BASE + i, singleColorOn(fb.state));
    }
    if (fb.controlId === 'shift') return this.sendSingleColorNote(SHIFT_NOTE, singleColorOn(fb.state));
    return false;
  }

  // ── MIDI message handling ────────────────────────────────────────────────

  private handleMidiMessage(data: Uint8Array) {
    if (data.length < 2) return;
    const status = data[0]! & 0xf0;

    if (status === 0x90) {
      // Note On — velocity 0 means release on some devices
      const note = data[1]!;
      const velocity = data[2] ?? 0;
      const ev = this.eventForNote(note, velocity > 0 ? 'press' : 'release', velocity / 127);
      if (ev) this.emitInput(ev);
    } else if (status === 0x80) {
      // Note Off
      const note = data[1]!;
      const ev = this.eventForNote(note, 'release', 0);
      if (ev) this.emitInput(ev);
    } else if (status === 0xb0) {
      // Control Change
      const cc = data[1]!;
      const value = data[2] ?? 0;
      const ev = this.eventForCc(cc, value);
      if (ev) this.emitInput(ev);
    }
  }

  private eventForNote(note: number, type: 'press' | 'release', value: number): ControlInputEvent | null {
    const pad = padFromNote(note);
    if (pad) {
      return { controlId: `pad-${pad.row}-${pad.col}`, type, value };
    }
    if (note >= TRACK_NOTE_BASE && note < TRACK_NOTE_BASE + 8) {
      return { controlId: `track-${note - TRACK_NOTE_BASE}`, type, value };
    }
    if (note >= SCENE_NOTE_BASE && note < SCENE_NOTE_BASE + 8) {
      return { controlId: `scene-${note - SCENE_NOTE_BASE}`, type, value };
    }
    if (note === SHIFT_NOTE) {
      return { controlId: 'shift', type, value };
    }
    return null;
  }

  private eventForCc(cc: number, value: number): ControlInputEvent | null {
    if (cc >= FADER_CC_BASE && cc < FADER_CC_BASE + FADER_COUNT) {
      return { controlId: `fader-${cc - FADER_CC_BASE}`, type: 'value', value: value / 127 };
    }
    return null;
  }

  // ── LED writes ───────────────────────────────────────────────────────────

  /** RGB pad LED via sysex; returns whether it was sent. */
  private sendPadFeedback(note: number, fb: ControlFeedback): boolean {
    if (!this.output) return false;
    let r = 0, g = 0, b = 0;
    if (fb.state === 'on') {
      r = 255; g = 255; b = 255;
    } else if (typeof fb.state === 'object' && fb.state.type === 'rgb') {
      r = clamp8(fb.state.r); g = clamp8(fb.state.g); b = clamp8(fb.state.b);
    }
    // F0 47 7F 4F 24 00 08 padFrom padTo rMSB rLSB gMSB gLSB bMSB bLSB F7
    // Payload length is fixed (single-pad range), header LL/HH = 00 08.
    const sysex = [
      0xf0, 0x47, 0x7f, 0x4f, 0x24, 0x00, 0x08,
      note, note,
      (r >> 7) & 0x7f, r & 0x7f,
      (g >> 7) & 0x7f, g & 0x7f,
      (b >> 7) & 0x7f, b & 0x7f,
      0xf7,
    ];
    this.output.send(sysex);
    return true;
  }

  /** Single-color LED (track / scene / shift) via note-on; returns whether it was sent. */
  private sendSingleColorNote(note: number, on: boolean): boolean {
    if (!this.output) return false;
    // Channel 1 note-on: velocity 1 = on, 0 = off (2 would blink on the device itself).
    this.output.send([0x90, note, on ? 1 : 0]);
    return true;
  }

  // ── Hot plug/unplug ──────────────────────────────────────────────────────

  private handleStateChange(change: MidiStateChange) {
    const { port, state } = change;
    const ours = port.id === this.input?.id || port.id === this.output?.id;
    if (state === 'disconnected' && ours) {
      this.pushLog(`Device disconnected: ${port.name}`);
      this.status.value = 'disconnected';
      // Drop the message listener of the vanished input; the state listener stays for replug.
      this.releasePorts();
      return;
    }
    // Auto-connect on plug-in / replug (also after "not found" at startup):
    // wait until the device has booted and both ports are there, then
    // connect once — the host resends every LED when status turns `connected`.
    const idle = this.status.value === 'disconnected' || this.status.value === 'error';
    if (state === 'connected' && idle && /apc.*mini/i.test(port.name) && !this.hotplugTimer) {
      this.pushLog(`Device detected: ${port.name} — connecting`);
      this.hotplugTimer = setTimeout(() => {
        this.hotplugTimer = null;
        this.connect().catch(err => this.pushLog(`Auto-connect failed: ${String(err)}`));
      }, HOTPLUG_SETTLE_MS);
    }
  }

  private findPort<P extends MidiInputPort | MidiOutputPort>(ports: P[]): P | null {
    for (const port of ports) {
      if (port.name && VENDOR_REGEX.test(port.name)) return port;
    }
    return null;
  }
}

function clamp8(v: number): number {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return v | 0;
}

export function driverFactory(id: string): APCMiniMk2Driver {
  return new APCMiniMk2Driver(id);
}

// @vitest-environment node
/**
 * Output layers in the engine (ADR 0005 D1, P1 golden tests): fader
 * overrides (0x19) and the highlight (0x1A) used to be written onto every
 * frame on the main thread. These tests pin the engine to that former JS
 * path: the shared vectors (`output_layers_vectors.json`, also run by
 * `cargo test`) are checked against a frozen copy of the old JS code, and the
 * WASM engine's final output with overrides + highlight must equal the old
 * JS path applied to the engine output without them.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir, REPO_ROOT } from '~~/scripts/engine-packages';
import { buildChannelsBin, buildLayoutBin, TYPE_CHAN_BIN, TYPE_HIGHLIGHT_BIN, TYPE_LAYOUT_BIN, TYPE_OVERRIDES_BIN } from '~/utils/connectors/binary-encoder';
import { Fixture } from './core/fixture';
import type { Channel } from './core/channel';
import { buildHighlightSlots, encodeHighlight, HIGHLIGHT_HALF_PERIOD_MS, type HighlightSlot } from './highlight-overlay';
import { encodeOverrides } from './overrides';

// ── Former main-thread path (frozen reference, engine-store `onFrame` ≤ ABI 9) ──

/** The old `highlightPhaseOn(nowMs)`. */
function legacyPhaseOn(nowMs: number, halfPeriodMs = HIGHLIGHT_HALF_PERIOD_MS): boolean {
  return Math.floor(nowMs / halfPeriodMs) % 2 === 0;
}

/** The old `onFrame` body: copy, overrides, then `applyHighlight(…, Date.now())`. */
function legacyOutput(dmx: Uint8Array, overrides: Map<number, number>, slots: HighlightSlot[], nowMs: number, halfPeriodMs = HIGHLIGHT_HALF_PERIOD_MS): Uint8Array {
  const out = new Uint8Array(dmx);
  for (const [idx, val] of overrides) {
    if (idx < out.length) out[idx] = val;
  }
  if (slots.length > 0) {
    const on = legacyPhaseOn(nowMs, halfPeriodMs);
    for (const slot of slots) {
      if (slot.index < out.length) out[slot.index] = on ? slot.on : slot.off;
    }
  }
  return out;
}

// ── Shared vectors ──────────────────────────────────────────────────────────

interface VectorCase {
  name: string;
  dmx: number[];
  overrides: [number, number][];
  highlight: { halfPeriodMs: number; slots: [number, number, number][] };
  wallMs: number;
  expected: number[];
}

const VECTORS = JSON.parse(readFileSync(join(REPO_ROOT, 'rs-engine/core/src/output_layers_vectors.json'), 'utf8')) as { cases: VectorCase[] };

/** Highlight slots of a vector case. */
const slotsOf = (c: VectorCase): HighlightSlot[] => c.highlight.slots.map(([index, on, off]) => ({ index, on, off }));
/** The engine's period fallback (non-positive → 250 ms); the old JS path had no packet. */
const periodOf = (c: VectorCase): number => (c.highlight.halfPeriodMs > 0 ? c.highlight.halfPeriodMs : HIGHLIGHT_HALF_PERIOD_MS);

describe('output layer vectors', () => {
  it.each(VECTORS.cases.map(c => [c.name, c] as const))('old JS path reproduces: %s', (_name, c) => {
    const got = legacyOutput(Uint8Array.from(c.dmx), new Map(c.overrides), slotsOf(c), c.wallMs, periodOf(c));
    expect([...got]).toEqual(c.expected);
  });
});

// ── Encoders ────────────────────────────────────────────────────────────────

describe('overrides encoder (0x19)', () => {
  it('writes u32 count, then { u32 index, u8 value } in map order', () => {
    const bytes = encodeOverrides(new Map([[0, 255], [70000, 12.6], [5, -3], [6, 300]]));
    const view = new DataView(bytes.buffer);
    expect(bytes.length).toBe(4 + 4 * 5);
    expect(view.getUint32(0, true)).toBe(4);
    const entries = [0, 1, 2, 3].map(i => [view.getUint32(4 + i * 5, true), bytes[8 + i * 5]]);
    // Values rounded and clamped like `setOverride`.
    expect(entries).toEqual([[0, 255], [70000, 13], [5, 0], [6, 255]]);
  });

  it('encodes an empty map as count 0', () => {
    expect([...encodeOverrides(new Map())]).toEqual([0, 0, 0, 0]);
  });
});

// ── WASM engine vs the old JS path ──────────────────────────────────────────

/** Channel with a static value (0–255 chaser step). */
function channel(type: string, role: Channel['role'], addressOffset: number, value: number, extra: Partial<Channel> = {}): Channel {
  return {
    type, role, addressOffset, colorValue: '#FFFFFF', defaultValue: 0,
    chaserConfig: {
      stepValues: [value], stepsCount: 1, activeEditStep: 0, isPlaying: false,
      stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 },
      fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
    },
    ...extra,
  } as Channel;
}

/** A small rig: an RGB pixel in universe 2 and a spot with a shutter. */
function rig(): Fixture[] {
  return [
    new Fixture('rgb', [channel('RED', 'COLOR', 0, 40), channel('GREEN', 'COLOR', 1, 80), channel('BLUE', 'COLOR', 2, 120)], 513),
    new Fixture('spot', [
      channel('DIMMER', 'DIMMER', 0, 100),
      channel('STROBE', 'SHUTTER', 1, 0, {
        renderInfo: { ranges: [
          { kind: 'shutter', min: 0, max: 9, freqStart: 0, freqEnd: 0 },
          { kind: 'shutter', min: 10, max: 255, freqStart: 1, freqEnd: 20 },
        ] },
      } as Partial<Channel>),
    ], 1),
  ];
}

const corePkg = enginePkgDir('rs-engine-core');

describe.skipIf(!existsSync(join(corePkg, 'rs_engine_core_bg.wasm')))('WASM engine final output', () => {
  it('equals the old main-thread overrides + highlight path, frame by frame', async () => {
    const mod = await import(join(corePkg, 'rs_engine_core.js'));
    await mod.default({ module_or_path: readFileSync(join(corePkg, 'rs_engine_core_bg.wasm')) });
    const engine = new mod.WasmEngine();
    engine.reset_clock(120);
    const fixtures = rig();
    expect(engine.dispatch(TYPE_LAYOUT_BIN, buildLayoutBin(fixtures).subarray(5))).toBe(2);
    expect(engine.dispatch(TYPE_CHAN_BIN, buildChannelsBin(fixtures).subarray(5))).toBeGreaterThan(0);

    // Same frame clock for both paths; wall clock on the Date.now() scale.
    const wall0 = 1_762_790_400_000;
    const render = (i: number): Uint8Array => {
      engine.set_wall_clock(wall0 + i * 16);
      engine.render(i * 16, 16);
      return new Uint8Array(engine.get_dmx_view());
    };

    // Reference: the engine output without layers.
    const base = Array.from({ length: 40 }, (_, i) => render(i));
    expect(base[0]![0]).toBe(100);
    expect([...base[0]!.subarray(512, 515)]).toEqual([40, 80, 120]);

    // Overrides on a patched channel, an unpatched one and one past the buffer;
    // highlight on the RGB pixel (on top of its override) and the spot.
    const overrides = new Map([[0, 7], [513, 222], [300, 99], [5000, 1]]);
    const slots = buildHighlightSlots(fixtures);
    expect(engine.dispatch(TYPE_OVERRIDES_BIN, encodeOverrides(overrides))).toBe(4);
    expect(engine.dispatch(TYPE_HIGHLIGHT_BIN, encodeHighlight(slots))).toBe(slots.length);

    // 40 frames × 16 ms cross several 250 ms blink halves.
    let sawOn = false, sawOff = false;
    for (let i = 0; i < 40; i++) {
      const got = render(i);
      const want = legacyOutput(base[i]!, overrides, slots, wall0 + i * 16);
      expect([...got]).toEqual([...want]);
      if (got[512] === 255) sawOn = true;
      if (got[512] === 0) sawOff = true;
    }
    expect(sawOn && sawOff).toBe(true);

    // Clearing both layers restores the plain engine output.
    engine.dispatch(TYPE_OVERRIDES_BIN, encodeOverrides(new Map()));
    engine.dispatch(TYPE_HIGHLIGHT_BIN, encodeHighlight([]));
    expect([...render(3)]).toEqual([...base[3]!]);
    engine.free();
  });

  it('applies every shared vector through the engine packets', async () => {
    const mod = await import(join(corePkg, 'rs_engine_core.js'));
    await mod.default({ module_or_path: readFileSync(join(corePkg, 'rs_engine_core_bg.wasm')) });
    for (const c of VECTORS.cases) {
      const engine = new mod.WasmEngine();
      // Empty layout: the rendered frame is 512 zero bytes.
      engine.dispatch(TYPE_LAYOUT_BIN, buildLayoutBin([]).subarray(5));
      expect(engine.dispatch(TYPE_OVERRIDES_BIN, encodeOverrides(new Map(c.overrides)))).toBe(c.overrides.length);
      expect(engine.dispatch(TYPE_HIGHLIGHT_BIN, encodeHighlight(slotsOf(c), c.highlight.halfPeriodMs))).toBe(c.highlight.slots.length);
      engine.set_wall_clock(c.wallMs);
      engine.render(0, 16);
      const got = new Uint8Array(engine.get_dmx_view());
      const want = legacyOutput(new Uint8Array(got.length), new Map(c.overrides), slotsOf(c), c.wallMs, periodOf(c));
      expect([...got], c.name).toEqual([...want]);
      engine.free();
    }
  });
});

import type { Fixture } from '~/utils/engine/core/fixture';

// ── Intensity (master + group dimmers) ────────────────────────────────────────
//
// Master and group dimmer faders don't touch channel values: they become
// per-channel factors the engine applies after chasers and modifiers.
// Presets, color variants and effects keep running underneath, nothing can
// reset the faders, and every output — DMX, 2D canvas preview, 3D — shows the
// dimmed level.
//
// Per fixture the factor scales what carries the intensity: DIMMER channels
// when the fixture has any, otherwise all COLOR channels by the same factor,
// which keeps the color ratio (RGB-only pixel bars dim without a hue shift).
//
// Wire (ABI 12): a fader tick must not cost work per channel on the main
// thread, so the slots travel once and the levels per tick:
//   - map (TYPE_INTENSITY_BIN 0x18, on patch / group membership changes):
//     every intensity slot with the *class* of its fixture, where a class is
//     the list of group dimmers covering the fixture (class 0 = none);
//   - factors (TYPE_INTENSITY_FACTORS 0x1D, every master / group tick): one
//     f32 per class = master × the levels of its groups below full.
// The engine expands both into its (slot, factor) list, skipping factors
// ≥ 1 — the same list the host used to send.

/** True when typed arrays are little-endian (the wire byte order). */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** One group dimmer: the fixtures it covers and its level (0..1). */
export interface GroupLevel {
  fixtureIds: readonly (string | number)[];
  level: number;
}

/** Group membership the intensity map is built from (key = `groupLevels` key). */
export interface IntensityGroup {
  key: string;
  fixtureIds: readonly (string | number)[];
}

/** The 0x18 payload and the group keys of every class (input of `encodeIntensityFactors`). */
export interface IntensityMap {
  /** `u32 classCount; u32 count; { u32 dmxIndex; u32 classIndex }` (unframed payload). */
  payload: Uint8Array;
  /**
   * Group keys per class, in group iteration order; a key repeats when the
   * group lists the fixture more than once (its level then multiplies that
   * often, as before). `classes[0]` is always `[]` (no group).
   */
  classes: string[][];
}

/** Buffer indexes (0-based, global) that carry a fixture's intensity. */
export function intensitySlots(fixture: Fixture): number[] {
  const hasDimmer = fixture.channels.some(ch => ch.role === 'DIMMER');
  const role = hasDimmer ? 'DIMMER' : 'COLOR';
  const base = fixture.startAddress - 1;
  return fixture.channels.filter(ch => ch.role === role).map(ch => base + ch.addressOffset);
}

/**
 * Builds the intensity map: every intensity slot of every fixture (fixture
 * order, then slot order) with the class of its fixture. Fixtures are matched
 * to group members by id (`Map` semantics, so `1` and `'1'` differ).
 */
export function buildIntensityMap(fixtures: readonly Fixture[], groups: Iterable<IntensityGroup>): IntensityMap {
  const builder = new IntensityMapBuilder(fixtures, groups);
  builder.step(Infinity);
  return builder.result();
}

/**
 * `buildIntensityMap` in steps (`step(deadline)` until it returns true,
 * then `result()`): the engine store builds the map of the current patch
 * ahead of the first fader move in idle slices (an O(channels) pass, ~100 ms
 * at 1M channels in WebKit). Same output as the one-shot build.
 */
export class IntensityMapBuilder {
  /** Group keys covering each fixture id, in group order. */
  private readonly covering = new Map<string | number, string[]>();
  /** Class index per distinct key list (class 0 = covered by no group). */
  private readonly classes: string[][] = [[]];
  private readonly classOf = new Map<string, number>();
  /** `u32 classCount; u32 count; { dmxIndex, classIndex }` (upper bound: every channel). */
  private readonly words: Uint32Array;
  private n = 0;
  /** Next fixture to add. */
  private at = 0;

  constructor(private readonly fixtures: readonly Fixture[], groups: Iterable<IntensityGroup>) {
    for (const g of groups) {
      for (const id of g.fixtureIds) {
        const keys = this.covering.get(id);
        if (keys) keys.push(g.key);
        else this.covering.set(id, [g.key]);
      }
    }
    // Typed arrays, no per-fixture lists.
    let channels = 0;
    for (const fixture of fixtures) channels += fixture.channels.length;
    this.words = new Uint32Array(2 + channels * 2);
  }

  /** Adds fixtures until `deadline` (`performance.now()` value); true when all are in. */
  step(deadline: number): boolean {
    const { fixtures, covering, classes, classOf, words } = this;
    let n = this.n;
    for (; this.at < fixtures.length; this.at++) {
      // The clock every 64 fixtures (a strip is 510 channels).
      if ((this.at & 63) === 0 && this.at > 0 && performance.now() >= deadline) break;
      const fixture = fixtures[this.at]!;
      let cls = 0;
      if (covering.size > 0) {
        const keys = covering.get(fixture.id);
        if (keys) {
          // Unambiguous signature of the key list.
          const sig = keys.length === 1 ? `1:${keys[0]!}` : JSON.stringify(keys);
          const known = classOf.get(sig);
          if (known !== undefined) cls = known;
          else {
            cls = classes.length;
            classes.push(keys);
            classOf.set(sig, cls);
          }
        }
      }
      // `intensitySlots(fixture)` without the intermediate arrays.
      const chs = fixture.channels;
      let hasDimmer = false;
      for (let c = 0; c < chs.length; c++) if (chs[c]!.role === 'DIMMER') { hasDimmer = true; break; }
      const role = hasDimmer ? 'DIMMER' : 'COLOR';
      const base = fixture.startAddress - 1;
      for (let c = 0; c < chs.length; c++) {
        const ch = chs[c]!;
        if (ch.role !== role) continue;
        words[2 + n * 2] = base + ch.addressOffset;
        words[3 + n * 2] = cls;
        n++;
      }
    }
    this.n = n;
    return this.at >= fixtures.length;
  }

  /** The map (after `step` returned true). */
  result(): IntensityMap {
    const { words, n, classes } = this;
    words[0] = classes.length;
    words[1] = n;
    // Little-endian wire: the words are written byte by byte on big-endian hosts.
    const bytes = new Uint8Array(8 + n * 8);
    if (LITTLE_ENDIAN) bytes.set(new Uint8Array(words.buffer, 0, bytes.length));
    else {
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < 2 + n * 2; i++) view.setUint32(i * 4, words[i]!, true);
    }
    return { payload: bytes, classes };
  }
}

/**
 * Encodes the 0x1D payload `u32 count; f32 factor × count`: per class
 * `Math.max(0, master) × product`, where the product starts at 1 and takes
 * `Math.max(0, level)` of every group in `groupLevels` iteration order whose
 * level is below 1 and that covers the class (once per listing). Same double
 * arithmetic, in the same order, as the former per-fixture factor.
 */
export function encodeIntensityFactors(
  classes: readonly (readonly string[])[],
  master: number,
  groupLevels: ReadonlyMap<string, GroupLevel>,
): Uint8Array {
  const view = new DataView(new ArrayBuffer(4 + classes.length * 4));
  view.setUint32(0, classes.length, true);
  const m = Math.max(0, master);
  classes.forEach((keys, c) => {
    let product = 1;
    if (keys.length > 0) {
      for (const [key, g] of groupLevels) {
        if (g.level >= 1) continue;
        for (const k of keys) {
          if (k === key) product *= Math.max(0, g.level);
        }
      }
    }
    view.setFloat32(4 + c * 4, m * product, true);
  });
  return new Uint8Array(view.buffer);
}

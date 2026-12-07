import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, ModifierInstance } from '~/utils/engine/types';
import type { CurvePoint, Effect, LayerTiming, MotionSegment, Playback, Texture } from '~/utils/effects/types';
import type { ContentPluginManifest } from '@pixelmapper/plugin-toolchain/types';
import { encodeParams } from '@pixelmapper/plugin-toolchain/params';
import { modifierKey } from '~/utils/engine/modifiers';
import { STAGE_SIZE_METERS } from '~/utils/engine/constants';
import type { Vec3 } from '~/utils/geometry/fixture-world-3d';
import { resolveDistribution, usesRanks } from '~/utils/engine/distribution/resolve';
import { CHANNEL_CATEGORIES } from '~/utils/engine/channel-categories';
import { chaserSectionLength, effectCycle, speedUnit } from '~/utils/effects/timing';
import { patternRanks } from '~/utils/effects/pattern';
import type { PatternFixture, PatternGroup } from '~/utils/effects/pattern';
import { patternFixtures } from '~/utils/effects/pattern-fixtures';
import { ChaserGrouper, sliceLength } from './chaser-groups';
import { ChannelPositions } from './layout-geometry';
import { VIEW_FACE_ID, viewFaceOrDefault } from '~/utils/views/view-faces';
import { ELEMENT_BLEND_ID, elementBlend } from '~/utils/effects/element-blend';
import { rowOf } from '~/utils/effects/element-rows';
import type { ViewFace } from '~/utils/views/view-faces';
import { headsOf } from '~/utils/effects/pattern-units';
import { pointBounds } from '~/utils/effects/motion-features';
import { writeMotionTail } from './effects-motion-wire';
import { writeTextureTail } from './effects-texture-wire';
import { needsUnitTable, textureUnitTable } from '~/utils/effects/texture-units';
import type { WireBounds } from './effects-motion-wire';

// ── Packet type constants ─────────────────────────────────────────────────────

// Engine packets (the ESP firmware protocol lives in extensions/connector-esp).
export const TYPE_LAYOUT_BIN    = 0x14;
export const TYPE_CHAN_BIN      = 0x15;
/** Modifier instances (replaces the former TYPE_FX_BIN, same id). */
export const TYPE_MODIFIERS_BIN = 0x16;
/** Effect motion + texture layers (effect editor, ABI 2). */
export const TYPE_EFFECTS_BIN   = 0x17;
/** Intensity factors of master / group dimmers (see utils/engine/intensity.ts). */
export const TYPE_INTENSITY_BIN = 0x18;
/** Fader overrides, written onto the final output (ABI 10; see utils/engine/overrides.ts). */
export const TYPE_OVERRIDES_BIN = 0x19;
/** Highlight blink slots, on top of everything (ABI 10; see utils/engine/highlight-overlay.ts). */
export const TYPE_HIGHLIGHT_BIN = 0x1a;
/**
 * Channels delta (ABI 12): same payload as `TYPE_CHAN_BIN` for a subset of
 * the channels. The engine treats both alike; the hosts keep deltas in an
 * ordered log for replay (a full 0x15 drops the logged 0x1B deltas).
 */
export const TYPE_CHAN_DELTA = 0x1b;
/**
 * Layout delta (ABI 12): new positions of existing fixtures, no structural
 * change (`buildLayoutDeltaBin`). A full 0x14 drops the logged 0x1C deltas.
 */
export const TYPE_LAYOUT_DELTA = 0x1c;
/** Intensity factors per class of the intensity map 0x18 (ABI 12; see utils/engine/intensity.ts). */
export const TYPE_INTENSITY_FACTORS = 0x1d;

/**
 * Bytes of the engine frame header: `u8 type; u32 payloadLength (LE)`. Engine
 * packets travel as whole messages (worker `postMessage`, Tauri IPC body),
 * never through a byte stream, so they need no sync magic and no u16 length
 * (the ESP serial framing lives in extensions/connector-esp/protocol.ts).
 * Callers strip the header with `packet.subarray(ENGINE_FRAME_HEADER)`.
 */
export const ENGINE_FRAME_HEADER = 5;
/** True when typed arrays are little-endian (block copies match the LE wire). */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
/** "No fine byte" in the layout packet's u32 fine-byte fields. */
export const NO_FINE_BYTE = 0xffffffff;

// ── Channel type ID map (must match rs-engine/core/src/engine.rs channel_type_name) ──

export const CHANNEL_TYPE_ID: Record<string, number> = {
  RED: 0, GREEN: 1, BLUE: 2, WHITE: 3, WARM_WHITE: 4, COOL_WHITE: 5, AMBER: 6, UV: 7,
  CYAN: 8, MAGENTA: 9, YELLOW: 10, LIME: 11, INDIGO: 12, DIMMER: 13, PAN: 14, TILT: 15,
  PANTILT_SPEED: 16, STROBE: 17, STROBE_SPEED: 18, STROBE_DURATION: 19,
  ZOOM: 20, FOCUS: 21, IRIS: 22, FROST: 23, BEAM_ANGLE: 24, BEAM_POSITION: 25,
  PRISM: 26, PRISM_ROTATION: 27, BLADE: 28, COLOR_WHEEL: 29, COLOR_PRESET: 30,
  COLOR_TEMPERATURE: 31, GOBO_WHEEL: 32, GOBO_SPIN: 33, EFFECT: 34,
  EFFECT_SPEED: 35, EFFECT_DURATION: 36, SOUND_SENSITIVITY: 37, ROTATION: 38,
  SPEED: 39, TIME: 40, FOG: 41, MAINTENANCE: 42, GENERIC: 43, CUSTOM: 44,
};

/** Speed modes (`infinite` was removed; the engine still parses a stray id 2 as static). */
const SPEED_MODE_ID: Record<string, number> = { time: 0, beat: 1 };
/** Playback ids (rs-engine `Playback::from_id`). */
const PLAYBACK_ID: Record<Playback, number> = { 'loop': 0, 'pingpong': 1, 'once-hold': 2 };
/** Distribution ids (rs-engine `distribution::{Mode, Grouping}::from_id`). */
const DIST_MODE_ID: Record<string, number> = { none: 0, linear: 1, radial: 2, conical: 3, order: 4 };
const GROUPING_ID: Record<string, number> = { none: 0, everyN: 1, sections: 2, random: 3 };

// ── Low-level buffer writer ───────────────────────────────────────────────────

/**
 * Little-endian writer into a growable `ArrayBuffer` (doubling). The first
 * `ENGINE_FRAME_HEADER` bytes are reserved for the frame header, so
 * `toPacket` needs no copy. Packets of any size are supported.
 */
class BufWriter {
  private buf: ArrayBuffer;
  private dv: DataView;
  private bytes: Uint8Array;
  /** Byte length of `buf` (cached: the hot path compares against it). */
  private cap: number;
  /** Write position (absolute, header included). */
  private pos = ENGINE_FRAME_HEADER;

  /** `capacity` = expected payload bytes (a hint; the buffer grows as needed). */
  constructor(capacity = 256) {
    this.cap = ENGINE_FRAME_HEADER + Math.max(16, capacity);
    this.buf = new ArrayBuffer(this.cap);
    this.dv = new DataView(this.buf);
    this.bytes = new Uint8Array(this.buf);
  }

  /** Grows the buffer (doubling) to fit `n` more bytes. */
  private grow(n: number): void {
    const need = this.pos + n;
    let cap = this.cap * 2;
    while (cap < need) cap *= 2;
    const next = new ArrayBuffer(cap);
    new Uint8Array(next).set(this.bytes.subarray(0, this.pos));
    this.buf = next;
    this.cap = cap;
    this.dv = new DataView(next);
    this.bytes = new Uint8Array(next);
  }

  u8(v: number) {
    if (this.pos + 1 > this.cap) this.grow(1);
    this.dv.setUint8(this.pos, v & 0xff);
    this.pos += 1;
  }

  u16(v: number) {
    if (this.pos + 2 > this.cap) this.grow(2);
    this.dv.setUint16(this.pos, v & 0xffff, true);
    this.pos += 2;
  }

  u32(v: number) {
    if (this.pos + 4 > this.cap) this.grow(4);
    this.dv.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  f32(v: number) {
    if (this.pos + 4 > this.cap) this.grow(4);
    this.dv.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  /** `values[start … end)` as u32 (LE); long runs as one block copy on little-endian hosts. */
  u32Range(values: Uint32Array, start: number, end: number) {
    const n = (end - start) * 4;
    if (this.pos + n > this.cap) this.grow(n);
    if (LITTLE_ENDIAN && end - start >= 64) {
      this.bytes.set(new Uint8Array(values.buffer, values.byteOffset + start * 4, n), this.pos);
      this.pos += n;
    }
    else {
      for (let i = start; i < end; i++) {
        this.dv.setUint32(this.pos, values[i]!, true);
        this.pos += 4;
      }
    }
  }

  /** Raw bytes (masks). */
  bytesOf(b: Uint8Array) {
    if (this.pos + b.length > this.cap) this.grow(b.length);
    this.bytes.set(b, this.pos);
    this.pos += b.length;
  }

  speed(s: { mode: string; timeMs: number; beatValue: number; beatOffset: number }) {
    this.u8(SPEED_MODE_ID[s.mode] ?? 0);
    this.f32(s.timeMs);
    this.f32(s.beatValue);
    this.f32(s.beatOffset);
  }

  /** Payload size so far (bytes). */
  get size(): number { return this.pos - ENGINE_FRAME_HEADER; }

  /**
   * The framed packet `[type: u8][payloadLength: u32 LE][payload]`. A view
   * of the writer's buffer when little capacity is unused, else a trimmed copy
   * (cached packets should not pin twice their size).
   */
  toPacket(type: number): Uint8Array {
    this.dv.setUint8(0, type);
    this.dv.setUint32(1, this.size, true);
    const unused = this.cap - this.pos;
    return unused > (1 << 20) && unused > this.pos / 4 ? this.bytes.slice(0, this.pos) : this.bytes.subarray(0, this.pos);
  }
}

/** FNV-1a hash of a fixture id (stable seed source for modifiers). */
export function fixtureIdHash(id: string | number): number {
  let h = 0x811c9dc5;
  for (const c of String(id)) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  return h >>> 0;
}

// ── Layout packet (TYPE_LAYOUT_BIN 0x14, v4) ─────────────────────────────────
// Replicates the beam transform from engine.ts syncTargets() so every engine
// sees identical worldX/worldY per channel. v3 (ABI 1.3) added a header with
// meters per normalized world unit and the height `z` of every channel; v4
// (ABI 11) widens every count and index to u32 (no project size limit).

/** Meters per normalized world unit (x, y and z share the unit: fraction of WORLD_WIDTH). */
export const METERS_PER_WORLD_UNIT = STAGE_SIZE_METERS;
/** Layout packet bytes per fixture / per channel (v4). */
const LAYOUT_FIXTURE_BYTES = 12;
const LAYOUT_CHANNEL_BYTES = 32;

export function buildLayoutBin(fixtures: readonly Fixture[]): Uint8Array {
  let channelCount = 0;
  for (const f of fixtures) channelCount += f.channels.length;
  const w = new BufWriter(8 + fixtures.length * LAYOUT_FIXTURE_BYTES + channelCount * LAYOUT_CHANNEL_BYTES);
  w.f32(METERS_PER_WORLD_UNIT);
  w.u32(fixtures.length);
  for (let i = 0; i < fixtures.length; i++) writeLayoutFixture(w, fixtures[i]!, i);
  return w.toPacket(TYPE_LAYOUT_BIN);
}

/** Writes one fixture record of the layout packet (group index = flat index). */
function writeLayoutFixture(w: BufWriter, f: Fixture, groupIndex: number): void {
  // Layout v2: fixture id hash (stable per-fixture seeds) …
  w.u32(groupIndex);
  w.u32(fixtureIdHash(f.id));
  w.u32(f.channels.length);
  const base = f.startAddress - 1;
  // Head index and world position per channel (shared with the layout
  // delta 0x1C, so both write bit-identical coordinates).
  const pos = new ChannelPositions(f);

  for (const ch of f.channels) {
    pos.resolve(ch);
    const head = pos.head;

    w.u32(base + ch.addressOffset);
    w.u8(CHANNEL_TYPE_ID[ch.type] ?? 255);
    w.f32(pos.x);
    w.f32(pos.y);
    // v3: height above the floor, normalized like x/y — per head.
    w.f32(pos.z);

    // Send resolution and fine offsets for 16-bit / 24-bit packing
    const res = ch.isFine ? 0 : (ch.resolution ?? 1);
    w.u8(res);
    const fine = ch.fineAddressOffsets;
    w.u32(fine?.[0] !== undefined ? base + fine[0] : NO_FINE_BYTE);
    w.u32(fine?.[1] !== undefined ? base + fine[1] : NO_FINE_BYTE);

    // Per-channel DMX range (remap bounds). Defaults to full 0-255.
    w.u8(ch.rangeMin ?? 0);
    w.u8(ch.rangeMax ?? 255);
    // … and the head (beam) index of every channel.
    w.u32(head ?? 0);
  }
}

/**
 * Cache of encoded layout fixture records (12 + 32 × channels bytes; the
 * group index in the first 4 bytes is patched on assembly). The engine
 * store keeps one per fixture and drops it when the fixture's layout
 * changes, so a full layout after an add / delete copies records instead
 * of re-encoding 1M channels.
 */
export interface LayoutFragments {
  /** Cached record of the fixture at flat index `i`. */
  get(i: number): Uint8Array | undefined;
  set(i: number, record: Uint8Array): void;
}

/**
 * `buildLayoutBin(fixtures)` from cached fixture records (byte-identical):
 * records missing from `fragments` are encoded (and cached), the rest are
 * copied with their group index patched.
 */
export function buildLayoutBinCached(fixtures: readonly Fixture[], fragments: LayoutFragments): Uint8Array {
  const missing: number[] = [];
  for (let i = 0; i < fixtures.length; i++) if (!fragments.get(i)) missing.push(i);
  if (missing.length === fixtures.length) {
    // Nothing cached: one plain build, its records become the cache.
    const packet = buildLayoutBin(fixtures);
    let o = ENGINE_FRAME_HEADER + 8;
    for (let i = 0; i < fixtures.length; i++) {
      const len = LAYOUT_FIXTURE_BYTES + fixtures[i]!.channels.length * LAYOUT_CHANNEL_BYTES;
      fragments.set(i, packet.subarray(o, o + len));
      o += len;
    }
    return packet;
  }
  if (missing.length > 0) {
    let channels = 0;
    for (const i of missing) channels += fixtures[i]!.channels.length;
    const w = new BufWriter(missing.length * LAYOUT_FIXTURE_BYTES + channels * LAYOUT_CHANNEL_BYTES);
    for (const i of missing) writeLayoutFixture(w, fixtures[i]!, i);
    const encoded = w.toPacket(TYPE_LAYOUT_BIN);
    let o = ENGINE_FRAME_HEADER;
    for (const i of missing) {
      const f = fixtures[i]!;
      const len = LAYOUT_FIXTURE_BYTES + f.channels.length * LAYOUT_CHANNEL_BYTES;
      fragments.set(i, encoded.subarray(o, o + len));
      o += len;
    }
  }
  let size = 8;
  for (let i = 0; i < fixtures.length; i++) size += fragments.get(i)!.length;
  const out = new Uint8Array(ENGINE_FRAME_HEADER + size);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, TYPE_LAYOUT_BIN);
  dv.setUint32(1, size, true);
  dv.setFloat32(ENGINE_FRAME_HEADER, METERS_PER_WORLD_UNIT, true);
  dv.setUint32(ENGINE_FRAME_HEADER + 4, fixtures.length, true);
  let o = ENGINE_FRAME_HEADER + 8;
  // Records that lie back to back in one buffer (one earlier build) are
  // copied as one block; then every record's group index is patched.
  let runStart = 0;
  let run: Uint8Array | null = null;
  let runEnd = 0;
  const flush = () => {
    if (run) out.set(new Uint8Array(run.buffer, run.byteOffset, runEnd - run.byteOffset), runStart);
  };
  for (let i = 0; i < fixtures.length; i++) {
    const record = fragments.get(i)!;
    if (run && record.buffer === run.buffer && record.byteOffset === runEnd) runEnd += record.length;
    else {
      flush();
      run = record;
      runStart = o;
      runEnd = record.byteOffset + record.length;
    }
    o += record.length;
  }
  flush();
  o = ENGINE_FRAME_HEADER + 8;
  for (let i = 0; i < fixtures.length; i++) {
    dv.setUint32(o, i, true);
    o += fragments.get(i)!.length;
  }
  return out;
}

// ── Layout delta (TYPE_LAYOUT_DELTA 0x1C, ABI 12) ─────────────────────────────
// `u32 count; { u32 groupIndex; u32 channelCount; { f32 x; f32 y; f32 z } }`:
// new positions of existing fixtures (same channels, DMX, heads). Every
// coordinate is the one `buildLayoutBin` writes for that channel.

/**
 * Encodes the positions of `fixtures[groupIndices[i]]` (group index = position
 * in the flat fixture list, as in 0x14). The engine rejects the packet when a
 * group is unknown or its channel count differs from its layout.
 */
export function buildLayoutDeltaBin(fixtures: readonly Fixture[], groupIndices: readonly number[]): Uint8Array {
  let channelCount = 0;
  for (const g of groupIndices) channelCount += fixtures[g]?.channels.length ?? 0;
  const w = new BufWriter(4 + groupIndices.length * 8 + channelCount * 12);
  w.u32(groupIndices.length);
  for (const g of groupIndices) {
    const f = fixtures[g];
    if (!f) throw new RangeError(`buildLayoutDeltaBin: no fixture at group index ${g}`);
    w.u32(g);
    w.u32(f.channels.length);
    const pos = new ChannelPositions(f);
    for (const ch of f.channels) {
      pos.resolve(ch);
      w.f32(pos.x);
      w.f32(pos.y);
      w.f32(pos.z);
    }
  }
  return w.toPacket(TYPE_LAYOUT_DELTA);
}

// ── Channels packet (TYPE_CHAN_BIN 0x15, v4) ──────────────────────────────────
// Groups channels with identical chaser configs to reduce size. v2 (ABI 2)
// appends `u8 playback; f32 cycle; u8 lengthCount; f32[] stepLengths` to
// every chaser (effect-editor plan §3.1); v3 (ABI 11) has u32 counts and
// DMX indices; v4 (ABI 13) appends `f32 section` (the own steps section,
// `chaserSectionLength`: the engine's effect cycles keep a longer one).
// `cycle` is a fixed common cycle of the engine API (golden scenarios); the
// app leaves it unset — effect cycles travel in the effects packet.

/**
 * Encodes the chasers of every channel, grouped by equal config
 * (`ChaserGrouper`, chaser-groups.ts). Takes the flat fixture list as today;
 * a later typed-array variant could feed `ChaserGrouper.add` directly.
 * `type` = `TYPE_CHAN_DELTA` frames the same encoding of a subset of the
 * fixtures as a delta (ABI 12).
 */
export function buildChannelsBin(
  fixtures: readonly Fixture[],
  type: typeof TYPE_CHAN_BIN | typeof TYPE_CHAN_DELTA = TYPE_CHAN_BIN,
): Uint8Array {
  let channelCount = 0;
  for (const f of fixtures) channelCount += f.channels.length;
  const grouper = new ChaserGrouper(channelCount);
  for (const f of fixtures) {
    const base = f.startAddress - 1;
    for (const ch of f.channels) grouper.add(ch.chaserConfig, base + ch.addressOffset);
  }
  const { chasers, indices, offsets } = grouper.finish();

  const w = new BufWriter(4 + chasers.length * 48 + channelCount * 4);
  w.u32(chasers.length);

  for (let g = 0; g < chasers.length; g++) {
    const chaser = chasers[g]!;
    w.u32(offsets[g + 1]! - offsets[g]!);
    w.u32Range(indices, offsets[g]!, offsets[g + 1]!);
    w.u8(chaser.stepsCount);
    w.u8(chaser.activeEditStep);
    w.u8(chaser.isPlaying ? 1 : 0);
    w.speed(chaser.stepDuration);
    w.speed(chaser.fadeDuration);
    for (let i = 0; i < chaser.stepsCount; i++) {
      w.f32(chaser.stepValues[i] ?? 0);
    }
    // v2: playback, common cycle (stepDuration's unit), own step lengths.
    w.u8(PLAYBACK_ID[chaser.playback ?? 'loop'] ?? 0);
    w.f32(Math.max(0, chaser.cycle ?? 0));
    const lengths = chaser.stepLengths;
    // = `stepLengths.slice(0, Math.min(255, stepsCount)).length`
    const nLengths = lengths ? sliceLength(lengths.length, Math.min(255, chaser.stepsCount)) : 0;
    w.u8(nLengths);
    for (let i = 0; i < nLengths; i++) w.f32(lengths![i]!);
    // v4: own steps section (f64 sum here, f32 on the wire).
    w.f32(chaserSectionLength(chaser));
  }

  return w.toPacket(type);
}

// ── Modifiers packet (TYPE_MODIFIERS_BIN 0x16, version 4) ───────────────────
// Payload (see rs-engine/core/src/bin_protocol.rs):
//   u8 version(4); u32 count; per instance:
//   u32 key; u8 view (VIEW_FACE_ID, missing = top); u16 pluginIndex; u8 signature; u8 output; u8 blend; f32 strength;
//   speed; distribution; u8 nTypes; u8[] types; u32 maskBytes (0 = all);
//   u8[] mask; u16 nParams; f32[] params.
// distribution (plan M3.4):
//   u8 scope(0 across,1 within); u8 mode(0 none,1 linear,2 radial,3 conical,4 order);
//   f32 originX, originY, endX, endY; u8 reverse;
//   u8 groupingKind(0 none,1 everyN,2 sections,3 random); u8 groupingN; u32 groupingSeed;
//   u8 withinOffset(0 none,1 order);
//   u32 rankEntries; per entry: u32 fixtureLayoutIndex, u32 rank
//   (targeted fixtures only; mode order or withinOffset order).
// v4 (ABI 11) widened the count, rank entries and the mask length to u32 (any size).
// The plugin table (index → hash) travels next to the packet (worker message).

/** Version byte of the modifiers packet. */
export const MODIFIERS_BIN_VERSION = 4;

const BLEND_MODE_ID: Record<string, number> = { add: 0, override: 1, multiply: 2, max: 3, min: 4 };
const SIGNATURE_ID: Record<string, number> = { scalar: 0, rgb: 1, panTilt: 2 };
/** Manifest output → wire id (rs-engine `OutputMode::from_id`). */
const OUTPUT_MODE_ID: Record<string, number> = { bipolar: 0, absolute: 1, scale: 2 };

/** Result of `buildModifiersBin`. */
export interface ModifiersPacket {
  /** Framed packet (strip the 5-byte header before dispatching to the engine). */
  packet: Uint8Array;
  /** Plugin table: index → content hash. */
  plugins: string[];
}

/** What an instance's distribution contributes to the packet: rank entries and curve ticks. */
interface DistributionWire {
  /** (layout index, rank) of the targeted fixtures (empty without ranks). */
  entries: readonly (readonly [number, number])[];
  ticks: number;
}

/**
 * Memo of `buildModifiersBin` for one fixture list at one layout revision
 * (the engine store keeps one): the id → layout index maps and each
 * instance's resolved distribution, keyed by everything it depends on
 * (distribution, target fixtures, view face). A strength slider or a param
 * change re-encodes the packet without re-ranking every fixture (1M
 * channels: ~50 ms per preview before). `at` drops everything when the list
 * or the revision changed.
 */
export class ModifiersPacketMemo {
  private list: readonly Fixture[] | null = null;
  private revision: unknown = null;
  idToIndex = new Map<string | number, number>();
  /** Layout index by stringified id (rank tables are keyed by string). */
  indexByKey = new Map<string, number>();
  readonly distributions = new Map<string, DistributionWire>();

  /** This memo for `fixtures` at `revision` (cleared when either changed). */
  at(fixtures: readonly Fixture[], revision: unknown): this {
    if (fixtures !== this.list || revision !== this.revision) {
      this.list = fixtures;
      this.revision = revision;
      this.idToIndex = new Map();
      fixtures.forEach((f, i) => this.idToIndex.set(f.id, i));
      this.indexByKey = new Map(fixtures.map((f, i) => [String(f.id), i]));
      this.distributions.clear();
    }
    return this;
  }
}

/** Rank entries and ticks of `m`'s distribution over `fixtures`. */
function distributionWire(m: ModifierInstance, fixtures: readonly Fixture[], indexByKey: ReadonlyMap<string, number>): DistributionWire {
  const resolved = resolveDistribution(m, fixtures);
  const entries = (usesRanks(m.distribution) ? Object.entries(resolved.ranks) : [])
    .map(([id, rank]) => [indexByKey.get(id), rank] as const)
    .filter((e): e is readonly [number, number] => e[0] !== undefined);
  return { entries, ticks: resolved.ticks };
}

/**
 * Encodes modifier instances. Instances whose plugin manifest is unknown are
 * skipped (they are included again once the plugin is known). `memo`
 * (prepared by the caller with `at(fixtures, layoutRevision)`) reuses the
 * id maps and resolved distributions of earlier builds.
 */
export function buildModifiersBin(
  modifiers: readonly ModifierInstance[],
  fixtures: readonly Fixture[],
  getManifest: (hash: string) => ContentPluginManifest | undefined,
  memo?: ModifiersPacketMemo,
): ModifiersPacket {
  const maps = memo ?? new ModifiersPacketMemo().at(fixtures, null);
  const { idToIndex, indexByKey } = maps;
  const maskBytes = Math.ceil(fixtures.length / 8);

  const plugins: string[] = [];
  const encodable = modifiers.filter(m => getManifest(m.plugin));

  const w = new BufWriter();
  w.u8(MODIFIERS_BIN_VERSION);
  w.u32(encodable.length);
  for (const m of encodable) {
    const manifest = getManifest(m.plugin)!;
    let pluginIndex = plugins.indexOf(m.plugin);
    if (pluginIndex < 0) pluginIndex = plugins.push(m.plugin) - 1;

    w.u32(modifierKey(m.id));
    // v3: view face the instance computes in (positions, handles, ranks).
    w.u8(VIEW_FACE_ID[viewFaceOrDefault(m.view)]);
    w.u16(pluginIndex);
    w.u8(SIGNATURE_ID[m.signature] ?? 0);
    w.u8(OUTPUT_MODE_ID[manifest.output] ?? 0);
    w.u8(BLEND_MODE_ID[m.blendMode] ?? 0);
    w.f32(Math.max(0, Math.min(1, m.strength)));
    w.speed(m.speed);

    // Distribution block; ranks are resolved here (on the instance's face) and sent as a table.
    const d = m.distribution;
    const distKey = JSON.stringify([d, m.targetFixtureIds ?? null, m.view ?? null]);
    let resolved = maps.distributions.get(distKey);
    if (!resolved) maps.distributions.set(distKey, (resolved = distributionWire(m, fixtures, indexByKey)));
    w.u8(d.scope === 'within' ? 1 : 0);
    w.u8(DIST_MODE_ID[d.mode] ?? 0);
    w.f32(d.origin.x);
    w.f32(d.origin.y);
    w.f32(d.end.x);
    w.f32(d.end.y);
    w.u8(d.reverse ? 1 : 0);
    w.u8(GROUPING_ID[d.grouping.kind] ?? 0);
    w.u8(Math.max(1, Math.min(255, Math.round(d.grouping.n))));
    w.u32(d.grouping.seed >>> 0);
    w.u8(d.withinOffset === 'order' ? 1 : 0);
    const entries = resolved.entries;
    w.u32(entries.length);
    for (const [index, rank] of entries) {
      w.u32(index);
      w.u32(rank);
    }

    // Scalar targets by channel type (rgb/panTilt resolve their channels in the core).
    const types = m.signature === 'scalar' ? m.targetChannels.map(t => CHANNEL_TYPE_ID[t]).filter((v): v is number => v !== undefined) : [];
    w.u8(types.length);
    for (const t of types) w.u8(t);

    // Fixture mask; undefined targetFixtureIds = all fixtures.
    if (m.targetFixtureIds) {
      const mask = new Uint8Array(Math.max(1, maskBytes));
      for (const id of m.targetFixtureIds) {
        const idx = idToIndex.get(id);
        if (idx !== undefined) mask[idx >> 3]! |= 1 << (idx & 7);
      }
      w.u32(mask.length);
      w.bytesOf(mask);
    }
    else {
      w.u32(0);
    }

    const params = encodeParams(manifest.params, m.params, { ticks: resolved.ticks });
    w.u16(params.length);
    for (const v of params) w.f32(v);
  }

  return { packet: w.toPacket(TYPE_MODIFIERS_BIN), plugins };
}

// ── Effects packet (TYPE_EFFECTS_BIN 0x17, version 9) ─────────────────────────
// Motion and texture layers of the effect editor (plan §3.2). Payload (see
// rs-engine/core/src/bin_protocol.rs `parse_effects_bin`):
//   u8 version(9); u32 count; per effect:
//   u32 key (FNV-1a of the id); u8 nTypes; u8[] channel types (category);
//   u32 maskBytes; u8[] mask (bit i = fixture at layout index i);
//   timing motion; timing texture   (timing = speed; u8 playback; f32 cycle)
//   u8 hasChaserCycle; f32 chaserCycleBeats; f32 chaserCycleMs   (v8: the
//     common restart of the steps on the effect's channels per unit; the
//     engine derives every member chaser's cycle from it, chaser_cycles.rs)
//   u16 nSegments; per segment:
//     f32 start, end; u8 view (VIEW_FACE_ID, missing = top; origin, target and
//     ranks are in that face's canvas coordinates); u8 blend (ELEMENT_BLEND_ID);
//     u16 row (timeline row, 0 = top; the engine composites bottom → top); u8 kind; u8 front; f32 originX, originY, targetX, targetY, radius, width;
//     f32 attack, hold, release, gap; u16 repeat; u8 easing; f32 strength;
//     u8 patternOrder; u8 patternFold; u32 rankCount; u32 rankEntries;
//     { u32 fixtureIndex; u32 head; u32 rank }   (resolved + folded in effects/pattern.ts;
//     head = beam index, ALL_HEADS 0xFFFFFFFF = the whole fixture);
//     motion tail: pass, arms, twist, expand origins (handles / random with
//     the selection bounds), easing curve LUT — see `effects-motion-wire.ts`
//     (kind 4 = pulse)
//   u16 nTextures; per texture:
//     f32 start, end; u8 view (VIEW_FACE_ID, missing = top; area and front
//     anchor in that face); u8 blend; u16 row; u8 kind; u8 anchor; f32 areaX, areaY, areaW, areaH;
//     f32[32] strength LUT; f32[8] params;
//     texture tail: unit, sparkle mode, wave shape / offset, arrow, u32 unit
//     table — see `effects-texture-wire.ts`
// Size: 58 bytes per effect + types + mask, 104 per segment (+ 12 per rank,
// + 8 per extra expand origin, + 512 with an easing curve), 219 per texture
// (+ 16 per unit, + 12 per unit entry). History: v7 (ABI 11) widened the
// effect count, mask length, rank count and rank entries to u32; the two v8
// lines added the chaser cycles (perf) and the motion / texture features
// (effect editor); v9 (ABI 14) merges them and widens the unit table to u32.

/** Version byte of the effects packet. */
export const EFFECTS_BIN_VERSION = 9;
/** Entries of a texture's strength LUT (sampled at i / 31). */
export const STRENGTH_LUT_SIZE = 32;
/** Param slots per texture. */
export const TEXTURE_PARAM_SLOTS = 8;
/**
 * Noise param keys by slot, with defaults (plugins/noise manifest, Candle).
 * `rate` = random steps per beat (the plugin's speed, Candle = 1/8 beat).
 */
export const NOISE_PARAMS: readonly { key: string; default: number }[] = [
  { key: 'frequency', default: 0.5 },
  { key: 'variation', default: 1 },
  { key: 'coherence', default: 0 },
  { key: 'sync', default: 0 },
  { key: 'hardness', default: 0.2 },
  { key: 'rate', default: 8 },
  // Texture package: drift speed 0–1 along the arrow (0 = no drift, as before).
  { key: 'drift', default: 0 },
];

const MOTION_KIND_ID: Record<MotionSegment['kind'], number> = { travel: 0, expand: 1, rotate: 2, pattern: 3, pulse: 4 };
const FRONT_ID: Record<MotionSegment['front'], number> = { band: 0, ring: 1, spot: 2 };
const EASING_ID: Record<MotionSegment['easing'], number> = { 'linear': 0, 'ease-in': 1, 'ease-out': 2, 'ease-in-out': 3 };
const PATTERN_ORDER_ID: Record<string, number> = { drawn: 0, patch: 1 };
/** Wire fold (informational): n for every n-th, 0 for pairs, halves and random. */
const patternFoldId = (fold: unknown) => (typeof fold === 'number' ? Math.max(1, Math.min(255, Math.round(fold))) : 0);
/** Head of a packet 0x17 rank entry that ranks every head of the fixture. */
export const ALL_HEADS = 0xffffffff;

/** Param slots of sparkle and strobe (rs-engine texture.rs `sparkle_param` / `strobe_param`). */
export const SPARKLE_PARAMS: readonly { key: string; default: number }[] = [
  { key: 'density', default: 0.3 },
  { key: 'decay', default: 0.3 },
];
export const STROBE_PARAMS: readonly { key: string; default: number }[] = [
  // Period in beats, or Hz in a time-mode texture layer (0 → engine default).
  { key: 'rate', default: 0 },
  { key: 'flash', default: 0.3 },
  { key: 'scatter', default: 0 },
];

/**
 * Wire front of a segment (approved UX FR-C): `spot` when a width is set on
 * a travel or rotate segment, otherwise the stored front (`spot` without a
 * width falls back to `band`).
 */
export function effectiveFront(s: MotionSegment): MotionSegment['front'] {
  const hasWidth = typeof s.width === 'number' && s.width > 0 && Number.isFinite(s.width);
  if (hasWidth && (s.kind === 'travel' || s.kind === 'rotate')) return 'spot';
  return s.front === 'spot' ? 'band' : s.front;
}
const TEXTURE_KIND_ID: Record<Texture['kind'], number> = { noise: 0, sparkle: 1, strobe: 2 };
const ANCHOR_ID: Record<Texture['anchor'], number> = { progress: 0, front: 1, space: 2 };

/** Wire ids of the channel types of a category (unknown types skipped). */
export function categoryChannelTypeIds(category: Effect['category']): number[] {
  const types = CHANNEL_CATEGORIES.find(c => c.id === category)?.types ?? [];
  return types.map(t => CHANNEL_TYPE_ID[t]).filter((v): v is number => v !== undefined);
}

/**
 * Samples a strength curve into a 32-entry LUT (linear between points,
 * constant beyond the ends; empty = constant 1).
 */
export function strengthLut(curve: readonly CurvePoint[]): number[] {
  const points = [...curve].filter(p => Number.isFinite(p.pos) && Number.isFinite(p.value)).sort((a, b) => a.pos - b.pos);
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  return Array.from({ length: STRENGTH_LUT_SIZE }, (_, i) => {
    if (points.length === 0) return 1;
    const t = i / (STRENGTH_LUT_SIZE - 1);
    if (t <= points[0]!.pos) return clamp01(points[0]!.value);
    for (let k = 1; k < points.length; k++) {
      const a = points[k - 1]!, b = points[k]!;
      if (t <= b.pos) {
        const span = b.pos - a.pos;
        return clamp01(span > 0 ? a.value + (b.value - a.value) * (t - a.pos) / span : b.value);
      }
    }
    return clamp01(points[points.length - 1]!.value);
  });
}

/** Param slots of a texture (`NOISE_PARAMS`, `SPARKLE_PARAMS` or `STROBE_PARAMS` order). */
export function textureParams(texture: Texture): number[] {
  const slots = new Array<number>(TEXTURE_PARAM_SLOTS).fill(0);
  const table = texture.kind === 'noise' ? NOISE_PARAMS : texture.kind === 'sparkle' ? SPARKLE_PARAMS : STROBE_PARAMS;
  table.forEach((p, i) => {
    const v = texture.params[p.key];
    slots[i] = typeof v === 'number' && Number.isFinite(v) ? v : p.default;
  });
  return slots;
}

/** The steps (chaser) of an effect: the first category channel of its fixtures. */
function effectChaser(effect: Effect, fixtureById: { get(id: string | number): Fixture | undefined }, types: ReadonlySet<string>): ChannelChaserConfig | null {
  for (const id of effect.fixtureIds) {
    const ch = fixtureById.get(id)?.channels.find(c => types.has(c.type));
    if (ch) return ch.chaserConfig;
  }
  return null;
}

/**
 * Encodes the effects (motion + texture). The common restart cycle of each
 * layer is the longest non-empty layer of the same unit, steps included
 * (read from the chaser of the effect's first category channel). `groups`
 * (sidebar order, `sidebarPatternGroups`) feed the pattern `group` unit
 * and the "fixtures in each group" repeat. Pattern ranks go per fixture
 * (head `ALL_HEADS`) or per head (beam index, as in the layout packet).
 */
/**
 * Id lookups of the effects packet over the flat fixture list, with `Map`
 * semantics of a list built in order: the LAST fixture per id wins. The
 * engine store passes a prebuilt one (no O(fixtures) maps per packet).
 */
export interface EffectFixtureLookup {
  /** Flat index of the last fixture with `id`. */
  indexOf(id: string | number): number | undefined;
  /** The last fixture with `id`. */
  get(id: string | number): Fixture | undefined;
}

/** The lookup of `fixtures` (built on first use). */
export function effectFixtureLookup(fixtures: readonly Fixture[]): EffectFixtureLookup {
  let indexById: Map<string | number, number> | null = null;
  const build = () => {
    if (!indexById) {
      indexById = new Map();
      for (let i = 0; i < fixtures.length; i++) indexById.set(fixtures[i]!.id, i);
    }
    return indexById;
  };
  return {
    indexOf: id => build().get(id),
    get: (id) => {
      const i = build().get(id);
      return i === undefined ? undefined : fixtures[i];
    },
  };
}

/**
 * `chaserCyclesOf` names, per effect, the effect whose common cycle restarts
 * the steps of its channels (the committed version of an effect shown as a
 * drag preview); omitted or null = the effect sends no chaser cycles (the
 * engine leaves the chasers' own cycles alone; golden scenarios).
 */
export function buildEffectsBin(effects: Effect[], fixtures: Fixture[], groups: readonly PatternGroup[] = [], lookup?: EffectFixtureLookup, chaserCyclesOf?: (effect: Effect) => Effect | null | undefined): Uint8Array {
  const ids = lookup ?? effectFixtureLookup(fixtures);
  const indexById = { get: (id: string | number) => ids.indexOf(id) };
  const fixtureById = ids;
  const maskBytes = Math.max(1, Math.ceil(fixtures.length / 8));
  // Heads are only needed by pattern segments and texture units / arrows; built once per packet and face.
  const heads = new Map<ViewFace, PatternFixture[]>();
  const pattern = (face: ViewFace) => {
    let list = heads.get(face);
    if (!list) heads.set(face, (list = patternFixtures(fixtures, face)));
    return list;
  };
  /** Bounds of an effect's heads in a face (random expand origins). */
  const boundsOf = (effect: Effect, face: ViewFace): WireBounds => {
    const ids = new Set(effect.fixtureIds.map(String));
    return pointBounds(pattern(face).filter(f => ids.has(String(f.id))).flatMap(f => [...headsOf(f)]));
  };

  /** Heads of an effect in a face (default texture arrows). */
  const headPoints = (effect: Effect, face: ViewFace) => {
    const ids = new Set(effect.fixtureIds.map(String));
    return pattern(face).filter(f => ids.has(String(f.id))).flatMap(f => [...headsOf(f)]);
  };

  const w = new BufWriter();
  w.u8(EFFECTS_BIN_VERSION);
  w.u32(effects.length);
  for (const effect of effects) {
    w.u32(fixtureIdHash(effect.id));

    // Category channel types.
    const typeIds = categoryChannelTypeIds(effect.category);
    w.u8(typeIds.length);
    for (const t of typeIds) w.u8(t);

    // Fixture mask by layout index (always sent: an empty set targets nothing).
    const mask = new Uint8Array(maskBytes);
    for (const id of effect.fixtureIds) {
      const idx = indexById.get(id);
      if (idx !== undefined) mask[idx >> 3]! |= 1 << (idx & 7);
    }
    w.u32(mask.length);
    w.bytesOf(mask);

    // Layer timings with the effect's common cycle in each layer's unit.
    const types = new Set<string>(CHANNEL_CATEGORIES.find(c => c.id === effect.category)?.types ?? []);
    const steps = effectChaser(effect, fixtureById, types);
    const timing = (t: LayerTiming) => {
      w.speed(t.speed);
      w.u8(PLAYBACK_ID[t.playback] ?? 0);
      w.f32(effectCycle(effect, steps, speedUnit(t.speed)));
    };
    timing(effect.motion.timing);
    timing(effect.texture.timing);

    // v8: chaser cycles per unit (beats, ms), from the cycle source's own steps and layers.
    const source = chaserCyclesOf?.(effect) ?? null;
    w.u8(source ? 1 : 0);
    const sourceSteps = source === effect ? steps : source ? effectChaser(source, fixtureById, new Set<string>(CHANNEL_CATEGORIES.find(c => c.id === source.category)?.types ?? [])) : null;
    w.f32(source ? effectCycle(source, sourceSteps, 'beat') : 0);
    w.f32(source ? effectCycle(source, sourceSteps, 'time') : 0);

    // Motion segments.
    w.u16(effect.motion.items.length);
    for (const s of effect.motion.items) {
      w.f32(s.start);
      w.f32(s.end);
      // v5: view face this segment computes in (per element).
      const face = viewFaceOrDefault(s.view);
      w.u8(VIEW_FACE_ID[face]);
      // v6: blend against the rows below and the timeline row (stacking order).
      w.u8(ELEMENT_BLEND_ID[elementBlend('motion', s)]);
      w.u16(Math.min(0xffff, rowOf(s)));
      w.u8(MOTION_KIND_ID[s.kind] ?? 0);
      const front = effectiveFront(s);
      w.u8(FRONT_ID[front] ?? 0);
      w.f32(s.origin.x);
      w.f32(s.origin.y);
      w.f32(s.target?.x ?? s.origin.x);
      w.f32(s.target?.y ?? s.origin.y);
      w.f32(s.radius ?? 0);
      w.f32(front === 'spot' ? s.width! : 0);
      w.f32(s.envelope.attack);
      w.f32(s.envelope.hold);
      w.f32(s.envelope.release);
      w.f32(s.envelope.gap);
      w.u16(Math.max(1, Math.min(0xffff, Math.round(s.envelope.repeat))));
      w.u8(EASING_ID[s.easing] ?? 0);
      w.f32(Math.max(0, Math.min(1, s.strength)));
      w.u8(PATTERN_ORDER_ID[s.pattern?.order ?? 'drawn'] ?? 0);
      w.u8(patternFoldId(s.pattern?.fold ?? 1));
      // Pattern: folded ranks by layout index and head (other kinds: none).
      const { entries, rankCount } = s.kind === 'pattern' ? patternRanks(effect, s, pattern(face), groups) : { entries: [], rankCount: 0 };
      const wire = entries
        .map(e => [indexById.get(e.fixtureId) ?? indexById.get(String(e.fixtureId)), e.head ?? ALL_HEADS, e.rank] as const)
        .filter((e): e is readonly [number, number, number] => e[0] !== undefined);
      w.u32(rankCount);
      w.u32(wire.length);
      for (const [index, head, rank] of wire) {
        w.u32(index);
        w.u32(head);
        w.u32(rank);
      }
      // v7: pass, rotate arms / twist, expand origins, easing curve.
      const random = s.kind === 'expand' && s.originMode === 'random';
      writeMotionTail(w, s, random ? boundsOf(effect, face) : { x0: 0, y0: 0, x1: 1, y1: 1 });
    }

    // Textures.
    w.u16(effect.texture.items.length);
    for (const t of effect.texture.items) {
      w.f32(t.start);
      w.f32(t.end);
      // v5: view face this texture computes in (per element).
      w.u8(VIEW_FACE_ID[viewFaceOrDefault(t.view)]);
      // v6: blend against the rows below and the timeline row (stacking order).
      w.u8(ELEMENT_BLEND_ID[elementBlend('texture', t)]);
      w.u16(Math.min(0xffff, rowOf(t)));
      w.u8(TEXTURE_KIND_ID[t.kind] ?? 0);
      w.u8(ANCHOR_ID[t.anchor] ?? 0);
      // Area of the `space` anchor (zeros without one).
      w.f32(t.area?.center.x ?? 0);
      w.f32(t.area?.center.y ?? 0);
      w.f32(t.area?.size.x ?? 0);
      w.f32(t.area?.size.y ?? 0);
      for (const v of strengthLut(t.strengthCurve)) w.f32(v);
      for (const v of textureParams(t)) w.f32(v);
      // v8: unit table, sparkle mode, wave shape / offset, arrow (in the texture's face).
      const face = viewFaceOrDefault(t.view);
      const table = needsUnitTable(t) ? textureUnitTable(effect, t, pattern(face), groups) : null;
      writeTextureTail(w, t, table, id => indexById.get(id) ?? indexById.get(String(id)), () => headPoints(effect, face));
    }
  }

  return w.toPacket(TYPE_EFFECTS_BIN);
}

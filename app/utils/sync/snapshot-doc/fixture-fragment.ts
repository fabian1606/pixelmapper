import { toRaw } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import type { Beam } from '~/utils/engine/core/beam';
import { quotedKey, writeCanonical } from './canonical-json';
import { hash128 } from './fragment-hash';

/**
 * Fixture fragments: the canonical JSON text of one `SerializedFixture`
 * (exactly `canonicalStringify(serializeFixture(f))`, the text the old
 * snapshot hash produced for that fixture) plus its 128-bit hash.
 *
 * The writer knows the field sets of fixtures, channels, beams, chaser
 * configs and speed configs, so it emits their keys in sorted order without
 * sorting; anything else goes through the generic canonical writer. An
 * object with unexpected own keys falls back to the generic writer too, so
 * the text is always the canonical one.
 */

// ── Types ────────────────────────────────────────────────────────────────────

/** Immutable serialized fixture. */
export interface FixtureFragment {
  readonly kind: 'fixture';
  /** Fixture id (as in the JSON). */
  readonly id: string | number;
  /** Canonical JSON of the `SerializedFixture`. */
  readonly json: string;
  /** `hash128(json)`. */
  readonly hash: string;
  /**
   * Content-defined chunk boundary candidate (the hash's last two hex digits
   * masked by `CHUNK_CUT_MASK` are 0), computed once here instead of per
   * fragment on every chunk encode (`DocChunker`).
   */
  readonly cut: boolean;
}

/** A fragment may end a storage chunk when its hash's last byte masked by this is 0 (1 in 64). */
export const CHUNK_CUT_MASK = 0x3f;

/** Fragment from its canonical JSON (id read from `id`, hash computed). */
export function makeFragment(id: string | number, json: string, hash = hash128(json)): FixtureFragment {
  const cut = (parseInt(hash.slice(-2), 16) & CHUNK_CUT_MASK) === 0;
  return Object.freeze({ kind: 'fixture' as const, id, json, hash, cut });
}

// ── Known-shape writer ───────────────────────────────────────────────────────

/** A field of a known shape: key and how to read it from the source object. */
type Field<T> = readonly [key: string, read: (src: T) => unknown, write?: (holder: string, v: unknown) => string | undefined];

/** Emits `fields` (sorted by key at module load) of `src`; undefined values are omitted. */
function writeFields<T>(src: T, fields: readonly Field<T>[], prefixes: readonly string[]): string {
  let out = '{';
  let first = true;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    const value = field[1](src);
    if (value === undefined) continue;
    const text = (field[2] ?? writeCanonical)(field[0], value);
    if (text === undefined) continue;
    if (!first) out += ',';
    first = false;
    out += prefixes[i]! + text;
  }
  return `${out}}`;
}

/** Sorts a field table by key and returns it with its `"key":` prefixes. */
function table<T>(fields: Field<T>[]): { fields: Field<T>[]; prefixes: string[] } {
  const sorted = [...fields].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { fields: sorted, prefixes: sorted.map(f => quotedKey(f[0])) };
}

/**
 * Plain-object writer for a known key set: the object's own keys must all be
 * known (else the generic writer runs); values go through `writeCanonical`.
 */
function knownObjectWriter(keys: readonly string[]): (holder: string, v: unknown) => string | undefined {
  const sorted = [...keys].sort();
  const prefixes = sorted.map(quotedKey);
  const known = new Set(sorted);
  return (holder, input) => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return writeCanonical(holder, input);
    const obj = toRaw(input) as Record<string, unknown>;
    if (typeof obj.toJSON === 'function') return writeCanonical(holder, obj);
    const own = Object.keys(obj);
    for (let i = 0; i < own.length; i++) if (!known.has(own[i]!)) return writeCanonical(holder, obj);
    let out = '{';
    let first = true;
    for (let i = 0; i < sorted.length; i++) {
      const key = sorted[i]!;
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      const text = writeCanonical(key, obj[key]);
      if (text === undefined) continue;
      if (!first) out += ',';
      first = false;
      out += prefixes[i]! + text;
    }
    return `${out}}`;
  };
}

/** `SpeedConfig`. */
const writeSpeed = knownObjectWriter(['mode', 'timeMs', 'beatValue', 'beatOffset']);

/** `ChannelChaserConfig` with its speed configs. */
const writeChaser = (() => {
  const keys = ['stepValues', 'stepsCount', 'activeEditStep', 'isPlaying', 'stepDuration', 'fadeDuration', 'stepLengths', 'playback', 'cycle'].sort();
  const prefixes = keys.map(quotedKey);
  const known = new Set(keys);
  return (holder: string, input: unknown): string | undefined => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return writeCanonical(holder, input);
    const obj = toRaw(input) as Record<string, unknown>;
    if (typeof obj.toJSON === 'function') return writeCanonical(holder, obj);
    const own = Object.keys(obj);
    for (let i = 0; i < own.length; i++) if (!known.has(own[i]!)) return writeCanonical(holder, obj);
    let out = '{';
    let first = true;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      const value = obj[key];
      const text = key === 'stepDuration' || key === 'fadeDuration' ? writeSpeed(key, value) : writeCanonical(key, value);
      if (text === undefined) continue;
      if (!first) out += ',';
      first = false;
      out += prefixes[i]! + text;
    }
    return `${out}}`;
  };
})();

// ── Tables (fields of serializeChannel / serializeBeam / serializeFixture) ──

/** JSON-clone semantics of `x ? clone(x) : undefined` in `serialize.ts`. */
const ifTruthy = (v: unknown) => (v ? v : undefined);

const CHANNEL = table<Channel>([
  ['type', c => c.type],
  ['addressOffset', c => c.addressOffset],
  ['resolution', c => c.resolution],
  ['fineAddressOffsets', c => c.fineAddressOffsets],
  ['isFine', c => c.isFine],
  ['role', c => c.role],
  ['colorValue', c => c.colorValue],
  ['oflChannelName', c => c.oflChannelName],
  ['defaultValue', c => c.defaultValue],
  ['rangeMin', c => c.rangeMin],
  ['rangeMax', c => c.rangeMax],
  ['beamId', c => c.beamId],
  ['renderInfo', c => ifTruthy(c.renderInfo)],
  ['chaserConfig', c => c.chaserConfig, writeChaser],
]);

const BEAM = table<Beam>([
  ['id', b => b.id],
  ['localX', b => b.localX],
  ['localY', b => b.localY],
  ['localZ', b => b.localZ],
]);

/** Channel list writer. */
function writeChannels(_holder: string, list: unknown): string {
  const arr = toRaw(list) as Channel[];
  if (arr.length === 0) return '[]';
  let out = '[';
  for (let i = 0; i < arr.length; i++) {
    if (i > 0) out += ',';
    out += writeFields(toRaw(arr[i]!), CHANNEL.fields, CHANNEL.prefixes);
  }
  return `${out}]`;
}

/** Beam list writer. */
function writeBeams(_holder: string, list: unknown): string {
  const arr = toRaw(list) as Beam[];
  if (arr.length === 0) return '[]';
  let out = '[';
  for (let i = 0; i < arr.length; i++) {
    if (i > 0) out += ',';
    out += writeFields(toRaw(arr[i]!), BEAM.fields, BEAM.prefixes);
  }
  return `${out}]`;
}

const FIXTURE = table<Fixture>([
  ['_type', () => 'fixture'],
  ['id', f => f.id],
  ['name', f => f.name],
  ['startAddress', f => f.startAddress],
  ['fixturePosition', f => f.fixturePosition],
  ['fixtureSize', f => f.fixtureSize],
  ['rotation', f => f.rotation],
  ['positionZ', f => f.positionZ],
  ['tiltX', f => f.tiltX],
  ['rollZ', f => f.rollZ],
  ['lensDegreesMinMax', f => ifTruthy(f.lensDegreesMinMax)],
  ['motionRange', f => ifTruthy(f.motionRange)],
  ['dimensionsMm', f => ifTruthy(f.dimensionsMm)],
  ['manufacturer', f => f.manufacturer],
  ['fixtureType', f => f.fixtureType],
  ['oflKey', f => f.oflKey],
  ['source', f => ifTruthy(f.source)],
  ['channels', f => f.channels, writeChannels],
  ['beams', f => f.beams, writeBeams],
  ['kind', f => ifTruthy(f.kind)],
  ['extensionData', f => ifTruthy(f.extensionData)],
]);

// ── API ──────────────────────────────────────────────────────────────────────

/** Canonical JSON of `serializeFixture(fixture)`. */
export function fixtureJson(fixture: Fixture): string {
  return writeFields(toRaw(fixture), FIXTURE.fields, FIXTURE.prefixes);
}

/** Fragment of a live fixture. */
export function fragmentOfFixture(fixture: Fixture): FixtureFragment {
  return makeFragment(toRaw(fixture).id, fixtureJson(fixture));
}

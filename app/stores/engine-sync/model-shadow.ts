/**
 * Model shadow of the engine store: what the engine was last sent, per
 * fixture and per channel, in flat typed arrays. Comparing the live fixture
 * objects against it tells which fixtures changed since the last sync, so
 * an edit costs in proportion to what it touched (no string fingerprint, no
 * full packet rebuild) and needs no Vue reactivity on the model.
 *
 * Per fixture (a `FixtureRec`): its flat index, the fixture-level layout
 * fields of the former layout fingerprint (start address, position,
 * rotation, height, tilt, roll, size, kind config), the channel and beam
 * array identities. Per channel (arena slots, contiguous per fixture): the
 * layout fields (address offset, type, beam id, range, resolution, fine
 * bytes) and the chaser record (`chaser-records.ts`).
 *
 * Classification of a fixture's layout change:
 * - `LAYOUT_MOVED`: only fixture-level placement changed (position,
 *   rotation, height, tilt, roll, size, kind config, beam list) — channel
 *   positions change, DMX does not: a position delta is enough.
 * - `LAYOUT_STRUCTURAL`: DMX or channel fields changed (start address,
 *   channel list, a channel's offset / type / beam / range / resolution /
 *   fine bytes) — needs a full layout packet.
 *
 * DMX slot use is counted per slot, so the store can tell when a changed
 * channel shares its slot with another channel (then the engine's "last
 * entry wins" rule makes a delta order-dependent and the store sends a full
 * channels packet instead).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import { diffRecord, matchesRecord as importedMatchesRecord, recordLength, RECORD_SAME, writeRecord } from './chaser-records';

/** Bound once: the per-channel hot path calls it ~1M times per full scan. */
const matchesRecord = importedMatchesRecord;

/**
 * Bakes a global base value into a channel nobody programmed (not playing,
 * every step 0): `stepValues[0] = base` — the former `watchEffect` over all
 * channels. Writing 0 over all-zero steps is a no-op, so the common case
 * (base 0, steps present) returns at once.
 */
export function bakeBase(cfg: Channel['chaserConfig'], base: number | undefined): boolean {
  if (base === undefined || cfg.isPlaying) return false;
  const v = cfg.stepValues;
  if (base === 0 && v.length > 0 && v[0] === 0 && v.length === 1) return false;
  for (let i = 0; i < v.length; i++) if (v[i] !== 0) return false;
  // Returns whether the model changed (the save path re-serializes the fixture).
  const changed = v[0] !== base;
  v[0] = base;
  return changed;
}

// ── Constants ───────────────────────────────────

/** Layout unchanged. */
export const LAYOUT_SAME = 0;
/** Placement changed, DMX and channel fields unchanged (position delta). */
export const LAYOUT_MOVED = 1;
/** DMX or channel fields changed (full layout). */
export const LAYOUT_STRUCTURAL = 2;

/** Layout fields per channel slot: offset, resolution, fine0, fine1, rangeMin, rangeMax. */
const LAY = 6;
/** Below this many garbage slots the arenas are never compacted. */
const COMPACT_MIN = 1 << 16;

// ── Per fixture ─────────────────────────────────

/** Shadow of one fixture. */
export interface FixtureRec {
  fixture: Fixture;
  /** Position in the flat fixture list (layout group index). */
  index: number;
  /** Generation stamp of the last list update that saw it. */
  seen: number;
  /** Fixture id (the layout packet carries its hash). */
  id: string | number;
  start: number;
  x: number;
  y: number;
  rotation: number;
  z: number;
  tiltX: number;
  rollZ: number;
  sizeX: number;
  sizeY: number;
  /** `JSON.stringify(kind.config)` of kind fixtures, else undefined. */
  kindKey: string | undefined;
  channels: Channel[];
  beams: Fixture['beams'];
  /** First channel slot in the arenas. */
  slot: number;
  /** Channel count at the last sync. */
  count: number;
  /** Encoded layout record (`buildLayoutBinCached`), dropped on any layout change. */
  layout?: Uint8Array;
}

/** Result of `updateList`. */
export interface ListChange {
  /** The list differs from the previous one (added, removed or reordered). */
  structure: boolean;
  /** Fixtures not in the previous list. */
  added: Fixture[];
  /** Number of fixtures that left the list. */
  removed: number;
  /** A removed fixture shared a DMX slot with another channel. */
  overlap: boolean;
}

// ── Shadow ──────────────────────────────────────

/** See the file header. */
export class ModelShadow {
  /** Flat fixture list of the last `updateList`. */
  list: readonly Fixture[] = [];
  /** Bumped whenever the list structure changes. */
  listVersion = 0;
  private recs = new Map<Fixture, FixtureRec>();
  /** Called with a fixture whose chaser values `bakeBase` changed (save path hint). */
  onBake: ((f: Fixture) => void) | null = null;
  /** Shadows in flat list order (`byIndex[rec.index] === rec`). */
  private byIndex: FixtureRec[] = [];
  private generation = 0;

  // Channel arenas (slot = rec.slot + channel index).
  private lay = new Float64Array(0);
  private types: (string | undefined)[] = [];
  private beamIds: (string | undefined)[] = [];
  /** Chaser record offset per slot (into `rec`). */
  private recAt = new Uint32Array(0);
  /** Chaser record length per slot. */
  private recLen = new Uint32Array(0);
  private rec = new Float32Array(0);
  private slots = 0;
  private recUsed = 0;
  private garbageSlots = 0;
  private garbageRec = 0;

  // DMX slot use counts (slots ≥ `counts.length` in `bigCounts`).
  private counts = new Uint16Array(0);
  private bigCounts = new Map<number, number>();
  /** Number of DMX slots used by more than one channel (patch conflicts). */
  overlapSlots = 0;

  /** Shadow of `f`, or undefined when `f` is not in the list. */
  get(f: Fixture): FixtureRec | undefined {
    return this.recs.get(f);
  }

  /** Number of fixtures shadowed. */
  get size(): number {
    return this.recs.size;
  }

  /** Forgets everything (next `updateList` adds every fixture). */
  clear(): void {
    this.recs.clear();
    this.byIndex = [];
    this.list = [];
    this.listVersion++;
    this.lay = new Float64Array(0);
    this.types = [];
    this.beamIds = [];
    this.recAt = new Uint32Array(0);
    this.recLen = new Uint32Array(0);
    this.rec = new Float32Array(0);
    this.slots = this.recUsed = this.garbageSlots = this.garbageRec = 0;
    this.counts = new Uint16Array(0);
    this.bigCounts.clear();
    this.overlapSlots = 0;
  }

  // ── List ──────────────────────────────────────

  /**
   * Adopts `fixtures` as the flat list: new fixtures get a shadow (all
   * fields captured, counted as added), removed ones release theirs, and
   * every fixture's `index` is updated. O(1) when the list is the same
   * array; O(fixtures) otherwise.
   */
  updateList(fixtures: readonly Fixture[]): ListChange {
    const change: ListChange = { structure: false, added: [], removed: 0, overlap: false };
    if (fixtures === this.list) return change;
    const prev = this.list;
    // Common prefix and suffix: an add / delete / move touches the middle only.
    const max = Math.min(prev.length, fixtures.length);
    let p = 0;
    while (p < max && prev[p] === fixtures[p]) p++;
    this.list = fixtures;
    if (p === prev.length && p === fixtures.length) return change;
    let q = 0;
    while (q < max - p && prev[prev.length - 1 - q] === fixtures[fixtures.length - 1 - q]) q++;

    change.structure = true;
    this.listVersion++;
    const gen = ++this.generation;
    const newEnd = fixtures.length - q;
    // Pre-size the arenas for the new fixtures (one growth instead of many).
    let slots = 0;
    for (let i = p; i < newEnd; i++) if (!this.recs.has(fixtures[i]!)) slots += fixtures[i]!.channels.length;
    this.ensureSlots(this.slots + slots);
    // A static chaser's record: 15 head slots + one value (chaser-records.ts).
    this.ensureRecords(this.recUsed + slots * 16);
    const middle: FixtureRec[] = [];
    for (let i = p; i < newEnd; i++) {
      const f = fixtures[i]!;
      let rec = this.recs.get(f);
      if (!rec) {
        rec = this.create(f);
        this.recs.set(f, rec);
        change.added.push(f);
      }
      // A fixture listed twice: the later position wins (both share one shadow).
      rec.index = i;
      rec.seen = gen;
      middle.push(rec);
    }
    // Fixtures of the old middle that are not in the new one left the list.
    for (let i = p; i < prev.length - q; i++) {
      const f = prev[i]!;
      const rec = this.recs.get(f);
      if (!rec || rec.seen === gen) continue;
      if (this.release(rec)) change.overlap = true;
      this.recs.delete(f);
      change.removed++;
    }
    // Records by flat index: prefix kept, middle new, suffix shifted.
    const old = this.byIndex;
    const suffix = old.slice(prev.length - q);
    const shift = fixtures.length - prev.length;
    if (shift !== 0) for (const rec of suffix) rec.index += shift;
    old.length = p;
    for (const rec of middle) old.push(rec);
    for (const rec of suffix) old.push(rec);
    return change;
  }

  /** Shadow of the fixture at flat index `i` of the current list. */
  atIndex(i: number): FixtureRec | undefined {
    return this.byIndex[i];
  }

  // ── Diff ──────────────────────────────────────

  /**
   * Compares the layout of `f` with its shadow and updates the shadow.
   * Returns `LAYOUT_SAME`, `LAYOUT_MOVED` or `LAYOUT_STRUCTURAL`; `overlap`
   * is called when a structurally changed channel's old or new DMX slot is
   * shared with another channel.
   */
  diffLayout(f: Fixture, onOverlap: () => void): number {
    const rec = this.recs.get(f);
    if (!rec) return LAYOUT_STRUCTURAL;
    let result = LAYOUT_SAME;
    const kindKey = f.kind ? JSON.stringify(f.kind.config) : undefined;
    if (f.fixturePosition.x !== rec.x || f.fixturePosition.y !== rec.y
      || (f.rotation ?? 0) !== rec.rotation || (f.positionZ ?? 0) !== rec.z
      || (f.tiltX ?? 0) !== rec.tiltX || (f.rollZ ?? 0) !== rec.rollZ
      || f.fixtureSize.x !== rec.sizeX || f.fixtureSize.y !== rec.sizeY
      || kindKey !== rec.kindKey || f.beams !== rec.beams) {
      result = LAYOUT_MOVED;
      this.capturePlacement(rec, f, kindKey);
    }
    if (f.id !== rec.id) {
      rec.id = f.id;
      result = LAYOUT_STRUCTURAL;
    }
    if (f.startAddress !== rec.start || f.channels !== rec.channels || f.channels.length !== rec.count || !this.sameChannels(rec, f)) {
      if (this.restructure(rec, f)) onOverlap();
      result = LAYOUT_STRUCTURAL;
    }
    if (result !== LAYOUT_SAME) rec.layout = undefined;
    return result;
  }

  /**
   * True when the channel list of `f` has the shadowed structure (only call
   * after `diffLayout` or with an unchanged channel list).
   */
  sameStructure(f: Fixture): boolean {
    const rec = this.recs.get(f);
    return !!rec && f.startAddress === rec.start && f.channels === rec.channels && f.channels.length === rec.count && this.sameChannels(rec, f);
  }

  /**
   * Compares every chaser of `f` with its record and updates the records
   * (with `bases`, the global bases are baked in first, see `bakeBase`).
   * Returns the OR of the `chaser-records.ts` bits over its channels
   * (`RECORD_VALUES`, `RECORD_TIMING`); 0 = unchanged. The fixture's
   * channel structure must match the shadow (`diffLayout` first).
   */
  diffChasers(f: Fixture, bases?: Readonly<Record<string, number>>): number {
    const rec = this.recs.get(f);
    if (!rec) return 0;
    let out = RECORD_SAME;
    let baked = false;
    const chs = rec.channels;
    const recAt = this.recAt, recLen = this.recLen;
    for (let c = 0; c < rec.count; c++) {
      const ch = chs[c]!;
      const cfg = ch.chaserConfig;
      if (bases !== undefined && bakeBase(cfg, bases[ch.type])) baked = true;
      const s = rec.slot + c;
      const at = recAt[s]!;
      // Hot path: the record still holds exactly this config.
      if (matchesRecord(this.rec, at, recLen[s]!, cfg)) continue;
      const len = recordLength(cfg);
      if (len !== recLen[s]) {
        // Relocate: the old record becomes garbage.
        this.garbageRec += recLen[s]!;
        this.writeChaser(s, cfg, len);
        out |= 3;
        continue;
      }
      const d = diffRecord(this.rec, at, cfg);
      if (d !== RECORD_SAME) {
        writeRecord(this.rec, at, cfg);
        out |= d;
      }
    }
    if (baked) this.onBake?.(f);
    return out;
  }

  /** True when a chaser of `f` differs from its record (no update; unknown / restructured = true). */
  chasersDiffer(f: Fixture): boolean {
    const rec = this.recs.get(f);
    if (!rec || rec.channels !== f.channels || rec.count !== f.channels.length) return true;
    const chs = rec.channels;
    for (let c = 0; c < rec.count; c++) {
      const s = rec.slot + c;
      if (!matchesRecord(this.rec, this.recAt[s]!, this.recLen[s]!, chs[c]!.chaserConfig)) return true;
    }
    return false;
  }

  /** True when a channel of `f` shares its DMX slot with another channel. */
  sharesSlot(f: Fixture): boolean {
    const rec = this.recs.get(f);
    if (!rec) return false;
    const base = rec.start - 1;
    for (let c = 0; c < rec.count; c++) {
      if (this.countOf(base + this.lay[(rec.slot + c) * LAY]!) > 1) return true;
    }
    return false;
  }

  // ── Internals ─────────────────────────────────

  /** New shadow of `f` (fields captured, slots allocated, DMX counted). */
  private create(f: Fixture): FixtureRec {
    const rec: FixtureRec = {
      fixture: f, index: 0, seen: 0, id: f.id, start: f.startAddress, x: 0, y: 0, rotation: 0, z: 0, tiltX: 0, rollZ: 0,
      sizeX: 0, sizeY: 0, kindKey: undefined, channels: f.channels, beams: f.beams, slot: 0, count: 0,
    };
    this.capturePlacement(rec, f, f.kind ? JSON.stringify(f.kind.config) : undefined);
    this.allocate(rec, f);
    return rec;
  }

  /** Captures the fixture-level placement fields. */
  private capturePlacement(rec: FixtureRec, f: Fixture, kindKey: string | undefined): void {
    rec.x = f.fixturePosition.x;
    rec.y = f.fixturePosition.y;
    rec.rotation = f.rotation ?? 0;
    rec.z = f.positionZ ?? 0;
    rec.tiltX = f.tiltX ?? 0;
    rec.rollZ = f.rollZ ?? 0;
    rec.sizeX = f.fixtureSize.x;
    rec.sizeY = f.fixtureSize.y;
    rec.kindKey = kindKey;
    rec.beams = f.beams;
  }

  /** Allocates fresh slots for the channels of `f` and captures them (DMX counted). */
  private allocate(rec: FixtureRec, f: Fixture): void {
    const n = f.channels.length;
    rec.start = f.startAddress;
    rec.channels = f.channels;
    rec.count = n;
    rec.slot = this.slots;
    this.ensureSlots(this.slots + n);
    this.slots += n;
    const base = f.startAddress - 1;
    for (let c = 0; c < n; c++) {
      const s = rec.slot + c;
      const ch = f.channels[c]!;
      this.captureChannel(s, ch);
      this.add(base + ch.addressOffset, 1);
      this.writeChaser(s, ch.chaserConfig, recordLength(ch.chaserConfig));
    }
  }

  /**
   * Re-captures the channel structure of `f` (new slots when the count
   * changed). Returns true when an old or new DMX slot is shared.
   */
  private restructure(rec: FixtureRec, f: Fixture): boolean {
    let overlap = this.uncount(rec);
    if (f.channels.length !== rec.count) {
      this.garbageSlots += rec.count;
      for (let c = 0; c < rec.count; c++) this.garbageRec += this.recLen[rec.slot + c]!;
      this.allocate(rec, f);
    }
    else {
      rec.start = f.startAddress;
      rec.channels = f.channels;
      const base = f.startAddress - 1;
      for (let c = 0; c < rec.count; c++) {
        const ch = f.channels[c]!;
        this.captureChannel(rec.slot + c, ch);
        this.add(base + ch.addressOffset, 1);
      }
    }
    const base = rec.start - 1;
    for (let c = 0; c < rec.count && !overlap; c++) {
      if (this.countOf(base + this.lay[(rec.slot + c) * LAY]!) > 1) overlap = true;
    }
    return overlap;
  }

  /** Removes the DMX counts of `rec`; true when a slot was shared. */
  private uncount(rec: FixtureRec): boolean {
    let overlap = false;
    const base = rec.start - 1;
    for (let c = 0; c < rec.count; c++) {
      if (this.add(base + this.lay[(rec.slot + c) * LAY]!, -1) > 0) overlap = true;
    }
    return overlap;
  }

  /** Releases a removed fixture's slots; true when one of its DMX slots was shared. */
  private release(rec: FixtureRec): boolean {
    const overlap = this.uncount(rec);
    this.garbageSlots += rec.count;
    for (let c = 0; c < rec.count; c++) this.garbageRec += this.recLen[rec.slot + c]!;
    return overlap;
  }

  /** True when the channel fields of `f` equal the shadowed ones (same count assumed). */
  private sameChannels(rec: FixtureRec, f: Fixture): boolean {
    const chs = f.channels;
    const lay = this.lay;
    for (let c = 0; c < rec.count; c++) {
      const ch = chs[c]!;
      const s = rec.slot + c;
      const o = s * LAY;
      const fine = ch.fineAddressOffsets;
      if (lay[o] !== ch.addressOffset
        || this.types[s] !== ch.type
        || this.beamIds[s] !== ch.beamId
        || lay[o + 1] !== (ch.isFine ? 0 : (ch.resolution ?? 1))
        || lay[o + 2] !== (fine?.[0] ?? -1)
        || lay[o + 3] !== (fine?.[1] ?? -1)
        || lay[o + 4] !== (ch.rangeMin ?? 0)
        || lay[o + 5] !== (ch.rangeMax ?? 255)) return false;
    }
    return true;
  }

  /** Captures the layout fields of one channel into slot `s`. */
  private captureChannel(s: number, ch: Channel): void {
    const o = s * LAY;
    const fine = ch.fineAddressOffsets;
    this.lay[o] = ch.addressOffset;
    this.lay[o + 1] = ch.isFine ? 0 : (ch.resolution ?? 1);
    this.lay[o + 2] = fine?.[0] ?? -1;
    this.lay[o + 3] = fine?.[1] ?? -1;
    this.lay[o + 4] = ch.rangeMin ?? 0;
    this.lay[o + 5] = ch.rangeMax ?? 255;
    this.types[s] = ch.type;
    this.beamIds[s] = ch.beamId;
  }

  /** Grows the record arena to hold `n` slots. */
  private ensureRecords(n: number): void {
    if (n <= this.rec.length) return;
    const next = new Float32Array(Math.max(1024, n * 2));
    next.set(this.rec.subarray(0, this.recUsed));
    this.rec = next;
  }

  /** Writes the chaser record of slot `s` at the end of the record arena. */
  private writeChaser(s: number, cfg: Channel['chaserConfig'], len: number): void {
    if (this.recUsed + len > this.rec.length) this.ensureRecords(this.recUsed + len);
    this.recAt[s] = this.recUsed;
    this.recLen[s] = len;
    writeRecord(this.rec, this.recUsed, cfg);
    this.recUsed += len;
  }

  /** Grows the slot arenas to hold `n` slots. */
  private ensureSlots(n: number): void {
    if (n <= this.recAt.length) return;
    const cap = Math.max(1024, n * 2);
    const lay = new Float64Array(cap * LAY);
    lay.set(this.lay);
    this.lay = lay;
    const at = new Uint32Array(cap);
    at.set(this.recAt);
    this.recAt = at;
    const len = new Uint32Array(cap);
    len.set(this.recLen);
    this.recLen = len;
  }

  /** Use count of DMX slot `d`. */
  private countOf(d: number): number {
    return d >= 0 && d < this.counts.length && Number.isInteger(d) ? this.counts[d]! : (this.bigCounts.get(d) ?? 0);
  }

  /** Adds `delta` to the use count of `d`; returns the new count. */
  private add(d: number, delta: number): number {
    if (Number.isInteger(d) && d >= 0 && d < (1 << 24)) {
      if (d >= this.counts.length) {
        const next = new Uint16Array(Math.max(4096, (d + 1) * 2));
        next.set(this.counts);
        this.counts = next;
      }
      const prev = this.counts[d]!;
      const v = Math.max(0, prev + delta);
      this.counts[d] = Math.min(0xffff, v);
      this.overlapSlots += (v > 1 ? 1 : 0) - (prev > 1 ? 1 : 0);
      return v;
    }
    const prev = this.bigCounts.get(d) ?? 0;
    const v = Math.max(0, prev + delta);
    this.overlapSlots += (v > 1 ? 1 : 0) - (prev > 1 ? 1 : 0);
    if (v === 0) this.bigCounts.delete(d);
    else this.bigCounts.set(d, v);
    return v;
  }

  /** Rebuilds the arenas when more than half of them is garbage (call after a sync). */
  maintain(): void {
    const live = this.slots - this.garbageSlots;
    if (this.garbageSlots < COMPACT_MIN || this.garbageSlots < live) {
      if (this.garbageRec < COMPACT_MIN || this.garbageRec < this.recUsed - this.garbageRec) return;
    }
    const oldLay = this.lay, oldTypes = this.types, oldBeams = this.beamIds;
    const oldAt = this.recAt, oldLen = this.recLen, oldRec = this.rec;
    const cap = Math.max(1024, live * 2);
    this.lay = new Float64Array(cap * LAY);
    this.types = [];
    this.beamIds = [];
    this.recAt = new Uint32Array(cap);
    this.recLen = new Uint32Array(cap);
    this.rec = new Float32Array(Math.max(1024, (this.recUsed - this.garbageRec) * 2));
    let slot = 0, used = 0;
    for (const f of this.list) {
      const rec = this.recs.get(f);
      if (!rec || rec.seen === -1) continue;
      rec.seen = -1;
      for (let c = 0; c < rec.count; c++) {
        const from = rec.slot + c, to = slot + c;
        this.lay.set(oldLay.subarray(from * LAY, from * LAY + LAY), to * LAY);
        this.types[to] = oldTypes[from];
        this.beamIds[to] = oldBeams[from];
        const len = oldLen[from]!;
        this.rec.set(oldRec.subarray(oldAt[from]!, oldAt[from]! + len), used);
        this.recAt[to] = used;
        this.recLen[to] = len;
        used += len;
      }
      rec.slot = slot;
      slot += rec.count;
    }
    for (const rec of this.recs.values()) rec.seen = this.generation;
    this.slots = slot;
    this.recUsed = used;
    this.garbageSlots = 0;
    this.garbageRec = 0;
  }
}

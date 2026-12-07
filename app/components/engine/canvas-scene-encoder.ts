/**
 * Compact scene payload of the editor canvas (`WasmCanvas.sync_scene`).
 *
 * Replaces the JSON of the whole fixture list. Every fixture becomes one
 * binary record — small fixture-level fields as JSON, the photometry and
 * all beams (positions, channels, LUTs, emitters) as packed binary — and
 * each record is cached per fixture until one of its inputs changes, so a
 * drag re-encodes only the dragged fixtures. A complete payload (all
 * records, in payload order) is sent whenever the record layout changed
 * (fixtures added, removed or reordered) or a new consumer needs it: each
 * record carries a version that is unique in the page session, the canvas
 * decodes only records whose (key, version) it has not applied yet. While
 * the layout stays (a drag, a selection change) `update` returns only the
 * changed records in the same format, for `WasmCanvas.patch_scene`: the
 * canvases then neither copy nor walk the whole scene per sync, and the
 * complete payload is not even built.
 *
 * Selection is not part of the records: the canvas keeps it by record key
 * (`selectionDelta` → `WasmCanvas.set_selected_keys`), so selecting costs
 * the selection change, not a re-encode of every covered record. A
 * position-only change of a non-kind fixture (a drag) is sent as a move
 * (`takeMoves` → `WasmCanvas.move_scene`: key, version, worldX, worldY)
 * instead of a re-encoded record. Record bytes are not kept per fixture
 * (at 333k fixtures they were ~160 MB of heap): a record is encoded for the
 * payload that sends it and dropped; a complete payload for a new consumer
 * re-encodes every record under its version (the version names the inputs
 * the deps hold, so the bytes are the same). After a layout
 * change a consumer that holds the previous layout gets a payload whose
 * unchanged records are references (length 0xFFFFFFFF, no bytes).
 *
 * Layout (little endian):
 *   payload := 'PMC1' (u32), count (u32), { key (u32), version (u32), length (u32), record }*
 *              (length 0xFFFFFFFF: reference to the record the consumer holds for (key, version))
 *   moves   := 'PMM1' (u32), count (u32), { key (u32), version (u32), worldX (f32), worldY (f32) }*
 *   record  := jsonLength (u32), json (utf-8), photometry, beamCount (u32), beam*
 *   beam    := localX, localY (f32), photometry, emitterCount (u32),
 *              { x, y (f32) }*, emitterRadius (f32), svgElementId (u16 length, 0xFFFF = none, utf-8)
 *   photometry := colorCount (u16) { index (u32), r, g, b, 0 (u8) }*,
 *                 lutCount (u16) { index (u32), length (u16), bytes }*,
 *                 shutterCount (u16) { index (u32), length (u16), f32* }*,
 *                 dimmerCount (u16) { index (u32) }*
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { BeamPhotometry } from '~/utils/engine/core/photometry';
import { kindCanvasFields } from '~/utils/kinds/kind-canvas';
import { canvasOrigin, canvasTransform } from '~/utils/views/canvas-projection';
import type { ViewFace } from '~/utils/views/view-faces';

/** Payload magic ('PMC1', little endian). */
export const CANVAS_SCENE_MAGIC = 0x31434d50;

/** Move payload magic ('PMM1', little endian). */
export const CANVAS_MOVE_MAGIC = 0x314d4d50;

/** Record length of a reference part (the consumer holds the record already). */
export const CANVAS_REFERENCE_LEN = 0xffffffff;

/** View state that shapes the records (besides the fixtures themselves). */
export interface CanvasSceneState {
  editingId: string | number | null;
  focusedHandle: { fixtureId: string | number; handleId: string } | null;
  mutedIds?: ReadonlySet<string | number>;
  highlightIds?: ReadonlySet<string | number>;
  marks?: ReadonlyMap<string | number, 'available' | 'taken' | 'current'>;
  face: ViewFace;
}

/**
 * Next record version, shared by all encoders of the page (a remounted
 * canvas never reuses a version another encoder sent for the same key).
 */
let nextVersion = 1;

/** Cached record of one fixture. */
interface Entry {
  /** The fixture the record was built from (fast path: same fixture at the same payload index). */
  fixture: Fixture;
  /** Stable record key of the fixture object. */
  key: number;
  /** Version of the record (new whenever its inputs changed). */
  version: number;
  /** Inputs the record was built from (compared with `Object.is`). */
  deps: unknown[];
  /** Record bytes until a payload sent them (then null: rebuilt from the fixture when needed again). */
  record: Uint8Array | null;
  /** Encoded depth (a move must keep it: draw order). */
  depth: number;
  /** Layout mark (reference payloads: was in the layout the consumer holds). */
  mark: number;
}

const textEncoder = new TextEncoder();

/** Growable little-endian byte writer (one shared instance: `reset` per record). */
class Writer {
  private buf = new Uint8Array(1024);
  private view = new DataView(this.buf.buffer);
  length = 0;

  /** Makes room for `n` more bytes. */
  private ensure(n: number): void {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  u8(v: number): void { this.ensure(1); this.view.setUint8(this.length, v); this.length += 1; }
  u16(v: number): void { this.ensure(2); this.view.setUint16(this.length, v, true); this.length += 2; }
  u32(v: number): void { this.ensure(4); this.view.setUint32(this.length, v >>> 0, true); this.length += 4; }
  f32(v: number): void { this.ensure(4); this.view.setFloat32(this.length, v, true); this.length += 4; }
  bytes(b: Uint8Array): void { this.ensure(b.length); this.buf.set(b, this.length); this.length += b.length; }

  /** Copy of the written bytes. */
  result(): Uint8Array {
    return this.buf.slice(0, this.length);
  }

  /** Starts a new record (the buffer is kept). */
  reset(): void {
    this.length = 0;
  }
}

/** The writer of `encodeRecord` (records are copied out, the buffer is reused). */
const sharedWriter = new Writer();

/** Writes a photometry block (counts are capped at 65535 per kind). */
function writePhotometry(w: Writer, p: BeamPhotometry): void {
  const colors = p.colorAdd.slice(0, 0xffff);
  w.u16(colors.length);
  for (const c of colors) { w.u32(c.idx); w.u8(c.r); w.u8(c.g); w.u8(c.b); w.u8(0); }
  const luts = p.colorLuts.slice(0, 0xffff);
  w.u16(luts.length);
  for (const c of luts) { w.u32(c.idx); w.u16(c.lut.length); w.bytes(c.lut); }
  const shutters = p.shutters.slice(0, 0xffff);
  w.u16(shutters.length);
  for (const c of shutters) {
    w.u32(c.idx);
    w.u16(c.lut.length);
    for (const v of c.lut) w.f32(v);
  }
  const dimmers = p.dimmers.slice(0, 0xffff);
  w.u16(dimmers.length);
  for (const d of dimmers) w.u32(d);
}

/** Writes a UTF-8 string with a u16 length (0xFFFF = none). */
function writeOptString(w: Writer, s: string | null | undefined): void {
  if (s == null) { w.u16(0xffff); return; }
  const b = textEncoder.encode(s);
  w.u16(Math.min(b.length, 0xfffe));
  w.bytes(b.subarray(0, 0xfffe));
}

/**
 * Writes `entries` as a payload (header + records in the given order);
 * entries for which `isReference` holds are written as references. Records
 * without bytes are encoded from their fixture (`state`); every entry's
 * bytes are dropped afterwards.
 */
function writePayload(entries: readonly Entry[], state: CanvasSceneState | null, isReference?: (e: Entry) => boolean): Uint8Array {
  let size = 8;
  for (const e of entries) {
    if (isReference?.(e)) { size += 12; continue; }
    // Same inputs as at `version` (deps current): the same bytes.
    if (!e.record) e.record = encodeRecord(e.fixture, state!);
    size += 12 + e.record.length;
  }
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, CANVAS_SCENE_MAGIC, true);
  view.setUint32(4, entries.length, true);
  let at = 8;
  for (const e of entries) {
    view.setUint32(at, e.key, true);
    view.setUint32(at + 4, e.version, true);
    if (isReference?.(e)) {
      view.setUint32(at + 8, CANVAS_REFERENCE_LEN, true);
      at += 12;
      continue;
    }
    const record = e.record!;
    view.setUint32(at + 8, record.length, true);
    out.set(record, at + 12);
    at += 12 + record.length;
    e.record = null;
  }
  return out;
}

/** Writes a move payload of `entries` (key, version, worldX, worldY from `xy`). */
function writeMoves(entries: readonly Entry[], xy: Float64Array): Uint8Array {
  const out = new Uint8Array(8 + entries.length * 16);
  const view = new DataView(out.buffer);
  view.setUint32(0, CANVAS_MOVE_MAGIC, true);
  view.setUint32(4, entries.length, true);
  for (let i = 0, at = 8; i < entries.length; i++, at += 16) {
    view.setUint32(at, entries[i]!.key, true);
    view.setUint32(at + 4, entries[i]!.version, true);
    view.setFloat32(at + 8, xy[i * 2]!, true);
    view.setFloat32(at + 12, xy[i * 2 + 1]!, true);
  }
  return out;
}

/**
 * Builds and caches the payload of the editor canvas. One encoder per
 * canvas component; records survive between syncs.
 */
export class CanvasSceneEncoder {
  private entries = new WeakMap<Fixture, Entry>();
  /** Record key per fixture object (assigned before its first record when selected first). */
  private keys = new WeakMap<Fixture, number>();
  /** Keys are only unique per encoder; versions make (key, version) unique per page. */
  private nextKey = 1;
  /** Selection the consumers hold (by key), see `selectionDelta`. */
  private selection = new KeySelection();
  /** Entries moved since the last `takeMoves` and their new canvas positions. */
  private moved: Entry[] = [];
  private movedXy = new Float64Array(256);
  /** The next complete payload may reference the records of the layout the consumer holds. */
  private referable = false;
  /** Mark of the layout the consumer holds (reference payloads). */
  private heldMark = 0;

  /** Entries of the current scene in payload order. */
  private layout: Entry[] = [];
  /** True once a complete payload of the current layout was handed out. */
  private sent = false;
  /** Payload index of each fixture of `layout`. */
  private indexOf = new Map<Fixture, number>();
  /** Inputs of the last `update` (a hinted update needs them unchanged). */
  private lastFixtures: readonly Fixture[] | null = null;
  private lastState: CanvasSceneState | null = null;
  /** Position of the rotating safety-net window of `updateChanged`. */
  private scrubAt = 0;

  /**
   * Forgets what was handed out: the next `update` returns null, so the
   * complete payload is sent (a new consumer, e.g. a fresh canvas, needs it).
   */
  invalidate(): void {
    this.sent = false;
    this.referable = false;
    this.moved = [];
    this.selection.reset();
  }

  /** Record key of `f` (a new one on first use; kept for the fixture object). */
  keyOf(f: Fixture): number {
    let key = this.keys.get(f);
    if (key === undefined) {
      key = this.nextKey++;
      this.keys.set(f, key);
    }
    return key;
  }

  /**
   * Selection change for the consumers: the record keys of `covered` (the
   * fixtures drawn selected) against what they hold. Null when nothing
   * changed; `reset` after `invalidate` (a new consumer: all keys added).
   * Costs O(previous + current selection).
   */
  selectionDelta(covered: readonly Fixture[]): SelectionDelta | null {
    return this.selection.update(covered, f => this.keyOf(f));
  }

  /**
   * Move payload (`WasmCanvas.move_scene`) of the position-only changes the
   * last `update` / `updateChanged` calls found, or null when there were
   * none. Send it after the patch those calls returned.
   */
  takeMoves(): Uint8Array | null {
    if (this.moved.length === 0) return null;
    const out = writeMoves(this.moved, this.movedXy);
    this.moved = [];
    return out;
  }

  /**
   * Brings the scene up to date (re-encoding only fixtures whose inputs
   * changed). Returns the changed records as a payload of the same format
   * for `WasmCanvas.patch_scene` while the record layout (same fixtures in
   * the same order) is the one of the last complete payload handed out —
   * an empty patch (count 0) when nothing changed — or null when the
   * complete payload (`payload()`) must be sent instead. `hint`: the only
   * fixtures that changed since the last update (a drag frame); used while
   * the list and view state are the same objects as last time.
   */
  update(fixtures: readonly Fixture[], state: CanvasSceneState, hint?: Iterable<Fixture>): Uint8Array | null {
    const prev = this.layout;
    const sameInputs = fixtures === this.lastFixtures && sameState(state, this.lastState);
    this.lastFixtures = fixtures;
    this.lastState = state;
    if (hint && this.sent && sameInputs) {
      // Drag frames: the caller knows which fixtures it changed and nothing
      // else did (same list, same view state), so only those are compared.
      const changed: Entry[] = [];
      let known = true;
      for (const f of hint) {
        const i = this.indexOf.get(f);
        if (i === undefined) { known = false; break; }
        const e = this.refresh(prev[i]!, f, state, true);
        if (e !== prev[i]) { prev[i] = e; changed.push(e); }
      }
      if (known) {
        return writePayload(changed, state);
      }
      // Unknown fixture: the full compare below handles the rest (moves found so far stay pending).
    }
    if (this.sent && fixtures.length === prev.length) {
      // Same layout so far: compare in place (no per-sync array of all records).
      const changed: Entry[] = [];
      const changedAt: number[] = [];
      let same = true;
      for (let i = 0; i < fixtures.length; i++) {
        const old = prev[i]!;
        const f = fixtures[i]!;
        const e = old.fixture === f ? this.refresh(old, f, state, true) : this.entry(f, state);
        if (e.key !== old.key) { same = false; break; }
        if (e !== old) { changed.push(e); changedAt.push(i); }
      }
      if (same) {
        for (let k = 0; k < changed.length; k++) prev[changedAt[k]!] = changed[k]!;
        return writePayload(changed, state);
      }
    }
    // The consumer holds `prev` (all of it was handed out): its records can be referenced.
    this.referable = this.sent;
    const mark = ++markSeq;
    if (this.referable) for (const e of prev) e.mark = mark;
    this.heldMark = mark;
    // Moves found above were never sent: the complete payload carries those
    // records as bytes (their versions are new to the consumer).
    this.dropMoves();
    this.layout = fixtures.map(f => this.entry(f, state));
    this.indexOf = new Map(this.layout.map((e, i) => [e.fixture, i]));
    this.sent = false;
    return null;
  }

  /** Forgets unsent moves: their records go out as bytes (rebuilt from the fixture). */
  private dropMoves(): void {
    for (const e of this.moved) e.mark = 0;
    this.moved = [];
  }

  /**
   * `update` for a caller that knows every fixture whose record may have
   * changed since the last update (`changed`: model changes and fixtures
   * whose view state changed). While the record layout and face stay and a
   * complete payload was handed out, only `changed` (plus a small rotating
   * window, a safety net for a missed change) is compared — not every
   * fixture. Otherwise the same as `update(fixtures, state)`.
   */
  updateChanged(fixtures: readonly Fixture[], state: CanvasSceneState, changed: Iterable<Fixture>): Uint8Array | null {
    const prev = this.layout;
    if (!this.sent || !this.lastState || state.face !== this.lastState.face || fixtures.length !== prev.length) {
      return this.update(fixtures, state);
    }
    if (fixtures !== this.lastFixtures) {
      // A new array of the same list (the store's list is new per tree trigger).
      for (let i = 0; i < fixtures.length; i++) if (prev[i]!.fixture !== fixtures[i]) return this.update(fixtures, state);
    }
    this.lastFixtures = fixtures;
    this.lastState = state;
    const changedAt: number[] = [];
    const visit = (i: number) => {
      const e = this.refresh(prev[i]!, prev[i]!.fixture, state, true);
      if (e !== prev[i]) {
        prev[i] = e;
        changedAt.push(i);
      }
    };
    for (const f of changed) {
      const i = this.indexOf.get(f);
      if (i !== undefined) visit(i);
    }
    const n = prev.length;
    for (let k = 0; k < Math.min(SCRUB_RECORDS, n); k++) {
      if (this.scrubAt >= n) this.scrubAt = 0;
      visit(this.scrubAt++);
    }
    if (changedAt.length === 0) return writePayload([], state);
    changedAt.sort((a, b) => a - b);
    return writePayload(changedAt.map(i => prev[i]!), state);
  }

  /** Complete payload of the current scene (all records, in payload order). */
  payload(): Uint8Array {
    // Built per call, not kept: at 333k fixtures it is a second copy of
    // every record (~100 MB), and it is only needed again for a new consumer.
    // A consumer that holds the previous layout gets references for the
    // records it has (a reorder sends keys, not every record again).
    // Pending moves are carried by this payload (their records as bytes).
    this.dropMoves();
    const mark = this.heldMark;
    const isReference = this.referable ? (e: Entry) => e.mark === mark : undefined;
    const out = writePayload(this.layout, this.lastState, isReference);
    this.sent = true;
    this.referable = false;
    return out;
  }

  /** True when the next `payload()` references records the consumer holds (send it unkept). */
  get referencing(): boolean {
    return this.referable;
  }

  /** `update` + `payload`: the complete payload of the scene. */
  encode(fixtures: readonly Fixture[], state: CanvasSceneState): Uint8Array {
    this.update(fixtures, state);
    return this.payload();
  }

  /** Cached entry of a fixture, rebuilt when an input changed. */
  private entry(f: Fixture, state: CanvasSceneState): Entry {
    const cached = this.entries.get(f);
    return cached ? this.refresh(cached, f, state) : this.build(f, state, undefined);
  }

  /**
   * `cached` while its inputs are unchanged, else a rebuilt entry (same
   * key). With `allowMove`, a position-only change of a non-kind fixture
   * at the same depth updates `cached` in place as a move (new version,
   * record bytes rebuilt later) instead.
   */
  private refresh(cached: Entry, f: Fixture, state: CanvasSceneState, allowMove = false): Entry {
    if (sameDeps(cached.deps, f, state)) return cached;
    if (allowMove && !f.kind && this.sent && onlyMoved(cached.deps, f, state)) {
      const origin = canvasOrigin(f, state.face);
      if (origin.depth === cached.depth) {
        const d = cached.deps;
        d[10] = f.fixturePosition.x;
        d[11] = f.fixturePosition.y;
        d[12] = f.positionZ;
        cached.version = nextVersion++;
        cached.record = null;
        const at = this.moved.length;
        if (this.movedXy.length < (at + 1) * 2) {
          const grown = new Float64Array(this.movedXy.length * 2);
          grown.set(this.movedXy);
          this.movedXy = grown;
        }
        this.movedXy[at * 2] = origin.worldX;
        this.movedXy[at * 2 + 1] = origin.worldY;
        this.moved.push(cached);
        return cached;
      }
    }
    return this.build(f, state, cached);
  }

  /** Encodes a fixture's record into a new entry (keeping the key of `cached`). */
  private build(f: Fixture, state: CanvasSceneState, cached: Entry | undefined): Entry {
    const deps = recordDeps(f, state);
    const record = encodeRecord(f, state);
    // The photometry cache is created lazily while encoding: depend on the one used.
    deps[PHOTOMETRY_DEP] = f.photometryCache;
    const entry: Entry = {
      fixture: f, key: cached?.key ?? this.keyOf(f), version: nextVersion++, deps, record,
      depth: f.kind ? NaN : canvasOrigin(f, state.face).depth, mark: 0,
    };
    this.entries.set(f, entry);
    return entry;
  }
}

/** Layout marks of reference payloads (unique per page). */
let markSeq = 0;

/** A selection change for the canvases (`WasmCanvas.set_selected_keys`). */
export interface SelectionDelta {
  added: Uint32Array;
  removed: Uint32Array;
  /** Clear the whole selection first (a new consumer). */
  reset: boolean;
}

/**
 * The selection the consumers hold, by record key: a flag per key plus the
 * list of selected keys, so a change costs the old and new selection.
 */
class KeySelection {
  private flags = new Uint8Array(1024);
  private keys = new Uint32Array(0);
  private lastCovered: readonly Fixture[] | null = null;
  private resetNext = true;

  /** A new consumer: the next update sends the whole selection. */
  reset(): void {
    this.flags.fill(0);
    this.keys = new Uint32Array(0);
    this.lastCovered = null;
    this.resetNext = true;
  }

  /** Delta from the held selection to `covered` (see `CanvasSceneEncoder.selectionDelta`). */
  update(covered: readonly Fixture[], keyOf: (f: Fixture) => number): SelectionDelta | null {
    if (covered === this.lastCovered && !this.resetNext) return null;
    this.lastCovered = covered;
    const next = new Uint32Array(covered.length);
    const added: number[] = [];
    let n = 0;
    for (const f of covered) {
      const k = keyOf(f);
      if (k >= this.flags.length) {
        let size = this.flags.length * 2;
        while (size <= k) size *= 2;
        const grown = new Uint8Array(size);
        grown.set(this.flags);
        this.flags = grown;
      }
      // 1 = held, 2 = held and still selected, 3 = newly selected.
      const flag = this.flags[k]!;
      if (flag === 2 || flag === 3) continue; // listed twice
      if (flag === 1) this.flags[k] = 2;
      else { this.flags[k] = 3; added.push(k); }
      next[n++] = k;
    }
    const removed: number[] = [];
    for (const k of this.keys) {
      if (this.flags[k] === 1) { removed.push(k); this.flags[k] = 0; }
    }
    for (let i = 0; i < n; i++) this.flags[next[i]!] = 1;
    this.keys = next.subarray(0, n);
    const reset = this.resetNext;
    this.resetNext = false;
    if (!reset && added.length === 0 && removed.length === 0) return null;
    return { added: Uint32Array.from(added), removed: Uint32Array.from(removed), reset };
  }
}

/** True when both view states hold the same values / objects. */
function sameState(a: CanvasSceneState, b: CanvasSceneState | null): boolean {
  return !!b && a.editingId === b.editingId && a.focusedHandle === b.focusedHandle
    && a.mutedIds === b.mutedIds && a.highlightIds === b.highlightIds && a.marks === b.marks && a.face === b.face;
}

/** Records `updateChanged` re-checks per call besides the changed ones (missed-change safety net). */
const SCRUB_RECORDS = 512;

/** Index of the photometry cache in `recordDeps` (set after encoding). */
const PHOTOMETRY_DEP = 4;

/**
 * Everything a fixture's record is built from. Fixtures replace their
 * `channels` / `beams` arrays and `kind.compiled` on edits, and the
 * photometry cache object is replaced when it is invalidated, so reference
 * equality catches every content change; placement and view state are
 * compared by value.
 */
function recordDeps(f: Fixture, s: CanvasSceneState): unknown[] {
  const svg = f.definition?.pixelmapper?.customSvg;
  const editing = s.editingId != null && f.id === s.editingId;
  const focused = s.focusedHandle?.fixtureId === f.id ? s.focusedHandle.handleId : null;
  return [
    f.name, f.startAddress, f.channels, f.beams, f.photometryCache, f.definition,
    svg?.enabled, svg?.data, svg?.headToElement, f.kind?.compiled,
    f.fixturePosition.x, f.fixturePosition.y, f.positionZ, f.rotation, f.tiltX, f.rollZ,
    f.fixtureSize?.x, f.fixtureSize?.y,
    !!s.mutedIds?.has(f.id), !!s.highlightIds?.has(f.id),
    s.marks?.get(f.id) ?? 'none', editing, focused, s.face,
  ];
}

/**
 * `recordDeps(f, s)` element-wise `Object.is`-equal to `deps`, without
 * building the array (runs for every fixture on every sync).
 */
function sameDeps(d: unknown[], f: Fixture, s: CanvasSceneState): boolean {
  return Object.is(d[10], f.fixturePosition.x) && Object.is(d[11], f.fixturePosition.y) && Object.is(d[12], f.positionZ)
    && sameExceptPosition(d, f, s);
}

/** `recordDeps(f, s)` equal to `deps` except the position (x, y, z) — which differs. */
function onlyMoved(d: unknown[], f: Fixture, s: CanvasSceneState): boolean {
  return !(Object.is(d[10], f.fixturePosition.x) && Object.is(d[11], f.fixturePosition.y) && Object.is(d[12], f.positionZ))
    && sameExceptPosition(d, f, s);
}

/** Every record input but the position (x, y, z) unchanged. */
function sameExceptPosition(d: unknown[], f: Fixture, s: CanvasSceneState): boolean {
  if (!Object.is(d[0], f.name) || !Object.is(d[1], f.startAddress) || d[2] !== f.channels || d[3] !== f.beams
    || d[4] !== f.photometryCache || d[5] !== f.definition) return false;
  const svg = f.definition?.pixelmapper?.customSvg;
  if (!Object.is(d[6], svg?.enabled) || !Object.is(d[7], svg?.data) || d[8] !== svg?.headToElement || d[9] !== f.kind?.compiled) return false;
  if (!Object.is(d[13], f.rotation) || !Object.is(d[14], f.tiltX) || !Object.is(d[15], f.rollZ)
    || !Object.is(d[16], f.fixtureSize?.x) || !Object.is(d[17], f.fixtureSize?.y)) return false;
  if (d[18] !== !!s.mutedIds?.has(f.id) || d[19] !== !!s.highlightIds?.has(f.id)) return false;
  const editing = s.editingId != null && f.id === s.editingId;
  const focused = s.focusedHandle?.fixtureId === f.id ? s.focusedHandle.handleId : null;
  return Object.is(d[20], s.marks?.get(f.id) ?? 'none') && d[21] === editing && Object.is(d[22], focused) && d[23] === s.face;
}

/** Encodes one fixture record (same fields as the former JSON payload). */
function encodeRecord(f: Fixture, s: CanvasSceneState): Uint8Array {
  const face = s.face;
  const kind = f.kind
    ? kindCanvasFields(f, {
        editMode: s.editingId != null && f.id === s.editingId,
        focusedHandle: s.focusedHandle?.fixtureId === f.id ? s.focusedHandle.handleId : null,
        face,
      })
    : null;
  // Projected origin + depth; the matrix maps the local footprint (incl.
  // beam localX/localY) onto the face. Beam `localZ` is not representable
  // in the 2×2 matrix and is ignored here.
  const origin = canvasOrigin(f, face);
  const svg = f.definition?.pixelmapper?.customSvg;
  const head = {
    id: String(f.id),
    name: String(f.name),
    worldX: origin.worldX,
    worldY: origin.worldY,
    width: f.fixtureSize?.x ?? 1,
    height: f.fixtureSize?.y ?? 1,
    transform: canvasTransform(f, face),
    depth: origin.depth,
    muted: !!s.mutedIds?.has(f.id),
    highlighted: !!s.highlightIds?.has(f.id),
    mark: s.marks?.get(f.id) ?? 'none',
    svg: svg?.enabled ? (svg.data ?? null) : null,
    channelStart: f.startAddress,
    // Kind fixtures: AABB placement, body primitives, handles, edit mode.
    ...(kind
      ? { worldX: kind.worldX, worldY: kind.worldY, width: kind.width, height: kind.height,
          transform: kind.transform, depth: kind.depth,
          body: kind.body, handles: kind.handles, editMode: kind.editMode, focusedHandle: kind.focusedHandle }
      : {}),
  };
  const w = sharedWriter;
  w.reset();
  const json = textEncoder.encode(JSON.stringify(head));
  w.u32(json.length);
  w.bytes(json);
  // Photometry payload for the Rust renderer — mirrors the canonical formula
  // in photometry.ts (additive colors, wheel LUTs, shutter gates, dimmers).
  writePhotometry(w, f.getPhotometry());
  w.u32(f.beams.length);
  for (const b of f.beams) {
    w.f32(b.localX);
    w.f32(b.localY);
    writePhotometry(w, f.getPhotometry(String(b.id)));
    // Kind beams: emitters in world pixels.
    const em = kind?.emittersByBeam.get(b.id);
    const pts = em?.emitters ?? [];
    w.u32(pts.length);
    for (const pt of pts) { w.f32(pt[0] ?? 0); w.f32(pt[1] ?? 0); }
    w.f32(em?.emitterRadius ?? 0);
    writeOptString(w, svg?.headToElement?.[b.id] ?? null);
  }
  return w.result();
}

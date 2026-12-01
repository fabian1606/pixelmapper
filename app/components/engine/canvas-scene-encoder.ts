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
 * Layout (little endian):
 *   payload := 'PMC1' (u32), count (u32), { key (u32), version (u32), length (u32), record }*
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
import { isCoveredBySelection } from '~/utils/engine/scene-tree';
import { kindCanvasFields } from '~/utils/kinds/kind-canvas';
import { canvasOrigin, canvasTransform } from '~/utils/views/canvas-projection';
import type { ViewFace } from '~/utils/views/view-faces';

/** Payload magic ('PMC1', little endian). */
export const CANVAS_SCENE_MAGIC = 0x31434d50;

/** View state that shapes the records (besides the fixtures themselves). */
export interface CanvasSceneState {
  selectedIds: Set<string | number>;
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
  /** Version of `record` (new on every re-encode). */
  version: number;
  /** Inputs the record was built from (compared with `Object.is`). */
  deps: unknown[];
  record: Uint8Array;
}

const textEncoder = new TextEncoder();

/** Growable little-endian byte writer. */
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
}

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

/** Writes `entries` as a payload (header + records in the given order). */
function writePayload(entries: readonly Entry[]): Uint8Array {
  let size = 8;
  for (const e of entries) size += 12 + e.record.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, CANVAS_SCENE_MAGIC, true);
  view.setUint32(4, entries.length, true);
  let at = 8;
  for (const e of entries) {
    view.setUint32(at, e.key, true);
    view.setUint32(at + 4, e.version, true);
    view.setUint32(at + 8, e.record.length, true);
    out.set(e.record, at + 12);
    at += 12 + e.record.length;
  }
  return out;
}

/**
 * Builds and caches the payload of the editor canvas. One encoder per
 * canvas component; records survive between syncs.
 */
export class CanvasSceneEncoder {
  private entries = new WeakMap<Fixture, Entry>();
  /** Keys are only unique per encoder; versions make (key, version) unique per page. */
  private nextKey = 1;

  /** Entries of the current scene in payload order. */
  private layout: Entry[] = [];
  /** Complete payload of `layout` (built lazily, null = stale). */
  private out: Uint8Array | null = null;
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
        const e = this.refresh(prev[i]!, f, state);
        if (e !== prev[i]) { prev[i] = e; changed.push(e); }
      }
      if (known) {
        if (changed.length > 0) this.out = null;
        return writePayload(changed);
      }
    }
    if (this.sent && fixtures.length === prev.length) {
      // Same layout so far: compare in place (no per-sync array of all records).
      const changed: Entry[] = [];
      const changedAt: number[] = [];
      let same = true;
      for (let i = 0; i < fixtures.length; i++) {
        const old = prev[i]!;
        const f = fixtures[i]!;
        const e = old.fixture === f ? this.refresh(old, f, state) : this.entry(f, state);
        if (e.key !== old.key) { same = false; break; }
        if (e !== old) { changed.push(e); changedAt.push(i); }
      }
      if (same) {
        for (let k = 0; k < changed.length; k++) prev[changedAt[k]!] = changed[k]!;
        if (changed.length > 0) this.out = null;
        return writePayload(changed);
      }
    }
    this.layout = fixtures.map(f => this.entry(f, state));
    this.indexOf = new Map(this.layout.map((e, i) => [e.fixture, i]));
    this.out = null;
    this.sent = false;
    return null;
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
      const e = this.refresh(prev[i]!, prev[i]!.fixture, state);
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
    if (changedAt.length === 0) return writePayload([]);
    this.out = null;
    changedAt.sort((a, b) => a - b);
    return writePayload(changedAt.map(i => prev[i]!));
  }

  /** Complete payload of the current scene (all records, in payload order). */
  payload(): Uint8Array {
    this.out ??= writePayload(this.layout);
    this.sent = true;
    return this.out;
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

  /** `cached` while its inputs are unchanged, else a rebuilt entry (same key). */
  private refresh(cached: Entry, f: Fixture, state: CanvasSceneState): Entry {
    return sameDeps(cached.deps, f, state) ? cached : this.build(f, state, cached);
  }

  /** Encodes a fixture's record into a new entry (keeping the key of `cached`). */
  private build(f: Fixture, state: CanvasSceneState, cached: Entry | undefined): Entry {
    const deps = recordDeps(f, state);
    const record = encodeRecord(f, state);
    // The photometry cache is created lazily while encoding: depend on the one used.
    deps[PHOTOMETRY_DEP] = f.photometryCache;
    const entry: Entry = { fixture: f, key: cached?.key ?? this.nextKey++, version: nextVersion++, deps, record };
    this.entries.set(f, entry);
    return entry;
  }
}

/** True when both view states hold the same values / objects. */
function sameState(a: CanvasSceneState, b: CanvasSceneState | null): boolean {
  return !!b && a.selectedIds === b.selectedIds && a.editingId === b.editingId && a.focusedHandle === b.focusedHandle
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
    isCoveredBySelection(f, s.selectedIds), !!s.mutedIds?.has(f.id), !!s.highlightIds?.has(f.id),
    s.marks?.get(f.id) ?? 'none', editing, focused, s.face,
  ];
}

/**
 * `recordDeps(f, s)` element-wise `Object.is`-equal to `deps`, without
 * building the array (runs for every fixture on every sync).
 */
function sameDeps(d: unknown[], f: Fixture, s: CanvasSceneState): boolean {
  if (!Object.is(d[0], f.name) || !Object.is(d[1], f.startAddress) || d[2] !== f.channels || d[3] !== f.beams
    || d[4] !== f.photometryCache || d[5] !== f.definition) return false;
  const svg = f.definition?.pixelmapper?.customSvg;
  if (!Object.is(d[6], svg?.enabled) || !Object.is(d[7], svg?.data) || d[8] !== svg?.headToElement || d[9] !== f.kind?.compiled) return false;
  if (!Object.is(d[10], f.fixturePosition.x) || !Object.is(d[11], f.fixturePosition.y) || !Object.is(d[12], f.positionZ)
    || !Object.is(d[13], f.rotation) || !Object.is(d[14], f.tiltX) || !Object.is(d[15], f.rollZ)
    || !Object.is(d[16], f.fixtureSize?.x) || !Object.is(d[17], f.fixtureSize?.y)) return false;
  if (d[18] !== isCoveredBySelection(f, s.selectedIds) || d[19] !== !!s.mutedIds?.has(f.id) || d[20] !== !!s.highlightIds?.has(f.id)) return false;
  const editing = s.editingId != null && f.id === s.editingId;
  const focused = s.focusedHandle?.fixtureId === f.id ? s.focusedHandle.handleId : null;
  return Object.is(d[21], s.marks?.get(f.id) ?? 'none') && d[22] === editing && Object.is(d[23], focused) && d[24] === s.face;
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
    selected: isCoveredBySelection(f, s.selectedIds),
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
  const w = new Writer();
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

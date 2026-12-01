/**
 * Compact scene payload of the editor canvas (`WasmCanvas.sync_scene`).
 *
 * Replaces the JSON of the whole fixture list. Every fixture becomes one
 * binary record — small fixture-level fields as JSON, the photometry and
 * all beams (positions, channels, LUTs, emitters) as packed binary — and
 * each record is cached per fixture until one of its inputs changes, so a
 * drag re-encodes only the dragged fixtures. Every payload is complete
 * (all records, in payload order): each record carries a version that is
 * unique in the page session, the canvas decodes only records whose
 * (key, version) it has not applied yet, so a replayed or missed message
 * can never leave it with a stale fixture.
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

/**
 * Builds and caches the payload of the editor canvas. One encoder per
 * canvas component; records survive between syncs.
 */
export class CanvasSceneEncoder {
  private entries = new WeakMap<Fixture, Entry>();
  /** Keys are only unique per encoder; versions make (key, version) unique per page. */
  private nextKey = 1;

  /** Last payload and the entries it holds (patched in place while the layout stays). */
  private out: Uint8Array | null = null;
  private layout: Entry[] = [];

  /**
   * Encodes the full scene (re-encoding only fixtures whose inputs changed).
   * While no record changes its size (e.g. during a drag) the previous
   * payload buffer is patched in place and returned again, so no new
   * megabytes are allocated per sync; it is always complete and consistent.
   * Callers must use (copy or post) it before the next `encode`.
   */
  encode(fixtures: readonly Fixture[], state: CanvasSceneState): Uint8Array {
    const records: Entry[] = fixtures.map(f => this.entry(f, state));
    const prev = this.layout;
    if (this.out && records.length === prev.length
      && records.every((e, i) => e.key === prev[i]!.key && e.record.length === prev[i]!.record.length)) {
      const view = new DataView(this.out.buffer, this.out.byteOffset, this.out.byteLength);
      let at = 8;
      for (let i = 0; i < records.length; i++) {
        const e = records[i]!;
        if (e !== prev[i]) {
          view.setUint32(at + 4, e.version, true);
          this.out.set(e.record, at + 12);
        }
        at += 12 + e.record.length;
      }
      this.layout = records;
      return this.out;
    }
    let size = 8;
    for (const e of records) size += 12 + e.record.length;
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    view.setUint32(0, CANVAS_SCENE_MAGIC, true);
    view.setUint32(4, records.length, true);
    let at = 8;
    for (const e of records) {
      view.setUint32(at, e.key, true);
      view.setUint32(at + 4, e.version, true);
      view.setUint32(at + 8, e.record.length, true);
      out.set(e.record, at + 12);
      at += 12 + e.record.length;
    }
    this.out = out;
    this.layout = records;
    return out;
  }

  /** Cached entry of a fixture, rebuilt when an input changed. */
  private entry(f: Fixture, state: CanvasSceneState): Entry {
    const deps = recordDeps(f, state);
    const cached = this.entries.get(f);
    if (cached && cached.deps.length === deps.length && cached.deps.every((d, i) => Object.is(d, deps[i]))) {
      return cached;
    }
    const record = encodeRecord(f, state);
    // The photometry cache is created lazily while encoding: depend on the one used.
    deps[PHOTOMETRY_DEP] = f.photometryCache;
    const entry: Entry = { key: cached?.key ?? this.nextKey++, version: nextVersion++, deps, record };
    this.entries.set(f, entry);
    return entry;
  }
}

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

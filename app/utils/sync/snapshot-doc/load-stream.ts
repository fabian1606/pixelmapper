import type { SerializedNode } from '~/utils/engine/serialize';
import { docNodeOf, type DocNode, type SnapshotDoc, type SnapshotHead } from './snapshot-doc';

/**
 * Incremental reader of the `load-project` response body
 * (`{ snapshotSequence, latestSequence, tail, snapshot: ProjectSnapshot }`).
 *
 * The body of a 1M-channel project is ~450 MB of JSON. Parsing it in one
 * piece builds the whole object graph next to the text (several GB) and
 * crashed the tab. The reader scans the text as it arrives and parses one
 * top-level scene node at a time, turning it into its doc node (fixture
 * fragment) right away, so neither the full text nor the full graph ever
 * exists: what stays is the `SnapshotDoc` (`docFromSnapshot` of the same
 * snapshot) plus the small top-level fields.
 *
 * Scope: the scanner understands exactly the JSON grammar (strings with
 * escapes, nesting); it does not validate numbers or literals itself — every
 * captured value goes through `JSON.parse`, which throws on malformed input.
 */

// ── Character codes ──────────────────────────────────────────────────────────

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJ = 0x7b;
const CLOSE_OBJ = 0x7d;
const OPEN_ARR = 0x5b;
const CLOSE_ARR = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;

/** True for JSON whitespace. */
function isSpace(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
}

// ── Scanner state ────────────────────────────────────────────────────────────

/** What a container is in the document. */
type Role = 'root' | 'snapshot' | 'nodes' | 'other';

/** An open object / array. `state` is what the scanner expects next inside it. */
interface Frame {
  obj: boolean;
  role: Role;
  state: 'key' | 'colon' | 'value' | 'after';
  /** Key of the member being read (objects). */
  key: string | null;
}

/** Result of a finished body. */
export interface StreamedLoadBody {
  /** Top-level fields other than `snapshot` (parsed). */
  fields: Record<string, unknown>;
  /** Doc of the snapshot; null when it is absent or not an object. */
  doc: SnapshotDoc | null;
}

/**
 * Feed the body text in chunks (`push`), then `finish()`. Throws on
 * malformed JSON (from `JSON.parse` of a captured value, or a structural
 * error found by the scanner).
 */
export class LoadBodyReader {
  /** Unconsumed text: from the start of the value being captured (or the scan position). */
  private text = '';
  /** Scan position in `text`. */
  private pos = 0;
  private stack: Frame[] = [];
  /** Inside a string; `escaped`: the previous char was a backslash. */
  private inString = false;
  private escaped = false;
  /** Start (in `text`) of the key string being read; -2: an unrouted key; -1: none. */
  private keyStart = -1;
  /** Capture in progress: start in `text`, stack depth of its parent, kind. */
  private capStart = -1;
  private capDepth = 0;
  private capKind: 'container' | 'string' | 'primitive' | null = null;
  /** Inside a number / literal (captured or not): it ends at a delimiter. */
  private inPrimitive = false;
  /** Where the captured value goes. */
  private capTarget: ((value: unknown) => void) | null = null;
  /** Root value finished. */
  private done = false;

  private readonly fields: Record<string, unknown> = {};
  private head: Record<string, unknown> | null = null;
  private nodes: DocNode[] | null = null;

  /** Scans the next chunk of the body. */
  push(chunk: string): void {
    this.text += chunk;
    this.scan();
    this.compact();
  }

  /** Ends the body; returns the parsed fields and the doc. */
  finish(): StreamedLoadBody {
    // A primitive may end exactly at the end of the input.
    if (this.inPrimitive) this.endPrimitive(this.text.length);
    if (!this.done || this.stack.length > 0) throw new SyntaxError('load-project body ended early');
    const doc = this.head ? { head: this.head as SnapshotHead, nodes: this.nodes ?? [] } : null;
    return { fields: this.fields, doc };
  }

  // ── Scanning ───────────────────────────────────────────────────────────────

  /** Advances over `text` from `pos` to its end. */
  private scan(): void {
    const text = this.text;
    const n = text.length;
    let i = this.pos;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (this.inString) {
        // Tight loop: skip to the closing quote.
        if (this.escaped) { this.escaped = false; i++; continue; }
        if (c === BACKSLASH) { this.escaped = true; i++; continue; }
        if (c !== QUOTE) { i++; continue; }
        this.inString = false;
        i++;
        this.stringEnded(i);
        continue;
      }
      if (this.inPrimitive) {
        // A number / literal ends at the first delimiter or whitespace.
        if (c === COMMA || c === CLOSE_OBJ || c === CLOSE_ARR || isSpace(c)) this.endPrimitive(i);
        else { i++; continue; }
      }
      if (isSpace(c)) { i++; continue; }
      const frame = this.stack[this.stack.length - 1];
      if (this.done) throw new SyntaxError('unexpected data after the load-project body');
      if (!frame || frame.state === 'value') {
        this.startValue(c, i);
        i++;
        continue;
      }
      if (frame.state === 'key') {
        if (c === QUOTE) {
          // Keys are only needed where values are routed (root, snapshot).
          this.keyStart = frame.role === 'other' || frame.role === 'nodes' ? -2 : i;
          this.inString = true;
          i++;
          continue;
        }
        if (c === CLOSE_OBJ) { this.close(i); i++; continue; }
        throw new SyntaxError(`unexpected "${text[i]}" in a load-project object`);
      }
      if (frame.state === 'colon') {
        if (c !== COLON) throw new SyntaxError('expected ":" in a load-project object');
        frame.state = 'value';
        i++;
        continue;
      }
      // state 'after'
      if (c === COMMA) { frame.state = frame.obj ? 'key' : 'value'; i++; continue; }
      if (c === (frame.obj ? CLOSE_OBJ : CLOSE_ARR)) { this.close(i); i++; continue; }
      throw new SyntaxError(`unexpected "${text[i]}" in the load-project body`);
    }
    this.pos = i;
  }

  /** A value starts at `i` (char `c`) in the current frame (or as the root). */
  private startValue(c: number, i: number): void {
    const frame = this.stack[this.stack.length - 1];
    if (frame && !frame.obj && c === CLOSE_ARR) { this.close(i); return; }
    if (!frame && c !== OPEN_OBJ) throw new SyntaxError('the load-project body is not an object');
    // Where does this value go?
    const role: Role = !frame ? 'root' : this.childRole(frame);
    const target = frame ? this.targetOf(frame) : null;
    if (target && this.capStart < 0) {
      this.capStart = i;
      this.capDepth = this.stack.length;
      this.capTarget = target;
      this.capKind = c === OPEN_OBJ || c === OPEN_ARR ? 'container' : c === QUOTE ? 'string' : 'primitive';
    }
    if (c === OPEN_OBJ || c === OPEN_ARR) {
      if (frame) frame.state = 'after';
      this.stack.push({ obj: c === OPEN_OBJ, role, state: c === OPEN_OBJ ? 'key' : 'value', key: null });
      // `snapshot` that is not an object: no doc (as `asRecord`).
      if (role === 'snapshot' && c !== OPEN_OBJ) this.stack[this.stack.length - 1]!.role = 'other';
      if (role === 'snapshot' && c === OPEN_OBJ) this.head = {};
      if (role === 'nodes' && c === OPEN_ARR) this.nodes = [];
      if (role === 'nodes' && c !== OPEN_ARR) this.stack[this.stack.length - 1]!.role = 'other';
      return;
    }
    frame!.state = 'after';
    if (c === QUOTE) { this.inString = true; return; }
    // Number / literal: read (captured when targeted) until its delimiter.
    this.inPrimitive = true;
  }

  /** A number / literal ends before `end`. */
  private endPrimitive(end: number): void {
    this.inPrimitive = false;
    if (this.capKind === 'primitive' && this.stack.length === this.capDepth) this.endCapture(end);
  }

  /** Role of a container value inside `frame`. */
  private childRole(frame: Frame): Role {
    if (frame.role === 'root' && frame.key === 'snapshot') return 'snapshot';
    if (frame.role === 'snapshot' && frame.key === 'sceneNodes') return 'nodes';
    return 'other';
  }

  /** Where a value in `frame` is captured to (null = not captured itself). */
  private targetOf(frame: Frame): ((value: unknown) => void) | null {
    if (this.capStart >= 0) return null;
    const key = frame.key;
    if (frame.role === 'root') {
      if (key === 'snapshot') return null; // scanned into, see `childRole`
      return (v) => { this.fields[key!] = v; };
    }
    if (frame.role === 'snapshot') {
      if (key === 'sceneNodes') return null;
      return (v) => { this.head![key!] = v; };
    }
    if (frame.role === 'nodes') return (v) => { this.nodes!.push(docNodeOf(v as SerializedNode)); };
    return null;
  }

  /** A string ended just before `end`: a key, a captured value or nothing. */
  private stringEnded(end: number): void {
    const frame = this.stack[this.stack.length - 1];
    if (this.keyStart !== -1) {
      // -2: a key nobody routes on (inside captured values).
      frame!.key = this.keyStart >= 0 ? JSON.parse(this.text.slice(this.keyStart, end)) as string : null;
      frame!.state = 'colon';
      this.keyStart = -1;
      return;
    }
    if (this.capKind === 'string' && this.stack.length === this.capDepth) this.endCapture(end);
  }

  /** Closes the innermost container at `i`. */
  private close(i: number): void {
    const frame = this.stack.pop()!;
    if (this.capKind === 'container' && this.stack.length === this.capDepth) this.endCapture(i + 1);
    if (this.stack.length === 0) this.done = true;
  }

  /** The captured value ends before `end`: parse it and hand it over. */
  private endCapture(end: number): void {
    const value = JSON.parse(this.text.slice(this.capStart, end)) as unknown;
    const target = this.capTarget!;
    this.capStart = -1;
    this.capTarget = null;
    this.capKind = null;
    target(value);
  }

  /** Drops consumed text (keeps the value being captured and any open key). */
  private compact(): void {
    let keep = this.pos;
    if (this.capStart >= 0) keep = Math.min(keep, this.capStart);
    if (this.keyStart >= 0) keep = Math.min(keep, this.keyStart);
    if (keep === 0) return;
    this.text = this.text.slice(keep);
    this.pos -= keep;
    if (this.capStart >= 0) this.capStart -= keep;
    if (this.keyStart >= 0) this.keyStart -= keep;
  }
}

/** Parses a complete body with the streaming reader (tests, small bodies). */
export function readLoadBody(text: string, chunkSize = 1 << 16): StreamedLoadBody {
  const reader = new LoadBodyReader();
  for (let i = 0; i < text.length; i += chunkSize) reader.push(text.slice(i, i + chunkSize));
  return reader.finish();
}


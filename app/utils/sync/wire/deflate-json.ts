import { Deflate, inflateSync } from 'fflate';

/**
 * JSON text straight into a deflate stream, and back.
 *
 * A change payload of a large edit (e.g. a value change on 1M channels) is
 * hundreds of MB of JSON: more than a JS string may hold. The writer emits
 * the JSON in pieces of at most `FLUSH_CHARS` and deflates them as it goes,
 * so neither the whole text nor the whole raw byte array ever exists. The
 * produced text is exactly `JSON.stringify(value)` (same omission rules for
 * `undefined` / functions / symbols, `toJSON`, boxed primitives).
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** Characters buffered before they are encoded and handed to the deflater. */
const FLUSH_CHARS = 256 * 1024;

/** Containers nested this deep are stringified natively in one piece. */
const LEAF_DEPTH = 4;

/** Deflate level: 6 is fflate's default (speed / size balance). */
const LEVEL = 6;

// ── Writer ───────────────────────────────────────────────────────────────────

/** Streams JSON text into raw deflate (RFC 1951) output. */
export class DeflateJsonWriter {
  private parts: string[] = [];
  private buffered = 0;
  private readonly out: Uint8Array[] = [];
  private outBytes = 0;
  private readonly encoder = new TextEncoder();
  private readonly deflate: Deflate;
  /** Characters of JSON text written so far (the uncompressed size). */
  chars = 0;

  constructor() {
    this.deflate = new Deflate({ level: LEVEL }, (chunk) => {
      this.out.push(chunk);
      this.outBytes += chunk.length;
    });
  }

  /** Append raw JSON text (the caller guarantees it is valid in place). */
  raw(text: string): void {
    this.parts.push(text);
    this.buffered += text.length;
    this.chars += text.length;
    if (this.buffered >= FLUSH_CHARS) this.flush(false);
  }

  /** Append `JSON.stringify(value)` (value must be representable). */
  value(value: unknown): void {
    writeValue(this, value, 0);
  }

  /** Finish the stream and return the compressed bytes. */
  finish(): Uint8Array {
    this.flush(true);
    const bytes = new Uint8Array(this.outBytes);
    let at = 0;
    for (const chunk of this.out) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return bytes;
  }

  /** Encode the buffered text and push it into the deflater. */
  private flush(final: boolean): void {
    const text = this.parts.join('');
    this.parts = [];
    this.buffered = 0;
    this.deflate.push(this.encoder.encode(text), final);
  }
}

// ── JSON emission ────────────────────────────────────────────────────────────

/** True for values `JSON.stringify` omits in objects (and maps to null in arrays). */
function isOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/** True for values emitted natively in one piece (primitives, `toJSON`, boxed). */
function isLeaf(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true;
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return true;
  return value instanceof Number || value instanceof String || value instanceof Boolean;
}

/** Emit one representable value (never an omitted one). */
function writeValue(w: DeflateJsonWriter, value: unknown, depth: number): void {
  if (isLeaf(value)) {
    w.raw(JSON.stringify(value));
    return;
  }
  if (depth >= LEAF_DEPTH) {
    // Small subtrees: the native stringifier. Too large for one string: recurse.
    let text: string | null = null;
    try { text = JSON.stringify(value); }
    catch (err) { if (!(err instanceof RangeError)) throw err; }
    if (text !== null) { w.raw(text); return; }
  }
  if (Array.isArray(value)) {
    w.raw('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) w.raw(',');
      const item = value[i];
      if (isOmitted(item)) w.raw('null');
      else writeValue(w, item, depth + 1);
    }
    w.raw(']');
    return;
  }
  w.raw('{');
  let first = true;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const item = record[key];
    if (isOmitted(item)) continue;
    w.raw(first ? `${JSON.stringify(key)}:` : `,${JSON.stringify(key)}:`);
    first = false;
    writeValue(w, item, depth + 1);
  }
  w.raw('}');
}

// ── Reading ──────────────────────────────────────────────────────────────────

/** Inflate raw deflate bytes and parse the JSON they hold. */
export function inflateJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(inflateSync(bytes)));
}

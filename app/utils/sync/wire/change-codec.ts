import { base64ToBytes, bytesToBase64 } from './base64';
import { CHANNEL_CHANGE_TYPES, hasChannelColumns, isChannelColumns, readChannelColumns, writeChannelColumns } from './channel-columns';
import { DeflateJsonWriter, inflateJson } from './deflate-json';

/**
 * Wire form of change payloads (`project_changes.payload`).
 *
 * The server stores a change payload as an opaque `jsonb` value: `push-change`
 * only requires it to be present, and no SQL reads user payloads (only the
 * server-written `restore-snapshot` marker's `snapshotId`). So a large
 * payload travels and is stored compressed:
 *
 *   { "~pmz": "<base64 of raw deflate of the payload JSON>" }
 *
 * Per-channel changes are written in a columnar form first
 * (`channel-columns.ts`), Composite children too. Small payloads stay plain
 * JSON. Decoding returns exactly the payload that was encoded (same keys,
 * same order, same values), so every receiver (realtime, pull, load tail)
 * builds the same commands as before and undo / rebase are unchanged.
 * The outbox keeps plain payloads; only the request carries the wire form.
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** Key of the compressed wrapper object (never used by a plain payload). */
export const COMPRESSED_KEY = '~pmz';

/** Payloads with fewer JSON characters stay plain. */
export const MIN_COMPRESS_CHARS = 2048;

/** Channel changes above this count are compressed without measuring the plain text. */
const COLUMNAR_ALWAYS_CHANGES = 64;

/** `commandType` of a Composite (`composite-command.ts`). */
const COMPOSITE_TYPE = 'Composite';

// ── Encode ───────────────────────────────────────────────────────────────────

/** True when a payload may contain columnar-encodable parts. */
function hasColumnarParts(type: string, payload: unknown): boolean {
  if (CHANNEL_CHANGE_TYPES.has(type)) return hasChannelColumns(type, payload);
  if (type !== COMPOSITE_TYPE || !payload || typeof payload !== 'object') return false;
  const children = (payload as { children?: unknown }).children;
  return Array.isArray(children) && children.some(c => hasColumnarParts(String(c?.commandType ?? ''), c?.payload));
}

/** Write one payload, columnar where possible (also inside a Composite). */
function writePayload(w: DeflateJsonWriter, type: string, payload: unknown): void {
  if (hasChannelColumns(type, payload)) {
    writeChannelColumns(w, payload);
    return;
  }
  if (type !== COMPOSITE_TYPE || !hasColumnarParts(type, payload)) {
    w.value(payload);
    return;
  }
  // Composite with a columnar child: same keys in the same order, children's payloads rewritten.
  const record = payload as Record<string, unknown>;
  w.raw('{');
  let first = true;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
    w.raw(first ? `${JSON.stringify(key)}:` : `,${JSON.stringify(key)}:`);
    first = false;
    if (key !== 'children' || !Array.isArray(value)) { w.value(value); continue; }
    w.raw('[');
    value.forEach((child: Record<string, unknown>, i: number) => {
      if (i > 0) w.raw(',');
      if (!child || typeof child !== 'object' || Array.isArray(child)) { w.value(child ?? null); return; }
      w.raw('{');
      let firstKey = true;
      for (const k of Object.keys(child)) {
        const v = child[k];
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        w.raw(firstKey ? `${JSON.stringify(k)}:` : `,${JSON.stringify(k)}:`);
        firstKey = false;
        if (k === 'payload') writePayload(w, String(child.commandType ?? ''), v);
        else w.value(v);
      }
      w.raw('}');
    });
    w.raw(']');
  }
  w.raw('}');
}

/**
 * The wire form of a change payload: the payload itself when it is small,
 * else the compressed wrapper (only when it is actually smaller).
 * `options.minChars` overrides `MIN_COMPRESS_CHARS` (tests).
 */
export function encodeChangePayload(type: string, payload: unknown, options: { minChars?: number } = {}): unknown {
  const minChars = options.minChars ?? MIN_COMPRESS_CHARS;
  // Plain size; a payload too large for one string is always compressed.
  let plainChars = Infinity;
  // Many channel changes: the columnar form always wins, skip the plain text.
  const manyChannels = hasChannelColumns(type, payload) && payload.changes.length > COLUMNAR_ALWAYS_CHANGES;
  if (!manyChannels) try {
    const text = JSON.stringify(payload);
    if (text === undefined || text.length < minChars) return payload;
    plainChars = text.length;
  }
  catch (err) { if (!(err instanceof RangeError)) throw err; }
  const w = new DeflateJsonWriter();
  writePayload(w, type, payload);
  const encoded = bytesToBase64(w.finish());
  // Wrapper overhead: `{"~pmz":""}` = 11 characters. Not smaller: stay plain.
  if (encoded.length + 11 >= plainChars) return payload;
  return { [COMPRESSED_KEY]: encoded };
}

// ── Decode ───────────────────────────────────────────────────────────────────

/** True for the compressed wrapper (exactly one string field `~pmz`). */
export function isCompressedPayload(value: unknown): value is { [COMPRESSED_KEY]: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === COMPRESSED_KEY && typeof (value as Record<string, unknown>)[COMPRESSED_KEY] === 'string';
}

/** Undo the columnar forms (top level and Composite children). */
function readPayload(type: string, value: unknown): unknown {
  if (isChannelColumns(value)) return readChannelColumns(value);
  if (type !== COMPOSITE_TYPE || !value || typeof value !== 'object') return value;
  const children = (value as { children?: unknown }).children;
  if (!Array.isArray(children)) return value;
  for (const child of children) {
    if (child && typeof child === 'object' && 'payload' in child) {
      child.payload = readPayload(String(child.commandType ?? ''), child.payload);
    }
  }
  return value;
}

/**
 * The payload a wire value stands for: plain payloads unchanged, compressed
 * ones inflated. Throws when a compressed payload is corrupt.
 */
export function decodeChangePayload(type: string, wire: unknown): unknown {
  if (!isCompressedPayload(wire)) return wire;
  return readPayload(type, inflateJson(base64ToBytes(wire[COMPRESSED_KEY])));
}

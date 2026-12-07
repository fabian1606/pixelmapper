import { toRaw } from 'vue';

/**
 * Canonical JSON text in one pass: exactly
 * `JSON.stringify(sortKeys(JSON.parse(JSON.stringify(value))))` without the
 * intermediate string and object copies. Key order is that of a rebuilt
 * object with sorted insertion: array-index keys (`"0"`, `"9"`, `"10"`)
 * first in numeric order — JS objects always enumerate them so — then all
 * other keys sorted by UTF-16 code units. `JSON.stringify(JSON.parse(text))`
 * of a canonical text is the same text.
 *
 * JSON rules applied directly:
 * - `toJSON` is honoured (with the holder key, as `JSON.stringify` does);
 * - `Number` / `String` / `Boolean` wrapper objects are unwrapped;
 * - non-finite numbers are written as `null`;
 * - `undefined`, functions and symbols are dropped from objects and written
 *   as `null` inside arrays; a top-level one yields `'null'` (as the old
 *   `canonicalJson`, which mapped the top-level `undefined` to `'null'`);
 * - other objects contribute their own enumerable string keys;
 * - a `bigint` throws a `TypeError`, like `JSON.stringify`.
 * Vue proxies are read through `toRaw` (same data, no tracking overhead).
 *
 * Hot paths: quoted keys are cached, arrays of finite numbers go through the
 * native `JSON.stringify` (identical text for them).
 */

// ── Key cache ────────────────────────────────────────────────────────────────

/** `"key":` per key (keys repeat across millions of channels). */
const keyPrefix = new Map<string, string>();

/** Cached `"key":` text. */
export function quotedKey(key: string): string {
  let text = keyPrefix.get(key);
  if (text === undefined) {
    text = `${JSON.stringify(key)}:`;
    // Bounded: user data (extension data, ids as keys) must not grow it forever.
    if (keyPrefix.size < 4096) keyPrefix.set(key, text);
  }
  return text;
}

// ── Writer ───────────────────────────────────────────────────────────────────

/** Value after `toJSON` and wrapper unwrapping (objects only). */
function prepareObject(holderKey: string, value: object): unknown {
  let out: unknown = value;
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') out = toJSON.call(value, holderKey);
  if (out instanceof Number) return Number(out);
  if (out instanceof String) return String(out);
  if (out instanceof Boolean) return out.valueOf();
  return out;
}

/** True when every entry is a finite number (native JSON gives the same text). */
function isNumberArray(arr: readonly unknown[]): boolean {
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  }
  return true;
}

/** Canonical text of `input` held under `holderKey`; `undefined` when JSON omits it. */
export function writeCanonical(holderKey: string, input: unknown): string | undefined {
  let value = input;
  if (value !== null && typeof value === 'object') value = prepareObject(holderKey, value);
  else if (typeof value === 'bigint') {
    // A BigInt.prototype.toJSON may make it serializable.
    const toJSON = (BigInt.prototype as { toJSON?: unknown }).toJSON;
    if (typeof toJSON !== 'function') throw new TypeError('Do not know how to serialize a BigInt');
    value = toJSON.call(value, holderKey);
    if (value !== null && typeof value === 'object') value = prepareObject(holderKey, value);
  }
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      // JSON writes NaN / ±Infinity as null (and -0 as 0, which String does too).
      return Number.isFinite(value) ? String(value) : 'null';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'bigint':
      throw new TypeError('Do not know how to serialize a BigInt');
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
  }
  if (value === null) return 'null';
  const raw = toRaw(value as object);
  if (Array.isArray(raw)) return writeArray(raw);
  return writeObject(raw as Record<string, unknown>);
}

/** Canonical text of an array. */
function writeArray(arr: readonly unknown[]): string {
  const len = arr.length;
  if (len === 0) return '[]';
  if (isNumberArray(arr)) return JSON.stringify(arr);
  let out = '[';
  for (let i = 0; i < len; i++) {
    if (i > 0) out += ',';
    out += writeCanonical(String(i), arr[i]) ?? 'null';
  }
  return `${out}]`;
}

/** True for an array-index key (enumerated first, in numeric order). */
function isIndexKey(key: string): boolean {
  const c = key.charCodeAt(0);
  if (c < 48 || c > 57) return false;
  if (key.length > 1 && c === 48) return false;
  for (let i = 1; i < key.length; i++) {
    const d = key.charCodeAt(i);
    if (d < 48 || d > 57) return false;
  }
  return key.length < 10 || Number(key) < 4294967295;
}

/** Canonical key order of an object (see the file header). */
function canonicalKeys(obj: object): string[] {
  const keys = Object.keys(obj);
  // Own index keys come first, already in numeric order: sort the rest.
  let split = 0;
  while (split < keys.length && isIndexKey(keys[split]!)) split++;
  if (split === 0) return keys.sort();
  if (split === keys.length) return keys;
  return [...keys.slice(0, split), ...keys.slice(split).sort()];
}

/** Canonical text of a plain (or class) object: own enumerable keys in canonical order. */
function writeObject(obj: Record<string, unknown>): string {
  const keys = canonicalKeys(obj);
  let out = '{';
  let first = true;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const text = writeCanonical(key, obj[key]);
    if (text === undefined) continue;
    if (!first) out += ',';
    first = false;
    out += quotedKey(key) + text;
  }
  return `${out}}`;
}

// ── API ──────────────────────────────────────────────────────────────────────

/** Canonical JSON text of `value` (see the file header). */
export function canonicalStringify(value: unknown): string {
  return writeCanonical('', value) ?? 'null';
}

/**
 * `jsonRoundTrip(value)` — the result of `JSON.parse(JSON.stringify(value))`
 * without building the intermediate string.
 *
 * Hot paths (per-channel undo snapshots of `chaserConfig`) cloned with the
 * string round trip, which dominates at 1M channels. This walks the value
 * once and applies the JSON serialisation rules directly, so the copy is
 * structurally identical to the round trip:
 * - `toJSON` is honoured (e.g. `Date` → ISO string);
 * - non-finite numbers become `null`, `-0` becomes `0`;
 * - `undefined` / functions / symbols are dropped from objects and become
 *   `null` inside arrays;
 * - `Boolean` / `Number` / `String` wrapper objects are unwrapped;
 * - other objects keep only their own enumerable string keys, in order
 *   (`Map` / `Set` → `{}`), with `__proto__` kept as a plain own key;
 * - a top-level value JSON cannot represent throws a `SyntaxError`, like
 *   `JSON.parse(undefined)`; a `bigint` throws a `TypeError`.
 * Vue proxies are read through `toRaw` (same data, no tracking overhead).
 * Only cyclic input differs in the error it throws (stack overflow instead of
 * `TypeError`); the round trip rejects it too.
 */

import { toRaw } from 'vue';

/** Marker for "JSON omits this value" (undefined, function, symbol). */
const OMIT = Symbol('omit');

/** Clones one value under JSON rules; `OMIT` when JSON would drop it. */
function cloneValue(holderKey: string, input: unknown): unknown {
  let value = input;
  // toJSON first (same order as SerializeJSONProperty).
  if (value !== null && (typeof value === 'object' || typeof value === 'bigint')) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') value = toJSON.call(value, holderKey);
  }
  // Unwrap primitive wrapper objects.
  if (value instanceof Number) value = Number(value);
  else if (value instanceof String) value = String(value);
  else if (value instanceof Boolean) value = value.valueOf();

  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      // JSON writes NaN / ±Infinity as null and -0 as 0.
      return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
    case 'bigint':
      throw new TypeError('Do not know how to serialize a BigInt');
    case 'undefined':
    case 'function':
    case 'symbol':
      return OMIT;
  }
  if (value === null) return null;
  // Read Vue proxies through their raw target: same data, no proxy traps.
  value = toRaw(value);

  if (Array.isArray(value)) {
    const len = value.length;
    const out: unknown[] = new Array(len);
    for (let i = 0; i < len; i++) {
      const v = cloneValue(String(i), value[i]);
      out[i] = v === OMIT ? null : v;
    }
    return out;
  }

  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    const v = cloneValue(key, src[key]);
    if (v === OMIT) continue;
    // JSON.parse creates `__proto__` as an own data property, never a prototype.
    if (key === '__proto__') Object.defineProperty(out, key, { value: v, writable: true, enumerable: true, configurable: true });
    else out[key] = v;
  }
  return out;
}

/** Same result as `JSON.parse(JSON.stringify(value))` (see file header). */
export function jsonRoundTrip<T>(value: T): T {
  const out = cloneValue('', value);
  // JSON.stringify → undefined → JSON.parse(undefined) throws.
  if (out === OMIT) throw new SyntaxError('"undefined" is not valid JSON');
  return out as T;
}

/**
 * JSON merge patch over layer content (layer variants, preset-layers plan
 * §2.1). A layer variant stores only its difference to the base layer, so
 * editing the base carries over to every variant (as preset variants do).
 *
 * The format is RFC 7396 (objects merged recursively, `null` deletes a key,
 * scalars and arrays replace) with one extension: an array whose elements
 * are objects with a unique string `id` (motion segments, textures) — or,
 * without ids, a unique string `category` (the parts of a layer) — is
 * patched per element instead of being replaced, so changing one segment's
 * envelope does not freeze the other segments of the base:
 *
 * ```
 * { "$byId": { "<id>": <patch of that element> },   // changed elements
 *   "$new":  { "<id>": <full element> },             // elements the base lacks
 *   "$order": ["<id>", …],                           // only when the id sequence differs
 *   "$key":  "category" }                            // only when elements are keyed by category
 * ```
 *
 * Without `$order` the result follows the base's elements (base additions
 * and removals propagate). With `$order` it lists exactly those ids; ids the
 * base no longer has and that are not in `$new` are dropped.
 *
 * Applying shares every unchanged part of the base by reference (the
 * result is read-only, like every resolved preset).
 */

/** Keys of an id-array patch. */
const BY_ID = '$byId';
const NEW = '$new';
const ORDER = '$order';
const KEY = '$key';

/** Field an element array is keyed by. */
type ArrayKey = 'id' | 'category';

/** Plain JSON object (not an array, not null). */
type JsonObject = Record<string, unknown>;

/** True for a plain object (not an array, not null). */
function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** True when every element is an object with a unique string `key` (an empty array counts). */
function hasUniqueKey(v: unknown[], key: ArrayKey): boolean {
  const seen = new Set<string>();
  for (const el of v) {
    if (!isObject(el) || typeof el[key] !== 'string' || seen.has(el[key] as string)) return false;
    seen.add(el[key] as string);
  }
  return true;
}

/** Key field of a keyed element array (`id` first, else `category`), or null. */
function arrayKey(v: unknown): ArrayKey | null {
  if (!Array.isArray(v)) return null;
  if (hasUniqueKey(v, 'id')) return 'id';
  if (hasUniqueKey(v, 'category')) return 'category';
  return null;
}

/** True for an id-array patch object. */
function isIdArrayPatch(v: unknown): v is JsonObject {
  return isObject(v) && (BY_ID in v || NEW in v || ORDER in v || KEY in v);
}

/** Deep JSON copy (patches never alias the content they were made from). */
function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v)) as T;
}

/** Deep JSON equality (`undefined` keys count as absent). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (!isObject(a) || !isObject(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if (!jsonEqual(a[k], b[k])) return false;
  return true;
}

// ── Diff ─────────────────────────────────────────────────────────────────────

/** Patch of one keyed array (undefined when equal). */
function diffIdArray(base: JsonObject[], next: JsonObject[], key: ArrayKey): JsonObject | undefined {
  const baseById = new Map(base.map(el => [el[key] as string, el] as const));
  const byId: JsonObject = {};
  const added: JsonObject = {};
  for (const el of next) {
    const id = el[key] as string;
    const old = baseById.get(id);
    if (!old) {
      added[id] = clone(el);
      continue;
    }
    const sub = createMergePatch(old, el);
    if (sub !== undefined) byId[id] = sub;
  }
  const out: JsonObject = {};
  if (Object.keys(byId).length > 0) out[BY_ID] = byId;
  if (Object.keys(added).length > 0) out[NEW] = added;
  const sameOrder = base.length === next.length && base.every((el, i) => el[key] === next[i]![key]);
  if (!sameOrder) out[ORDER] = next.map(el => el[key] as string);
  if (Object.keys(out).length === 0) return undefined;
  if (key !== 'id') out[KEY] = key;
  return out;
}

/**
 * Merge patch that turns `base` into `next`; undefined when they are equal.
 * Objects diff per key (removed keys → `null`), id arrays per element,
 * everything else is replaced by a copy of `next`.
 */
export function createMergePatch(base: unknown, next: unknown): unknown {
  if (jsonEqual(base, next)) return undefined;
  if (isObject(base) && isObject(next)) {
    const patch: JsonObject = {};
    for (const k of Object.keys(next)) {
      if (next[k] === undefined) continue;
      const sub = base[k] === undefined ? clone(next[k]) : createMergePatch(base[k], next[k]);
      if (sub !== undefined) patch[k] = sub;
    }
    for (const k of Object.keys(base)) {
      if (base[k] !== undefined && next[k] === undefined) patch[k] = null;
    }
    return patch;
  }
  if (Array.isArray(base) && Array.isArray(next) && (base.length > 0 || next.length > 0)) {
    // Both keyed the same way (an empty side takes the other's key).
    const kb = base.length > 0 ? arrayKey(base) : null;
    const kn = next.length > 0 ? arrayKey(next) : null;
    const key = kb ?? kn;
    if (key && (base.length === 0 || kb === key) && (next.length === 0 || hasUniqueKey(next, key))) {
      return diffIdArray(base as JsonObject[], next as JsonObject[], key);
    }
  }
  return clone(next);
}

// ── Apply ────────────────────────────────────────────────────────────────────

/** `base` (an id array, or nothing) with an id-array patch applied. */
function applyIdArrayPatch(base: unknown, patch: JsonObject): JsonObject[] {
  const key: ArrayKey = patch[KEY] === 'category' ? 'category' : 'id';
  const list = Array.isArray(base) && hasUniqueKey(base, key) ? base as JsonObject[] : [];
  const byId = isObject(patch[BY_ID]) ? patch[BY_ID] as JsonObject : {};
  const added = isObject(patch[NEW]) ? patch[NEW] as JsonObject : {};
  const baseById = new Map(list.map(el => [el[key] as string, el] as const));
  /** One element: the base's (patched when the patch names it) or a new one. */
  const element = (id: string): JsonObject | null => {
    const old = baseById.get(id);
    if (old) return id in byId ? applyMergePatch(old, byId[id]) as JsonObject : old;
    return isObject(added[id]) ? clone(added[id]) as JsonObject : null;
  };
  if (Array.isArray(patch[ORDER])) {
    const out: JsonObject[] = [];
    for (const id of patch[ORDER] as unknown[]) {
      const el = typeof id === 'string' ? element(id) : null;
      if (el) out.push(el);
    }
    return out;
  }
  // Base order; new elements (base unchanged in order) follow at the end.
  const out = list.map(el => element(el[key] as string)!);
  for (const id of Object.keys(added)) if (!baseById.has(id)) out.push(element(id)!);
  return out;
}

/**
 * `base` with `patch` applied. Unchanged parts of `base` are shared, values
 * taken from the patch are copied. `undefined` patch = `base`.
 */
export function applyMergePatch(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return base;
  if (isIdArrayPatch(patch)) return applyIdArrayPatch(base, patch);
  if (!isObject(patch)) return clone(patch);
  const out: JsonObject = isObject(base) ? { ...base } : {};
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (v === null) delete out[k];
    else out[k] = applyMergePatch(out[k], v);
  }
  return out;
}

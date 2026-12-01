import { jsonRoundTrip } from '~/utils/json-clone';
import type { DeflateJsonWriter } from './deflate-json';

/**
 * Columnar form of per-channel change payloads (`SetChannelValues`,
 * `SetChannelRange`): `{ changes: [{ fixtureId, channelIndex, before, after }] }`.
 *
 * A value edit on many channels repeats the same few states per channel
 * (uniform colours, shared chaser timing) and every fixture id once per
 * channel. The columnar form stores each distinct fixture id and each
 * distinct before/after state once and refers to them by index:
 *
 *   { "~t": "ch", ids: [...], f: [...], c: [...], b: [...], a: [...], s: [...] }
 *
 * `f` = id index, `c` = channel index, `b` / `a` = state index into `s`, one
 * entry per change in order. Decoding rebuilds the exact payload (same keys
 * in the same order, a fresh object per state like the original).
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** Tag of the columnar form. */
export const CHANNEL_COLUMNS_TAG = 'ch';

/** Command types with the per-channel change shape. */
export const CHANNEL_CHANGE_TYPES: ReadonlySet<string> = new Set(['SetChannelValues', 'SetChannelRange']);

/** Key order of one change, as `toPayload` and the rebase adapters build it. */
const CHANGE_KEYS = ['fixtureId', 'channelIndex', 'before', 'after'] as const;

// ── Types ────────────────────────────────────────────────────────────────────

interface ChannelChange {
  fixtureId: string | number;
  channelIndex: number;
  before: unknown;
  after: unknown;
}

/** Decoded columnar document. */
interface ChannelColumns {
  '~t': typeof CHANNEL_COLUMNS_TAG;
  ids: Array<string | number>;
  f: number[];
  c: number[];
  b: number[];
  a: number[];
  s: unknown[];
}

// ── Applicability ────────────────────────────────────────────────────────────

/** True when every change has exactly the expected keys (in order) and JSON values. */
function isExactChange(value: unknown): value is ChannelChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== CHANGE_KEYS.length) return false;
  for (let i = 0; i < keys.length; i++) if (keys[i] !== CHANGE_KEYS[i]) return false;
  const c = value as ChannelChange;
  const idOk = typeof c.fixtureId === 'string' || (typeof c.fixtureId === 'number' && Number.isFinite(c.fixtureId));
  // Plain objects only: `undefined` / non-objects would not survive a JSON round trip unchanged.
  const stateOk = (s: unknown) => !!s && typeof s === 'object' && !Array.isArray(s);
  return idOk && Number.isInteger(c.channelIndex) && stateOk(c.before) && stateOk(c.after);
}

/** True when `payload` can be written in the columnar form without loss. */
export function hasChannelColumns(type: string, payload: unknown): payload is { changes: ChannelChange[] } {
  if (!CHANNEL_CHANGE_TYPES.has(type) || !payload || typeof payload !== 'object') return false;
  const keys = Object.keys(payload);
  if (keys.length !== 1 || keys[0] !== 'changes') return false;
  const changes = (payload as { changes: unknown }).changes;
  return Array.isArray(changes) && changes.every(isExactChange);
}

// ── Encode ───────────────────────────────────────────────────────────────────

/** Write the columnar form of `payload` (checked with `hasChannelColumns`). */
export function writeChannelColumns(w: DeflateJsonWriter, payload: { changes: ChannelChange[] }): void {
  const ids = new Map<string | number, number>();
  const states = new Map<string, number>();
  const stateTexts: string[] = [];
  const n = payload.changes.length;
  const f = new Array<number>(n);
  const c = new Array<number>(n);
  const b = new Array<number>(n);
  const a = new Array<number>(n);
  /** Index of a state by its JSON text (first occurrence wins). */
  const stateIndex = (state: unknown): number => {
    const text = JSON.stringify(state);
    let at = states.get(text);
    if (at === undefined) {
      at = stateTexts.length;
      states.set(text, at);
      stateTexts.push(text);
    }
    return at;
  };
  for (let i = 0; i < n; i++) {
    const change = payload.changes[i]!;
    let id = ids.get(change.fixtureId);
    if (id === undefined) {
      id = ids.size;
      ids.set(change.fixtureId, id);
    }
    f[i] = id;
    c[i] = change.channelIndex;
    b[i] = stateIndex(change.before);
    a[i] = stateIndex(change.after);
  }
  w.raw(`{"~t":"${CHANNEL_COLUMNS_TAG}","ids":`);
  w.value([...ids.keys()]);
  w.raw(',"f":');
  w.value(f);
  w.raw(',"c":');
  w.value(c);
  w.raw(',"b":');
  w.value(b);
  w.raw(',"a":');
  w.value(a);
  w.raw(',"s":[');
  for (let i = 0; i < stateTexts.length; i++) w.raw(i === 0 ? stateTexts[i]! : `,${stateTexts[i]!}`);
  w.raw(']}');
}

// ── Decode ───────────────────────────────────────────────────────────────────

/** True for a decoded columnar document. */
export function isChannelColumns(value: unknown): value is ChannelColumns {
  return !!value && typeof value === 'object' && (value as { '~t'?: unknown })['~t'] === CHANNEL_COLUMNS_TAG;
}

/** The original `{ changes }` payload of a columnar document. */
export function readChannelColumns(doc: ChannelColumns): { changes: ChannelChange[] } {
  const changes = new Array<ChannelChange>(doc.f.length);
  for (let i = 0; i < doc.f.length; i++) {
    changes[i] = {
      fixtureId: doc.ids[doc.f[i]!]!,
      channelIndex: doc.c[i]!,
      // A fresh copy per use: the original payload had one object per change.
      before: jsonRoundTrip(doc.s[doc.b[i]!]),
      after: jsonRoundTrip(doc.s[doc.a[i]!]),
    };
  }
  return { changes };
}

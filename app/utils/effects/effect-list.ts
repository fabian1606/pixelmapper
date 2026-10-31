/**
 * Pure list operations on the project's effect list (keyed by `Effect.id`).
 * Used by `SetEffectCommand`, presets and the sync merge so every writer
 * applies a snapshot the same way.
 */
import { cloneEffect } from './defaults';
import type { Effect } from './types';

/**
 * Returns a new list where the effect `id` is replaced by `next` (kept at its
 * index), appended when it did not exist, or removed when `next` is null.
 * `next` is deep-copied, so the caller's snapshot stays pristine.
 */
export function applyEffectSnapshot(list: readonly Effect[], id: string, next: Effect | null): Effect[] {
  const idx = list.findIndex(e => e.id === id);
  if (next === null) {
    if (idx < 0) return [...list];
    return [...list.slice(0, idx), ...list.slice(idx + 1)];
  }
  const copy = cloneEffect({ ...next, id });
  if (idx < 0) return [...list, copy];
  const out = [...list];
  out[idx] = copy;
  return out;
}

/** Effect with the id, or undefined. */
export function findEffectById(list: readonly Effect[], id: string): Effect | undefined {
  return list.find(e => e.id === id);
}

/** Removes duplicate ids (first one wins), e.g. after a merge of two lists. */
export function dedupeEffects(list: readonly Effect[]): Effect[] {
  const seen = new Set<string>();
  const out: Effect[] = [];
  for (const e of list) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out;
}

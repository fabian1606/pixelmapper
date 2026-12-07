import type { LiveSection, SectionSource } from './types';
import type { ResolvedSlot } from './sections';

/**
 * Per-section arrangement of an automatic preset list.
 *
 * Sources like "all presets" list whatever exists in the project. The user
 * can still arrange that list per section: `presetOrder` moves presets to
 * the front in a chosen order, `hiddenPresetIds` leaves presets out. Both
 * are keyed by preset ID, so the list stays automatic: a newly saved preset
 * shows up at the end without touching the section.
 *
 * A curated list ('selected-presets') keeps its own order and only uses
 * `hiddenPresetIds`; a color palette stores order and hidden flags in
 * `colorVariants` itself (`growColorVariants`).
 */

/** Sources whose slot list the user can reorder and hide entries of. */
const ARRANGEABLE_SOURCES: ReadonlySet<string> = new Set<SectionSource>(['all-presets', 'preset-variants', 'layers', 'layer-variants']);

/** Whether a section source supports `presetOrder` / `hiddenPresetIds`. */
export function isArrangeableSource(source: SectionSource | string): boolean {
  return ARRANGEABLE_SOURCES.has(source);
}

/** The stored arrangement of a section, as passed to the resolver. */
export type SectionArrangement = Pick<LiveSection, 'presetOrder' | 'hiddenPresetIds'>;

/**
 * A slot that is not part of the arrangement and keeps its place at the
 * front: the "Preset" slot of a 'layers' section, which clears the layer.
 */
function isPinned(slot: ResolvedSlot): boolean {
  return !!slot.clearsLayerSlot;
}

/**
 * Sort slots by the stored order. Presets named in `order` come first, in
 * that order; all others follow in their natural order (stable). Pinned
 * slots stay at the front.
 */
export function orderSlots(slots: ResolvedSlot[], order: readonly string[] | undefined): ResolvedSlot[] {
  if (!order || order.length === 0) return slots;
  const rank = new Map(order.map((id, i) => [id, i]));
  const pinned = slots.filter(isPinned);
  const rest = slots.filter(s => !isPinned(s));
  // Array.prototype.sort is stable, so unranked slots keep their natural order.
  rest.sort((a, b) => (rank.get(a.preset.id) ?? Infinity) - (rank.get(b.preset.id) ?? Infinity));
  return [...pinned, ...rest];
}

/** Order the slots, then drop the hidden ones. Pinned slots are never hidden. */
export function arrangeSlots(slots: ResolvedSlot[], arrangement: SectionArrangement): ResolvedSlot[] {
  const ordered = orderSlots(slots, arrangement.presetOrder);
  const hidden = arrangement.hiddenPresetIds;
  if (!hidden || hidden.length === 0) return ordered;
  const hiddenSet = new Set(hidden);
  return ordered.filter(s => isPinned(s) || !hiddenSet.has(s.preset.id));
}

/**
 * New `presetOrder` after the user moved an entry of the listed presets.
 * `listedIds` is the list as shown (ordered, incl. hidden). IDs of the old
 * order that are not listed right now (e.g. variants of another preset in a
 * 'preset-variants' section) are kept behind, so their order is not lost.
 */
export function movePresetInOrder(
  listedIds: readonly string[],
  from: number,
  to: number,
  previousOrder: readonly string[] | undefined,
): string[] {
  const ids = [...listedIds];
  const [moved] = ids.splice(from, 1);
  if (moved === undefined) return [...(previousOrder ?? [])];
  ids.splice(to, 0, moved);
  const listed = new Set(ids);
  return [...ids, ...(previousOrder ?? []).filter(id => !listed.has(id))];
}

/** New `hiddenPresetIds` after toggling one preset's visibility. */
export function togglePresetHidden(hidden: readonly string[] | undefined, presetId: string): string[] {
  const current = hidden ?? [];
  return current.includes(presetId) ? current.filter(id => id !== presetId) : [...current, presetId];
}

// ── Assign to button ─────────────────────────────────────────────────────────

/**
 * New order of a list after "Assign to button": `id` moves so that it is
 * the `position`-th visible entry (1-based; hidden entries take no button
 * and keep their place relative to their neighbours). `id` itself counts
 * as visible afterwards — the caller un-hides it. A position behind the
 * last visible entry puts it at the end.
 */
export function placeAtVisiblePosition(
  ids: readonly string[],
  hidden: ReadonlySet<string>,
  id: string,
  position: number,
): string[] {
  const others = ids.filter(other => other !== id);
  // Index in `others` of the visible entry that currently sits on the target button.
  let seen = 0;
  let insertAt = others.length;
  for (let i = 0; i < others.length; i++) {
    if (hidden.has(others[i]!)) continue;
    seen++;
    if (seen === position) {
      insertAt = i;
      break;
    }
  }
  return [...others.slice(0, insertAt), id, ...others.slice(insertAt)];
}

/** One button an entry can be assigned to, with what sits on it now. */
export interface ButtonChoice {
  /** Button number as shown in the list (1-based, pinned slots included). */
  button: number;
  /** Name of the entry currently on that button ('' = free). */
  occupant: string;
}

/**
 * The buttons of a section an entry can be put on: every button after the
 * pinned ones that the list can reach (one more than the visible entries,
 * for un-hiding onto the next free button), capped at the member count.
 */
export function buttonChoices(visibleNames: readonly string[], pinned: number, memberCount: number): ButtonChoice[] {
  const last = Math.min(memberCount, pinned + visibleNames.length + 1);
  const out: ButtonChoice[] = [];
  for (let button = pinned + 1; button <= last; button++) {
    out.push({ button, occupant: visibleNames[button - pinned - 1] ?? '' });
  }
  return out;
}

/** "4 of 8 buttons · 2 without button · 1 hidden" for a list header. */
export function arrangementSummary(visible: number, hidden: number, memberCount: number): string {
  const parts = [`${Math.min(visible, memberCount)} of ${memberCount} ${memberCount === 1 ? 'button' : 'buttons'}`];
  if (visible > memberCount) parts.push(`${visible - memberCount} without button`);
  if (hidden > 0) parts.push(`${hidden} hidden`);
  return parts.join(' · ');
}

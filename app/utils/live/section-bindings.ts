import type { LivePage } from './types';
import type { Preset } from '~/utils/engine/preset-types';
import type { RecolorFixture } from '~/utils/live/preset-recolor';
import type { RGB } from '~/utils/live/color-utils';
import { orderedSectionMembers, resolveSectionSource, type ResolvedSlot, type SectionMembership } from './sections';

/**
 * Page-wide section bindings (ADR 0005 P0).
 *
 * `findBoundPreset` answers "which slot is this control bound to?" for one
 * control, but has to order every section and resolve the whole section
 * source (incl. recolor variants) on every call. Widgets that repaint all
 * pads asked that question ~1000 times per press. `resolvePageBindings`
 * answers it for every member of every section at once: each section is
 * ordered and resolved exactly once, the result is a map lookup.
 */

/** A section-bound slot of one member: section membership plus the resolved preset. */
export interface BoundSlot {
  membership: SectionMembership;
  preset: Preset;
  colorOverride?: RGB;
  /** Slot-specific label that overrides the preset name (e.g. color name for auto-color slots). */
  label?: string;
  /** 'layers' sections: the leading "Preset" slot, which clears this layer slot. */
  clearsLayerSlot?: ResolvedSlot['clearsLayerSlot'];
}

/** Section membership of a member, and its bound slot (null when the source has no slot for it). */
export interface MemberBinding {
  membership: SectionMembership;
  bound: BoundSlot | null;
}

/** All member bindings of a page, keyed by `bindingKey(widgetId, controlId)`. */
export type PageBindings = ReadonlyMap<string, MemberBinding>;

/** Inputs the section sources resolve against. */
export interface PageBindingContext {
  savedPresets: Preset[];
  selectedPresetId: string | null;
  fixtures?: readonly RecolorFixture[];
  /** Ids of the active layers ('layer-variants' sections). */
  activeLayerIds?: ReadonlySet<string>;
}

/** Shared empty result (no page / no sections). */
export const EMPTY_PAGE_BINDINGS: PageBindings = new Map();

/**
 * Map key of a member. Distinguishes a canvas-level member (`controlId`
 * undefined) from a twin sub-control exactly like `findSectionFor`'s
 * `m.controlId === controlId` comparison does.
 */
export function bindingKey(widgetId: string, controlId?: string): string {
  return controlId === undefined ? widgetId : `${widgetId}\u0000${controlId}`;
}

/**
 * Resolve every section of a page once. Same semantics as calling
 * `findBoundPreset` for each member: the first section that contains a
 * member wins, the member's slot is `slots[index]` in canvas order, and a
 * member without a slot is still a member (bound = null).
 */
export function resolvePageBindings(page: LivePage, ctx: PageBindingContext): Map<string, MemberBinding> {
  const out = new Map<string, MemberBinding>();
  for (const section of page.sections ?? []) {
    const ordered = orderedSectionMembers(section, page);
    // Resolved lazily: a section whose members all belong to earlier sections is never resolved.
    let slots: ResolvedSlot[] | null = null;
    for (let index = 0; index < ordered.length; index++) {
      const m = ordered[index]!;
      const key = bindingKey(m.widgetId, m.controlId);
      // findSectionFor returns the first section (and the first index) containing the member.
      if (out.has(key)) continue;
      slots ??= resolveSectionSource(section.source, {
        savedPresets: ctx.savedPresets,
        selectedPresetId: ctx.selectedPresetId,
        fixtures: ctx.fixtures ?? [],
        slotCount: ordered.length,
        storedColorVariants: section.colorVariants,
        selectedPresetIds: section.selectedPresetIds,
        layerSlot: section.layerSlot,
        pick: section.pick,
        selectedLayerIds: section.selectedLayerIds,
        activeLayerIds: ctx.activeLayerIds,
        presetOrder: section.presetOrder,
        hiddenPresetIds: section.hiddenPresetIds,
      });
      const membership: SectionMembership = { section, index, total: ordered.length };
      const slot = slots[index];
      out.set(key, {
        membership,
        bound: slot
          ? { membership, preset: slot.preset, colorOverride: slot.colorOverride, label: slot.label, clearsLayerSlot: slot.clearsLayerSlot }
          : null,
      });
    }
  }
  return out;
}

/** Binding of one member, or null when it is in no section. */
export function lookupBinding(bindings: PageBindings, widgetId: string, controlId?: string): MemberBinding | null {
  return bindings.get(bindingKey(widgetId, controlId)) ?? null;
}

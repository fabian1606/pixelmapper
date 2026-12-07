import { computed } from 'vue';
import type { LiveWidget, LivePage } from '~/utils/live/types';
import { useLiveModeStore } from '~/stores/live-mode-store';
import { useLiveBusStore } from '~/stores/live-bus-store';
import { useEngineStore } from '~/stores/engine-store';
import { findSectionFor, resolveSectionSource, memberKey } from '~/utils/live/sections';
import { getPresetMainColor } from '~/utils/engine/preset-color';
import { setActivePreset, pressFlashPreset, releaseFlashPreset } from '~/components/engine/composables/preset-activation';
import { setColorOverride, getEffectiveRGB } from '~/composables/live-ops/color-override-ops';
import type { Preset } from '~/utils/engine/preset-types';
import type { RGB } from '~/utils/live/color-utils';
import type { RecolorFixture } from '~/utils/live/preset-recolor';
import { lookupBinding, type BoundSlot } from '~/utils/live/section-bindings';
import { usePageBindings } from '~/composables/live-ops/use-page-bindings';
import { getPresetNaturalRGB } from '~/utils/live/color-utils';
import { sectionTrigger } from '~/utils/live/button-actions';
import { recordLiveStep } from '~/composables/live-ops/live-history';
import { toggleLayer } from '~/components/engine/composables/layer-activation';
import { layerLitState, layerSlotLit } from '~/composables/live-ops/layer-lit';
import {
  assignLayerOnTarget,
  clearLayerSlotOnTarget,
  pressLayerFlash,
  releaseLayerFlash,
} from '~/composables/live-ops/layer-buttons';

/** Active preset before a toggle section was switched on, per section id (to go back to). */
const presetBeforeSection = new Map<string, string | null>();

/** RGB within ±1 per channel (rounding tolerance from HSV→RGB conversions). */
function rgbEquals(a: RGB | null, b: RGB | null): boolean {
  if (!a || !b) return false;
  return Math.abs(a.r - b.r) <= 1 && Math.abs(a.g - b.g) <= 1 && Math.abs(a.b - b.b) <= 1;
}

// The slot type lives next to the page-wide resolver; re-exported for existing importers.
export type { BoundSlot } from '~/utils/live/section-bindings';

/**
 * Resolve a section-bound slot for a given widget / twin-control. Pure —
 * no reactive subscription. Resolves the whole section per call: fine for a
 * single press, but repaints of many widgets should read the shared
 * `usePageBindings()` map instead (same result, each section resolved once).
 */
export function findBoundPreset(
  page: LivePage,
  widgetId: string,
  controlId: string | undefined,
  savedPresets: Preset[],
  selectedPresetId: string | null,
  fixtures: readonly RecolorFixture[] = [],
  /** Ids of the active layers ('layer-variants' sections); read from the lit state when omitted. */
  activeLayerIds?: ReadonlySet<string>,
): BoundSlot | null {
  const membership = findSectionFor(page, widgetId, controlId);
  if (!membership) return null;
  const slots = resolveSectionSource(membership.section.source, {
    savedPresets,
    selectedPresetId,
    fixtures,
    slotCount: membership.total,
    storedColorVariants: membership.section.colorVariants,
    selectedPresetIds: membership.section.selectedPresetIds,
    layerSlot: membership.section.layerSlot,
    pick: membership.section.pick,
    selectedLayerIds: membership.section.selectedLayerIds,
    // The lit state is only looked up for the one source that needs it.
    activeLayerIds: activeLayerIds
      ?? (membership.section.source === 'layer-variants' ? layerLitState().activeIds : undefined),
    presetOrder: membership.section.presetOrder,
    hiddenPresetIds: membership.section.hiddenPresetIds,
  });
  const slot = slots[membership.index];
  if (!slot) return null;
  return { membership, preset: slot.preset, colorOverride: slot.colorOverride, label: slot.label, clearsLayerSlot: slot.clearsLayerSlot };
}

function setActiveSet(
  liveStore: ReturnType<typeof useLiveModeStore>,
  sectionId: string,
  next: Set<string>,
) {
  const map = new Map(liveStore.activeSectionMembers);
  map.set(sectionId, next);
  liveStore.activeSectionMembers = map;
  // Broadcast latched state so other tabs mirror latched sections.
  // Flash-mode press+release will fire this twice (active + empty); harmless.
  // Deferred to next microtask so the LiveBus dispatch doesn't sit in the
  // synchronous click handler that just kicked off the engine flush.
  const pageId = liveStore.activePageId;
  if (pageId) {
    const keys = Array.from(next);
    queueMicrotask(() => {
      useLiveBusStore().dispatch('section.setActive', {
        pageId,
        sectionId,
        keys,
      });
    });
  }
}

/**
 * Imperatively press / release a section member. Applies the resolved preset
 * and updates the section's runtime active-set per its mode.
 *
 * Returns true if the press was section-handled (caller should skip its own
 * widget-mapping dispatch); false if the widget isn't part of any section.
 */
export function sectionPress(args: {
  widgetId: string;
  controlId?: string;
}): boolean {
  const liveStore = useLiveModeStore();
  const engineStore = useEngineStore();
  const page = liveStore.activePage;
  if (!page) return false;
  const bound = findBoundPreset(
    page,
    args.widgetId,
    args.controlId,
    engineStore.savedPresets,
    engineStore.selectedPresetId,
    engineStore.flatFixtures,
  );
  if (!bound) return false;

  const key = memberKey({ widgetId: args.widgetId, controlId: args.controlId });
  const cur = liveStore.activeSectionMembers.get(bound.membership.section.id) ?? new Set<string>();
  const isAutoColor = bound.membership.section.source === 'color-variants'
    || (bound.membership.section.source as string) === 'auto-color-variants';
  const trigger = sectionTrigger(bound.membership.section);
  const isFlash = trigger === 'hold' || bound.preset.type === 'flash';

  if (bound.clearsLayerSlot || bound.preset.layer) {
    // Layer slots: lit state follows the assignments, not `activeSectionMembers`.
    layerSlotPress(bound, key, trigger);
  } else if (isAutoColor) {
    // Color-variant slots don't switch presets — they override the active preset's base color.
    recordLiveStep();
    setActiveSet(liveStore, bound.membership.section.id, new Set([key]));
    setColorOverride(bound.preset.id, bound.colorOverride ?? null);
  } else if (isFlash) {
    const next = new Set(cur);
    next.add(key);
    setActiveSet(liveStore, bound.membership.section.id, next);
    pressFlashPreset(key, bound.preset.id);
  } else if (trigger === 'toggle' && cur.has(key)) {
    // Pressing the lit button again goes back to the preset from before.
    recordLiveStep();
    setActiveSet(liveStore, bound.membership.section.id, new Set());
    setActivePreset(presetBeforeSection.get(bound.membership.section.id) ?? null);
    presetBeforeSection.delete(bound.membership.section.id);
  } else {
    // press / toggle-on: exactly one member is active, since only one preset can be.
    recordLiveStep();
    if (cur.size === 0) presetBeforeSection.set(bound.membership.section.id, engineStore.selectedPresetId);
    setActiveSet(liveStore, bound.membership.section.id, new Set([key]));
    setActivePreset(bound.preset.id);
  }
  return true;
}

/**
 * Press on a layer slot: the "Preset" slot clears the slot's assignments;
 * a layer slot assigns its layer with the target rule ("press"), toggles it
 * ("toggle") or holds it as a temporary assignment ("hold" / flash layer).
 */
function layerSlotPress(bound: BoundSlot, key: string, trigger: ReturnType<typeof sectionTrigger>): void {
  if (bound.clearsLayerSlot) {
    recordLiveStep();
    clearLayerSlotOnTarget(bound.clearsLayerSlot);
    return;
  }
  if (trigger === 'hold' || bound.preset.type === 'flash') {
    pressLayerFlash(key, bound.preset.id);
    return;
  }
  recordLiveStep();
  if (trigger === 'toggle') toggleLayer(bound.preset.id);
  else assignLayerOnTarget(bound.preset.id);
}

export function sectionRelease(args: {
  widgetId: string;
  controlId?: string;
}): boolean {
  const liveStore = useLiveModeStore();
  const engineStore = useEngineStore();
  const page = liveStore.activePage;
  if (!page) return false;
  const bound = findBoundPreset(page, args.widgetId, args.controlId, engineStore.savedPresets, engineStore.selectedPresetId, engineStore.flatFixtures);
  if (!bound) return false;
  const { section } = bound.membership;
  const isFlash = sectionTrigger(section) === 'hold' || bound.preset.type === 'flash';
  if (bound.clearsLayerSlot || bound.preset.layer) {
    // Only held layers end on release (no-op for anything else).
    releaseLayerFlash(memberKey({ widgetId: args.widgetId, controlId: args.controlId }));
    return true;
  }
  // Press / toggle sections without a flash preset stay latched on release.
  if (!isFlash) return true;
  const key = memberKey({ widgetId: args.widgetId, controlId: args.controlId });
  const cur = liveStore.activeSectionMembers.get(section.id) ?? new Set<string>();
  const next = new Set(cur);
  next.delete(key);
  setActiveSet(liveStore, section.id, next);
  releaseFlashPreset(key);
  return true;
}

/**
 * Reactive wrapper for canvas widgets (LiveButton). Provides label/color/
 * isActive derived from the section, plus press/release.
 */
export function useSectionBinding(args: {
  widget: () => LiveWidget;
  controlId?: () => string | undefined;
}) {
  const liveStore = useLiveModeStore();
  const engineStore = useEngineStore();

  // Shared page-wide resolution: a preset switch no longer re-resolves the section once per button.
  const pageBindings = usePageBindings();
  const bound = computed(() => {
    const w = args.widget();
    return lookupBinding(pageBindings.value, w.id, args.controlId?.())?.bound ?? null;
  });

  const membership = computed(() => bound.value?.membership ?? null);
  const boundPreset = computed(() => bound.value?.preset ?? null);
  const effectiveLabel = computed(() => bound.value?.label ?? boundPreset.value?.name ?? null);
  const effectiveColor = computed(() => {
    // A shared section color (Appearance) wins over the slot's preset color.
    const shared = bound.value?.membership.section.color;
    if (shared) return shared;
    const c = bound.value?.colorOverride;
    if (c) return `rgb(${c.r}, ${c.g}, ${c.b})`;
    return boundPreset.value ? getPresetMainColor(boundPreset.value, useEngineStore().savedPresets) : null;
  });

  const myKey = computed(() => {
    const w = args.widget();
    return memberKey({ widgetId: w.id, controlId: args.controlId?.() });
  });

  const isActive = computed(() => {
    const m = membership.value;
    if (!m) return false;

    // Layer slots: derived from the active assignments (shared computed, one Set lookup).
    const layerLit = bound.value ? layerSlotLit(bound.value) : null;
    if (layerLit !== null) return layerLit;

    // Color-variants slots: derive active-state from the preset's current
    // color, not from the latched activeSectionMembers — preset re-activation
    // drops the override, which automatically un-highlights the slot and
    // re-highlights "Preset (auto)".
    const source = m.section.source as string;
    if (source === 'color-variants' || source === 'auto-color-variants') {
      const preset = boundPreset.value;
      if (!preset) return false;
      // Compare the tracked override (else the natural color) with the slot's
      // color; the "Preset" slot carries the natural color.
      const natural = getPresetNaturalRGB(preset.id, engineStore.savedPresets, engineStore.flatFixtures);
      return rgbEquals(getEffectiveRGB(preset), bound.value?.colorOverride ?? natural);
    }

    return liveStore.activeSectionMembers.get(m.section.id)?.has(myKey.value) ?? false;
  });

  function press() {
    const w = args.widget();
    sectionPress({ widgetId: w.id, controlId: args.controlId?.() });
  }
  function release() {
    const w = args.widget();
    sectionRelease({ widgetId: w.id, controlId: args.controlId?.() });
  }

  return {
    membership,
    boundPreset,
    effectiveLabel,
    effectiveColor,
    isActive,
    press,
    release,
  };
}

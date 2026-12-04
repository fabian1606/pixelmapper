/**
 * Derived lists of the presets panel: the Presets side (presets without
 * `layer`) with their variants, the Layers side (one section per layer
 * kind with the base layers; their variants nest under them, as preset
 * variants do — a variant whose base is gone is hidden like an orphaned
 * preset variant), the active layers, the presets / layers by id with layer
 * content resolved, and how many presets use each layer.
 *
 * All computeds depend on the preset list or the active layers only — never
 * on channel values — so they do not re-run on channel writes.
 */
import { computed, type Ref } from 'vue';
import type { EffectLayer } from '~/utils/effects/types';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { isLayerPreset } from '~/utils/layers/slots';
import { resolvedPresetList, resolvedPresetMap } from '~/utils/layers/resolve';
import { layerUsageCounts } from '~/components/engine/composables/preset-layer-links';
import { suppliedLayerIds } from '~/components/engine/composables/layer-slot-state';

/** Dependencies of the lists. */
export interface PresetListDeps {
  savedPresets: Readonly<Ref<Preset[]>>;
  selectedPresetId: Readonly<Ref<string | null>>;
  activeLayers: Readonly<Ref<readonly LayerAssignment[] | undefined>>;
}

/** Lists for both sides of the panel. */
export function usePresetLists(deps: PresetListDeps) {
  /** Variants by base id, presets and layers apart (one pass per preset list). */
  const variantsByBase = computed(() => {
    const presets = new Map<string, Preset[]>();
    const layers = new Map<string, Preset[]>();
    for (const p of deps.savedPresets.value) {
      if (!p.basePresetId) continue;
      const map = isLayerPreset(p) ? layers : presets;
      const list = map.get(p.basePresetId);
      if (list) list.push(p);
      else map.set(p.basePresetId, [p]);
    }
    return { presets, layers };
  });

  /** Variants of one base preset. */
  function getVariants(baseId: string): Preset[] {
    return variantsByBase.value.presets.get(baseId) ?? [];
  }

  /** Variants of one base layer. */
  function getLayerVariants(baseId: string): Preset[] {
    return variantsByBase.value.layers.get(baseId) ?? [];
  }

  /** Presets side: base presets without `layer`. */
  const basePresets = computed(() =>
    deps.savedPresets.value.filter(p => !p.basePresetId && !isLayerPreset(p)),
  );

  /** Number of presets (with variants) on the Presets side. */
  const presetCount = computed(() => deps.savedPresets.value.filter(p => !isLayerPreset(p)).length);

  /** Layers side: the base layers per kind, in list order (variants nest under them). */
  const layerSections = computed(() => {
    const out: Record<EffectLayer, Preset[]> = { steps: [], motion: [], texture: [] };
    for (const p of deps.savedPresets.value) {
      if (p.layer && isLayerPreset(p) && !p.basePresetId) out[p.layer].push(p);
    }
    return out;
  });

  /** Layers per kind, variants included (section counts, like the preset count). */
  const layerCounts = computed(() => {
    const out: Record<EffectLayer, number> = { steps: 0, motion: 0, texture: 0 };
    for (const p of deps.savedPresets.value) if (p.layer && isLayerPreset(p)) out[p.layer]++;
    return out;
  });

  /** Number of layers on the Layers side. */
  const layerCount = computed(() => {
    const c = layerCounts.value;
    return c.steps + c.motion + c.texture;
  });

  /**
   * Ids of the active layers: those that supply at least one of their slots
   * somewhere — by an assignment or a `source` row of the active preset
   * (E's `suppliedLayerIds`, memoized per presets / assignments / preset).
   */
  const activeLayerIds = computed(() => {
    const id = deps.selectedPresetId.value;
    const active = id ? deps.savedPresets.value.find(p => p.id === id) ?? null : null;
    return suppliedLayerIds(deps.activeLayers.value ?? [], deps.savedPresets.value, active);
  });

  /** True while any layer is assigned (dot on the `Layers` switch). */
  const hasActiveLayers = computed(() => (deps.activeLayers.value?.length ?? 0) > 0);

  /**
   * Presets and layers by id with layer content resolved (variants merged
   * over their base; memoized per preset list). For lookups and display
   * (`source` rows, glyphs, content rows) — commands take the stored preset.
   */
  const presetById = computed(() => resolvedPresetMap(deps.savedPresets.value));

  /** The preset list with layer content resolved (slot menu choices). */
  const resolvedPresets = computed(() => resolvedPresetList(deps.savedPresets.value));

  /**
   * Layer id → number of presets referencing it (usage count of a layer
   * entry). E's `layerUsageCounts` is memoized on the array identity; the
   * computed only re-runs when the preset list is replaced.
   */
  const layerUsage = computed(() => layerUsageCounts(deps.savedPresets.value));

  /** Base id of the active preset (opens its accordion entry). */
  const activeBaseId = computed(() => {
    const id = deps.selectedPresetId.value;
    if (!id) return null;
    const p = deps.savedPresets.value.find(x => x.id === id);
    return p?.basePresetId || p?.id || null;
  });

  return {
    getVariants,
    getLayerVariants,
    basePresets,
    presetCount,
    layerSections,
    layerCounts,
    layerCount,
    activeLayerIds,
    hasActiveLayers,
    presetById,
    resolvedPresets,
    layerUsage,
    activeBaseId,
  };
}

/** Return type of `usePresetLists`. */
export type PresetLists = ReturnType<typeof usePresetLists>;

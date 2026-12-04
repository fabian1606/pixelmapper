/**
 * Layers-side state of the presets panel (moved out of `PresetsSidebar.vue`):
 * the open accordion entry, layer editing (overwrite, "Create Variant"),
 * the content-row click, and the rules that open an entry:
 *
 * - applying a layer or variant (also from elsewhere) opens its family, as
 *   activating a preset opens its entry on the Presets side;
 * - a jump to a variant opens its base, so the highlighted variant shows.
 *
 * `overwriteShortcut` is the panel's `design.overwritePreset` handler.
 */
import { ref, watch, type Ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Effect } from '~/utils/effects/types';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerFixtureId } from '~/utils/layers/types';
import type { LayerContentRow } from './layer-content-rows';
import type { LayerJump } from './use-layer-jump';
import type { PanelSide } from './use-panel-side';
import type { PresetLists } from './use-preset-lists';
import type { PresetRename } from './use-preset-rename';
import { useLayerEdit } from './use-layer-edit';
import { useLayerFocus } from './use-layer-focus';

/** Dependencies of the Layers side. */
export interface LayersSideDeps {
  savedPresets: Ref<Preset[]>;
  activeLayers: Readonly<Ref<readonly LayerAssignment[] | undefined>>;
  unsavedChanges: Readonly<Ref<readonly PresetCategory[]>>;
  allFixtures: () => readonly Fixture[];
  effects: () => readonly Effect[];
  history: { execute(command: Command): void };
  rename: PresetRename;
  lists: PresetLists;
  side: Ref<PanelSide>;
  layerJump: LayerJump;
  /** Selects fixtures (the panel's `selectFixtures` emit). */
  selectFixtures: (ids: LayerFixtureId[]) => void;
  /** Preset overwrite (the shortcut's behaviour outside the Layers side). */
  overwriteActivePreset: () => void;
}

/** Layers-side state bound to the panel. */
export function useLayersSide(deps: LayersSideDeps) {
  /** Accordion entry (base layer id) that is open on the Layers side (single-open). */
  const openLayer = ref<string | undefined>(undefined);

  const layerEdit = useLayerEdit(deps);
  const layerFocus = useLayerFocus({
    isActive: id => deps.lists.activeLayerIds.value.has(id),
    selectFixtures: deps.selectFixtures,
  });

  /** Id of the base layer of `id` (a variant's root; the id itself otherwise). */
  function layerBaseId(id: string): string | undefined {
    const p = deps.savedPresets.value.find(x => x.id === id);
    return p ? p.basePresetId || p.id : undefined;
  }

  // Applying a layer or variant opens its family.
  watch(deps.lists.activeLayerIds, (next, prev) => {
    const added = [...next].find(id => !prev?.has(id));
    const baseId = added ? layerBaseId(added) : undefined;
    if (baseId && openLayer.value !== baseId) openLayer.value = baseId;
  });

  // A jump to a variant opens its base.
  watch(() => deps.layerJump.highlightedId.value, (id) => {
    const baseId = id ? layerBaseId(id) : undefined;
    if (baseId && baseId !== id) openLayer.value = baseId;
  });

  /** Content row of a layer / variant: apply if needed, select its fixtures, show the element. */
  function onLayerContentClick(layer: Preset, row: LayerContentRow) {
    layerFocus.focusLayerElement(layer.id, row);
  }

  /**
   * "Overwrite" shortcut: on the Layers side the open layer (or its active
   * variant) / the only applied layer with unsaved slot changes; otherwise
   * the active preset, as before.
   */
  function overwriteShortcut() {
    if (deps.side.value === 'layers' && layerEdit.overwriteCurrent(openLayer.value)) return;
    deps.overwriteActivePreset();
  }

  return { openLayer, layerEdit, onLayerContentClick, overwriteShortcut };
}

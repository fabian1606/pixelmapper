/**
 * Shared state of the presets panel, provided by `PresetsSidebar.vue` to its
 * list components (avoids threading a dozen props and emits through every
 * level). Created once per panel mount.
 */
import { inject, type ComputedRef, type InjectionKey, type Ref } from 'vue';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { PresetRename } from './use-preset-rename';
import type { PresetActions } from './use-preset-actions';
import type { LayerActions } from './use-layer-actions';
import type { PresetLists } from './use-preset-lists';
import type { LayerSave } from './use-layer-save';
import type { SlotMenu } from './use-slot-menu';
import type { LayerJump } from './use-layer-jump';
import type { LayerEdit } from './use-layer-edit';
import type { LayerContentRow } from './layer-content-rows';

/** Everything the list components need. */
export interface PresetPanelContext {
  selectedPresetId: Ref<string | null>;
  hasUnsaved: ComputedRef<boolean>;
  /** Overwrite / "Create Variant" of the active preset: unsaved changes or layers on top that change its look. */
  canSaveActive: ComputedRef<boolean>;
  /** Accordion entry that is open on the Presets side. */
  openPreset: Ref<string | undefined>;
  /** Accordion entry (base layer id) that is open on the Layers side. */
  openLayer: Ref<string | undefined>;
  rename: PresetRename;
  actions: PresetActions;
  layerActions: LayerActions;
  lists: PresetLists;
  layerSave: LayerSave;
  /** Overwrite / "Create Variant" of layer entries. */
  layerEdit: LayerEdit;
  /** Slot menu of the rows of an expanded preset. */
  slotMenu: SlotMenu;
  /** Jump to a layer, highlight, collapsed variants of the Layers side. */
  layerJump: LayerJump;
  /** Opens the context menu of a preset or layer entry. */
  openContextMenu: (e: MouseEvent, preset: Preset) => void;
  /**
   * Click on a row inside an expanded preset: a linked row jumps to its
   * layer; any other row activates the preset, selects + opens the tab.
   */
  onPresetRowClick: (row: PresetCategory, preset: Preset) => void;
  /**
   * Click on a content row of an expanded layer or variant: applies it if
   * needed, selects its fixtures and shows the element in the properties
   * panel (canvas handles).
   */
  onLayerContentClick: (layer: Preset, row: LayerContentRow) => void;
}

/** Injection key of the panel context. */
export const PRESET_PANEL_CONTEXT: InjectionKey<PresetPanelContext> = Symbol('presetPanelContext');

/** Reads the panel context (throws outside the panel: a wiring bug). */
export function usePresetPanelContext(): PresetPanelContext {
  const ctx = inject(PRESET_PANEL_CONTEXT, null);
  if (!ctx) throw new Error('usePresetPanelContext: used outside PresetsSidebar');
  return ctx;
}

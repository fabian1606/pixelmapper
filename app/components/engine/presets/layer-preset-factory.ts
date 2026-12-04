/**
 * Building and saving layer presets (preset-layers plan §4.2), shared by the
 * `+` of a Layers section, the slot menu's "Save as layer" and the effect
 * panel's change bar, and layer variants ("Create Variant" of a layer entry,
 * "Save as variant" of the change bar). A variant stores only a patch
 * against its root layer (`buildLayerVariant`).
 */
import type { Ref } from 'vue';
import type { EffectLayer } from '~/utils/effects/types';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerContent } from '~/utils/layers/types';
import { suggestLayerName } from '~/utils/layers/naming';
import { buildLayerVariant, layerVariantsOf } from '~/utils/layers/variants';
import { setLayerAssignment } from '~/components/engine/composables/layer-activation';
import { newPrefixedId } from '~/utils/ids';
import { SaveLayerPresetCommand } from './save-layer-preset-command';

/** Names of the saved layers of one kind (collision check for naming). */
export function takenLayerNames(presets: readonly Preset[], layer: EffectLayer): string[] {
  return presets.filter(p => p.layer === layer).map(p => p.name);
}

/**
 * A new layer preset from abstracted content, named from the content (UX
 * rule O4) unless `taken` already holds that name.
 */
export function buildLayerPreset(layer: EffectLayer, content: LayerContent, taken: readonly string[]): Preset {
  return {
    id: newPrefixedId('preset'),
    name: suggestLayerName(content, taken),
    createdAt: new Date().toISOString(),
    categories: [],
    layer,
    content,
  };
}

/** Root layer id of a layer or variant (variants nest under their root, like preset variants). */
export function layerRootId(layer: Preset): string {
  return layer.basePresetId || layer.id;
}

/**
 * A new variant of `base` (its root when `base` is a variant) whose content
 * is `content`, named "Variant n" like preset variants. Null when the root
 * cannot take the content (unknown, other slot).
 */
export function createLayerVariant(base: Preset, content: LayerContent, presets: readonly Preset[]): Preset | null {
  const rootId = layerRootId(base);
  return buildLayerVariant({
    base,
    content,
    allPresets: presets,
    id: newPrefixedId('preset'), // UUID (ADR 0004 D6)
    name: `Variant ${layerVariantsOf(rootId, presets).length + 1}`,
    createdAt: new Date().toISOString(),
  });
}

/** Save command of one layer preset; undo drops the layer's assignments again. */
export function saveLayerPresetCommand(preset: Preset, savedPresets: Ref<Preset[]>): SaveLayerPresetCommand {
  return new SaveLayerPresetCommand(
    preset,
    () => savedPresets.value,
    (presets) => { savedPresets.value = presets; },
    (id) => setLayerAssignment(id, null),
  );
}

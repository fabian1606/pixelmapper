/**
 * Pure helpers for the slots of an expanded preset (preset-layers plan
 * phases 3–4): the slot a row fills, the layers the slot menu offers and the
 * usage text of a layer entry.
 */
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerSlot } from '~/utils/layers/types';
import { fillsSlot } from '~/utils/layers/slots';
import { layerOfRow } from './preset-rows';

/** The slot (layer kind + category) a preset row fills. */
export function slotOfRow(row: PresetCategory): LayerSlot {
  return { layer: layerOfRow(row), category: row.type };
}

/**
 * Layers that can fill `slot` (a part of that kind + category): base layers in list
 * order, each followed by its variants (the slot menu indents those).
 * Pass the resolved preset list (`resolvedPresetList`): a variant's slot
 * comes from its resolved content; a variant whose base is gone resolves to
 * no content and is not offered.
 */
export function slotLayerChoices(presets: readonly Preset[], slot: LayerSlot): Preset[] {
  const fits = presets.filter(p => !!p.layer && fillsSlot(p, slot));
  const bases = fits.filter(p => !p.basePresetId);
  const baseIds = new Set(bases.map(p => p.id));
  const out: Preset[] = [];
  for (const base of bases) {
    out.push(base);
    for (const v of fits) if (v.basePresetId === base.id) out.push(v);
  }
  // Variants of a base that fits no more (another slot) still stand on their own.
  for (const v of fits) if (v.basePresetId && !baseIds.has(v.basePresetId)) out.push(v);
  return out;
}

/** "1 preset", "n presets"; empty while no preset uses the layer. */
export function usageText(count: number): string {
  if (count <= 0) return '';
  return count === 1 ? '1 preset' : `${count} presets`;
}

/** "used in 1 preset" / "used in n presets" / "not used in any preset" (change bar). */
export function usedInText(count: number): string {
  return count <= 0 ? 'not used in any preset' : `used in ${usageText(count)}`;
}

/** Message of the delete confirmation of a layer that presets use. */
export function deleteLayerMessage(name: string, count: number): string {
  const which = count === 1 ? '1 preset uses' : `${count} presets use`;
  const them = count === 1 ? 'it' : 'them';
  return `${which} "${name}". Its content will be copied into ${them}, so they keep looking the same.`;
}

/**
 * True when `presetId` is the active preset or the base of the active
 * variant (a variant resolves over its base, so a base change shows too).
 */
export function isInActiveChain(presetId: string, activeId: string | null, presets: readonly Preset[]): boolean {
  if (!activeId) return false;
  if (activeId === presetId) return true;
  return presets.find(p => p.id === activeId)?.basePresetId === presetId;
}

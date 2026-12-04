/**
 * Presets and layers, layer content (preset-layers plan §10 A): public API.
 * Pure functions, no stores; they run on preset activation and on save,
 * never per frame.
 */
export type * from './types';
export { isLayerPreset, layerSlotsOf, layerCategoriesOf, fillsSlot, assignLayer, unassignLayer, resolveLayerTarget } from './slots';
export type { LayerTargetArgs } from './slots';
export { abstractLayer } from './abstract';
export type { AbstractLayerArgs } from './abstract';
export { materializeLayer } from './materialize';
export { suggestLayerName, colorName } from './naming';
export {
  MIN_FRAME_SIZE,
  frameOfFixtures,
  createFrameResolver,
  pointToFrame,
  pointFromFrame,
  mapEffect,
} from './frame';
export type { LayerFrame, FrameResolver, FrameDirection } from './frame';
export { materializedEffectId } from './layer-ids';

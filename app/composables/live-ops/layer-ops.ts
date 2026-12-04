import { registerLiveOp } from '~/stores/live-bus-store';
import { setActiveLayers } from '~/components/engine/composables/layer-activation';
import { cloneLayerAssignments } from '~/utils/engine/serialize';
import type { LayerAssignment } from '~/utils/layers/types';

/** Payload of `layers.set`: the whole assignment list (absolute, like `preset.set`). */
interface LayersSetPayload { assignments: LayerAssignment[]; }

/**
 * Single op for "the active layer assignments changed" (preset-layers plan
 * §7) — carries the new `activeLayers`. Applied without re-broadcasting /
 * re-persisting: the originating client already did both.
 */
registerLiveOp<LayersSetPayload>('layers.set', {
  scope: 'shared',
  throttle: 'immediate',
  persistent: true,
  apply: ({ assignments }) => {
    setActiveLayers(cloneLayerAssignments(assignments), { broadcast: false, persist: false });
  },
});

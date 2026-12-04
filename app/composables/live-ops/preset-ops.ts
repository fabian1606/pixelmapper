import { registerLiveOp } from '~/stores/live-bus-store';
import { setActivePreset, pressFlashPreset, releaseFlashPreset } from '~/components/engine/composables/preset-activation';
import { setActiveState } from '~/components/engine/composables/layer-activation';
import { cloneLayerAssignments } from '~/utils/engine/serialize';
import type { LayerAssignment } from '~/utils/layers/types';

interface PresetSetPayload {
  presetId: string | null;
  /**
   * The layer assignments that go with the preset (`setActiveState`, Step
   * back): preset and layers switch in one transition. Absent = the usual
   * preset switch (slots the preset fills are cleared).
   */
  assignments?: LayerAssignment[];
}

/**
 * Single op for "the active preset changed" — carries the new `selectedPresetId`
 * (or null for deactivation). Applied without re-broadcasting / re-persisting:
 * the originating client already did both.
 */
registerLiveOp<PresetSetPayload>('preset.set', {
  scope: 'shared',
  throttle: 'immediate',
  persistent: true,
  apply: ({ presetId, assignments }) => {
    if (Array.isArray(assignments)) setActiveState(presetId, cloneLayerAssignments(assignments), { broadcast: false, persist: false });
    else setActivePreset(presetId, { broadcast: false, persist: false });
  },
});

interface FlashPressPayload { key: string; presetId: string; }
interface FlashReleasePayload { key: string; }

registerLiveOp<FlashPressPayload>('flash.press', {
  scope: 'shared',
  throttle: 'immediate',
  apply: ({ key, presetId }) => { pressFlashPreset(key, presetId); },
});

registerLiveOp<FlashReleasePayload>('flash.release', {
  scope: 'shared',
  throttle: 'immediate',
  apply: ({ key }) => { releaseFlashPreset(key); },
});

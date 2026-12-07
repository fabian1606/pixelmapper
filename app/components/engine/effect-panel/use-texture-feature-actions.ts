/**
 * Edits of the selected texture in the Texture tab (texture package
 * 2026-12): preset, param faders, wave rate, unit / cell shape, sparkle
 * mode, wave shape / offset. Every choice is one undo step
 * (`active.update`); faders preview while dragged and commit one step on
 * release through the caller's ONE `scrub` state (rule 10).
 */
import { computed } from 'vue';
import type { ComputedRef } from 'vue';
import { TEXTURE_DEFAULT_PARAMS } from '~/utils/effects/defaults';
import { updateTexture } from '~/utils/effects/effect-edits';
import { patchTexture, setSparkleMode, setTextureCellShape, setTextureUnit, setWaveOffset, setWaveShape } from '~/utils/effects/texture-edits';
import type { SparkleMode, Texture, TextureCellShape, TextureUnit, Vec2, WaveOffset, WaveShape } from '~/utils/effects/types';
import type { SpeedConfig } from '~/utils/engine/types';
import { boundFace } from '~/utils/views/bound-views';
import { fixtureFacePoint } from '~/utils/views/view-faces';
import { TEXTURE_KINDS } from './element-kinds';
import { DEFAULT_RANDOM_AMOUNT } from './texture-feature-options';
import { matchTexturePreset, presetPatch, texturePresets } from './texture-presets';
import type { useEffectPanelActions } from './use-effect-panel-actions';

/** The panel actions this composable shares with its caller (one scrub state). */
type PanelActions = Pick<ReturnType<typeof useEffectPanelActions>, 'active' | 'scrub'>;

/**
 * Feature actions on the selected texture `current`; `layerMode` = the
 * texture layer's unit (beats / time: wave rate, preset rates).
 */
export function useTextureFeatureActions(
  current: ComputedRef<Texture | null>,
  layerMode: ComputedRef<SpeedConfig['mode']>,
  actions: PanelActions,
) {
  const { active, scrub } = actions;

  /** Kind label of the selected texture (group heading, undo labels). */
  const kindLabel = computed(() => (current.value ? TEXTURE_KINDS[current.value.kind].label : ''));

  /** Preset the selected texture shows, or null ("Custom"). */
  const presetId = computed(() => (current.value
    ? matchTexturePreset(current.value, TEXTURE_DEFAULT_PARAMS[current.value.kind])
    : null));

  /** The effect's heads in the texture's own face (new grids, arrows and areas sit on them). */
  function facePoints(t: Texture): Vec2[] {
    const face = boundFace(t);
    return active.fixtures.value.map(f => fixtureFacePoint(f, face));
  }

  /** Runs `edit` on the selected texture as one undo step. */
  function edit(mutator: (t: Texture) => Parameters<typeof active.update>[0], label: string) {
    const t = current.value;
    if (t) active.update(mutator(t), label);
  }

  /** Preset: applies its patch as one undo step ("Change Noise Preset" etc.). */
  function setPreset(id: string) {
    const t = current.value;
    const preset = t ? texturePresets(t.kind).find(p => p.id === id) : undefined;
    if (!t || !preset) return;
    const patch = presetPatch(t, preset, facePoints(t), layerMode.value);
    active.update(e => patchTexture(e, t.id, patch), `Change ${kindLabel.value} Preset`);
  }

  /** One param fader: previews while dragged (the caller ends the scrub). */
  function setParam(key: string, value: number) {
    const t = current.value;
    if (t) scrub.value(e => updateTexture(e, t.id, { params: { ...t.params, [key]: value } }), `Change ${kindLabel.value}`);
  }

  /** Wave rate (in the layer's unit): one undo step. */
  function setRate(value: number) {
    if (Number.isFinite(value)) edit(t => e => updateTexture(e, t.id, { params: { ...t.params, rate: value } }), 'Change Wave Rate');
  }

  /** Unit (Cells creates a default grid over the rig). */
  function setUnit(unit: TextureUnit) {
    edit(t => e => setTextureUnit(e, t.id, unit, facePoints(t)), 'Change Unit');
  }

  /** Cell shape of the Cells unit. */
  function setCellShape(shape: TextureCellShape) {
    edit(t => e => setTextureCellShape(e, t.id, shape, facePoints(t)), 'Change Cell Shape');
  }

  /** Sparkle mode (Flash · Dropout). */
  function setMode(mode: SparkleMode) {
    edit(t => e => setSparkleMode(e, t.id, mode), 'Change Sparkle Mode');
  }

  /** Wave shape (Hard · Soft · Pump). */
  function setShape(shape: WaveShape) {
    edit(t => e => setWaveShape(e, t.id, shape), 'Change Wave Shape');
  }

  /**
   * Wave offset (Direction creates a default arrow). Random without any
   * scatter starts at `DEFAULT_RANDOM_AMOUNT`, else it would look like None.
   */
  function setOffset(offset: WaveOffset) {
    edit(t => (e) => {
      const next = setWaveOffset(e, t.id, offset, facePoints(t));
      if (offset !== 'random' || (t.params.scatter ?? 0) > 0) return next;
      return updateTexture(next, t.id, { params: { ...t.params, scatter: DEFAULT_RANDOM_AMOUNT } });
    }, 'Change Wave Offset');
  }

  return { kindLabel, presetId, facePoints, setPreset, setParam, setRate, setUnit, setCellShape, setMode, setShape, setOffset };
}

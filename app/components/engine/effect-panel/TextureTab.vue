<script setup lang="ts">
/**
 * Texture tab (approved UX 3B, Phase 5 X-A / A-A, texture package 2026-12).
 * Empty layer: E-B empty state ("Add Noise" adds noise over the whole
 * section and selects it). Otherwise: TIMING → TEXTURES (chips; "+" adds
 * Noise; Sparkle and Wave come from the toolbar) → for the selected texture
 * the kind's group starts with its preset ("Custom" when a value deviates)
 * and ends with Unit (+ Cell shape for Cells):
 * - Noise: NOISE (Preset, Unit) → STRENGTH → SHAPE (Frequency, Variation,
 *   Hardness) → More (Coherence, Drift with patches, Sync, Anchor);
 * - Sparkle: SPARKLE (Preset, Mode, Density, Decay, Unit) → STRENGTH →
 *   More (Anchor);
 * - Wave (kind `strobe`): WAVE (Preset, Shape, Rate, Flash for Hard,
 *   Offset, Amount for Random, Unit) → STRENGTH → More (Anchor).
 * STRENGTH also holds Blend when another texture runs at the same time in
 * another timeline row. More opens by itself when a value inside differs
 * from its default. Spatial settings (arrow, cell grid) live on the canvas.
 */
import { computed } from 'vue';
import { Waves } from 'lucide-vue-next';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import { areaOverFixtures, setTextureAnchor, updateTexture } from '~/utils/effects/effect-edits';
import { ELEMENT_BLEND_OPTIONS, elementBlend, overlapsOtherRow } from '~/utils/effects/element-blend';
import type { CurvePoint, ElementBlend, Playback, TextureAnchor } from '~/utils/effects/types';
import type { SpeedConfig } from '~/utils/engine/types';
import LayerTimingRow from './LayerTimingRow.vue';
import ElementChips from './ElementChips.vue';
import type { ElementChip } from './ElementChips.vue';
import EmptyLayerState from './EmptyLayerState.vue';
import StrengthCurveEditor from './StrengthCurveEditor.vue';
import PanelGroup from './PanelGroup.vue';
import PanelSelectRow from './PanelSelectRow.vue';
import MoreSection from './MoreSection.vue';
import TexturePresetSelect from './TexturePresetSelect.vue';
import TextureUnitRows from './TextureUnitRows.vue';
import SparkleRows from './SparkleRows.vue';
import WaveRows from './WaveRows.vue';
import { PANEL_FADER_FILL, TEXTURE_KINDS } from './element-kinds';
import { spanLabels } from './span-labels';
import { TEXTURE_FADERS, anchorOptions, moreDiffers, moreFaders, paramValue } from './texture-options';
import { useEffectPanelActions } from './use-effect-panel-actions';
import { useTextureFeatureActions } from './use-texture-feature-actions';

const emit = defineEmits<{ 'dropdown-open-change': [boolean] }>();

const { active, editor, selectedId, addNoise, deleteSelected, setTiming, scrub } = useEffectPanelActions();

const texture = computed(() => active.effect.value?.texture ?? null);
const items = computed(() => texture.value?.items ?? []);
const selected = selectedId('texture');
const current = computed(() => items.value.find(t => t.id === selected.value) ?? null);
/** Unit of the texture layer (wave rate in beats or Hz). */
const mode = computed(() => texture.value?.timing.speed.mode ?? 'beat');

// Feature edits share this tab's ONE scrub state (one fader drag = one undo step).
const features = useTextureFeatureActions(current, mode, { active, scrub });
const { kindLabel, presetId, setParam } = features;

/** Chips: kind icon + number. */
const chips = computed<ElementChip[]>(() => items.value.map((t, i) => ({
  id: t.id,
  icon: TEXTURE_KINDS[t.kind].icon,
  title: `${TEXTURE_KINDS[t.kind].label} ${i + 1}`,
})));

/** Bar.Beat labels of the selected texture's span. */
const labels = computed(() => (texture.value && current.value
  ? spanLabels(texture.value.timing, current.value.start, current.value.end)
  : null));

/** Anchors offered ("On the front" needs motion). */
// Motion is its own effect now: any motion on the selection offers the motion anchor.
const anchors = computed(() => anchorOptions(active.groups.value.motion.some(e => e.motion.items.length > 0), current.value?.anchor ?? 'progress'));

// ── Timing ────────────────────────────────────────────────────────────────

/** Length/offset/mode change (a unit switch resets strobe rates). */
function setLength(speed: SpeedConfig) {
  if (texture.value) setTiming('texture', { ...texture.value.timing, speed });
}

/** Playback change. */
function setPlayback(playback: Playback) {
  if (texture.value) setTiming('texture', { ...texture.value.timing, playback });
}

// ── Texture fields ────────────────────────────────────────────────────────

/** Anchor: one undo step ("In an area" shows its rectangle right away). */
function setAnchor(anchor: TextureAnchor) {
  const t = current.value;
  if (!t || t.anchor === anchor) return;
  // "In an area" starts on the right half of the rig, not the whole stage.
  // In the texture's own face (the area lives in that projection).
  const area = areaOverFixtures(features.facePoints(t));
  active.update(e => setTextureAnchor(e, t.id, anchor, area), 'Change Anchor');
}

/** Blend shows while another texture runs at the same time in another row. */
const showBlend = computed(() => !!current.value && overlapsOtherRow(items.value, current.value));

/** Blend against the rows below: one undo step. */
function setBlend(blend: ElementBlend) {
  const t = current.value;
  if (t) active.update(e => updateTexture(e, t.id, { blend }), 'Change Blend');
}

/** Strength curve drag preview. */
function previewCurve(strengthCurve: CurvePoint[]) {
  const id = selected.value;
  if (id) active.preview(e => updateTexture(e, id, { strengthCurve }));
}

/** Strength curve add/delete point: one undo step. */
function updateCurve(strengthCurve: CurvePoint[]) {
  const id = selected.value;
  if (id) active.update(e => updateTexture(e, id, { strengthCurve }), 'Change Strength Curve');
}
</script>

<template>
  <div class="flex flex-col gap-3" data-texture-tab>
    <EmptyLayerState
      v-if="items.length === 0"
      :icon="Waves"
      text="Add Noise, Sparkle or Wave to make the value come alive."
      action-label="Add Noise"
      @action="addNoise"
    />
    <template v-else-if="texture">
      <PanelGroup title="Timing">
        <LayerTimingRow
          :length="texture.timing.speed"
          :playback="texture.timing.playback"
          @update:length="setLength"
          @update:playback="setPlayback"
          @dropdown-open-change="v => emit('dropdown-open-change', v)"
        />
      </PanelGroup>
      <PanelGroup title="Textures">
        <ElementChips
          :chips="chips"
          :selected-id="selected"
          :can-delete="!!selected"
          add-title="Add Noise"
          delete-title="Delete Texture"
          @select="id => editor.select('texture', id)"
          @add="addNoise"
          @delete="deleteSelected('texture')"
        />
      </PanelGroup>

      <template v-if="current">
        <!-- First group: the kind's preset, its rows, then the unit -->
        <PanelGroup :title="kindLabel">
          <TexturePresetSelect
            :kind="current.kind"
            :preset-id="presetId"
            @select="features.setPreset"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
          <SparkleRows
            v-if="current.kind === 'sparkle'"
            :texture="current"
            @set-mode="features.setMode"
            @fader-start="scrub.start()"
            @fader="setParam"
            @fader-end="scrub.end(`Change ${kindLabel}`)"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
          <WaveRows
            v-else-if="current.kind === 'strobe'"
            :texture="current"
            :mode="mode"
            @set-shape="features.setShape"
            @set-rate="features.setRate"
            @set-offset="features.setOffset"
            @fader-start="scrub.start()"
            @fader="setParam"
            @fader-end="scrub.end(`Change ${kindLabel}`)"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
          <TextureUnitRows
            :texture="current"
            @set-unit="features.setUnit"
            @set-cell-shape="features.setCellShape"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
        </PanelGroup>

        <PanelGroup title="Strength">
          <StrengthCurveEditor
            :model-value="current.strengthCurve"
            :start-label="labels?.start"
            :end-label="labels?.end"
            :length-label="labels?.length"
            @preview="previewCurve"
            @commit="active.commitPreview('Change Strength Curve')"
            @cancel="active.cancelPreview()"
            @update="updateCurve"
          />
          <PanelSelectRow
            v-if="showBlend"
            label="Blend"
            :model-value="elementBlend('texture', current)"
            :options="[...ELEMENT_BLEND_OPTIONS.texture]"
            @update="v => setBlend(v as ElementBlend)"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
        </PanelGroup>

        <PanelGroup v-if="current.kind === 'noise'" title="Shape">
          <Replaceable
            v-for="f in TEXTURE_FADERS.noise.main"
            :key="f.key"
            name="pm.fader"
            :color="PANEL_FADER_FILL"
            :label="f.label"
            unit="%"
            :min="0"
            :max="1"
            :model-value="paramValue(current, f.key)"
            @scrub-start="scrub.start()"
            @update:model-value="(v: number) => setParam(f.key, v)"
            @scrub-end="scrub.end('Change Noise')"
          />
        </PanelGroup>

        <MoreSection :key="current.id" :auto-open="moreDiffers(current)">
          <Replaceable
            v-for="f in moreFaders(current)"
            :key="f.key"
            name="pm.fader"
            :color="PANEL_FADER_FILL"
            :label="f.label"
            unit="%"
            :min="0"
            :max="1"
            :model-value="paramValue(current, f.key)"
            @scrub-start="scrub.start()"
            @update:model-value="(v: number) => setParam(f.key, v)"
            @scrub-end="scrub.end(`Change ${kindLabel}`)"
          />
          <PanelSelectRow
            label="Anchor"
            :model-value="current.anchor"
            :options="anchors"
            @update="v => setAnchor(v as TextureAnchor)"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
        </MoreSection>
      </template>
    </template>
  </div>
</template>

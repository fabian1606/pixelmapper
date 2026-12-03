<script setup lang="ts">
/**
 * Texture tab (approved UX 3B, Phase 5 X-A / A-A). Empty layer: E-B empty
 * state ("Add Noise" adds noise over the whole section and selects it).
 * Otherwise: TIMING → TEXTURES (chips; "+" adds Noise; Sparkle and Strobe
 * come from the toolbar) → for the selected texture:
 * - Noise: NOISE (preset, "Custom" when a param deviates) → STRENGTH →
 *   SHAPE (Frequency, Variation, Hardness) → More (Coherence, Sync, Anchor);
 * - Sparkle: SPARKLE (Density, Decay) → STRENGTH → More (Anchor);
 * - Strobe: STROBE (Rate in beats, Hz in time mode; Flash) → STRENGTH →
 *   More (Scatter, Anchor).
 * STRENGTH also holds Blend when another texture runs at the same time in
 * another timeline row. More opens by itself when a value inside differs from its
 * default.
 */
import { computed } from 'vue';
import { Waves } from 'lucide-vue-next';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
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
import { PANEL_FADER_FILL, TEXTURE_KINDS } from './element-kinds';
import { NOISE_PRESETS, matchNoisePreset } from './noise-presets';
import { spanLabels } from './span-labels';
import { TEXTURE_FADERS, anchorOptions, moreDiffers, paramValue, strobeRate, strobeRateLabel, strobeRateOptions, strobeRateUnit } from './texture-options';
import { useEffectPanelActions } from './use-effect-panel-actions';
import { fixtureFacePoint } from '~/utils/views/view-faces';
import { boundFace } from '~/utils/views/bound-views';

const emit = defineEmits<{ 'dropdown-open-change': [boolean] }>();

const { active, editor, selectedId, addNoise, deleteSelected, setTiming, scrub } = useEffectPanelActions();

const texture = computed(() => active.effect.value?.texture ?? null);
const items = computed(() => texture.value?.items ?? []);
const selected = selectedId('texture');
const current = computed(() => items.value.find(t => t.id === selected.value) ?? null);
/** Kind label of the selected texture (group heading, undo labels). */
const kindLabel = computed(() => (current.value ? TEXTURE_KINDS[current.value.kind].label : ''));

/** Chips: kind icon + number. */
const chips = computed<ElementChip[]>(() => items.value.map((t, i) => ({
  id: t.id,
  icon: TEXTURE_KINDS[t.kind].icon,
  title: `${TEXTURE_KINDS[t.kind].label} ${i + 1}`,
})));

/** Preset of the selected noise, or null = "Custom". */
const presetId = computed(() => (current.value ? matchNoisePreset(current.value.params) : null));

/** Bar.Beat labels of the selected texture's span. */
const labels = computed(() => (texture.value && current.value
  ? spanLabels(texture.value.timing, current.value.start, current.value.end)
  : null));

/** Unit of the texture layer (strobe rate in beats or Hz). */
const mode = computed(() => texture.value?.timing.speed.mode ?? 'beat');
const rateOptions = computed(() => strobeRateOptions(mode.value).map(o => ({ value: String(o.value), label: o.label })));
const rate = computed(() => (current.value ? strobeRate(current.value, mode.value) : 0));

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

/** Noise preset: sets all five params (other params like `rate` stay). */
function setPreset(id: string) {
  const preset = NOISE_PRESETS.find(p => p.id === id);
  const t = current.value;
  if (!preset || !t) return;
  active.update(e => updateTexture(e, t.id, { params: { ...t.params, ...preset.params }, presetId: preset.id }), 'Change Noise Preset');
}

/** One param fader: previews while dragging. */
function setParam(key: string, value: number) {
  const t = current.value;
  if (!t) return;
  scrub.value(e => updateTexture(e, t.id, { params: { ...t.params, [key]: value } }), `Change ${kindLabel.value}`);
}

/** Strobe rate (in the layer's unit): one undo step. */
function setRate(value: number) {
  const t = current.value;
  if (t && Number.isFinite(value)) active.update(e => updateTexture(e, t.id, { params: { ...t.params, rate: value } }), 'Change Strobe Rate');
}

/** Anchor: one undo step ("In an area" shows its rectangle right away). */
function setAnchor(anchor: TextureAnchor) {
  const t = current.value;
  if (!t || t.anchor === anchor) return;
  // "In an area" starts on the right half of the rig, not the whole stage.
  // In the texture's own face (the area lives in that projection).
  const face = boundFace(t);
  const area = areaOverFixtures(active.fixtures.value.map(f => fixtureFacePoint(f, face)));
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
      text="Add Noise, Sparkle or Strobe to make the value come alive."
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
        <!-- First group: the kind with its main choice -->
        <PanelGroup :title="kindLabel">
          <Select
            v-if="current.kind === 'noise'"
            :model-value="presetId ?? 'custom'"
            @update:model-value="v => setPreset(String(v))"
            @update:open="v => emit('dropdown-open-change', v)"
          >
            <SelectTrigger class="w-full !h-8 text-xs" aria-label="Noise preset">
              <span class="flex items-center gap-1.5">
                <Waves class="h-3.5 w-3.5 text-muted-foreground" />
                {{ NOISE_PRESETS.find(p => p.id === presetId)?.label ?? 'Custom' }}
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="p in NOISE_PRESETS" :key="p.id" :value="p.id" class="text-xs">{{ p.label }}</SelectItem>
              <SelectItem v-if="!presetId" value="custom" disabled class="text-xs">Custom</SelectItem>
            </SelectContent>
          </Select>
          <template v-else>
            <PanelSelectRow
              v-if="current.kind === 'strobe'"
              label="Rate"
              :model-value="String(rate)"
              :options="rateOptions"
              :unit="strobeRateUnit(mode)"
              :fallback-label="strobeRateLabel(rate, mode)"
              @update="v => setRate(Number(v))"
              @dropdown-open-change="v => emit('dropdown-open-change', v)"
            />
            <Replaceable
              v-for="f in TEXTURE_FADERS[current.kind].main"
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
          </template>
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
            v-for="f in TEXTURE_FADERS[current.kind].more"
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

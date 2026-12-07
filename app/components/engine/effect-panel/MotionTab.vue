<script setup lang="ts">
/**
 * Motion tab (approved UX 2B, Phase 5 PT-A). Empty layer: E-B empty state
 * ("Draw Arrow" arms the Arrow tool). Otherwise: TIMING → SEGMENTS (chips;
 * "+" arms the Arrow tool) → for the selected segment SEGMENT (kind
 * dropdown incl. Pattern and Pulse, the kind's own rows — rotate Arms /
 * Twist, expand Origin / Count / Sequence (`MotionShapeRows`) — Strength,
 * Blend when another segment runs at the same time in another timeline
 * row) → ORDER (pattern only: Step by, then Reassign or Shape + Fold,
 * `PatternOrderGroup`) → ENVELOPE (Pass for travel / expand / rotate; the
 * envelope editor, or only the edge for Fill / Clear,
 * `MotionEnvelopeGroup`) → More (the easing curve, `EasingCurveEditor`;
 * pattern except Space: Order source Drawn · Patch order; Random is a fold
 * in ORDER). A pulse has no More (no easing, no space). No Front control
 * (FR-C: the spot width is a canvas handle); direction, start, origins and
 * reach are edited on the canvas.
 */
import { computed } from 'vue';
import { MoveRight } from 'lucide-vue-next';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import { setSegmentKind, updateSegment } from '~/utils/effects/effect-edits';
import { ELEMENT_BLEND_OPTIONS, elementBlend, overlapsOtherRow } from '~/utils/effects/element-blend';
import { hasEasing } from '~/utils/effects/motion-features';
import type { ElementBlend, Envelope, MotionKind, PatternOrder, Playback } from '~/utils/effects/types';
import type { SpeedConfig } from '~/utils/engine/types';
import LayerTimingRow from './LayerTimingRow.vue';
import ElementChips from './ElementChips.vue';
import type { ElementChip } from './ElementChips.vue';
import EmptyLayerState from './EmptyLayerState.vue';
import EasingCurveEditor from './EasingCurveEditor.vue';
import MotionEnvelopeGroup from './MotionEnvelopeGroup.vue';
import MotionShapeRows from './MotionShapeRows.vue';
import PanelGroup from './PanelGroup.vue';
import MoreSection from './MoreSection.vue';
import PanelSelectRow from './PanelSelectRow.vue';
import PatternOrderGroup from './PatternOrderGroup.vue';
import { MOTION_KINDS, PANEL_FADER_FILL, PATTERN_ORDERS, motionKindIcon, motionKindLabel } from './element-kinds';
import { useEffectPanelActions } from './use-effect-panel-actions';
import { usePatternPanel } from './use-pattern-panel';
import { useMotionFeatureActions } from './use-motion-feature-actions';

const emit = defineEmits<{ 'dropdown-open-change': [boolean] }>();

const { active, editor, selectedId, armArrow, deleteSelected, setTiming, finishReassign, scrub } = useEffectPanelActions();

const motion = computed(() => active.effect.value?.motion ?? null);
const items = computed(() => motion.value?.items ?? []);
const selected = selectedId('motion');
const segment = computed(() => items.value.find(s => s.id === selected.value) ?? null);

/** Chips: kind icon + number. */
const chips = computed<ElementChip[]>(() => items.value.map((s, i) => ({
  id: s.id,
  icon: motionKindIcon(s.kind),
  title: `${motionKindLabel(s.kind)} ${i + 1}`,
})));

// ── Timing ────────────────────────────────────────────────────────────────

/** Length/offset/mode change. */
function setLength(speed: SpeedConfig) {
  if (motion.value) setTiming('motion', { ...motion.value.timing, speed });
}

/** Playback change. */
function setPlayback(playback: Playback) {
  if (motion.value) setTiming('motion', { ...motion.value.timing, playback });
}

// ── Segment fields ────────────────────────────────────────────────────────

/** Patch of the selected segment as one undo step. */
function patch(p: Parameters<typeof updateSegment>[2], description: string) {
  const id = selected.value;
  if (id) active.update(e => updateSegment(e, id, p), description);
}

/** Kind change keeps the origin and maps arrow length ⇄ radius (`changeSegmentKind`). */
function setKind(kind: MotionKind) {
  const id = selected.value;
  if (id) active.update(e => setSegmentKind(e, id, kind), 'Change Motion Kind');
}

/** Strength fader (0–1): previews while dragging. */
function setStrength(strength: number) {
  const id = selected.value;
  if (id) scrub.value(e => updateSegment(e, id, { strength }), 'Change Strength');
}

// ── Blend ─────────────────────────────────────────────────────────────────

/** Blend shows as soon as the layer has a second segment. */
const showBlend = computed(() => !!segment.value && items.value.length > 1);
/** True when the selected segment runs at the same time as another one (Blend acts). */
const layered = computed(() => !!segment.value && overlapsOtherRow(items.value, segment.value));

/** Blend against the rows below: one undo step. */
function setBlend(blend: ElementBlend) {
  patch({ blend }, 'Change Blend');
}

// ── Pattern (U-A, F-A, SH-A) ──────────────────────────────────────────────

const { reassigning, order, isSpace, unitCount, lit, sectors, setStep, setFold, setShape, setOrder } = usePatternPanel(segment);

/** Envelope drag preview. */
function previewEnvelope(envelope: Envelope) {
  const id = selected.value;
  if (id) active.preview(e => updateSegment(e, id, { envelope }));
}

// ── Pass, kind rows, easing curve ─────────────────────────────────────────

const { setPass, setEdge, shapeFaderLabel, setShapeFader, setOrigin, setSequence, previewEasing, easingChanged } = useMotionFeatureActions(selected, segment, patch, { active, scrub });
</script>

<template>
  <div class="flex flex-col gap-3" data-motion-tab>
    <EmptyLayerState
      v-if="items.length === 0"
      :icon="MoveRight"
      text="Drag an arrow on the canvas to add motion."
      action-label="Draw Arrow"
      @action="armArrow"
    />
    <template v-else-if="motion">
      <PanelGroup title="Timing">
        <LayerTimingRow
          :length="motion.timing.speed"
          :playback="motion.timing.playback"
          @update:length="setLength"
          @update:playback="setPlayback"
          @dropdown-open-change="v => emit('dropdown-open-change', v)"
        />
      </PanelGroup>
      <PanelGroup title="Segments">
        <ElementChips
          :chips="chips"
          :selected-id="selected"
          :can-delete="!!selected"
          add-title="Draw Arrow"
          delete-title="Delete Segment"
          @select="id => editor.select('motion', id)"
          @add="armArrow"
          @delete="deleteSelected('motion')"
        />
      </PanelGroup>

      <template v-if="segment">
        <PanelGroup title="Segment">
          <Select
            :model-value="segment.kind"
            @update:model-value="v => setKind(v as MotionKind)"
            @update:open="v => emit('dropdown-open-change', v)"
          >
            <SelectTrigger class="w-full !h-8 text-xs" aria-label="Kind">
              <span class="flex items-center gap-1.5">
                <component :is="motionKindIcon(segment.kind)" class="h-3.5 w-3.5 text-muted-foreground" />
                {{ motionKindLabel(segment.kind) }}
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="k in MOTION_KINDS" :key="k.value" :value="k.value" class="text-xs">
                <span class="flex items-center gap-1.5">
                  <component :is="k.icon" class="h-3.5 w-3.5 text-muted-foreground" />
                  {{ k.label }}
                </span>
              </SelectItem>
            </SelectContent>
          </Select>
          <MotionShapeRows
            :segment="segment"
            @fader-start="scrub.start()"
            @fader="setShapeFader"
            @fader-end="f => scrub.end(shapeFaderLabel(f))"
            @set-origin-mode="setOrigin"
            @set-sequence="setSequence"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
          <Replaceable
            name="pm.fader"
            :color="PANEL_FADER_FILL"
            label="Strength"
            unit="%"
            :min="0"
            :max="1"
            :model-value="segment.strength"
            @scrub-start="scrub.start()"
            @update:model-value="setStrength"
            @scrub-end="scrub.end('Change Strength')"
          />
          <PanelSelectRow
            v-if="showBlend"
            label="Blend"
            :model-value="elementBlend('motion', segment)"
            :options="[...ELEMENT_BLEND_OPTIONS.motion]"
            @update="v => setBlend(v as ElementBlend)"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
          <p v-if="showBlend && !layered" class="text-[11px] text-muted-foreground" data-blend-hint>
            Runs after the other segments. Drag it into another timeline row to layer it.
          </p>
        </PanelGroup>

        <PatternOrderGroup
          v-if="segment.kind === 'pattern'"
          :segment="segment"
          :reassigning="reassigning"
          :unit-count="unitCount"
          @start-reassign="editor.startReassign(segment.id)"
          @finish-reassign="finishReassign"
          @set-step="setStep"
          @set-fold="setFold"
          @set-shape="setShape"
          @lit-start="lit.start"
          @set-lit="lit.set"
          @lit-end="lit.end"
          @sectors-start="sectors.start"
          @set-sectors="sectors.set"
          @sectors-end="sectors.end"
          @dropdown-open-change="v => emit('dropdown-open-change', v)"
        />

        <MotionEnvelopeGroup
          :segment="segment"
          @preview="previewEnvelope"
          @commit="active.commitPreview('Change Envelope')"
          @cancel="active.cancelPreview()"
          @update="envelope => patch({ envelope }, 'Change Envelope')"
          @set-pass="setPass"
          @edge-start="scrub.start()"
          @edge="setEdge"
          @edge-end="scrub.end('Change Edge')"
          @dropdown-open-change="v => emit('dropdown-open-change', v)"
        />

        <MoreSection v-if="hasEasing(segment.kind)" :auto-open="easingChanged">
          <EasingCurveEditor
            :segment="segment"
            @preview="previewEasing"
            @commit="active.commitPreview('Change Easing Curve')"
            @cancel="active.cancelPreview()"
            @update="(p, label) => patch(p, label)"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
          <PanelSelectRow
            v-if="segment.kind === 'pattern' && !isSpace"
            label="Order"
            :model-value="order"
            :options="PATTERN_ORDERS"
            @update="v => setOrder(v as PatternOrder)"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
        </MoreSection>
      </template>
    </template>
  </div>
</template>

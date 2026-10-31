<script setup lang="ts">
/**
 * Motion tab (approved UX 2B, Phase 5 PT-A). Empty layer: E-B empty state
 * ("Draw Arrow" arms the Arrow tool). Otherwise: TIMING → SEGMENTS (chips;
 * "+" arms the Arrow tool) → for the selected segment SEGMENT (kind
 * dropdown incl. Pattern, Strength) → ORDER (pattern only: Reassign +
 * Every) → ENVELOPE (preset + repeat, curve) → More (Easing; pattern: Order
 * source Drawn · Patch order · Groups · Random). No Front control (FR-C:
 * the spot width is a canvas handle); direction, start and reach are edited
 * on the canvas.
 */
import { computed } from 'vue';
import { MoveRight } from 'lucide-vue-next';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import { setSegmentKind, updateSegment } from '~/utils/effects/effect-edits';
import { DEFAULT_PATTERN, setPatternEvery, setPatternOrder } from '~/utils/effects/pattern';
import type { Easing, Envelope, MotionKind, PatternEvery, PatternOrder, Playback } from '~/utils/effects/types';
import type { SpeedConfig } from '~/utils/engine/types';
import LayerTimingRow from './LayerTimingRow.vue';
import ElementChips from './ElementChips.vue';
import type { ElementChip } from './ElementChips.vue';
import EmptyLayerState from './EmptyLayerState.vue';
import EnvelopeEditor from './EnvelopeEditor.vue';
import PanelGroup from './PanelGroup.vue';
import MoreSection from './MoreSection.vue';
import PanelSelectRow from './PanelSelectRow.vue';
import PatternOrderGroup from './PatternOrderGroup.vue';
import { EASINGS, MOTION_KINDS, PANEL_FADER_FILL, PATTERN_ORDERS, motionKindIcon, motionKindLabel } from './element-kinds';
import { useEffectPanelActions } from './use-effect-panel-actions';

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

// ── Pattern (PT-A) ────────────────────────────────────────────────────────

/** A Reassign session runs on the selected segment. */
const reassigning = computed(() => !!segment.value && editor.reassign?.segmentId === segment.value.id);

/** Order source of the selected pattern. */
const order = computed<PatternOrder>(() => segment.value?.pattern?.order ?? DEFAULT_PATTERN.order);

/** Every dropdown: one undo step. */
function setEvery(every: PatternEvery) {
  const id = selected.value;
  if (id) active.update(e => updateSegment(e, id, { pattern: setPatternEvery(e.motion.items.find(s => s.id === id)!, every).pattern }), 'Change Pattern');
}

/**
 * Order source: one undo step. Choosing Random again draws a new seed
 * (reshuffle); choosing the current other source again changes nothing.
 */
function setOrder(next: PatternOrder) {
  const id = selected.value;
  if (!id || (next === order.value && next !== 'random')) return;
  active.update(e => updateSegment(e, id, { pattern: setPatternOrder(e.motion.items.find(s => s.id === id)!, next).pattern }), 'Change Pattern Order');
}

/** Envelope drag preview. */
function previewEnvelope(envelope: Envelope) {
  const id = selected.value;
  if (id) active.preview(e => updateSegment(e, id, { envelope }));
}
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
        </PanelGroup>

        <PatternOrderGroup
          v-if="segment.kind === 'pattern'"
          :segment="segment"
          :reassigning="reassigning"
          @start-reassign="editor.startReassign(segment.id)"
          @finish-reassign="finishReassign"
          @set-every="setEvery"
          @dropdown-open-change="v => emit('dropdown-open-change', v)"
        />

        <PanelGroup title="Envelope">
          <EnvelopeEditor
            :model-value="segment.envelope"
            @preview="previewEnvelope"
            @commit="active.commitPreview('Change Envelope')"
            @cancel="active.cancelPreview()"
            @update="envelope => patch({ envelope }, 'Change Envelope')"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
        </PanelGroup>

        <MoreSection>
          <PanelSelectRow
            label="Easing"
            :model-value="segment.easing"
            :options="EASINGS"
            @update="v => patch({ easing: v as Easing }, 'Change Easing')"
            @dropdown-open-change="v => emit('dropdown-open-change', v)"
          />
          <PanelSelectRow
            v-if="segment.kind === 'pattern'"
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

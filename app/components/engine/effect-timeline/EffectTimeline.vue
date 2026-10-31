<script setup lang="ts">
/**
 * Body of the effect timeline overlay (approved T-A, plan §4.4/§4.5):
 * header ("Bar 7.2" + ×), ruler, one group per layer in the fixed order
 * Steps · Motion · Texture, the white playhead and — only while dragging —
 * the dashed snap guide.
 *
 * Interaction (design rules 1–3, 6, 7, 23–30):
 * - click selects (shared store selection: panel + canvas follow); a click
 *   on a greyed block switches the tab and selects in ONE click; a click on
 *   a ghost selects the original (original + copies highlighted);
 * - empty click clears the selection (tab stays); Esc cancels a drag or
 *   clears the selection and never closes anything;
 * - drag body/edges to move/resize with live preview and one undo step;
 * - double-click creates in the active group (greyed group: tab switch);
 * - Delete/Backspace deletes the selected element (the last step stays).
 *
 * Data and edits come in through props (`TimelineData`, `TimelineEditPort`),
 * so the component does not know how effects are resolved or stored.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { addTexture, createElementAt, deleteElement } from '~/utils/effects/effect-edits';
import { createMotionSegment, createTexture } from '~/utils/effects/defaults';
import { deleteStep, insertStepAt } from '~/utils/effects/step-edits';
import { shiftGradientSteps } from '~/utils/effects/gradient';
import { axisToProgress, formatPosition } from '~/utils/effects/timeline-layout';
import type { LayerPass, TimelineLayer, TimelineLayout } from '~/utils/effects/timeline-layout';
import type { TimelinePlayhead } from '~/utils/effects/timeline-playhead';
import { chaserStepLengths, stepStarts } from '~/utils/effects/timing';
import type { DragTarget } from './timeline-drag';
import {
  formatHeaderPosition, LABEL_WIDTH_PX, LANE_PAD_LEFT_PX, LANE_PAD_RIGHT_PX, RULER_HEIGHT_PX, rowAtY,
} from './timeline-geometry';
import type { TimelineData, TimelineEditPort } from './timeline-port';
import { useTimelineDrag } from './use-timeline-drag';
import TimelineGroup from './TimelineGroup.vue';
import type { BlockPress } from './TimelineGroup.vue';
import TimelineRuler from './TimelineRuler.vue';
import { X } from 'lucide-vue-next';

const props = defineProps<{
  layout: TimelineLayout;
  data: TimelineData;
  playhead: TimelinePlayhead | null;
  port: TimelineEditPort;
}>();

const editor = useEffectEditorStore();
const { selection } = storeToRefs(editor);

const rootRef = ref<HTMLElement | null>(null);
const bodyRef = ref<HTMLElement | null>(null);
/** Lane width in px (ruler density, snap threshold). */
const laneWidth = ref(0);

// ── Lane geometry ────────────────────────────────────────────────────────────

/** Lane rectangle in client px (all lanes share it). */
function laneRect(): { left: number; width: number } {
  const r = bodyRef.value?.getBoundingClientRect();
  if (!r) return { left: 0, width: 0 };
  const left = r.left + LABEL_WIDTH_PX + LANE_PAD_LEFT_PX;
  return { left, width: Math.max(0, r.width - LABEL_WIDTH_PX - LANE_PAD_LEFT_PX - LANE_PAD_RIGHT_PX) };
}

/** Pointer x → axis position (unclamped). */
function axisAt(clientX: number): number {
  const { left, width } = laneRect();
  return width > 0 ? ((clientX - left) / width) * props.layout.total : 0;
}

let resizeObserver: ResizeObserver | null = null;
onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !bodyRef.value) return;
  resizeObserver = new ResizeObserver(() => { laneWidth.value = laneRect().width; });
  resizeObserver.observe(bodyRef.value);
  laneWidth.value = laneRect().width;
});
onBeforeUnmount(() => resizeObserver?.disconnect());

/** Display row under a pointer y in the active group (moves). */
function rowAt(clientY: number): number | undefined {
  const el = rootRef.value?.querySelector('[data-testid="timeline-group"][data-active]');
  const group = activeGroup.value;
  if (!el || !group) return undefined;
  return rowAtY(clientY - el.getBoundingClientRect().top, group.rowCount);
}

// ── Groups ───────────────────────────────────────────────────────────────────

/** Groups shown: content beyond the default, or the active tab (fixed order). */
const groups = computed(() => props.layout.layers.filter(l => l.visible));
const activeGroup = computed(() => props.layout.layers.find(l => l.active) ?? null);

/** Own playhead marker of a foreign-unit layer (M2). */
function markerOf(group: TimelineLayer): number | null {
  const ph = props.playhead?.layers[group.layer];
  return ph && ph.foreignUnit ? ph.axis : null;
}

// ── Drags ────────────────────────────────────────────────────────────────────

const drag = useTimelineDrag({
  port: () => props.port,
  layout: () => props.layout,
  effect: () => props.data.effect,
  steps: () => props.data.steps,
  axisAt,
  axisPerPx: () => (laneWidth.value > 0 ? props.layout.total / laneWidth.value : 0),
  rowAt,
});

/** Drag target of a press on an original block, or null (click only). */
function dragTargetOf(group: TimelineLayer, press: BlockPress): DragTarget | null {
  const { block, part } = press;
  if (group.layer === 'steps') {
    const last = group.blocks.length - 1;
    if (part === 'start' && block.index > 0) return { kind: 'step-boundary', boundary: block.index };
    if (part === 'end') return block.index < last ? { kind: 'step-boundary', boundary: block.index + 1 } : { kind: 'step-end', index: block.index };
    return null;
  }
  if (part === 'body') return { kind: 'move', layer: group.layer, id: block.id };
  return { kind: 'edge', layer: group.layer, id: block.id, edge: part };
}

// ── Pointer handlers ─────────────────────────────────────────────────────────

/** Keeps keyboard focus in the timeline (Delete / Esc go here, not to the canvas). */
function focusRoot() {
  rootRef.value?.focus({ preventScroll: true });
}

/**
 * Press on a block. Rule 1: select. Rule 2: a greyed block switches the tab
 * and selects in the same click (the reducer does both in one action).
 * Rule 3: a ghost selects its original. Originals of the active group arm a drag.
 */
function onPressBlock(event: PointerEvent, group: TimelineLayer, press: BlockPress) {
  focusRoot();
  editor.select(group.layer, press.block.id);
  if (!group.active || press.pass.ghost) return;
  const target = dragTargetOf(group, press);
  if (target) drag.press(event, target, press.pass);
}

/** Rule 6: an empty click clears the selection; the tab stays. */
function onPressEmpty() {
  focusRoot();
  editor.clearSelection();
}

/** Pass of a layer under an axis position (originals preferred). */
function passAt(group: TimelineLayer, axis: number): LayerPass | null {
  const hits = group.passes.filter(p => p.kind === 'pass' && axis >= p.start && axis <= p.end);
  return hits.find(p => !p.ghost) ?? hits[0] ?? group.passes.find(p => !p.ghost) ?? null;
}

/**
 * Rule 28: a double-click on an empty spot of the active group creates an
 * element there (row under the pointer, "+" row = new row); in a greyed
 * group it switches the tab like rule 2.
 */
function onDblEmpty(event: MouseEvent, group: TimelineLayer) {
  if (!group.active) {
    editor.selectTab(group.layer);
    return;
  }
  const axis = axisAt(event.clientX);
  const pass = passAt(group, axis);
  if (!pass) return;
  const p = Math.min(1, Math.max(0, axisToProgress(pass, axis)));
  if (group.layer === 'steps') {
    addStepAt(p);
    return;
  }
  const row = rowAt(event.clientY) ?? 0;
  const element = group.layer === 'motion' ? createMotionSegment('travel') : createTexture('noise');
  props.port.effect.update(e => createElementAt(e, group.layer as 'motion' | 'texture', element, p, { row }).effect,
    group.layer === 'motion' ? 'Add Segment' : 'Add Texture');
  editor.elementCreated(group.layer, element.id);
}

/** Splits the step under progress `p` (rule 28; the section keeps its length). */
function addStepAt(p: number) {
  const steps = props.data.steps;
  if (!steps) return;
  const total = stepStarts(chaserStepLengths(steps)).total;
  const position = p * total;
  const index = insertStepAt(steps, position).activeEditStep;
  // Gradients of later steps move up with their steps (plan §4.6).
  props.port.steps.commit('Add Step', c => insertStepAt(c, position), index === undefined ? undefined : e => shiftGradientSteps(e, index, 1));
  if (index !== undefined) editor.elementCreated('steps', String(index));
}

/**
 * "+" of the active group, like the panel's "+" chip: Steps splits the last
 * step, Motion arms the Arrow tool, Texture adds Noise over the section.
 * Adding never changes the section length.
 */
function onAdd(group: TimelineLayer) {
  if (group.layer === 'steps') {
    const last = group.blocks[group.blocks.length - 1];
    if (last) addStepAt((last.start + last.end) / 2);
    return;
  }
  if (group.layer === 'motion') {
    editor.setTool('motion', 'arrow');
    return;
  }
  const texture = createTexture('noise');
  props.port.effect.update(e => addTexture(e, texture, props.data.steps).effect, 'Add Noise');
  editor.elementCreated('texture', texture.id);
}

// ── Keyboard ─────────────────────────────────────────────────────────────────

/**
 * Rule 7: Esc cancels a running drag, else clears the selection — never
 * closes the timeline or the panel. Rule 29: Delete/Backspace deletes the
 * selected element; the last step is protected (`deleteStep` → null).
 * Handled keys stop here so the page shortcuts (delete fixtures) never fire.
 */
function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    if (!drag.cancel()) editor.clearSelection();
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (event.key !== 'Delete' && event.key !== 'Backspace') return;
  event.preventDefault();
  event.stopPropagation();
  const sel = selection.value;
  if (!sel || drag.dragging.value) return;
  if (sel.layer === 'steps') {
    const index = Number(sel.id);
    if (!Number.isInteger(index)) return;
    props.port.steps.commit('Delete Step', c => deleteStep(c, index), e => shiftGradientSteps(e, index, -1));
    return;
  }
  const layer = sel.layer;
  props.port.effect.update(e => deleteElement(e, layer, sel.id), layer === 'motion' ? 'Delete Segment' : 'Delete Texture');
}

// ── Header, playhead, guide ──────────────────────────────────────────────────

const headerLabel = computed(() => formatHeaderPosition(props.playhead?.axis ?? 0, props.layout.unit));
const playheadPct = computed(() => (props.playhead && props.layout.total > 0 ? (props.playhead.axis / props.layout.total) * 100 : null));
const guidePct = computed(() => {
  const g = drag.guide.value;
  return drag.dragging.value && g !== null && props.layout.total > 0 ? (g / props.layout.total) * 100 : null;
});
const guideLabel = computed(() => (drag.guide.value === null ? '' : formatPosition(drag.guide.value, props.layout.unit)));

/** Overlay column matching the lanes (label column + paddings). */
const overlayStyle = {
  left: `${LABEL_WIDTH_PX + LANE_PAD_LEFT_PX}px`,
  right: `${LANE_PAD_RIGHT_PX}px`,
};
</script>

<template>
  <div
    ref="rootRef"
    tabindex="-1"
    class="flex flex-col overflow-hidden rounded-2xl border border-border bg-background text-xs text-foreground shadow-2xl outline-none"
    data-testid="effect-timeline"
    @keydown="onKeyDown"
  >
    <!-- Header: position + close only (D4: no transport). -->
    <div class="flex h-[34px] shrink-0 items-center gap-2.5 border-b border-border pl-3.5 pr-2">
      <span class="font-mono text-xs font-medium tabular-nums" data-testid="timeline-position">{{ headerLabel }}</span>
      <button
        type="button"
        class="ml-auto grid size-[26px] place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        aria-label="Close timeline"
        data-testid="timeline-close"
        @click="editor.closeTimeline()"
      >
        <X class="size-4" />
      </button>
    </div>

    <!-- Body -->
    <div ref="bodyRef" class="relative flex flex-col" @pointerdown="onPressEmpty">
      <TimelineRuler :total="layout.total" :unit="layout.unit" :lane-width="laneWidth" />
      <TimelineGroup
        v-for="group in groups"
        :key="group.layer"
        :group="group"
        :total="layout.total"
        :effect="data.effect"
        :selection="selection"
        :step-colors="data.stepColors"
        :marker="markerOf(group)"
        @press-block="(e, press) => onPressBlock(e, group, press)"
        @dbl-empty="(e) => onDblEmpty(e, group)"
        @add="onAdd(group)"
      />

      <!-- Playhead and snap guide over the lanes. -->
      <div class="pointer-events-none absolute bottom-0" :style="{ ...overlayStyle, top: `${RULER_HEIGHT_PX - 10}px` }">
        <template v-if="playheadPct !== null">
          <span class="absolute bottom-0 top-1 w-[1.5px] -translate-x-1/2 bg-foreground" :style="{ left: `${playheadPct}%` }" data-testid="timeline-playhead" />
          <span class="absolute top-0 size-0 -translate-x-1/2 border-x-[5px] border-t-[6px] border-x-transparent border-t-foreground" :style="{ left: `${playheadPct}%` }" />
        </template>
        <template v-if="guidePct !== null">
          <span class="absolute bottom-0 top-2.5 -translate-x-1/2 border-l border-dashed border-primary" :style="{ left: `${guidePct}%` }" data-testid="timeline-snap-guide" />
        </template>
      </div>
      <span
        v-if="guidePct !== null"
        class="pointer-events-none absolute top-0 -translate-x-1/2 rounded-[3px] border border-primary/80 bg-background px-1 font-mono text-[9.5px] leading-[13px] text-primary"
        :style="{ left: `calc(${LABEL_WIDTH_PX + LANE_PAD_LEFT_PX}px + (100% - ${LABEL_WIDTH_PX + LANE_PAD_LEFT_PX + LANE_PAD_RIGHT_PX}px) * ${guidePct / 100})` }"
      >{{ guideLabel }}</span>
    </div>
  </div>
</template>

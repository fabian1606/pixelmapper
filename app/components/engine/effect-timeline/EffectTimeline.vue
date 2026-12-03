<script setup lang="ts">
/**
 * Body of the effect timeline overlay (approved T-A, plan §4.4/§4.5):
 * header ("Bar 7.2" + ×), ruler, the groups in the fixed layer order
 * Steps · Motion · Texture — one group per effect of the selection, so a
 * mixed selection shows "Motion A" and "Motion B" with the fixtures each one
 * has — the white playhead and — only while dragging — the dashed snap guide.
 *
 * A selected element focuses its group: its label is highlighted and every
 * edit, creation and deletion goes to that group's effect. Each effect
 * group's assign button (group icon in its label, on hover) focuses that
 * group and starts assign mode, so canvas clicks add / remove fixtures
 * (`use-effect-membership.ts`); Esc or the button again ends it.
 *
 * All channels (header toggle, from two channel categories in the
 * selection): the further categories follow below. Each category gets a
 * track rail on the left with its icon (the edited one light); the further
 * categories are read-only here — a press on one of their blocks, labels or
 * rails makes the panel open that category (and select the pressed element
 * / switch the tab).
 *
 * Height: the lanes scroll inside `maxHeight` (the host: a third of the
 * canvas area by default); the grip on the top edge resizes it (`resize`).
 *
 * Interaction (design rules 1–3, 6, 7, 23–30):
 * - click selects (shared store selection: panel + canvas follow); a click
 *   on a greyed block switches the tab and selects in ONE click; a click on
 *   a ghost selects the original (original + copies highlighted);
 * - empty click clears the selection (tab stays); Esc cancels a drag or
 *   clears the selection and never closes anything;
 * - drag body/edges to move/resize with live preview and one undo step;
 *   drags snap to the visible ruler ticks + element edges while the header
 *   magnet is on (Alt inverts it for the drag);
 * - zoom: pinch or Cmd/Ctrl + wheel around the pointer, header "fit",
 *   `+`/`-`/`0` keys; the wheel scrolls a zoomed timeline, as does the thin
 *   scrollbar under the lanes;
 * - double-click creates in the active group (greyed group: tab switch);
 * - Delete/Backspace deletes the selected element (the last step stays).
 *
 * Data and edits come in through props (`TimelineData`, `TimelineEditPort`),
 * so the component does not know how effects are resolved or stored.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { addTexture, createElementAt, deleteElement } from '~/utils/effects/effect-edits';
import { createMotionSegment, createTexture } from '~/utils/effects/defaults';
import { deleteStep, insertStepAt, splitSingleStep } from '~/utils/effects/step-edits';
import type { ChaserPatch } from '~/utils/effects/step-edits';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { shiftGradientSteps } from '~/utils/effects/gradient';
import { withFace } from '~/utils/views/bound-views';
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
import { axisPct, FIT_VIEW, maxZoom, panBy, resolveView, viewTickStep, ZOOM_STEP, zoomAt } from './timeline-view';
import type { ViewState } from './timeline-view';
import TimelineGroup from './TimelineGroup.vue';
import type { BlockPress } from './TimelineGroup.vue';
import TimelineRuler from './TimelineRuler.vue';
import { Layers, Magnet, Maximize2, X } from 'lucide-vue-next';
import { CHANNEL_CATEGORIES } from '~/utils/engine/channel-categories';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';

const props = defineProps<{
  /** Height limit in px (the lanes scroll beyond it); none = content height. */
  maxHeight?: number | null;
  layout: TimelineLayout;
  data: TimelineData;
  playhead: TimelinePlayhead | null;
  port: TimelineEditPort;
}>();

const editor = useEffectEditorStore();
/** Canvas face: new segments and textures compute in it (view per element). */
const canvasView = useCanvasViewStore();
const { selection, timelineSnap, assigning, activeTab, allChannels } = storeToRefs(editor);

const emit = defineEmits<{
  /** Grip on the top edge: the wanted height in px (the host clamps and keeps it). */
  resize: [height: number];
}>();

const rootRef = ref<HTMLElement | null>(null);
const bodyRef = ref<HTMLElement | null>(null);
/** Scroll area of the ruler and the lanes. */
const scrollRef = ref<HTMLElement | null>(null);
/** Width of a classic vertical scrollbar in the scroll area (0 for overlay scrollbars). */
const gutter = ref(0);
/** Lane width in px (ruler density, snap threshold). */
const laneWidth = ref(0);

// ── Lane geometry ────────────────────────────────────────────────────────────

/** Lane rectangle in client px (all lanes share it). */
function laneRect(): { left: number; width: number } {
  const el = scrollRef.value ?? bodyRef.value;
  const r = el?.getBoundingClientRect();
  if (!el || !r) return { left: 0, width: 0 };
  const left = r.left + LABEL_WIDTH_PX + LANE_PAD_LEFT_PX;
  // A classic vertical scrollbar takes width from the lanes.
  const bar = el.offsetWidth > 0 ? el.offsetWidth - el.clientWidth : 0;
  return { left, width: Math.max(0, r.width - bar - LABEL_WIDTH_PX - LANE_PAD_LEFT_PX - LANE_PAD_RIGHT_PX) };
}

// ── Zoom / scroll ────────────────────────────────────────────────────────────

/** Zoom factor + scroll position; session only, back to "fit" on every mount. */
const viewState = ref<ViewState>({ ...FIT_VIEW });
/** Highest zoom of the current axis (window ≥ 1 beat / 250 ms). */
const zoomLimit = computed(() => maxZoom(props.layout.total, props.layout.unit));
/** Visible window on the current axis (clamped when the axis length changes). */
const view = computed(() => resolveView(viewState.value, props.layout.total, zoomLimit.value));
const zoomed = computed(() => view.value.span < props.layout.total - 1e-9);

/** Zooms by `factor` around `anchor` (axis units; default the window centre). */
function zoomBy(factor: number, anchor = view.value.start + view.value.span / 2) {
  viewState.value = zoomAt(viewState.value, props.layout.total, factor, anchor, zoomLimit.value);
}

/** Scrolls by `delta` axis units. */
function scrollBy(delta: number) {
  viewState.value = panBy(viewState.value, props.layout.total, delta, zoomLimit.value);
}

/** Whole axis visible again. */
function zoomFit() {
  viewState.value = { ...FIT_VIEW };
}

/** Axis units per lane pixel at the current zoom. */
function axisPerPx(): number {
  return laneWidth.value > 0 ? view.value.span / laneWidth.value : 0;
}

/**
 * Wheel over the timeline: Cmd/Ctrl (and trackpad pinch, which arrives as
 * Ctrl + wheel) zooms around the pointer; otherwise a zoomed timeline
 * scrolls horizontally (horizontal swipe or plain vertical wheel).
 */
function onWheel(event: WheelEvent) {
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    zoomBy(Math.exp(-event.deltaY * 0.01), axisAt(event.clientX));
    return;
  }
  const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
  // A vertical wheel scrolls the lanes natively while they overflow.
  const el = scrollRef.value;
  if (!horizontal && el && el.scrollHeight > el.clientHeight + 1) return;
  if (!zoomed.value) return;
  const delta = horizontal ? event.deltaX : event.deltaY;
  if (delta === 0) return;
  event.preventDefault();
  scrollBy(delta * axisPerPx());
}

/** Scrollbar thumb: position and width as percentages of the track. */
const thumbStyle = computed(() => {
  const total = props.layout.total;
  if (!(total > 0)) return {};
  return { left: `${(view.value.start / total) * 100}%`, width: `${(view.value.span / total) * 100}%` };
});

/** Drags the scrollbar thumb: track pixels map onto the whole axis. */
function onThumbDown(event: PointerEvent) {
  if (event.button !== 0) return;
  const track = (event.currentTarget as HTMLElement).parentElement;
  const trackWidth = track?.getBoundingClientRect().width ?? 0;
  if (!(trackWidth > 0)) return;
  let lastX = event.clientX;
  const move = (e: PointerEvent) => {
    scrollBy(((e.clientX - lastX) / trackWidth) * props.layout.total);
    lastX = e.clientX;
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/** Pointer x → axis position (unclamped). */
function axisAt(clientX: number): number {
  const { left, width } = laneRect();
  return width > 0 ? view.value.start + ((clientX - left) / width) * view.value.span : 0;
}

let resizeObserver: ResizeObserver | null = null;
onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !bodyRef.value) return;
  const measure = () => {
    laneWidth.value = laneRect().width;
    const el = scrollRef.value;
    gutter.value = el ? el.offsetWidth - el.clientWidth : 0;
  };
  resizeObserver = new ResizeObserver(measure);
  resizeObserver.observe(bodyRef.value);
  if (scrollRef.value) resizeObserver.observe(scrollRef.value);
  measure();
});
onBeforeUnmount(() => resizeObserver?.disconnect());

/** Display row under a pointer y inside the group with `key` (moves). */
function rowAt(clientY: number, key: string): number | undefined {
  const group = props.layout.layers.find(l => l.key === key);
  const el = [...(rootRef.value?.querySelectorAll<HTMLElement>('[data-testid="timeline-group"]') ?? [])]
    .find(e => e.dataset.groupKey === key);
  if (!el || !group) return undefined;
  return rowAtY(clientY - el.getBoundingClientRect().top, group.rowCount);
}

// ── Groups ───────────────────────────────────────────────────────────────────

/** Groups shown: content beyond the default, or the active tab (fixed order). */
const groups = computed(() => props.layout.layers.filter(l => l.visible));

/** "All channels" toggle: only when the selection has more than one channel category. */
const multiChannel = computed(() => (props.data.categories?.length ?? 0) > 1);

/** Display name of a channel category. */
function categoryName(cat: ChannelCategoryKey | undefined): string {
  return CHANNEL_CATEGORIES.find(c => c.id === cat)?.label ?? String(cat ?? '');
}

/** Width of the category track rail (all channels), 0 without it. */
const RAIL_WIDTH_PX = 24;
const showRail = computed(() => allChannels.value && multiChannel.value);
/** Label column of a group: the rail takes its share, so the lanes stay aligned. */
const groupLabelWidth = computed(() => LABEL_WIDTH_PX - (showRail.value ? RAIL_WIDTH_PX : 0));

/** Icon of a channel category (track rail). */
function categoryIcon(cat: ChannelCategoryKey | undefined) {
  return CHANNEL_CATEGORIES.find(c => c.id === cat)?.icon;
}

/** Groups by category in display order (one section without "all channels"). */
const sections = computed(() => {
  const out: { key: string; category: ChannelCategoryKey | undefined; main: boolean; groups: TimelineLayer[] }[] = [];
  for (const group of groups.value) {
    const cat = group.main ? props.data.category : group.category;
    const last = out[out.length - 1];
    if (last && last.category === cat && last.main === group.main) last.groups.push(group);
    else out.push({ key: `${group.main ? 'main' : 'other'}:${cat ?? ''}`, category: cat, main: group.main, groups: [group] });
  }
  return out;
});

/** Rail of another category: the panel opens it on the current tab. */
function onPressRail(section: { category: ChannelCategoryKey | undefined; main: boolean }) {
  focusRoot();
  if (!section.main && section.category) editor.requestCategory(section.category, { tab: activeTab.value });
}

/** Grip on the top edge: drags the height (anchored at the bottom, so up = taller). */
function onGripDown(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  const startY = event.clientY;
  const startH = rootRef.value?.getBoundingClientRect().height ?? 0;
  const move = (e: PointerEvent) => emit('resize', startH + (startY - e.clientY));
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/** Group of the selected element (the focused effect), or null. */
const focusedKey = computed(() => {
  const sel = selection.value;
  if (!sel || sel.layer === 'steps') return null;
  return props.layout.layers.find(l => l.main && l.layer === sel.layer && l.blocks.some(b => b.id === sel.id))?.key ?? null;
});

/** Group assign mode works on: the focused one, else the active layer's only effect group. */
const assignKey = computed(() => {
  if (focusedKey.value) return focusedKey.value;
  const own = props.layout.layers.filter(l => l.main && l.layer === activeTab.value && l.effectId !== null);
  return own.length === 1 ? own[0]!.key : null;
});

/**
 * Press on a group's label: switches to its tab like a press on one of its
 * blocks (rule 2). An effect group also gets selected (its first element,
 * unless it already is), so its assign button shows; steps and an empty
 * placeholder group only switch the tab.
 */
function onPressLabel(group: TimelineLayer) {
  focusRoot();
  const first = group.blocks[0];
  if (!group.main) {
    // Another category: the panel opens it, then selects the group / switches the tab.
    if (group.category) {
      const select = group.layer !== 'steps' && first ? { layer: group.layer, id: first.id } : undefined;
      editor.requestCategory(group.category, select ? { select } : { tab: group.layer });
    }
    return;
  }
  if (group.layer !== 'steps' && group.effectId !== null && first) {
    if (focusedKey.value !== group.key) editor.select(group.layer, first.id);
    return;
  }
  editor.selectTab(group.layer);
}

/**
 * Assign button of a group: stops the mode when it runs on this group;
 * otherwise focuses the group (its first element; switches the tab of a
 * greyed group) and starts the mode for it.
 */
function onAssign(group: TimelineLayer) {
  if (assigning.value && assignKey.value === group.key) {
    editor.setAssigning(false);
    return;
  }
  const first = group.blocks[0];
  if (first) editor.select(group.layer, first.id);
  else if (group.layer !== activeTab.value) editor.selectTab(group.layer);
  editor.setAssigning(true);
}

/** Effect id of the group holding element `id` of `layer` (null = placeholder / none). */
function effectIdOf(layer: TimelineLayer['layer'], id: string): string | null {
  return props.layout.layers.find(l => l.main && l.layer === layer && l.blocks.some(b => b.id === id))?.effectId ?? null;
}

/** Group of a layer in the current layout. */
function layerOf(layer: TimelineLayer['layer']): TimelineLayer | undefined {
  return props.layout.layers.find(l => l.main && l.layer === layer);
}

/** Own playhead marker of a foreign-unit layer (M2). */
function markerOf(group: TimelineLayer): number | null {
  const ph = props.playhead?.groups[group.key];
  return ph && ph.foreignUnit ? ph.axis : null;
}

// ── Drags ────────────────────────────────────────────────────────────────────

const drag = useTimelineDrag({
  port: () => props.port,
  layout: () => props.layout,
  // Steps drags have no group effect; they read the chaser instead.
  effect: key => props.data.groupEffects[key] ?? Object.values(props.data.groupEffects)[0]!,
  steps: () => props.data.steps,
  axisAt,
  axisPerPx,
  rowAt,
  snap: () => timelineSnap.value,
  // The grid is what the ruler shows: finer when zoomed in.
  gridStep: () => viewTickStep(view.value, props.layout.unit, laneWidth.value),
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
  if (!group.main) {
    // Another category (all channels): open it with this element selected.
    if (group.category) editor.requestCategory(group.category, { select: { layer: group.layer, id: press.block.id } });
    return;
  }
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
  if (!group.main) {
    if (group.category) editor.requestCategory(group.category, { tab: group.layer });
    return;
  }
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
  const row = rowAt(event.clientY, group.key) ?? 0;
  // The new element takes the current canvas face (view per element).
  const element = withFace(group.layer === 'motion' ? createMotionSegment('travel') : createTexture('noise'), canvasView.face);
  // Created in this group's effect (a placeholder group creates the effect).
  props.port.effect.update(e => createElementAt(e, group.layer as 'motion' | 'texture', element, p, { row }).effect,
    group.layer === 'motion' ? 'Add Segment' : 'Add Texture', group.effectId);
  editor.elementCreated(group.layer, element.id);
}

/**
 * Splits the step under progress `p` (rule 28; the section keeps its
 * length). A single step spans the whole timeline, so the first split
 * shares that length between the two steps (`splitSingleStep`).
 */
function addStepAt(p: number) {
  const steps = props.data.steps;
  if (!steps) return;
  let patch: (c: ChannelChaserConfig) => ChaserPatch;
  if (steps.stepsCount <= 1) {
    const full = layerOf('steps')?.length ?? 0;
    patch = c => splitSingleStep(c, full, p * full);
  }
  else {
    const position = p * stepStarts(chaserStepLengths(steps)).total;
    patch = c => insertStepAt(c, position);
  }
  const index = patch(steps).activeEditStep;
  // Gradients of later steps move up with their steps (plan §4.6).
  props.port.steps.commit('Add Step', patch, index === undefined ? undefined : e => shiftGradientSteps(e, index, 1));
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
    // The canvas gesture adds to the focused effect: focus this group first.
    const first = group.blocks[0];
    if (first) editor.select('motion', first.id);
    editor.setTool('motion', 'arrow');
    return;
  }
  const texture = withFace(createTexture('noise'), canvasView.face);
  props.port.effect.update(e => addTexture(e, texture, props.data.steps).effect, 'Add Noise', group.effectId);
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
  if (onZoomKey(event)) return;
  if (event.key === 'Escape') {
    if (!drag.cancel()) {
      editor.setAssigning(false);
      editor.clearSelection();
    }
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
  props.port.effect.update(e => deleteElement(e, layer, sel.id), layer === 'motion' ? 'Delete Segment' : 'Delete Texture', effectIdOf(layer, sel.id));
}

/** `+`/`=` zoom in, `-` zoom out, `0` fit (no modifiers: Cmd+/- stays browser zoom). */
function onZoomKey(event: KeyboardEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key === '+' || event.key === '=') zoomBy(ZOOM_STEP);
  else if (event.key === '-') zoomBy(1 / ZOOM_STEP);
  else if (event.key === '0') zoomFit();
  else return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

// ── Header, playhead, guide ──────────────────────────────────────────────────

const headerLabel = computed(() => formatHeaderPosition(props.playhead?.axis ?? 0, props.layout.unit));
/** Percent of the lane inside the visible window, else null (not drawn). */
function visiblePct(pos: number | null | undefined): number | null {
  if (pos === null || pos === undefined || !(props.layout.total > 0)) return null;
  const pct = axisPct(view.value, pos);
  return pct >= -1e-6 && pct <= 100 + 1e-6 ? pct : null;
}

const playheadPct = computed(() => visiblePct(props.playhead?.axis));
const guidePct = computed(() => (drag.dragging.value ? visiblePct(drag.guide.value) : null));
const guideLabel = computed(() => (drag.guide.value === null ? '' : formatPosition(drag.guide.value, props.layout.unit)));

/** Overlay column matching the lanes (label column + paddings, minus a classic scrollbar). */
const overlayStyle = computed(() => ({
  left: `${LABEL_WIDTH_PX + LANE_PAD_LEFT_PX}px`,
  right: `${LANE_PAD_RIGHT_PX + gutter.value}px`,
}));
</script>

<template>
  <div
    ref="rootRef"
    tabindex="-1"
    class="relative flex flex-col overflow-hidden rounded-2xl border border-border bg-background text-xs text-foreground shadow-2xl outline-none"
    :style="maxHeight ? { maxHeight: `${maxHeight}px` } : undefined"
    data-testid="effect-timeline"
    @keydown="onKeyDown"
  >
    <!-- Grip: drag the top edge to resize the timeline. -->
    <div
      class="absolute inset-x-6 top-0 z-20 h-1.5 cursor-ns-resize"
      title="Drag to resize"
      data-testid="timeline-resize"
      @pointerdown="onGripDown"
    />
    <!-- Header: position + close only (D4: no transport). -->
    <div class="flex h-[34px] shrink-0 items-center gap-2.5 border-b border-border pl-3.5 pr-2">
      <span class="font-mono text-xs font-medium tabular-nums" data-testid="timeline-position">{{ headerLabel }}</span>

      <!-- Zoom + snap controls: "fit" only while zoomed in, left of the magnet
           so the magnet never moves. -->
      <div class="ml-auto flex items-center gap-0.5">
        <button
          v-if="zoomed"
          type="button"
          class="grid size-[26px] place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          title="Fit (0)"
          aria-label="Zoom to fit"
          data-testid="timeline-zoom-fit"
          @click="zoomFit()"
        >
          <Maximize2 class="size-3.5" />
        </button>
        <!-- All channels: every channel category of the selection (only from two). -->
        <button
          v-if="multiChannel"
          type="button"
          class="grid size-[26px] place-items-center rounded-md"
          :class="allChannels ? 'bg-primary/15 text-primary hover:bg-primary/25' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
          :aria-pressed="allChannels"
          :title="allChannels ? 'All channels: on (every channel of the selection)' : 'All channels: off (only the open channel)'"
          aria-label="Show all channels"
          data-testid="timeline-all-channels"
          @click="editor.toggleAllChannels()"
        >
          <Layers class="size-4" />
        </button>
        <button
          type="button"
          class="grid size-[26px] place-items-center rounded-md"
          :class="timelineSnap ? 'bg-primary/15 text-primary hover:bg-primary/25' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
          :aria-pressed="timelineSnap"
          :title="timelineSnap ? 'Snap to grid: on (hold Alt to drag freely)' : 'Snap to grid: off (hold Alt to snap)'"
          aria-label="Snap to grid"
          data-testid="timeline-snap"
          @click="editor.toggleTimelineSnap()"
        >
          <Magnet class="size-4" />
        </button>
      </div>

      <button
        type="button"
        class="grid size-[26px] place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        aria-label="Close timeline"
        data-testid="timeline-close"
        @click="editor.closeTimeline()"
      >
        <X class="size-4" />
      </button>
    </div>

    <!-- Body -->
    <div ref="bodyRef" class="relative flex min-h-0 flex-1 flex-col" @pointerdown="onPressEmpty" @wheel="onWheel">
      <!-- Ruler (sticky) and lanes scroll together vertically within the height limit. -->
      <div ref="scrollRef" class="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]" data-testid="timeline-scroll">
        <div class="sticky top-0 z-10 bg-background">
          <TimelineRuler :total="layout.total" :unit="layout.unit" :view="view" :lane-width="laneWidth" />
        </div>
        <div
          v-for="section in sections"
          :key="section.key"
          class="flex"
          :class="showRail ? 'border-b-2 border-border last:border-b-0' : ''"
          :data-category="section.category"
          data-testid="timeline-section"
        >
          <!-- Track rail: the category's icon; another category's rail opens it in the panel. -->
          <button
            v-if="showRail"
            type="button"
            class="flex shrink-0 justify-center border-r pt-1.5"
            :class="section.main
              ? 'border-border bg-muted text-foreground'
              : 'cursor-pointer border-border/60 bg-muted/30 text-muted-foreground hover:bg-muted/60 hover:text-foreground'"
            :style="{ width: `${RAIL_WIDTH_PX}px` }"
            :title="categoryName(section.category)"
            :aria-label="categoryName(section.category)"
            :aria-current="section.main || undefined"
            data-testid="timeline-category"
            @pointerdown.stop="onPressRail(section)"
          >
            <component :is="categoryIcon(section.category)" class="size-3.5" />
          </button>
          <div class="min-w-0 flex-1">
            <TimelineGroup
              v-for="group in section.groups"
              :key="group.key"
              :group="group"
              :view="view"
              :effect="data.groupEffects[group.key]!"
              :label="data.groupLabels?.[group.key] ?? null"
              :label-width="groupLabelWidth"
              :focused="group.main && group.key === (assigning ? assignKey : focusedKey)"
              :assigning="group.main && assigning && group.key === assignKey"
              :selection="group.main ? selection : null"
              :step-colors="group.main ? data.stepColors : (data.stepColorsByCategory?.[group.category ?? ''] ?? [])"
              :marker="markerOf(group)"
              @press-block="(e, press) => onPressBlock(e, group, press)"
              @dbl-empty="(e) => onDblEmpty(e, group)"
              @add="onAdd(group)"
              @assign="onAssign(group)"
              @press-label="onPressLabel(group)"
            />
          </div>
        </div>
      </div>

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
        :style="{ left: `calc(${LABEL_WIDTH_PX + LANE_PAD_LEFT_PX}px + (100% - ${LABEL_WIDTH_PX + LANE_PAD_LEFT_PX + LANE_PAD_RIGHT_PX + gutter}px) * ${guidePct / 100})` }"
      >{{ guideLabel }}</span>
    </div>

    <!-- Scrollbar (thumb = visible window, only when zoomed). The track is
         always there so zooming never changes the timeline's height. -->
    <div
      class="relative my-1 h-1.5 shrink-0"
      :style="{ marginLeft: `${LABEL_WIDTH_PX + LANE_PAD_LEFT_PX}px`, marginRight: `${LANE_PAD_RIGHT_PX + gutter}px` }"
      data-testid="timeline-scrollbar"
      @pointerdown.stop
    >
      <div
        v-if="zoomed"
        class="absolute inset-y-0 cursor-grab rounded-full bg-muted-foreground/35 hover:bg-muted-foreground/55 active:cursor-grabbing"
        :style="thumbStyle"
        @pointerdown="onThumbDown"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * One layer group of the timeline (approved T-A): label column on the left,
 * lane on the right with every pass of the layer (original, ghost copies,
 * once-hold continuation) and the blocks projected onto them.
 *
 * Active group: 26 px rows in blue, bold label and a dashed "+" row.
 * Inactive groups: 12 px grey bars with a 16 px hit area. The label shows no
 * length (the ruler does); layers in the other unit (M2) get a clock icon
 * (their length in its tooltip) and a small playhead marker in their own
 * lane only.
 *
 * Several effects of one layer (a mixed selection) are several groups; the
 * label then names the fixtures of each ("Front", "Robe Pixel 8",
 * "3 of 5", shared naming in `fixture-set-label.ts`). The focused group (its
 * element is selected) gets a highlighted label column and the assign
 * button (group icon) on the label's right — it starts assign mode for this
 * group's effect and stays visible while it runs.
 *
 * Emits presses; selection, drags and creation live in `EffectTimeline`.
 * Presses on empty lane space bubble to the timeline body (rule 6).
 */
import { computed } from 'vue';
import type { EditorSelection } from '~/utils/effects/editor-state';
import { progressToAxis, projectSpan } from '~/utils/effects/timeline-layout';
import type { LayerPass, TimelineBlock as LayoutBlock, TimelineLayer } from '~/utils/effects/timeline-layout';
import type { Effect } from '~/utils/effects/types';
import {
  activeRowTop, formatLayerLength, groupHeight, groupRows, LABEL_WIDTH_PX, LANE_PAD_LEFT_PX, LANE_PAD_RIGHT_PX,
  LAYER_NAMES, NARROW_HEIGHT_PX, narrowRowTop, PLUS_ROW_HEIGHT_PX, ROW_GAP_PX, ROW_HEIGHT_PX, strengthCurvePath,
} from './timeline-geometry';
import TimelineBlock from './TimelineBlock.vue';
import type { BlockPart } from './TimelineBlock.vue';
import TimelineGhost from './TimelineGhost.vue';
import { axisPct } from './timeline-view';
import type { TimelineView } from './timeline-view';
import { Group, Plus, Timer } from 'lucide-vue-next';

/** A pressed block with the pass it was drawn in. */
export interface BlockPress {
  block: LayoutBlock;
  pass: LayerPass;
  part: BlockPart;
}

const props = defineProps<{
  group: TimelineLayer;
  /** Visible window of the lanes (zoom). */
  view: TimelineView;
  /** Effect of this group (texture strength curves). */
  effect: Pick<Effect, 'motion' | 'texture'>;
  /** Which fixtures the group's effect has; null = the whole selection (no second line). */
  label: string | null;
  /** The group's effect is focused (an element of it is selected). */
  focused: boolean;
  /** Assign mode runs on this group's effect (button pressed). */
  assigning: boolean;
  /** Width of the label column (smaller beside a category rail); default `LABEL_WIDTH_PX`. */
  labelWidth?: number;
  selection: EditorSelection | null;
  /** CSS colour per step (swatch, tint, once-hold line). */
  stepColors: readonly string[];
  /** Own playhead of a foreign-unit layer (axis position), else null (M2). */
  marker: number | null;
}>();

const emit = defineEmits<{
  pressBlock: [event: PointerEvent, press: BlockPress];
  dblEmpty: [event: MouseEvent];
  add: [];
  /** Assign button: start / stop assign mode for this group's effect. */
  assign: [];
  /** Press on the label column: switch to this group's tab (and select the group). */
  pressLabel: [];
}>();

/** Assign button: on a selected motion/texture effect group (and while its mode runs). */
const showAssign = computed(() => props.group.layer !== 'steps' && props.group.effectId !== null && (props.focused || props.assigning));

/** Fallback colour of motion blocks and the once-hold line (FX blue). */
const FX_COLOR = '#6f9fd8';

const height = computed(() => groupHeight(props.group));
const rows = computed(() => groupRows(props.group));
const barHeight = computed(() => (props.group.active ? ROW_HEIGHT_PX : NARROW_HEIGHT_PX));

/** Top of a row in px. */
function rowTop(row: number): number {
  return props.group.active ? activeRowTop(row) : narrowRowTop(row);
}

/** Height of a pass background spanning every row. */
const passHeight = computed(() => rowTop(rows.value) - rowTop(0) - (props.group.active ? ROW_GAP_PX : 2));

/** Strength curves of the textures by id. */
const curves = computed(() => {
  const map = new Map<string, string>();
  for (const t of props.effect.texture.items) map.set(t.id, strengthCurvePath(t.strengthCurve));
  return map;
});

/** Colour of the once-hold continuation: the last element's colour. */
const holdColor = computed(() => {
  if (props.group.layer === 'steps') {
    const last = props.stepColors[props.stepColors.length - 1];
    // A gradient step (CSS gradient, not a colour) holds in the default colour.
    return last && !last.includes('gradient(') ? last : FX_COLOR;
  }
  return props.group.layer === 'motion' ? FX_COLOR : undefined;
});

/** Whether `block` is the selected element (or a copy of it, rule 3). */
function isSelected(block: LayoutBlock): boolean {
  return props.selection?.layer === block.layer && props.selection.id === block.id;
}

/** Everything drawn in the lane, per pass. */
const pieces = computed(() => {
  const g = props.group;
  const out: {
    key: string;
    block: LayoutBlock;
    pass: LayerPass;
    start: number;
    end: number;
    fullStart: number;
    fullEnd: number;
  }[] = [];
  g.passes.forEach((pass, pi) => {
    if (pass.kind !== 'pass') return;
    for (const block of g.blocks) {
      const span = projectSpan(pass, block.start, block.end);
      if (!span) continue;
      const a = progressToAxis(pass, block.start);
      const b = progressToAxis(pass, block.end);
      out.push({
        key: `${pi}:${block.id}`,
        block,
        pass,
        start: span.start,
        end: span.end,
        fullStart: Math.min(a, b),
        fullEnd: Math.max(a, b),
      });
    }
  });
  return out;
});

/** Length of a foreign-unit layer ("4.0s"), only for the clock icon's tooltip. */
const foreignLength = computed(() => (props.group.foreignUnit ? formatLayerLength(props.group.length, props.group.unit) : null));

/** Full label as tooltip (the column truncates). */
const labelTitle = computed(() => [LAYER_NAMES[props.group.layer], props.label, foreignLength.value].filter(Boolean).join(' · '));

/** Double-click on an empty spot (rule 28). */
function onLaneDblClick(event: MouseEvent) {
  if ((event.target as Element | null)?.closest('[data-testid="timeline-block"], [data-testid="timeline-add"]')) return;
  emit('dblEmpty', event);
}
</script>

<template>
  <div
    class="relative flex border-b border-border/60 last:border-b-0"
    :style="{ height: `${height}px` }"
    :data-layer="group.layer"
    :data-group-key="group.key"
    :data-active="group.active || undefined"
    :data-focused="focused || undefined"
    data-testid="timeline-group"
  >
    <!-- Label column (the focused group: primary tint + edge) -->
    <div
      class="relative flex min-w-0 shrink-0 cursor-pointer select-none flex-col border-l-2 pl-2.5"
      :class="[
        showAssign ? 'pr-7' : 'pr-2.5',
        group.active ? 'justify-start pt-[7px]' : 'justify-center',
        focused ? 'border-primary bg-primary/10' : 'border-transparent bg-muted/30',
      ]"
      :style="{ width: `${labelWidth ?? LABEL_WIDTH_PX}px` }"
      :title="labelTitle"
      data-testid="timeline-label"
      @pointerdown.stop="emit('pressLabel')"
    >
      <template v-if="group.active">
        <span class="text-xs font-semibold text-foreground">{{ LAYER_NAMES[group.layer] }}</span>
        <span v-if="label" class="truncate text-[10.5px] font-medium text-foreground/80" data-testid="timeline-group-label">{{ label }}</span>
        <Timer v-if="group.foreignUnit" class="size-3 text-muted-foreground" />
      </template>
      <span v-else class="flex items-center gap-1 truncate whitespace-nowrap text-[11px] text-muted-foreground/80">
        <Timer v-if="group.foreignUnit" class="size-3 shrink-0" />{{ LAYER_NAMES[group.layer] }}<template v-if="label"> · <span data-testid="timeline-group-label">{{ label }}</span></template>
      </span>

      <!-- Assign button: right of the label while the group is selected (or assigning). -->
      <button
        v-if="showAssign"
        type="button"
        class="absolute right-1 grid size-[22px] place-items-center rounded-md"
        :class="[
          group.active ? 'top-[5px]' : 'top-1/2 -translate-y-1/2',
          assigning
            ? 'bg-primary/20 text-primary hover:bg-primary/30'
            : 'text-muted-foreground hover:bg-muted hover:text-foreground',
        ]"
        :aria-pressed="assigning"
        :title="assigning
          ? 'Add or remove fixtures affected by this effect — click a group, double-click to go deeper (Esc to finish)'
          : 'Add or remove fixtures affected by this effect'"
        aria-label="Add or remove fixtures affected by this effect"
        data-testid="timeline-assign"
        @pointerdown.stop
        @click.stop="emit('assign')"
      >
        <Group class="size-3.5" />
      </button>
    </div>

    <!-- Lane -->
    <div
      class="relative min-w-0 flex-1 overflow-x-clip"
      :style="{ marginLeft: `${LANE_PAD_LEFT_PX}px`, marginRight: `${LANE_PAD_RIGHT_PX}px` }"
      data-testid="timeline-lane"
      @dblclick="onLaneDblClick"
    >
      <!-- Ghost / hold backgrounds -->
      <template v-for="(pass, pi) in group.passes" :key="`bg${pi}`">
        <TimelineGhost
          v-if="pass.ghost || pass.kind === 'hold'"
          :pass="pass"
          :view="view"
          :top="rowTop(0)"
          :height="pass.kind === 'hold' ? barHeight : passHeight"
          :hold-color="holdColor"
        />
      </template>

      <!-- Blocks -->
      <TimelineBlock
        v-for="p in pieces"
        :key="p.key"
        :layer="group.layer"
        :id="p.block.id"
        :start="p.start"
        :end="p.end"
        :full-start="p.fullStart"
        :full-end="p.fullEnd"
        :view="view"
        :top="rowTop(p.block.row)"
        :height="barHeight"
        :active="group.active"
        :ghost="p.pass.ghost"
        :mirrored="p.pass.mirrored"
        :selected="isSelected(p.block) && !p.pass.ghost"
        :highlighted="isSelected(p.block)"
        :color="group.layer === 'steps' ? stepColors[p.block.index] : undefined"
        :label="group.layer === 'steps' ? String(p.block.index + 1) : undefined"
        :kind="p.block.kind"
        :face="p.block.view"
        :fade="p.block.fade !== undefined && p.block.end > p.block.start ? p.block.fade / (p.block.end - p.block.start) : undefined"
        :curve="group.layer === 'texture' ? curves.get(p.block.id) : undefined"
        :start-handle="group.active && !p.pass.ghost && (group.layer !== 'steps' || p.block.index > 0) && p.start === p.fullStart"
        :end-handle="group.active && !p.pass.ghost && p.end === p.fullEnd && (group.layer !== 'steps' || group.hasContent)"
        @press="(e, part) => emit('pressBlock', e, { block: p.block, pass: p.pass, part })"
      />

      <!-- Own playhead marker of a foreign-unit layer (M2) -->
      <span
        v-if="marker !== null"
        class="pointer-events-none absolute w-0.5 -translate-x-1/2 rounded-full bg-foreground/80"
        :style="{ left: `${axisPct(view, marker)}%`, top: `${rowTop(0) - 3}px`, height: `${passHeight + 6}px` }"
        data-testid="timeline-unit-marker"
      />

      <!-- Dashed "+" row of the active group -->
      <div
        v-if="group.active"
        class="absolute inset-x-0 flex items-center justify-center rounded-[5px] border border-dashed border-border"
        :style="{ top: `${activeRowTop(rows)}px`, height: `${PLUS_ROW_HEIGHT_PX}px` }"
        data-testid="timeline-plus-row"
      >
        <button
          type="button"
          class="flex h-full items-center px-2 text-muted-foreground hover:text-foreground"
          :aria-label="`Add to ${LAYER_NAMES[group.layer]}`"
          data-testid="timeline-add"
          @pointerdown.stop
          @click="emit('add')"
        >
          <Plus class="size-3" />
        </button>
      </div>
    </div>
  </div>
</template>

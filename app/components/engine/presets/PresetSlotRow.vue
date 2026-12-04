<script setup lang="ts">
/**
 * One row of an expanded preset or variant (preset-layers plan phases 3–4).
 *
 * Every row reads the same way: what it is about in front, its kind
 * (Values / Motion / Texture) at the end. Colour carries the origin: a row
 * of the preset's own content is neutral, a row linked to a layer is blue.
 *
 * - Inline row: category icon, label, fixture count (base presets), kind
 *   icon. Click activates the preset, selects the row's fixtures and opens
 *   its properties tab. Nothing changes on hover.
 * - Linked row (`source`): the link icon in front (a button, tooltip "Go to
 *   layer", shows the layer on the Layers side), the layer's name, fixture
 *   count, kind icon. A click on the row does what an inline row does.
 *
 * Right-click opens the slot's context menu (`slot-context-menu.ts`: unlink,
 * save as layer, link another layer, remove). "No effect" marker rows of
 * variants have nothing to swap and get no menu.
 */
import { computed } from 'vue';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import { getCategoryIcon, isRemovedEffectRow, layerOfRow } from './preset-rows';
import { LAYER_ICONS, LAYER_LABELS } from './layer-icons';
import LinkInterlockedIcon from './LinkInterlockedIcon.vue';
import { useGlobalContextMenu } from '~/composables/useGlobalContextMenu';
import { slotContextMenuOptions } from './slot-context-menu';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{
  preset: Preset;
  row: PresetCategory;
  /** Variant rows: no fixture count, hover shows the layer only. */
  compact?: boolean;
}>();

const { lists, slotMenu, layerJump, onPresetRowClick } = usePresetPanelContext();
const { openMenu } = useGlobalContextMenu();

/** The layer the row references (null for inline rows and dangling ids). */
const linked = computed(() => (props.row.source ? lists.presetById.value.get(props.row.source) ?? null : null));

/** Layer kind of the row. */
const kind = computed(() => layerOfRow(props.row));

/** Fixture count label. */
const fixtureCount = computed(() => {
  const n = props.row.fixtureIds.length;
  return `${n} fixture${n !== 1 ? 's' : ''}`;
});

/** Right-click: the slot's context menu (built only now). */
function onContextMenu(e: MouseEvent) {
  if (isRemovedEffectRow(props.row)) return;
  openMenu(e, slotContextMenuOptions(
    { slotMenu, resolvedPresets: lists.resolvedPresets.value },
    props.preset,
    props.row,
    linked.value,
  ));
}
</script>

<template>
  <div
    class="flex items-center w-full rounded-sm hover:bg-accent/60 transition-colors group/cat"
    :data-linked="linked ? '' : undefined"
    @contextmenu.prevent.stop="onContextMenu"
  >
    <!--
      Linked: the link icon leads the row (where an inline row has its
      category icon). It is its own button and jumps to the layer on the
      Layers side; the row itself only opens the slot.
    -->
    <button
      v-if="linked"
      type="button"
      class="flex items-center justify-center size-6 ml-0.5 -mr-1.5 shrink-0 rounded-sm text-modifier transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      title="Go to layer"
      :aria-label="`Go to layer ${linked.name}`"
      data-testid="slot-link"
      @click.stop="layerJump.jumpToLayer(linked.id)"
    >
      <LinkInterlockedIcon class="size-3.5" />
    </button>

    <button
      type="button"
      class="flex items-center gap-2 flex-1 min-w-0 px-2 py-1.5 text-xs text-left"
      data-testid="preset-slot-row"
      @click="onPresetRowClick(row, preset)"
    >
      <!-- Linked: the layer's name, in blue -->
      <span v-if="linked" class="flex-1 truncate text-modifier font-medium">{{ linked.name }}</span>

      <!-- Inline: category icon and label, neutral for every kind -->
      <template v-else>
        <component :is="getCategoryIcon(row.type)" class="size-3.5 shrink-0 text-muted-foreground" />
        <span class="flex-1 truncate text-muted-foreground">{{ row.label }}</span>
      </template>

      <!-- Fixture count (always shown; nothing swaps on hover) -->
      <span v-if="!compact" class="shrink-0 text-muted-foreground/50 text-[9px] tabular-nums text-right" data-testid="slot-fixture-count">
        {{ fixtureCount }}
      </span>

      <!-- Kind of the row (Values / Motion / Texture), at the end of every row, in the fixture count's grey -->
      <component
        :is="LAYER_ICONS[kind]"
        class="size-3.5 shrink-0 text-muted-foreground/50"
        :title="LAYER_LABELS[kind]"
        :aria-label="LAYER_LABELS[kind]"
        data-testid="slot-kind"
      />
    </button>
  </div>
</template>

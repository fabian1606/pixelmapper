<script setup lang="ts">
/**
 * One base layer on the Layers side, built like a preset entry
 * (`PresetListItem`): an accordion item with the same box, chevron-less
 * header, active colour and rename field. The leading mark (`LayerGlyph`:
 * colour swatch or icon) sits where a preset has its colour dot; the usage
 * count ("3 presets", nothing while unused) sits before the actions.
 *
 * Header actions as on a preset: "Create Variant" (while the layer or one
 * of its variants is applied with unsaved changes in its slot), overwrite
 * (while the layer is applied with unsaved changes in its slot) and play /
 * stop (applies / removes with the target rule L4). A header click expands
 * the entry: its content rows (`LayerContentList`) and its variants
 * (`LayerVariantRow`). Double-click renames; right-click opens the shared
 * entry menu. A jump from a linked slot flashes the entry and scrolls it
 * into view.
 */
import { computed, nextTick, ref, watch, type ComponentPublicInstance } from 'vue';
import { GitFork, Play, Save, Square } from 'lucide-vue-next';
import type { Preset } from '~/utils/engine/preset-types';
import { AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { AccordionHeader } from 'reka-ui';
import { shortcutLabel } from '~/composables/use-shortcut-bindings';
import PresetNameField from './PresetNameField.vue';
import LayerGlyph from './LayerGlyph.vue';
import LayerContentList from './LayerContentList.vue';
import LayerVariantRow from './LayerVariantRow.vue';
import { usageText } from './slot-rows';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{ layer: Preset }>();

const { lists, layerActions, layerEdit, layerJump, rename, openContextMenu } = usePresetPanelContext();

/** The layer with its content resolved (glyph, content rows). */
const resolved = computed(() => lists.presetById.value.get(props.layer.id) ?? props.layer);

/** True while the layer is assigned (`engineStore.activeLayers`). */
const isActive = computed(() => lists.activeLayerIds.value.has(props.layer.id));

/** Variants of this layer. */
const variants = computed(() => lists.getLayerVariants(props.layer.id));

/** Presets referencing the layer (memoized map of the whole list). */
const usage = computed(() => lists.layerUsage.value.get(props.layer.id) ?? 0);

/** Overwrite shows while the layer is applied with unsaved changes in its slot. */
const canOverwrite = computed(() => layerEdit.canOverwrite(props.layer));

/** "Create Variant" shows while the family is applied with unsaved changes. */
const canSaveVariant = computed(() => layerEdit.canCreateVariant(props.layer));

/** True while a jump highlights this entry. */
const highlighted = computed(() => layerJump.highlightedId.value === props.layer.id);

/** Root element (scrolled into view on a jump). */
const rootEl = ref<HTMLElement | null>(null);

/** Template ref of the accordion item (a component): keeps its element. */
function setRoot(el: Element | ComponentPublicInstance | null) {
  rootEl.value = (el && '$el' in el ? el.$el : el) as HTMLElement | null;
}

watch(highlighted, (on) => {
  if (on) nextTick(() => rootEl.value?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }));
}, { immediate: true });
</script>

<template>
  <AccordionItem
    :ref="setRoot"
    :value="layer.id"
    class="rounded-md overflow-hidden !border-b border border-border/50 bg-background/20 transition-shadow"
    :class="highlighted ? 'ring-2 ring-primary/70' : ''"
    :data-highlighted="highlighted ? '' : undefined"
    data-testid="layer-entry"
  >
    <!-- Custom header: rename + accordion trigger (as a preset entry) -->
    <AccordionHeader class="w-full relative" @contextmenu.prevent="openContextMenu($event, layer)">
      <AccordionTrigger
        class="flex-1 px-3 py-2 text-xs font-medium hover:no-underline border-border/40 transition-colors [&>svg]:hidden flex items-center justify-between w-full"
        :class="[isActive ? 'text-primary' : 'text-foreground']"
      >
        <div class="flex items-center gap-2 flex-1 min-w-0 w-full" @dblclick.stop="rename.startRename(layer)">
          <LayerGlyph :layer="resolved" :active="isActive" />
          <PresetNameField :preset="layer" />
        </div>

        <!-- Action buttons -->
        <div class="flex items-center">
          <!-- Usage: "n presets"; nothing while no preset uses the layer -->
          <span
            v-if="usage > 0"
            class="shrink-0 text-[10px] font-normal tabular-nums text-muted-foreground"
            data-testid="layer-usage"
          >
            {{ usageText(usage) }}
          </span>

          <!-- Create variant -->
          <button
            v-if="canSaveVariant"
            type="button"
            class="flex items-center justify-center p-1.5 text-xs font-medium hover:opacity-100 opacity-60 transition-opacity text-foreground"
            title="Create Variant from current changes"
            data-testid="layer-create-variant"
            @click.stop="layerEdit.createVariant(layer)"
          >
            <GitFork class="size-3.5 shrink-0" />
          </button>

          <!-- Overwrite -->
          <button
            v-if="canOverwrite"
            type="button"
            class="flex items-center justify-center p-1.5 text-xs font-medium hover:opacity-100 opacity-60 transition-opacity"
            :title="`Overwrite Layer with current changes (${shortcutLabel('design.overwritePreset') ?? 'no shortcut'})`"
            data-testid="layer-overwrite"
            @click.stop="layerEdit.overwrite(layer)"
          >
            <Save class="size-3.5 shrink-0 text-foreground" />
          </button>

          <!-- Apply / remove (same button as a preset's play / stop) -->
          <button
            type="button"
            class="flex items-center justify-center pl-2 pr-3 py-1 text-xs font-medium hover:opacity-80 transition-opacity"
            :title="isActive ? 'Remove layer' : 'Apply layer'"
            :aria-label="isActive ? `Remove ${layer.name}` : `Apply ${layer.name}`"
            @click.stop="layerActions.toggle(layer)"
          >
            <Square v-if="isActive" class="size-3.5 shrink-0 fill-primary text-primary" />
            <Play v-else class="size-3.5 text-muted-foreground/50 hover:text-muted-foreground shrink-0 transition-colors" />
          </button>
        </div>
      </AccordionTrigger>
    </AccordionHeader>

    <!-- Content and variants of the layer -->
    <AccordionContent class="pb-0">
      <div class="py-1 px-1 border-t border-border/30">
        <LayerContentList :layer="resolved" />
        <LayerVariantRow v-for="variant in variants" :key="variant.id" :variant="variant" />
      </div>
    </AccordionContent>
  </AccordionItem>
</template>

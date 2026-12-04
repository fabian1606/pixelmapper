<script setup lang="ts">
/**
 * One variant inside an expanded layer, in the look of a preset variant
 * (`PresetVariantRow`): branch line, the variant's mark, name, overwrite and
 * play / stop, then its content rows. Play / stop applies the variant with
 * the target rule; it then replaces its base (or another variant) in the
 * slot on those fixtures.
 */
import { computed, nextTick, ref, watch } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import { Play, Save, Square } from 'lucide-vue-next';
import PresetNameField from './PresetNameField.vue';
import LayerGlyph from './LayerGlyph.vue';
import LayerContentList from './LayerContentList.vue';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{ variant: Preset }>();

const { lists, layerActions, layerEdit, layerJump, rename, openContextMenu } = usePresetPanelContext();

/** The variant with its content resolved (patch over its base). */
const resolved = computed(() => lists.presetById.value.get(props.variant.id) ?? props.variant);

/** True while the variant is assigned to any fixture. */
const isActive = computed(() => lists.activeLayerIds.value.has(props.variant.id));

/** Overwrite shows while it is assigned with unsaved changes in its slot. */
const canOverwrite = computed(() => layerEdit.canOverwrite(props.variant));

/** True while a jump highlights this variant. */
const highlighted = computed(() => layerJump.highlightedId.value === props.variant.id);

/** Root element (scrolled into view on a jump). */
const rootEl = ref<HTMLElement | null>(null);

watch(highlighted, (on) => {
  if (on) nextTick(() => rootEl.value?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }));
}, { immediate: true });
</script>

<template>
  <div ref="rootEl" class="relative mt-2 rounded-sm" :class="highlighted ? 'ring-2 ring-primary/70' : ''" data-testid="layer-variant">
    <!-- The main branch line for this variant -->
    <div class="absolute left-3 top-0 bottom-0 w-px bg-primary/20 pointer-events-none" />

    <!-- Variant header -->
    <div
      class="relative flex items-center justify-between w-full px-2 py-1 text-xs font-medium transition-colors group/var"
      :class="isActive ? 'text-primary' : 'text-foreground'"
      @contextmenu.prevent="openContextMenu($event, variant)"
    >
      <!-- horizontal tick -->
      <div class="absolute left-3 top-1/2 w-3 border-t border-primary/20 pointer-events-none" />

      <div class="flex items-center gap-2 flex-1 min-w-0 w-full pl-5" @dblclick.stop="rename.startRename(variant)">
        <LayerGlyph :layer="resolved" :active="isActive" />
        <PresetNameField :preset="variant" />
      </div>

      <div class="flex items-center transition-opacity" :class="isActive ? 'opacity-100' : 'opacity-80 group-hover/var:opacity-100'">
        <!-- Variant overwrite -->
        <button
          v-if="canOverwrite"
          type="button"
          class="p-1.5 text-xs hover:opacity-100 opacity-60 text-foreground"
          title="Overwrite Variant"
          data-testid="layer-overwrite"
          @click.stop="layerEdit.overwrite(variant)"
        >
          <Save class="size-3.5 shrink-0" />
        </button>

        <!-- Variant play / stop -->
        <button
          type="button"
          class="pl-2 pr-1 py-1 text-xs hover:opacity-80"
          :title="isActive ? 'Stop variant' : 'Play variant'"
          :aria-label="isActive ? `Stop ${variant.name}` : `Play ${variant.name}`"
          @click.stop="layerActions.toggle(variant)"
        >
          <Square v-if="isActive" class="size-3.5 fill-primary text-primary shrink-0" />
          <Play v-else class="size-3.5 text-muted-foreground/50 hover:text-muted-foreground shrink-0 transition-colors" />
        </button>
      </div>
    </div>

    <!-- Variant content -->
    <div class="pl-6 pb-2 relative">
      <LayerContentList :layer="resolved" />
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * One variant inside an expanded preset: branch line, colour dot, name,
 * type menu, overwrite and play / stop, then its rows.
 */
import { computed } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import { Play, Save, Square } from 'lucide-vue-next';
import PresetColorDot from './PresetColorDot.vue';
import PresetNameField from './PresetNameField.vue';
import PresetTypeMenu from './PresetTypeMenu.vue';
import PresetCategoryRows from './PresetCategoryRows.vue';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{ variant: Preset }>();

const { selectedPresetId, canSaveActive, actions, rename, openContextMenu } = usePresetPanelContext();

/** True while this variant is the active preset. */
const isActive = computed(() => selectedPresetId.value === props.variant.id);
</script>

<template>
  <div class="relative mt-2">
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
        <PresetColorDot v-if="variant.type !== 'overwrite'" :preset="variant" />
        <PresetNameField :preset="variant" />
      </div>

      <div class="flex items-center transition-opacity" :class="isActive ? 'opacity-100' : 'opacity-80 group-hover/var:opacity-100'">
        <PresetTypeMenu :preset="variant" />

        <!-- Variant overwrite -->
        <button
          v-if="isActive && canSaveActive"
          type="button"
          class="p-1.5 text-xs hover:opacity-100 opacity-60 text-foreground"
          title="Overwrite Variant"
          @click.stop="actions.handleOverwrite(variant)"
        >
          <Save class="size-3.5 shrink-0" />
        </button>

        <!-- Variant play / stop -->
        <button
          type="button"
          class="pl-2 pr-1 py-1 text-xs hover:opacity-80"
          :title="isActive ? 'Stop variant' : 'Play variant'"
          :aria-label="isActive ? `Stop ${variant.name}` : `Play ${variant.name}`"
          @click.stop="actions.togglePresetApply(variant)"
        >
          <Square v-if="isActive" class="size-3.5 fill-primary text-primary shrink-0" />
          <Play v-else class="size-3.5 text-muted-foreground/50 hover:text-muted-foreground shrink-0 transition-colors" />
        </button>
      </div>
    </div>

    <!-- Variant rows -->
    <div class="pl-6 pb-2 relative">
      <PresetCategoryRows :preset="variant" :rows="variant.categories" compact />
    </div>
  </div>
</template>

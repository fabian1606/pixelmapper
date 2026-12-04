<script setup lang="ts">
/**
 * One base preset on the Presets side: accordion header (colour dot, name,
 * layer icons, extension badges / actions, type menu, variant, overwrite,
 * play / stop) and, expanded, its rows and variants.
 *
 * Extension slots `presets/preset:badges|actions` come from `PmListItem`
 * (slot path provided by the panel's `PmPanel id="presets"`).
 */
import { computed } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import { GitFork, Play, Save, Square } from 'lucide-vue-next';
import { AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { AccordionHeader } from 'reka-ui';
import { shortcutLabel } from '~/composables/use-shortcut-bindings';
import PmListItem from '~/components/primitives/PmListItem.vue';
import ScopeProvider from '~/components/extension-host/ScopeProvider.vue';
import { presetView } from '~/utils/extensions/scope-views';
import PresetColorDot from './PresetColorDot.vue';
import PresetNameField from './PresetNameField.vue';
import PresetTypeMenu from './PresetTypeMenu.vue';
import PresetCategoryRows from './PresetCategoryRows.vue';
import PresetVariantRow from './PresetVariantRow.vue';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{ preset: Preset }>();

const { selectedPresetId, canSaveActive, actions, rename, lists, openContextMenu } = usePresetPanelContext();

/** True while this preset is the active one. */
const isActive = computed(() => selectedPresetId.value === props.preset.id);

/** Variants of this preset. */
const variants = computed(() => lists.getVariants(props.preset.id));

/** "Create Variant" shows on the active family while it can be saved (unsaved changes or layers on top). */
const canSaveVariant = computed(() =>
  lists.activeBaseId.value === props.preset.id && canSaveActive.value && props.preset.type !== 'overwrite',
);
</script>

<template>
  <ScopeProvider name="preset" :get="() => presetView(preset)">
    <PmListItem
      id="preset"
      v-slot="{ Badges, Actions }"
      :as="AccordionItem"
      :manual="['badges', 'actions']"
      :value="preset.id"
      class="rounded-md overflow-hidden !border-b border border-border/50 bg-background/20"
    >
      <!-- Custom header: rename + accordion trigger -->
      <AccordionHeader class="w-full relative" @contextmenu.prevent="openContextMenu($event, preset)">
        <AccordionTrigger
          class="flex-1 px-3 py-2 text-xs font-medium hover:no-underline border-border/40 transition-colors [&>svg]:hidden flex items-center justify-between w-full"
          :class="[isActive ? 'text-primary' : 'text-foreground']"
        >
          <div class="flex items-center gap-2 flex-1 min-w-0 w-full" @dblclick.stop="rename.startRename(preset)">
            <PresetColorDot v-if="preset.type !== 'overwrite'" :preset="preset" />
            <PresetNameField :preset="preset" />
            <component :is="Badges" />
          </div>

          <!-- Action buttons -->
          <div class="flex items-center">
            <component :is="Actions" />
            <PresetTypeMenu :preset="preset" />

            <!-- Create variant -->
            <button
              v-if="canSaveVariant"
              type="button"
              class="flex items-center justify-center p-1.5 text-xs font-medium hover:opacity-100 opacity-60 transition-opacity text-foreground"
              title="Create Variant from current changes"
              @click.stop="actions.quickSaveVariant(preset)"
            >
              <GitFork class="size-3.5 shrink-0" />
            </button>

            <!-- Overwrite -->
            <button
              v-if="isActive && canSaveActive"
              type="button"
              class="flex items-center justify-center p-1.5 text-xs font-medium hover:opacity-100 opacity-60 transition-opacity"
              :title="`Overwrite Preset with current changes (${shortcutLabel('design.overwritePreset') ?? 'no shortcut'})`"
              @click.stop="actions.handleOverwrite(preset)"
            >
              <Save class="size-3.5 shrink-0 text-foreground" />
            </button>

            <!-- Play / stop -->
            <button
              type="button"
              class="flex items-center justify-center pl-2 pr-3 py-1 text-xs font-medium hover:opacity-80 transition-opacity"
              :title="isActive ? 'Stop preset' : 'Play preset'"
              :aria-label="isActive ? `Stop ${preset.name}` : `Play ${preset.name}`"
              @click.stop="actions.togglePresetApply(preset)"
            >
              <Square v-if="isActive" class="size-3.5 shrink-0 fill-primary text-primary" />
              <Play v-else class="size-3.5 text-muted-foreground/50 hover:text-muted-foreground shrink-0 transition-colors" />
            </button>
          </div>
        </AccordionTrigger>
      </AccordionHeader>

      <!-- Rows and variants of the preset -->
      <AccordionContent class="pb-0">
        <div class="py-1 px-1 border-t border-border/30">
          <PresetCategoryRows :preset="preset" :rows="preset.categories" />
          <PresetVariantRow v-for="variant in variants" :key="variant.id" :variant="variant" />
        </div>
      </AccordionContent>
    </PmListItem>
  </ScopeProvider>
</template>

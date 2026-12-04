<script setup lang="ts">
/**
 * Change bar of a layer tab (Values / Motion / Texture), one compact row
 * under the tab switch: the layer that supplies the edited slot (mark, name,
 * link icon) in the look of a layer entry of the presets sidebar. Once the
 * slot is edited, the same two icon buttons as in the sidebar appear:
 * "Create Variant" and "Overwrite" (updates the layer; the tooltip names how
 * many presets use it). Right-click offers the rarer actions: save as a new
 * layer, discard the changes. A layer variant shows resolved.
 *
 * Renders nothing (no height) when no layer supplies the slot.
 */
import { storeToRefs } from 'pinia';
import { GitFork, Plus, Save, Undo2 } from 'lucide-vue-next';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { EffectLayer } from '~/utils/effects/types';
import { useEngineStore } from '~/stores/engine-store';
import { usePresets } from '~/components/engine/composables/use-presets';
import { useHistory } from '~/components/engine/composables/use-history';
import { useGlobalContextMenu } from '~/composables/useGlobalContextMenu';
import { shortcutLabel } from '~/composables/use-shortcut-bindings';
import LayerGlyph from '../presets/LayerGlyph.vue';
import LinkInterlockedIcon from '../presets/LinkInterlockedIcon.vue';
import { usedInText } from '../presets/slot-rows';
import { useLayerSourceBar } from './use-layer-source-bar';

const props = defineProps<{
  fixtures: Fixture[];
  category: ChannelCategoryKey;
  layer: EffectLayer;
}>();

const engineStore = useEngineStore();
const { flatFixtures } = storeToRefs(engineStore);
const { savedPresets, getActivePresetResolved } = usePresets();
const history = useHistory();

const bar = useLayerSourceBar({
  fixtures: () => props.fixtures,
  category: () => props.category,
  layer: () => props.layer,
  savedPresets,
  allFixtures: () => flatFixtures.value,
  effects: () => engineStore.effects,
  composite: getActivePresetResolved,
  version: () => history.version.value,
  history,
});
const { source, kind, usage, updateCheck } = bar;

const { openMenu } = useGlobalContextMenu();

/** Right-click on an edited layer: the rarer actions. */
function onContextMenu(e: MouseEvent) {
  if (kind.value !== 'changed') return;
  openMenu(e, [
    { label: 'Save as new layer', icon: Plus, disabled: !!updateCheck.value, action: () => bar.saveNew() },
    { isSeparator: true },
    { label: 'Discard changes', icon: Undo2, action: () => bar.discard() },
  ]);
}
</script>

<template>
  <div
    v-if="kind !== 'none' && source"
    class="flex items-center gap-2 pl-3 rounded-md border border-border/50 bg-background/20 text-xs"
    :data-source-bar="kind"
    @contextmenu.prevent="onContextMenu"
  >
    <LayerGlyph :layer="source" active />
    <span class="flex-1 min-w-0 truncate py-2 font-medium text-foreground">{{ source.name }}</span>
    <span class="shrink-0 text-muted-foreground" title="Linked layer"><LinkInterlockedIcon class="size-3.5" /></span>

    <!-- Same buttons as a layer entry of the presets sidebar; only while the slot is edited -->
    <div class="flex items-center pr-1.5" :class="{ 'pr-3': kind !== 'changed' }">
      <template v-if="kind === 'changed'">
        <button
          type="button"
          class="flex items-center justify-center p-1.5 text-xs font-medium hover:opacity-100 opacity-60 transition-opacity text-foreground disabled:opacity-30 disabled:cursor-default"
          :title="updateCheck ?? 'Create Variant from current changes'"
          aria-label="Create Variant from current changes"
          :disabled="!!updateCheck"
          data-testid="source-bar-save-variant"
          @click.stop="bar.saveVariant()"
        >
          <GitFork class="size-3.5 shrink-0" />
        </button>
        <button
          type="button"
          class="flex items-center justify-center p-1.5 text-xs font-medium hover:opacity-100 opacity-60 transition-opacity disabled:opacity-30 disabled:cursor-default"
          :title="updateCheck ?? `Overwrite Layer with current changes (${shortcutLabel('design.overwritePreset') ?? 'no shortcut'}) — ${usedInText(usage)}`"
          aria-label="Overwrite Layer with current changes"
          :disabled="!!updateCheck"
          data-testid="source-bar-overwrite"
          @click.stop="bar.update()"
        >
          <Save class="size-3.5 shrink-0 text-foreground" />
        </button>
      </template>
    </div>
  </div>
</template>

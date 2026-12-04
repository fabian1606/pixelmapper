<script setup lang="ts">
/**
 * Type dropdown of a preset or variant: Normal | Flash | Overwrite (Strobe,
 * Blind, Blackout). Overwrite is blocked while the preset has variants.
 */
import { computed } from 'vue';
import type { OverwriteTarget, Preset } from '~/utils/engine/preset-types';
import { Activity, Layers, Zap } from 'lucide-vue-next';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuPortal,
} from '@/components/ui/dropdown-menu';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{ preset: Preset }>();

const { actions } = usePresetPanelContext();

/** Overwrite targets in menu order. */
const TARGETS: { value: OverwriteTarget; label: string }[] = [
  { value: 'strobe', label: 'Strobe' },
  { value: 'blind', label: 'Blind' },
  { value: 'blackout', label: 'Blackout' },
];

/** Tooltip of the trigger. */
const description = computed(() => {
  const p = props.preset;
  if (p.type === 'flash') return 'Flash: Active only while triggered';
  if (p.type === 'overwrite') return `Overwrite: Replaces the global ${p.overwriteTarget || 'FX'} button`;
  return 'Normal: Standard preset variant';
});

/** Overwrite is only offered without variants. */
const canOverwrite = computed(() => actions.canOverwrite(props.preset));
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <button
        type="button"
        class="flex items-center justify-center p-1.5 text-xs hover:opacity-100 opacity-60 transition-opacity text-foreground"
        :title="description"
        @click.stop
      >
        <Zap v-if="preset.type === 'flash'" class="size-3.5 shrink-0 text-yellow-500" />
        <template v-else-if="preset.type === 'overwrite'">
          <Activity class="size-3.5 shrink-0 text-orange-500" />
          <span class="ml-1 text-[9px] uppercase font-bold text-orange-500">{{ preset.overwriteTarget?.substring(0, 3) || 'FX' }}</span>
        </template>
        <Layers v-else class="size-3.5 shrink-0" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent class="w-40">
      <DropdownMenuItem :class="{ 'text-primary': !preset.type || preset.type === 'normal' }" @click.stop="actions.setPresetType(preset, 'normal')">
        <Layers class="mr-3 size-4 opacity-70" /> Normal
      </DropdownMenuItem>
      <DropdownMenuItem :class="{ 'text-primary': preset.type === 'flash' }" @click.stop="actions.setPresetType(preset, 'flash')">
        <Zap class="mr-3 size-4 opacity-70" /> Flash
      </DropdownMenuItem>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger :class="{ 'text-primary': preset.type === 'overwrite', 'opacity-40 pointer-events-none': !canOverwrite }">
          <Activity class="mr-3 size-4 opacity-70" /> Overwrite
        </DropdownMenuSubTrigger>
        <DropdownMenuPortal>
          <DropdownMenuSubContent class="w-32">
            <DropdownMenuItem
              v-for="t in TARGETS"
              :key="t.value"
              :class="{ 'text-primary': preset.type === 'overwrite' && preset.overwriteTarget === t.value }"
              @click.stop="actions.setPresetType(preset, 'overwrite', t.value)"
            >
              {{ t.label }}
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuPortal>
      </DropdownMenuSub>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

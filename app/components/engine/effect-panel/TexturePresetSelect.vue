<script setup lang="ts">
/**
 * Preset dropdown of a texture kind (first row of the kind's group, like the
 * approved NOISE preset of UX 3B, now for every kind): the kind's presets,
 * plus a disabled "Custom" entry while no preset matches.
 */
import { computed } from 'vue';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import type { TextureKind } from '~/utils/effects/types';
import { TEXTURE_KINDS } from './element-kinds';
import { presetLabel, presetOptions } from './texture-feature-options';

const props = defineProps<{
  kind: TextureKind;
  /** Matched preset id, or null ("Custom"). */
  presetId: string | null;
}>();

const emit = defineEmits<{
  select: [id: string];
  'dropdown-open-change': [boolean];
}>();

/** Kind label and icon (trigger, aria-label). */
const kindInfo = computed(() => TEXTURE_KINDS[props.kind]);
const options = computed(() => presetOptions(props.kind));
</script>

<template>
  <Select
    :model-value="presetId ?? 'custom'"
    @update:model-value="v => emit('select', String(v))"
    @update:open="v => emit('dropdown-open-change', v)"
  >
    <SelectTrigger class="w-full !h-8 text-xs" :aria-label="`${kindInfo.label} preset`">
      <span class="flex items-center gap-1.5">
        <component :is="kindInfo.icon" class="h-3.5 w-3.5 text-muted-foreground" />
        {{ presetLabel(kind, presetId) }}
      </span>
    </SelectTrigger>
    <SelectContent>
      <SelectItem v-for="p in options" :key="p.value" :value="p.value" class="text-xs">{{ p.label }}</SelectItem>
      <SelectItem v-if="!presetId" value="custom" disabled class="text-xs">Custom</SelectItem>
    </SelectContent>
  </Select>
</template>

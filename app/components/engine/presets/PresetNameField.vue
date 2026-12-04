<script setup lang="ts">
/**
 * Name of a preset or layer entry; turns into an input while it is being
 * renamed (Enter / blur saves, Escape cancels). Focuses and selects itself
 * when rename starts.
 */
import { computed, nextTick, ref, watch } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import { Input } from '@/components/ui/input';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{ preset: Preset }>();

const { rename } = usePresetPanelContext();
const { renamingId, renameValue } = rename;

/** True while this entry is renamed. */
const editing = computed(() => renamingId.value === props.preset.id);

/** The input component (shadcn `Input` renders a native input as root). */
const inputRef = ref<{ $el?: HTMLElement } | null>(null);

/** Focuses and selects the input's text. */
function focusInput() {
  const el = inputRef.value?.$el;
  const input = el instanceof HTMLInputElement ? el : el?.querySelector('input');
  input?.focus();
  input?.select();
}

watch(editing, (on) => {
  if (on) nextTick(focusInput);
}, { immediate: true });

/** Blur saves (Escape already left rename mode, so it is a no-op then). */
function onBlur() {
  if (editing.value) rename.confirmRename();
}
</script>

<template>
  <Input
    v-if="editing"
    ref="inputRef"
    v-model="renameValue"
    class="h-5 text-xs px-1 py-0 flex-1 min-w-0"
    @keydown.prevent.enter="rename.confirmRename()"
    @keydown.prevent.escape="rename.cancelRename()"
    @blur="onBlur"
    @click.stop
  />
  <span v-else class="flex-1 text-left truncate">{{ preset.name }}</span>
</template>

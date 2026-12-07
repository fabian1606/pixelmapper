<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import type { PresetRename } from '~/components/engine/presets/use-preset-rename';

/**
 * Name of a preset / layer in a section list. Double-click turns it into an
 * input; Enter or blur renames the preset itself (one undo step, shared
 * `usePresetRename`), Escape cancels. The list owns the rename state so only
 * one row is edited at a time.
 */
const props = defineProps<{
  /** The listed preset; null when it no longer exists. */
  preset: Preset | null;
  /** Rename state of the surrounding list. */
  rename: PresetRename;
  /** Hidden entries are shown struck through. */
  hidden?: boolean;
}>();

const { renamingId, renameValue } = props.rename;

/** True while this entry is renamed. */
const editing = computed(() => !!props.preset && renamingId.value === props.preset.id);

const inputRef = ref<HTMLInputElement | null>(null);

// Focus and select the text as soon as the input appears.
watch(editing, (on) => {
  if (!on) return;
  nextTick(() => {
    inputRef.value?.focus();
    inputRef.value?.select();
  });
});

function start() {
  if (props.preset) props.rename.startRename(props.preset);
}

/** Blur saves (Escape already left rename mode, so it is a no-op then). */
function onBlur() {
  if (editing.value) props.rename.confirmRename();
}
</script>

<template>
  <input
    v-if="editing"
    ref="inputRef"
    v-model="renameValue"
    type="text"
    class="flex-1 min-w-0 text-[11px] bg-background border border-border rounded px-1 py-0.5"
    aria-label="Name"
    @keydown.prevent.enter="rename.confirmRename()"
    @keydown.prevent.escape="rename.cancelRename()"
    @blur="onBlur"
  />
  <span
    v-else
    class="flex-1 min-w-0 truncate"
    :class="{
      'text-destructive italic': !preset,
      'text-muted-foreground/40 line-through': preset && hidden,
    }"
    :title="preset ? 'Double-click to rename' : undefined"
    @dblclick.stop="start"
  >
    {{ preset?.name ?? '(deleted preset)' }}
  </span>
</template>

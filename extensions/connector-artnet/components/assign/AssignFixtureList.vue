<script setup lang="ts">
/**
 * Fixture column of the Assign Devices dialog: the fixtures that can take
 * the blinking device (its model, the port's universe), by address. A click
 * assigns; a link icon marks fixtures that have a device, a dot unsaved
 * changes. The last entry adds the device as a new fixture and shows the
 * address it will get. Right-click on a linked fixture opens the menu.
 */
import { computed } from 'vue';
import type { FixtureId } from '@pixelmapper/extension-api';
import type { AssignDraft } from '../../devices/use-assign-draft';

const props = defineProps<{ draft: AssignDraft }>();
const emit = defineEmits<{ menu: [id: FixtureId, event: MouseEvent] }>();

/** Address with three digits. */
const pad = (n: number) => String(n).padStart(3, '0');

const list = computed(() => props.draft.fixtures.value
  .filter(f => props.draft.canTake(f))
  .sort((a, b) => a.localAddress - b.localAddress)
  .map((f) => {
    const uid = props.draft.deviceOf(f.id);
    return { f, uid, pending: !!uid && props.draft.isPending(uid) };
  }));

/** The blinking device's fixture. */
const current = computed(() => {
  const uid = props.draft.selected.value;
  const t = uid ? props.draft.targetOf(uid) : null;
  return t?.kind === 'fixture' ? t.fixtureId : null;
});
/** Address of a new fixture of the blinking device. */
const newAddress = computed(() => (props.draft.selected.value ? props.draft.newAddress(props.draft.selected.value) : null));
/** Text when nothing fits. */
const empty = computed(() => (props.draft.selectedKey.value === undefined ? 'Reading the device…' : 'No fixture of this model in this universe'));

function onMenu(id: FixtureId, uid: string | null, event: MouseEvent) {
  if (!uid) return;
  event.preventDefault();
  emit('menu', id, event);
}
</script>

<template>
  <div class="flex min-h-0 flex-col gap-px overflow-y-auto px-2 pb-2 [scrollbar-width:thin]" data-assign-fixtures>
    <p v-if="!list.length" class="px-2 py-3 text-xs text-muted-foreground">{{ empty }}</p>
    <button
      v-for="{ f, uid, pending } in list"
      :key="f.id"
      type="button"
      class="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
      :class="f.id === current ? 'bg-accent font-medium' : ''"
      :title="uid ? `Linked to ${uid}` : 'No device'"
      :data-assign-fixture="f.id"
      @click="draft.assign(f.id)"
      @contextmenu="onMenu(f.id, uid, $event)"
    >
      <span class="min-w-0 flex-1 truncate">{{ f.name }}</span>
      <span v-if="pending" class="size-1.5 shrink-0 rounded-full bg-foreground" title="Not saved" />
      <!-- link icon -->
      <svg v-if="uid" class="size-3 shrink-0 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M9 17H7A5 5 0 0 1 7 7h2M15 7h2a5 5 0 1 1 0 10h-2M8 12h8" />
      </svg>
      <span class="shrink-0 font-mono text-[11px] font-normal tabular-nums text-muted-foreground">{{ pad(f.localAddress) }}</span>
    </button>
    <button
      type="button"
      class="mt-1 flex h-8 w-full items-center gap-2 rounded-md border-2 border-dashed border-border px-2 text-sm text-muted-foreground hover:bg-muted/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
      :disabled="newAddress === null"
      data-assign-new
      @click="draft.addNew()"
    >
      + New fixture
      <span class="ml-auto font-mono text-[11px] tabular-nums">{{ newAddress === null ? 'full' : pad(newAddress) }}</span>
    </button>
  </div>
</template>

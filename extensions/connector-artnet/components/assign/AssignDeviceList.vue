<script setup lang="ts">
/**
 * Device column of the Assign Devices dialog: the port's devices in two
 * groups, Open (no fixture) above Linked. A row shows the device label with
 * the end of its UID and, on the right, its address (red when taken, so a
 * new fixture would move) or the fixture it belongs to. The selected row
 * blinks with the device; a dot marks unsaved changes. Click selects,
 * right-click on a linked row opens the menu (`menu`).
 */
import { computed } from 'vue';
import type { RdmUid } from '../../bridge/protocol-model';
import type { DeviceEntry } from '../../devices/device-store';
import type { AssignDraft } from '../../devices/use-assign-draft';
import { deviceLabel } from '../../devices/addressing';

const props = defineProps<{ draft: AssignDraft }>();
const emit = defineEmits<{ menu: [uid: RdmUid, event: MouseEvent] }>();

/** One row. */
interface Row {
  uid: RdmUid;
  label: string;
  /** Last 4 characters of the UID (tells equal labels apart). */
  short: string;
  /** Right column. */
  right: string;
  /** The device's own address is taken. */
  taken: boolean;
  linked: boolean;
  pending: boolean;
}

/** Address with three digits. */
const pad = (n: number) => String(n).padStart(3, '0');

function rowOf(d: DeviceEntry): Row {
  const { draft } = props;
  const target = draft.targetOf(d.uid);
  const own = d.info?.dmxStartAddress ?? null;
  let right = own === null ? '—' : pad(own);
  let taken = false;
  if (target.kind === 'fixture') right = draft.fixtures.value.find(f => f.id === target.fixtureId)?.name ?? '—';
  else if (target.kind === 'new') right = `New · ${pad(target.localAddress)}`;
  else taken = own !== null && draft.newAddress(d.uid) !== own;
  return { uid: d.uid, label: deviceLabel(d), short: d.uid.slice(-4), right, taken, linked: target.kind !== 'none', pending: draft.isPending(d.uid) };
}

const rows = computed(() => props.draft.devices.value.map(rowOf));
const groups = computed(() => [
  { title: 'Open', rows: rows.value.filter(r => !r.linked) },
  { title: 'Linked', rows: rows.value.filter(r => r.linked) },
].filter(g => g.rows.length));

function onMenu(row: Row, event: MouseEvent) {
  if (!row.linked) return;
  event.preventDefault();
  emit('menu', row.uid, event);
}
</script>

<template>
  <div class="flex min-h-0 flex-col gap-px overflow-y-auto px-2 pb-2 [scrollbar-width:thin]" data-assign-devices>
    <template v-for="g in groups" :key="g.title">
      <p class="px-2 pb-1 pt-2.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/60">{{ g.title }}</p>
      <button
        v-for="r in g.rows"
        :key="r.uid"
        type="button"
        class="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
        :class="r.uid === draft.selected.value ? 'bg-accent font-medium' : ''"
        :title="`UID ${r.uid}`"
        :data-assign-device="r.uid"
        @click="draft.select(r.uid)"
        @contextmenu="onMenu(r, $event)"
      >
        <span
          class="size-1.5 shrink-0 rounded-full"
          :class="r.uid === draft.selected.value ? 'animate-pulse bg-foreground' : 'bg-muted-foreground/40'"
        />
        <span class="min-w-0 flex-1 truncate">{{ r.label }}<span class="ml-1 font-mono text-[11px] font-normal text-muted-foreground">{{ r.short }}</span></span>
        <span v-if="r.pending" class="size-1.5 shrink-0 rounded-full bg-foreground" title="Not saved" data-pending />
        <span
          class="shrink-0 text-[11px] font-normal tabular-nums"
          :class="[r.taken ? 'text-destructive' : 'text-muted-foreground', r.linked ? '' : 'font-mono']"
          :title="r.taken ? 'Address is taken: a new fixture gets the next free one' : undefined"
        >{{ r.right }}</span>
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * Device column of the Place tab: "To place" (the queue) above "Done"
 * (device → its fixture) and a collapsed "Not available" group (silent
 * devices, devices without DMX channels, …). The
 * selected row blinks with its device; a click selects a device (a Done row
 * goes back to blinking with its fixture so it can be checked or changed).
 * Universes only appear as a small address hint — the user thinks in
 * fixtures.
 *
 * Right-click on a device row: **Add as new fixture** (also when fixtures
 * of its model exist) and, for a placed device, **Unlink**. Below the
 * queue: **Add fixtures for N devices…** when devices still have no
 * candidate fixture (after "Not now" in the confirmation).
 */
import { computed, ref } from 'vue';
import type { FixtureId } from '@pixelmapper/extension-api';
import type { RdmUid } from '../../bridge/protocol-model';
import type { DeviceEntry } from '../../devices/device-store';
import type { PlaceSession } from '../../devices/setup/use-place-session';
import type { MenuItem } from './menu';
import SetupContextMenu from './SetupContextMenu.vue';
import { deviceLabel } from '../../devices/addressing';
import { portUniverse } from '../../devices/node-ports';

const props = defineProps<{
  session: PlaceSession;
  /** Fixture names by id (Done rows). */
  fixtureName: (id: FixtureId) => string;
}>();

/** One row. */
interface Row {
  uid: RdmUid;
  label: string;
  /** Last 4 characters of the UID (tells equal labels apart). */
  short: string;
  /** Right column: `U1.13`, or the fixture's name. */
  right: string;
}

/** `U1.13` of a device, `—` while unknown. */
function addressOf(d: DeviceEntry): string {
  const u = portUniverse(d.nodeId, d.port);
  const a = d.info?.dmxStartAddress;
  return u !== null && a ? `U${u}.${a}` : '—';
}

function rowOf(d: DeviceEntry): Row {
  const fixture = props.session.fixtureOf(d.uid);
  return { uid: d.uid, label: deviceLabel(d), short: d.uid.slice(-4), right: fixture ? props.fixtureName(fixture) : addressOf(d) };
}

const groups = computed(() => [
  { key: 'queue', title: `To place (${props.session.queue.value.length})`, rows: props.session.queue.value.map(rowOf) },
  { key: 'done', title: `Done (${props.session.done.value.length})`, rows: props.session.done.value.map(rowOf) },
].filter(g => g.rows.length));

// ── Right-click menu ───────────────────────────
const menu = ref<{ items: MenuItem[]; x: number; y: number } | null>(null);
function openMenu(uid: RdmUid, event: MouseEvent) {
  const s = props.session;
  s.select(uid);
  const items: MenuItem[] = [{ label: 'Add as new fixture', action: () => void s.addAsNew(uid) }];
  const fixture = s.fixtureOf(uid);
  if (fixture !== null) items.push({ label: 'Unlink', action: () => s.unlink(fixture) });
  menu.value = { items, x: event.clientX, y: event.clientY };
}

/** "Not available" expanded. */
const silentOpen = ref(false);
</script>

<template>
  <div class="flex min-h-0 flex-col gap-px overflow-y-auto px-2 pb-2 [scrollbar-width:thin]" data-place-queue>
    <template v-for="g in groups" :key="g.key">
      <p class="px-2 pb-1 pt-2.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/60" :data-place-group="g.key">{{ g.title }}</p>
      <button
        v-for="r in g.rows"
        :key="r.uid"
        type="button"
        class="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
        :class="r.uid === session.selected.value ? 'bg-accent font-medium' : ''"
        :title="`UID ${r.uid}`"
        :data-place-device="r.uid"
        @click="session.select(r.uid)"
        @contextmenu.prevent="openMenu(r.uid, $event)"
      >
        <span
          class="size-1.5 shrink-0 rounded-full"
          :class="r.uid === session.selected.value ? 'animate-pulse bg-foreground' : 'bg-muted-foreground/40'"
        />
        <span class="min-w-0 flex-1 truncate">{{ r.label }}<span class="ml-1 font-mono text-[11px] font-normal text-muted-foreground">{{ r.short }}</span></span>
        <span class="shrink-0 truncate text-[11px] font-normal tabular-nums text-muted-foreground" :class="g.key === 'queue' ? 'font-mono' : 'max-w-24'">{{ r.right }}</span>
      </button>
    </template>
    <!-- Devices still without a candidate fixture (after "Not now"). -->
    <button
      v-if="session.placeholders.missing.value && !session.placeholders.plan.value && !session.preparing.value"
      type="button"
      class="mt-1 flex h-8 w-full items-center rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      data-place-add-missing
      @click="session.placeholders.reopen()"
    >
      + Add fixtures for {{ session.placeholders.missing.value }} {{ session.placeholders.missing.value === 1 ? 'device' : 'devices' }}…
    </button>
    <p v-if="!session.devices.value.length && !session.preparing.value" class="px-2 pt-3 text-xs text-muted-foreground">No RDM devices found. Run a scan first.</p>

    <template v-if="session.unavailable.value.length">
      <button
        type="button"
        class="flex items-center gap-1 px-2 pb-1 pt-3 text-left text-[10px] font-medium uppercase tracking-wider text-muted-foreground/60 hover:text-muted-foreground"
        data-place-silent-toggle
        @click="silentOpen = !silentOpen"
      >
        <svg class="size-3 transition-transform" :class="silentOpen ? 'rotate-90' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
        Not available ({{ session.unavailable.value.length }})
      </button>
      <template v-if="silentOpen">
        <p
          v-for="u in session.unavailable.value"
          :key="u.device.uid"
          class="flex h-7 items-center truncate px-2 text-xs text-muted-foreground"
          :title="`UID ${u.device.uid}: ${u.reason}`"
          data-place-unavailable
        >
          {{ deviceLabel(u.device) }}<span class="ml-1 font-mono text-[11px]">{{ u.device.uid.slice(-4) }}</span>
        </p>
      </template>
    </template>
    <SetupContextMenu v-if="menu" :items="menu.items" :x="menu.x" :y="menu.y" @close="menu = null" />
  </div>
</template>

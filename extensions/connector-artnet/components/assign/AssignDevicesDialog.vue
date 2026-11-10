<script setup lang="ts">
/**
 * Assign Devices: which fixture each RDM device of one node port belongs to
 * (logic: `assignment.ts`, draft: `use-assign-draft.ts`). Three columns —
 * devices, the fixtures that can take the blinking device, a 2D preview —
 * and one Save for everything. A click on a fixture assigns the blinking
 * device and moves on to the next one; right-click on a linked device or
 * fixture offers Unlink. Cancel, Escape or the backdrop discard the draft.
 *
 * Mount it only while open (`v-if`): the draft is taken when it mounts and
 * Identify of the blinking device ends when it unmounts. Teleported to
 * `<body>` and styled like the app's dialogs (extensions may not import the
 * app's UI components); `data-overlay-root` keeps the sidebar open.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { FixtureId } from '@pixelmapper/extension-api';
import type { NodeId, PortRef, RdmUid } from '../../bridge/protocol-model';
import type { DeviceRuntime } from '../../devices/device-runtime';
import { applyAssignment, type AssignChange, type AssignOutcome } from '../../devices/assignment';
import { deviceLabel } from '../../devices/addressing';
import { portDisplayName } from '../../devices/node-ports';
import { useAssignDraft } from '../../devices/use-assign-draft';
import AssignDeviceList from './AssignDeviceList.vue';
import AssignFixtureList from './AssignFixtureList.vue';
import AssignPreviewMap from './AssignPreviewMap.vue';

const props = withDefaults(defineProps<{
  runtime: DeviceRuntime;
  nodeId: NodeId;
  port: PortRef;
  /** Device selected first (else the first one without a fixture). */
  initialUid?: RdmUid | null;
}>(), { initialUid: null });

const emit = defineEmits<{
  close: [];
  /** Saved: the project changed; the parent writes the devices in the background. */
  saved: [changes: AssignChange[], outcomes: AssignOutcome[]];
}>();

const draft = useAssignDraft(props.runtime, props.nodeId, props.port, props.initialUid);
const title = computed(() => `${portDisplayName(props.nodeId, props.port)} · ${draft.universe.value === null ? 'no universe' : `Universe ${draft.universe.value}`}`);

/** Fixture of the blinking device. */
const current = computed(() => {
  const uid = draft.selected.value;
  const t = uid ? draft.targetOf(uid) : null;
  return t?.kind === 'fixture' ? t.fixtureId : null;
});
/** Line above the preview. */
const hint = computed(() => {
  const d = draft.selected.value ? props.runtime.store.get(draft.selected.value) : null;
  if (!d) return draft.devices.value.length ? '' : 'No devices on this port';
  return current.value ? `${deviceLabel(d)} is blinking · click another fixture to move it` : `${deviceLabel(d)} is blinking · click its fixture`;
});

// ── Context menu (Unlink) ──────────────────────
const menu = ref<{ uid: RdmUid; x: number; y: number } | null>(null);
function openMenu(uid: RdmUid | null, event: MouseEvent) {
  if (uid) menu.value = { uid, x: Math.min(event.clientX, window.innerWidth - 176), y: event.clientY };
}
function unlink() {
  if (menu.value) draft.unlink(menu.value.uid);
  menu.value = null;
}
const fixtureMenu = (id: FixtureId, event: MouseEvent) => openMenu(draft.deviceOf(id), event);

// ── Save / close ───────────────────────────────
const saving = ref(false);
const error = ref<string | null>(null);
const count = computed(() => draft.changes.value.length);

async function save() {
  const changes = draft.changes.value;
  if (!changes.length || saving.value) return;
  saving.value = true;
  error.value = null;
  try {
    const outcomes = await applyAssignment(props.runtime, changes);
    emit('saved', changes, outcomes);
    emit('close');
  }
  catch (err) {
    error.value = (err as Error).message ?? String(err);
  }
  finally {
    saving.value = false;
  }
}

/** Escape closes the menu, else the dialog. */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  event.stopPropagation();
  if (menu.value) menu.value = null;
  else emit('close');
}
const closeMenu = () => { menu.value = null; };
onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('pointerdown', closeMenu);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('pointerdown', closeMenu);
});
</script>

<template>
  <Teleport to="body">
    <div data-overlay-root class="fixed inset-0 z-[150] flex items-center justify-center bg-black/80 p-4 animate-in fade-in-0" data-assign-dialog @click.self="emit('close')">
      <div role="dialog" aria-modal="true" aria-labelledby="pm-assign-title" class="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl animate-in fade-in-0 zoom-in-95">
        <header class="flex h-12 shrink-0 items-center gap-2.5 border-b border-border pl-4 pr-2">
          <h2 id="pm-assign-title" class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Assign devices</h2>
          <span class="truncate text-xs text-muted-foreground">{{ title }}</span>
          <button type="button" class="ml-auto grid size-[26px] place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground" aria-label="Close" data-close @click="emit('close')">
            <svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </header>

        <div class="grid h-[440px] min-h-0 grid-cols-[240px_220px_minmax(0,1fr)]">
          <section class="flex min-h-0 flex-col border-r border-border">
            <h3 class="flex h-10 shrink-0 items-center px-4 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Devices</h3>
            <AssignDeviceList :draft="draft" @menu="openMenu" />
          </section>
          <section class="flex min-h-0 flex-col border-r border-border">
            <h3 class="flex h-10 shrink-0 items-center px-4 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Fixtures</h3>
            <AssignFixtureList :draft="draft" @menu="fixtureMenu" />
          </section>
          <AssignPreviewMap
            :fixtures="draft.fixtures.value"
            :universe="draft.universe.value"
            :can-take="draft.canTake"
            :current="current"
            :linked="id => draft.deviceOf(id) !== null"
            :pending="id => { const uid = draft.deviceOf(id); return !!uid && draft.isPending(uid); }"
            :hint="hint"
            @pick="draft.assign"
            @menu="fixtureMenu"
          />
        </div>

        <footer class="flex h-14 shrink-0 items-center justify-end gap-2 border-t border-border px-4">
          <p v-if="error" class="mr-auto truncate text-xs text-destructive" data-assign-error>{{ error }}</p>
          <button type="button" class="h-8 rounded-md border border-border px-3 text-sm font-medium hover:bg-accent" data-assign-cancel @click="emit('close')">Cancel</button>
          <button
            type="button"
            class="h-8 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
            :disabled="!count || saving"
            data-assign-save
            @click="save"
          >
            {{ count ? `Save ${count}` : 'Save' }}
          </button>
        </footer>
      </div>

      <div
        v-if="menu"
        class="fixed z-[160] min-w-40 rounded-md border border-border bg-popover p-1 shadow-md"
        :style="{ left: `${menu.x}px`, top: `${menu.y}px` }"
        data-assign-menu
        @pointerdown.stop
      >
        <button type="button" class="flex h-8 w-full items-center rounded-sm px-2 text-left text-sm hover:bg-accent" data-assign-unlink @click="unlink">Unlink</button>
      </div>
    </div>
  </Teleport>
</template>

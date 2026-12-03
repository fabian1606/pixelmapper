<script setup lang="ts">
/**
 * Place tab of "Set up devices": which fixture each device is. Left the
 * device queue, right the project's canvas (host view `sceneCanvas`: the
 * editor's canvas in an embedded mode). One device blinks; a click on
 * its fixture places it immediately, and device and fixture then blink
 * together until Next (Enter) moves on — so a wrong click is fixed by
 * clicking another fixture. On an unplaced device the button skips it.
 *
 * The canvas (`PlaceCanvas`) has two tools: Select (a click places; marks
 * show which fixtures can be the device) and Move (arrange).
 */
import { computed, onBeforeUnmount, onMounted } from 'vue';
import { listFixtures, type FixtureId } from '@pixelmapper/extension-api';
import type { DeviceRuntime } from '../../devices/device-runtime';
import { deviceLabel } from '../../devices/addressing';
import { usePlaceSession } from '../../devices/setup/use-place-session';
import PlaceCanvas from './PlaceCanvas.vue';
import PlaceholderConfirm from './PlaceholderConfirm.vue';
import PlaceQueue from './PlaceQueue.vue';

const props = defineProps<{ runtime: DeviceRuntime }>();
const emit = defineEmits<{ patch: [] }>();

const session = usePlaceSession(props.runtime);
/** Fixture names by id (reactive through the model tick). */
const names = computed(() => new Map(listFixtures().map(f => [f.id, f.name])));
const fixtureName = (id: FixtureId) => names.value.get(id) ?? '—';

/** The blinking device's entry. */
const device = computed(() => (session.selected.value ? props.runtime.store.get(session.selected.value) : undefined));
const total = computed(() => session.devices.value.length);
const placedCount = computed(() => session.done.value.length);
const allPlaced = computed(() => total.value > 0 && placedCount.value === total.value);

/** Line above the preview. */
const hint = computed(() => {
  if (session.preparing.value) return 'Reading the devices…';
  const d = device.value;
  if (!d) return allPlaced.value ? 'All devices are placed' : '';
  const name = deviceLabel(d);
  const fixture = session.current.value;
  return fixture
    ? `${fixtureName(fixture)} and the device blink together? Click another fixture to change it`
    : `${name} is blinking · click its fixture`;
});

/** Next on a placed device, Skip on an unplaced one. */
const nextLabel = computed(() => (session.current.value ? 'Next' : 'Skip'));

/** Enter = Next, unless an input has the focus. */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.defaultPrevented) return;
  const target = event.target as HTMLElement | null;
  if (target && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName)) return;
  event.preventDefault();
  if (session.selected.value) session.next();
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <div class="relative flex min-h-0 flex-1 flex-col" data-place-tab>
    <div class="grid min-h-0 flex-1 grid-cols-[260px_minmax(0,1fr)]">
      <section class="flex min-h-0 flex-col border-r border-border">
        <PlaceQueue :session="session" :fixture-name="fixtureName" />
      </section>
      <PlaceCanvas :session="session" :hint="hint" />
    </div>
    <footer class="flex h-14 shrink-0 items-center gap-2 border-t border-border px-4">
      <p v-if="session.error.value" class="mr-auto truncate text-xs text-destructive" data-place-error>{{ session.error.value }}</p>
      <p v-else class="mr-auto text-xs tabular-nums text-muted-foreground" data-place-progress>{{ placedCount }} of {{ total }} placed</p>
      <button
        v-if="allPlaced"
        type="button"
        class="h-8 rounded-md border border-border px-3 text-sm font-medium hover:bg-accent"
        data-place-to-patch
        @click="emit('patch')"
      >
        Go to Patch →
      </button>
      <!-- A new fixture for the blinking device, also when fixtures of its model exist. -->
      <button
        v-if="!allPlaced"
        type="button"
        class="h-8 rounded-md border border-border px-3 text-sm font-medium hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
        :disabled="!session.selected.value"
        title="Add the blinking device as a new fixture below the scene"
        data-place-add-new
        @click="session.selected.value && session.addAsNew(session.selected.value)"
      >
        Add as new fixture
      </button>
      <button
        v-if="!allPlaced"
        type="button"
        class="h-8 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
        :disabled="!session.selected.value || session.queue.value.length === 0 && !session.current.value"
        title="Next device (Enter)"
        data-place-next
        @click="session.next()"
      >
        {{ nextLabel }} <span class="ml-1 opacity-60">⏎</span>
      </button>
    </footer>
    <!-- Before devices without a fixture become fixtures: ask. -->
    <PlaceholderConfirm
      v-if="session.placeholders.plan.value"
      :plan="session.placeholders.plan.value"
      @confirm="session.placeholders.confirm()"
      @dismiss="session.placeholders.dismiss()"
    />
  </div>
</template>

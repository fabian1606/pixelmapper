<script setup lang="ts">
/**
 * RDM status of a linked fixture in the scene list (plan D15, M6.7; slot
 * `scene/fixture:badges`, only for fixtures with an RDM link). The normal
 * state is quiet, problems are loud: Connected is a small greyed-out link
 * icon; Mismatch (click → *Write to device* / *Take from device*), Offline
 * and Unlinked are text badges. Tooltip: why, UID, firmware, last seen.
 */
import { computed, ref } from 'vue';
import { useScope } from '@pixelmapper/extension-api';
import { getDeviceRuntime, type DeviceRuntime } from '../devices/device-runtime';
import { fixtureLinkState } from '../devices/fixture-link-state';
import type { LinkStatusKind } from '../devices/link-status';
import { takeFromDevice, writeToDevice } from '../devices/patch-sync';
import MismatchPopover from './MismatchPopover.vue';

const props = defineProps<{
  /** Runtime to use (tests); default the app's. */
  runtime?: DeviceRuntime | null;
}>();

const fixture = useScope('fixture');
const runtime = props.runtime ?? getDeviceRuntime();

/** Link, device and status of the row's fixture (null without link or runtime). */
const state = computed(() => (runtime && fixture.value ? fixtureLinkState(runtime, fixture.value) : null));

/** Text and classes per status (theme tokens only); `icon` = drawn as the link icon instead of text. */
const STYLE: Record<LinkStatusKind, { text: string; cls: string; icon?: boolean }> = {
  connected: { text: 'Connected', cls: 'text-muted-foreground/50', icon: true },
  mismatch: { text: 'Mismatch', cls: 'bg-destructive/15 text-destructive hover:bg-destructive/25 cursor-pointer' },
  offline: { text: 'Offline', cls: 'bg-muted text-muted-foreground' },
  unlinked: { text: 'Unlinked', cls: 'border border-dashed border-border text-muted-foreground' },
};

const style = computed(() => (state.value ? STYLE[state.value.status.kind] : null));

/** Native tooltip: status reasons, UID, firmware, last seen. */
const tooltip = computed(() => {
  const s = state.value;
  if (!s) return '';
  const lines = [`RDM: ${STYLE[s.status.kind].text}`, ...s.status.reasons, `UID ${s.link.uid} · ${s.portName}`];
  const d = s.device;
  const fw = d?.description?.softwareVersionLabel ?? (d?.info ? `0x${d.info.softwareVersionId.toString(16)}` : null);
  if (fw) lines.push(`Firmware ${fw}`);
  lines.push(d?.lastSeen ? `Last seen ${new Date(d.lastSeen).toLocaleTimeString()}` : 'Not seen yet');
  if (s.status.kind === 'mismatch') lines.push('Click to resolve');
  return lines.join('\n');
});

const badge = ref<HTMLElement | null>(null);
const anchor = ref<{ left: number; bottom: number } | null>(null);

/** Mismatch: opens/closes the popover (without selecting the row). Other states: a normal row click. */
function onClick(e: MouseEvent) {
  if (state.value?.status.kind !== 'mismatch') return;
  e.stopPropagation();
  if (anchor.value) return void (anchor.value = null);
  const r = badge.value?.getBoundingClientRect();
  anchor.value = { left: r?.left ?? 0, bottom: r?.bottom ?? 0 };
}

/** Resolutions for the popover (bound to this row's fixture). */
const write = () => (runtime && fixture.value ? writeToDevice(runtime, fixture.value.id) : Promise.resolve());
const take = () => (runtime && fixture.value ? takeFromDevice(runtime, fixture.value.id) : Promise.resolve());
</script>

<template>
  <span
    v-if="state && style?.icon"
    ref="badge"
    data-rdm-badge
    :data-rdm-state="state.status.kind"
    class="grid size-4 shrink-0 select-none place-items-center"
    :class="style.cls"
    :title="tooltip"
    :aria-label="`RDM: ${style.text}`"
  >
    <!-- Link (lucide "link-2"), 12 px -->
    <svg class="size-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 17H7A5 5 0 0 1 7 7h2" /><path d="M15 7h2a5 5 0 1 1 0 10h-2" /><line x1="8" x2="16" y1="12" y2="12" /></svg>
  </span>
  <span
    v-else-if="state && style"
    ref="badge"
    data-rdm-badge
    :data-rdm-state="state.status.kind"
    class="shrink-0 px-1 rounded text-[10px] leading-4 select-none whitespace-nowrap"
    :class="style.cls"
    :title="tooltip"
    @click="onClick"
  >
    {{ style.text }}
  </span>
  <MismatchPopover
    v-if="anchor && state?.status.kind === 'mismatch'"
    :anchor="anchor"
    :reasons="state.status.reasons"
    :write="write"
    :take="take"
    @close="anchor = null"
  />
</template>

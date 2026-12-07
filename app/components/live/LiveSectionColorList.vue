<script setup lang="ts">
import { computed, ref } from 'vue';
import { Eye, EyeOff, GripVertical } from 'lucide-vue-next';
import { useEngineStore } from '~/stores/engine-store';
import type { LiveSection, SectionColorEntry } from '~/utils/live/types';
import { colorNameFor, getPresetNaturalRGB, growColorVariants, type RGB } from '~/utils/live/color-utils';
import { arrangementSummary, buttonChoices, placeAtVisiblePosition } from '~/utils/live/section-arrangement';
import LiveSectionAssignMenu from './LiveSectionAssignMenu.vue';
import LiveSectionListHeader from './LiveSectionListHeader.vue';

/**
 * Palette editor of a 'color-variants' section: one row per color in slot
 * order. The first row mirrors the active preset and is fixed; the others
 * can be recolored, dragged to reorder and hidden with the eye. A hidden
 * color gets no button, the following colors move up. A right-click puts
 * a color on a chosen button.
 */
const props = defineProps<{
  section: LiveSection;
}>();

const emit = defineEmits<{
  /** The section's new palette. */
  change: [patch: Pick<LiveSection, 'colorVariants'>];
}>();

const engineStore = useEngineStore();

/** Natural RGB of the active preset — the base for the palette. */
const baseRGB = computed<RGB | null>(() => engineStore.selectedPresetId
  ? getPresetNaturalRGB(engineStore.selectedPresetId, engineStore.savedPresets, engineStore.flatFixtures)
  : null);

/** The palette as stored, grown to one visible color per member (hidden ones included). */
const entries = computed<SectionColorEntry[]>(() =>
  growColorVariants(props.section.colorVariants, props.section.members.length, baseRGB.value));

/** Hex string ("#rrggbb") of an entry; `null` (preset-natural) falls back to the active preset's color. */
function entryHex(entry: SectionColorEntry): string {
  const rgb = entry ?? baseRGB.value;
  if (!rgb) return '#000000';
  const toHex = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

/** One row per entry, with the number of the button it lands on (null = hidden). */
const rows = computed(() => {
  let position = 0;
  return entries.value.map((entry, index) => {
    const hidden = !!entry?.hidden;
    return { index, hex: entryHex(entry), hidden, position: hidden ? null : ++position };
  });
});

const hiddenCount = computed(() => rows.value.filter(r => r.hidden).length);
const summary = computed(() =>
  arrangementSummary(rows.value.length - hiddenCount.value, hiddenCount.value, props.section.members.length));

/** Name of an entry for the right-click menu (the color's name). */
function entryName(entry: SectionColorEntry): string {
  return entry ? colorNameFor(entry) : 'Preset';
}

/** Buttons a color can be assigned to by right-click (button 1 is the fixed "Preset" color). */
const buttons = computed(() => buttonChoices(
  entries.value.slice(1).filter(e => !e?.hidden).map(entryName),
  1,
  props.section.members.length,
));

function hexToRGB(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return null;
  return { r: parseInt(m[1]!, 16), g: parseInt(m[2]!, 16), b: parseInt(m[3]!, 16) };
}

/** Recolor one entry (entry 0 is always preset-natural and not user-editable). */
function onColorInput(index: number, value: string) {
  const rgb = hexToRGB(value);
  if (!rgb || index <= 0) return;
  emit('change', { colorVariants: entries.value.map((e, i) => i === index ? { ...e, ...rgb } : e) });
}

function regenerate() {
  emit('change', { colorVariants: growColorVariants(undefined, props.section.members.length, baseRGB.value) });
}

// ── Show / hide ──────────────────────────────────────────────────────────────

function toggleHidden(index: number) {
  if (index <= 0) return;
  const next = entries.value.map((e, i) => {
    if (i !== index || !e) return e;
    const { hidden, ...rgb } = e;
    return hidden ? rgb : { ...rgb, hidden: true };
  });
  // Re-grow so a hidden color's slot is filled (or a surplus color is dropped again).
  emit('change', { colorVariants: growColorVariants(next, props.section.members.length, baseRGB.value) });
}

// ── Assign to button (right-click) ───────────────────────────────────────────

/** Puts a color on the given button: it moves there and is shown; the others move along. */
function assignToButton(index: number, button: number) {
  if (index <= 0) return;
  // Entries are addressed by their index in the stored list (entry 0 stays in front).
  const keys = entries.value.map((_, i) => String(i)).slice(1);
  const hidden = new Set(keys.filter(k => entries.value[Number(k)]?.hidden));
  const order = placeAtVisiblePosition(keys, hidden, String(index), button - 1);
  const next: SectionColorEntry[] = [null, ...order.map((k) => {
    const entry = entries.value[Number(k)] ?? null;
    if (Number(k) !== index || !entry) return entry;
    const { hidden: _hidden, ...rgb } = entry;
    return rgb;
  })];
  emit('change', { colorVariants: growColorVariants(next, props.section.members.length, baseRGB.value) });
}

// ── Drag to reorder ──────────────────────────────────────────────────────────

const dragFromIdx = ref<number | null>(null);
const dragOverIdx = ref<number | null>(null);

function onDrop(toIdx: number) {
  const from = dragFromIdx.value;
  dragFromIdx.value = null;
  dragOverIdx.value = null;
  // Entry 0 (preset-natural) keeps its place: nothing moves from or onto it.
  if (from === null || from === toIdx || from <= 0 || toIdx <= 0) return;
  const next = [...entries.value];
  const [moved] = next.splice(from, 1);
  if (moved === undefined) return;
  next.splice(toIdx, 0, moved);
  emit('change', { colorVariants: next });
}
</script>

<template>
  <div class="flex flex-col gap-1.5">
    <LiveSectionListHeader title="Colors" :summary="summary">
      <button
        type="button"
        class="text-[10px] text-muted-foreground/70 hover:text-muted-foreground underline-offset-2 hover:underline"
        title="Regenerate evenly distributed colors, show all"
        @click="regenerate"
      >
        Regenerate
      </button>
    </LiveSectionListHeader>
    <div class="flex flex-col gap-1">
      <LiveSectionAssignMenu
        v-for="row in rows"
        :key="row.index"
        :buttons="row.index > 0 ? buttons : []"
        :current="row.position"
        @assign="(button) => assignToButton(row.index, button)"
      >
        <div
          class="flex items-center gap-1 text-[10px] rounded"
          :class="dragOverIdx === row.index && row.index > 0 ? 'border-t-2 border-primary' : ''"
          :draggable="row.index > 0"
          @dragstart="dragFromIdx = row.index"
          @dragover.prevent="dragOverIdx = row.index"
          @drop="onDrop(row.index)"
          @dragend="dragFromIdx = null; dragOverIdx = null"
        >
          <GripVertical
            class="size-3 shrink-0 text-muted-foreground/40"
            :class="row.index > 0 ? 'cursor-grab active:cursor-grabbing' : 'invisible'"
          />
          <span class="text-muted-foreground/60 w-4 tabular-nums shrink-0">{{ row.position ?? '–' }}</span>
          <template v-if="row.index === 0">
            <div
              class="w-5 h-5 rounded border border-border shrink-0"
              :style="{ backgroundColor: row.hex }"
            />
            <span class="flex-1 min-w-0 truncate text-muted-foreground/70">Preset (auto)</span>
          </template>
          <template v-else>
            <input
              type="color"
              class="w-5 h-5 rounded border border-border shrink-0 cursor-pointer bg-transparent p-0"
              :class="{ 'opacity-40': row.hidden }"
              :value="row.hex"
              @input="(e) => onColorInput(row.index, (e.target as HTMLInputElement).value)"
            />
            <span
              class="flex-1 min-w-0 truncate font-mono"
              :class="row.hidden ? 'text-muted-foreground/40 line-through' : 'text-muted-foreground/70'"
            >
              {{ row.hex }}
            </span>
            <button
              type="button"
              class="shrink-0 p-1 rounded hover:bg-accent"
              :class="row.hidden ? 'text-muted-foreground/40' : 'text-muted-foreground'"
              :title="row.hidden ? 'Show in section' : 'Hide from section'"
              :aria-pressed="!row.hidden"
              @click="toggleHidden(row.index)"
            >
              <EyeOff v-if="row.hidden" class="size-3" />
              <Eye v-else class="size-3" />
            </button>
          </template>
        </div>
      </LiveSectionAssignMenu>
    </div>
  </div>
</template>

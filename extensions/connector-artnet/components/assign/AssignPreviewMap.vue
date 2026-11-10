<script setup lang="ts">
/**
 * Read-only 2D preview of the Assign Devices dialog: every fixture at its
 * canvas position (fitted to the box), drawn like the 2D canvas (dark body,
 * faint outline, name tag). Fixtures that can take the blinking device are
 * clickable (a click assigns); the others are faint. The fixture of the
 * blinking device has a bright outline, fixtures without a device a dashed
 * one, unsaved changes a dot. Right-click on a linked fixture: `menu`.
 */
import { computed } from 'vue';
import type { FixtureId } from '@pixelmapper/extension-api';
import type { AssignFixture } from '../../devices/assignment';
import { fitFixtures, type PreviewShape } from './preview-geometry';

const props = defineProps<{
  fixtures: AssignFixture[];
  /** Universe of the port (tags of other universes name theirs). */
  universe: number | null;
  /** Fixture can take the blinking device. */
  canTake: (f: AssignFixture) => boolean;
  /** Fixture of the blinking device. */
  current: FixtureId | null;
  /** Fixture has a device in the draft. */
  linked: (id: FixtureId) => boolean;
  /** Fixture's link is unsaved. */
  pending: (id: FixtureId) => boolean;
  /** Line above the drawing. */
  hint: string;
}>();
const emit = defineEmits<{ pick: [id: FixtureId]; menu: [id: FixtureId, event: MouseEvent] }>();

/** Box of the drawing (SVG user units). */
const VIEW = { w: 600, h: 400 };
const shapes = computed<PreviewShape[]>(() => fitFixtures(props.fixtures, VIEW.w, VIEW.h, props.universe));

/** Classes of one fixture group. */
function classesOf(s: PreviewShape) {
  const take = props.canTake(s.fixture);
  return [
    take ? 'cursor-pointer [&:hover_.pm-body]:stroke-foreground' : 'opacity-30',
    s.fixture.id === props.current ? '[&_.pm-body]:stroke-foreground [&_.pm-body]:stroke-2' : '',
    props.linked(s.fixture.id) ? '' : '[&_.pm-body]:[stroke-dasharray:3_3]',
  ];
}

function onClick(s: PreviewShape) {
  if (props.canTake(s.fixture)) emit('pick', s.fixture.id);
}
function onMenu(s: PreviewShape, event: MouseEvent) {
  if (!props.linked(s.fixture.id)) return;
  event.preventDefault();
  emit('menu', s.fixture.id, event);
}
</script>

<template>
  <div class="relative min-h-0 flex-1" data-assign-map>
    <svg class="absolute inset-0 size-full" :viewBox="`0 0 ${VIEW.w} ${VIEW.h}`" preserveAspectRatio="xMidYMid meet" aria-label="Fixture preview">
      <g
        v-for="s in shapes"
        :key="s.fixture.id"
        :class="classesOf(s)"
        :data-map-fixture="s.fixture.id"
        @click="onClick(s)"
        @contextmenu="onMenu(s, $event)"
      >
        <circle v-if="s.round" class="pm-body fill-neutral-800/85 stroke-white/20" stroke-width="1.5" :cx="s.x" :cy="s.y" :r="s.r" />
        <rect
          v-else
          class="pm-body fill-neutral-800/85 stroke-white/20"
          stroke-width="1.5"
          :x="s.x - s.w / 2" :y="s.y - s.h / 2" :width="s.w" :height="s.h" rx="3"
          :transform="`rotate(${s.rotation} ${s.x} ${s.y})`"
        />
        <rect class="fill-neutral-950/80 stroke-white/15" :x="s.x - s.labelWidth / 2" :y="s.labelY" :width="s.labelWidth" height="18" rx="4" />
        <text class="fill-neutral-200 text-[11px]" :x="s.x" :y="s.labelY + 13" text-anchor="middle">{{ s.label }}</text>
        <circle v-if="pending(s.fixture.id)" class="fill-foreground" :cx="s.x + s.labelWidth / 2 + 7" :cy="s.labelY + 9" r="3" />
      </g>
    </svg>
    <p class="pointer-events-none absolute inset-x-0 top-2.5 truncate px-4 text-center text-xs text-muted-foreground" data-assign-hint>{{ hint }}</p>
  </div>
</template>

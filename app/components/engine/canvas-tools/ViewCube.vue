<script setup lang="ts">
/**
 * View cube (view faces plan, Phase 6): CAD-like face switcher floating at
 * the top left of the 2D canvas, without a background and quieter than the
 * canvas toolbar.
 *
 * - CSS-3D cube (`preserve-3d`) with six labeled faces. The current face
 *   points at the viewer (highlighted); the cube leans toward the pointer so
 *   the neighbor in that direction becomes visible and clickable.
 * - A click on a face emits `select`; the host switches the canvas face.
 *   Changing faces animates the turn (~200 ms, the short way round).
 * - The host only mounts it while a view switch is needed (`needsViewSwitch`).
 *
 * `data-overlay-root` keeps clicks here from closing the properties panel
 * (see `FLOATING_OVERLAY_SELECTORS`).
 */
import { computed, ref, watch } from 'vue';
import { VIEW_FACES, type ViewFace } from '~/utils/views/view-faces';
import {
  CUBE_TRANSITION_MS,
  FACE_LABEL,
  FACE_ROTATION,
  REST_TILT,
  cubeTransform,
  faceTransform,
  nextRotation,
  pointerTilt,
  type CubeAngles,
} from './view-cube-geometry';

const props = defineProps<{
  /** Face the canvas currently shows. */
  face: ViewFace;
}>();

const emit = defineEmits<{
  /** A face was clicked. */
  (e: 'select', face: ViewFace): void;
}>();

/** Edge length of the cube (px); smaller than the toolbar's 38 px height. */
const CUBE_PX = 32;
/** Size of the hover zone around the cube (px); the tilt peaks at its edge. */
const ZONE_PX = 64;

/** Current cube turn (accumulates whole turns so transitions go the short way). */
const rotation = ref<CubeAngles>({ ...FACE_ROTATION[props.face] });
/** Screen tilt: follows the pointer while hovered, else the rest tilt. */
const tilt = ref<CubeAngles>({ ...REST_TILT });

// A new face turns the cube from where it is.
watch(() => props.face, (f) => {
  rotation.value = nextRotation(rotation.value, f);
});

/** Transform of the cube element. */
const transform = computed(() => cubeTransform(rotation.value, tilt.value));

/** Pointer over the hover zone: lean the cube toward it. */
function onPointerMove(e: PointerEvent) {
  const el = e.currentTarget as HTMLElement | null;
  const r = el?.getBoundingClientRect();
  if (!r) return;
  tilt.value = pointerTilt(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2), ZONE_PX / 2);
}

/** Pointer left: back to the rest tilt. */
function onPointerLeave() {
  tilt.value = { ...REST_TILT };
}

/** Face click: report it (no-op for the current face). */
function pick(f: ViewFace) {
  if (f !== props.face) emit('select', f);
}
</script>

<template>
  <div
    data-overlay-root
    data-view-cube
    role="toolbar"
    aria-label="View"
    class="absolute top-2 left-2 z-10 flex items-center justify-center select-none opacity-70 hover:opacity-100 transition-opacity"
    :style="{ width: `${ZONE_PX}px`, height: `${ZONE_PX}px`, perspective: '400px' }"
    @pointermove="onPointerMove"
    @pointerleave="onPointerLeave"
  >
    <div
      data-view-cube-body
      class="relative motion-reduce:transition-none"
      :style="{
        width: `${CUBE_PX}px`,
        height: `${CUBE_PX}px`,
        transformStyle: 'preserve-3d',
        transform,
        transition: `transform ${CUBE_TRANSITION_MS}ms ease-out`,
      }"
    >
      <!-- One button per face; faces turned away are hidden (backface) -->
      <button
        v-for="f in VIEW_FACES"
        :key="f"
        type="button"
        :data-face="f"
        :aria-pressed="f === face"
        :title="`${FACE_LABEL[f].charAt(0)}${FACE_LABEL[f].slice(1).toLowerCase()} view`"
        class="absolute inset-0 flex items-center justify-center rounded-[3px] border bg-background/85 text-[7px] font-semibold leading-none tracking-tight transition-colors"
        :class="f === face
          ? 'text-primary border-primary/70 cursor-default'
          : 'text-muted-foreground border-border hover:text-foreground hover:bg-muted cursor-pointer'"
        :style="{ transform: faceTransform(f, CUBE_PX / 2), backfaceVisibility: 'hidden' }"
        @click="pick(f)"
      >
        {{ FACE_LABEL[f] }}
      </button>
    </div>
  </div>
</template>

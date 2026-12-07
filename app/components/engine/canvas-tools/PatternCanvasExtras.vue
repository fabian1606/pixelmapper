<script setup lang="ts">
/**
 * Extras of the selected pattern on the canvas (approved UX S-A + SH-A):
 * the faint space grid around the drawn line (stripes, checker, rings,
 * diamonds, sectors; hexagon outlines for hex, the sites for
 * voronoi), copies of the line in every other container
 * ("Heads · each fixture", "Fixtures · each group"), the square
 * cell-size handle on the line and the round move handle in its middle
 * (round = move, square = size, as for texture areas). Only the handles
 * take presses.
 */
import type { ScreenPoint } from './glyph-geometry';
import type { SpaceGridView } from './pattern-canvas';

withDefaults(defineProps<{
  grid: SpaceGridView | null;
  ghosts: { start: ScreenPoint; end: ScreenPoint }[];
  /** Tooltip of the round move handle (texture cells: "Move cells"). */
  moveTitle?: string;
  /** Tooltip of the square cell handle (texture cells: "Cell size · rotation"). */
  cellTitle?: string;
}>(), { moveTitle: 'Move pattern', cellTitle: 'Cell size' });

const emit = defineEmits<{ 'cell-down': [MouseEvent]; 'move-down': [MouseEvent] }>();

/** Grid and ghost stroke (light blue) and handle colors of the approved mockups. */
const FX = '#6f9fd8';
const FX_LIGHT = '#9cc3f2';
const HANDLE_FILL = '#fafafa';
</script>

<template>
  <g data-pattern-extras>
    <!-- Space grid in the frame of the line -->
    <g
      v-if="grid"
      data-pattern-grid
      :transform="`translate(${grid.x} ${grid.y}) rotate(${grid.angle})`"
      :stroke="FX_LIGHT" stroke-opacity="0.2" fill="none" stroke-width="1" pointer-events="none"
    >
      <template v-if="grid.shape === 'stripes' || grid.shape === 'checker'">
        <line v-for="k in grid.steps" :key="`v${k}`" :x1="k * grid.cell" :y1="-grid.reach" :x2="k * grid.cell" :y2="grid.reach" />
      </template>
      <template v-if="grid.shape === 'checker'">
        <line v-for="k in grid.steps" :key="`h${k}`" :x1="-grid.reach" :y1="k * grid.cell" :x2="grid.reach" :y2="k * grid.cell" />
      </template>
      <template v-if="grid.shape === 'rings'">
        <circle v-for="k in grid.steps.filter(s => s > 0)" :key="`r${k}`" :r="k * grid.cell" />
      </template>
      <template v-if="grid.shape === 'diamonds'">
        <polygon
          v-for="k in grid.steps.filter(s => s > 0)" :key="`d${k}`"
          :points="`${k * grid.cell},0 0,${k * grid.cell} ${-k * grid.cell},0 0,${-k * grid.cell}`"
        />
      </template>
      <template v-if="grid.shape === 'hex'">
        <polygon v-for="(c, i) in grid.cells" :key="`x${i}`" :points="grid.hex" :transform="`translate(${c.x} ${c.y})`" />
      </template>
      <template v-if="grid.shape === 'voronoi'">
        <circle v-for="(c, i) in grid.cells" :key="`o${i}`" :cx="c.x" :cy="c.y" r="1.5" :fill="FX_LIGHT" fill-opacity="0.35" stroke="none" />
      </template>
      <template v-if="grid.shape === 'sectors'">
        <line
          v-for="a in grid.sectorAngles" :key="`s${a}`" x1="0" y1="0"
          :x2="Math.cos(a * Math.PI / 180) * grid.reach" :y2="Math.sin(a * Math.PI / 180) * grid.reach"
        />
      </template>
    </g>

    <!-- The line repeated in every other container -->
    <g v-for="(l, i) in ghosts" :key="`g${i}`" data-pattern-ghost opacity="0.35" pointer-events="none">
      <line :x1="l.start.x" :y1="l.start.y" :x2="l.end.x" :y2="l.end.y" :stroke="FX_LIGHT" stroke-width="1.5" stroke-dasharray="5 4" />
      <circle :cx="l.start.x" :cy="l.start.y" r="2.5" :fill="FX_LIGHT" />
    </g>

    <!-- Move: round handle in the middle of the line, shifts line and grid together -->
    <g
      v-if="grid"
      class="handle" data-handle="move"
      style="pointer-events: visiblePainted; cursor: move"
      @mousedown="emit('move-down', $event)"
    >
      <circle :cx="grid.move.x" :cy="grid.move.y" r="7" :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5" />
      <path
        :d="`M${grid.move.x - 3.5} ${grid.move.y}h7M${grid.move.x} ${grid.move.y - 3.5}v7`"
        :stroke="FX" stroke-width="1.5" stroke-linecap="round" pointer-events="none"
      />
      <title>{{ moveTitle }}</title>
    </g>

    <!-- Cell size: square handle on the line (drawn above the move handle) -->
    <rect
      v-if="grid?.handle"
      :x="grid.handle.x - 5" :y="grid.handle.y - 5" width="10" height="10" rx="1.5"
      :transform="`rotate(${grid.angle} ${grid.handle.x} ${grid.handle.y})`"
      :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5"
      class="handle" data-handle="cell"
      style="pointer-events: visiblePainted; cursor: grab"
      @mousedown="emit('cell-down', $event)"
    >
      <title>{{ cellTitle }}</title>
    </rect>
  </g>
</template>

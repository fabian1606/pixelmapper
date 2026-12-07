<script setup lang="ts">
/**
 * Unit rows of a texture (every kind): Unit (Pixel · Fixture · Group · All ·
 * Cells) and, for Cells, the Cell shape (Squares · Voronoi · Hex). The grid's
 * position, size and rotation are edited on the canvas.
 */
import { computed } from 'vue';
import { cellShapeOf, unitOf, usesCells } from '~/utils/effects/texture-features';
import type { Texture, TextureCellShape, TextureUnit } from '~/utils/effects/types';
import PanelSelectRow from './PanelSelectRow.vue';
import { CELL_SHAPE_OPTIONS, UNIT_OPTIONS } from './texture-feature-options';

const props = defineProps<{ texture: Texture }>();

const emit = defineEmits<{
  'set-unit': [TextureUnit];
  'set-cell-shape': [TextureCellShape];
  'dropdown-open-change': [boolean];
}>();

/** Cell shape only matters for the Cells unit. */
const showCellShape = computed(() => usesCells(props.texture));
</script>

<template>
  <PanelSelectRow
    label="Unit"
    :model-value="unitOf(texture)"
    :options="UNIT_OPTIONS"
    @update="v => emit('set-unit', v as TextureUnit)"
    @dropdown-open-change="v => emit('dropdown-open-change', v)"
  />
  <PanelSelectRow
    v-if="showCellShape"
    label="Cell shape"
    :model-value="cellShapeOf(texture)"
    :options="CELL_SHAPE_OPTIONS"
    @update="v => emit('set-cell-shape', v as TextureCellShape)"
    @dropdown-open-change="v => emit('dropdown-open-change', v)"
  />
</template>

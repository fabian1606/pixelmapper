<script setup lang="ts">
/**
 * Host view `sceneCanvas` (extension API 1.12): the editor's fixture
 * canvas (`FixtureEditor`) embedded in an extension's dialog. The project's
 * fixtures, an own renderer (`local`), no collaboration / sidebar / effect
 * side effects, and only the tools the extension asks for in `features`
 * (default: look only). `selectedIds` is shown and, with a selection tool,
 * updated through `update:selectedIds`; `pickable` + `pick` turn a click
 * into "this fixture"; `dimmed` greys fixtures out; `marks` rings pickable
 * fixtures (with a badge when taken); `context` reports right-clicks; `highlight` makes
 * fixtures blink white on the canvas by id (like RDM Identify: independent
 * of DMX addresses, nothing is output).
 */
import { computed } from 'vue';
import type { FixtureId, SceneCanvasContext, SceneCanvasFeatures } from '@pixelmapper/extension-api';
import { useEngineStore } from '~/stores/engine-store';
import { VIEW_CANVAS_FEATURES, type CanvasFeatures } from '~/components/engine/canvas-features';
import FixtureEditor from '~/components/engine/FixtureEditor.vue';

const props = defineProps<{
  features?: Partial<SceneCanvasFeatures>;
  selectedIds?: ReadonlySet<FixtureId>;
  pickable?: (id: FixtureId) => boolean;
  dimmed?: (id: FixtureId) => boolean;
  marks?: (id: FixtureId) => 'available' | 'taken' | 'current' | null;
  highlight?: readonly FixtureId[];
}>();
const emit = defineEmits<{
  'pick': [id: FixtureId];
  'update:selectedIds': [ids: Set<FixtureId>];
  'context': [target: SceneCanvasContext];
}>();

const engineStore = useEngineStore();
const fixtures = computed(() => engineStore.flatFixtures);
/** Embedded base (own renderer, no editor side effects) + the extension's tools. */
const features = computed<Partial<CanvasFeatures>>(() => ({ ...VIEW_CANVAS_FEATURES, ...props.features }));
const selection = computed({
  get: () => new Set<string | number>(props.selectedIds ?? []),
  set: ids => emit('update:selectedIds', new Set(ids)),
});

</script>

<template>
  <FixtureEditor
    v-model:selected-ids="selection"
    class="size-full"
    :fixtures="fixtures"
    :features="features"
    :pickable="pickable"
    :dimmed="dimmed"
    :blinking="highlight"
    :marked="marks"
    data-scene-canvas
    @pick="emit('pick', $event)"
    @canvas-context="emit('context', $event)"
  />
</template>

<script setup lang="ts">
/**
 * Dev-only effect editor preview: mounts the real project editor
 * (`ProjectEditor`, the same tree as `/project/[id]`: FixtureWorkspace +
 * FixturePropertiesSidebar + EffectTimelineHost + ViewportModeSwitcher) on a seeded local project, so
 * the effect editor can be tried without a Supabase login. The project lives
 * in the local project store (IndexedDB) and persists like any local project;
 * `?reset` re-seeds it. Production builds answer 404.
 *
 * Open: http://localhost:3000/dev/effect-editor (`bun run dev:nuxt`).
 */
import { onMounted, onUnmounted, provide, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { getProjectStore } from '~/utils/persistence/project-store';
import { DEV_EFFECT_EDITOR_PROJECT_ID, devEffectEditorMeta, devEffectEditorSnapshot } from '~/utils/dev/effect-editor-seed';
import { docFromSnapshot } from '~/utils/sync/snapshot-doc/snapshot-doc';
import ProjectEditor from '~/components/engine/ProjectEditor.vue';

if (!import.meta.dev) throw createError({ statusCode: 404, statusMessage: 'Not found' });

// Same shell as the `project` layout, minus the route param and the header.
definePageMeta({ layout: false });

const route = useRoute();
const engineStore = useEngineStore();
engineStore.initEngine();
provide('effectEngine', engineStore.engine);

const { projectLoading, projectError } = storeToRefs(engineStore);
const seeded = ref(false);

/** Creates the preview project (or re-seeds it with `?reset`), then opens it. */
onMounted(async () => {
  try {
    const store = await getProjectStore();
    const exists = await store.getProject(DEV_EFFECT_EDITOR_PROJECT_ID);
    if (!exists || route.query.reset !== undefined) {
      if (exists) await store.deleteProject(DEV_EFFECT_EDITOR_PROJECT_ID);
      await store.putProject(devEffectEditorMeta());
      await store.putWorkingSnapshot(DEV_EFFECT_EDITOR_PROJECT_ID, { doc: docFromSnapshot(devEffectEditorSnapshot()) });
    }
    seeded.value = true;
    await engineStore.loadProject(DEV_EFFECT_EDITOR_PROJECT_ID);
  }
  catch (err) {
    console.error('[dev/effect-editor] seeding the preview project failed:', err);
  }
});

/** Writes pending changes and ends the session, like the `project` layout. */
onUnmounted(() => {
  void (async () => {
    try { await engineStore.commitPendingPersistence(); }
    catch (err) { console.warn('[dev/effect-editor] committing pending changes failed:', err); }
    if (engineStore.currentProjectId === DEV_EFFECT_EDITOR_PROJECT_ID) await engineStore.closeSession();
  })();
});
</script>

<template>
  <div class="flex flex-col h-screen">
    <div v-if="!seeded || projectLoading" class="flex items-center justify-center h-full text-muted-foreground text-sm">
      Loading preview project…
    </div>
    <div v-else-if="projectError" class="flex items-center justify-center h-full text-sm text-destructive">
      Preview project failed to open ({{ projectError }}). Try <code class="mx-1">?reset</code>.
    </div>
    <div v-else class="flex-1 min-h-0">
      <ProjectEditor />
    </div>
  </div>
</template>

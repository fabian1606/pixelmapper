<script setup lang="ts">
import { onMounted, onUnmounted, provide, computed } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { useCollaboration } from '~/composables/use-collaboration';
import { storeToRefs } from 'pinia';
import MissingExtensionDialog from '~/components/extensions/MissingExtensionDialog.vue';
import { startControllerRuntime, stopControllerRuntime } from '~/composables/live-ops/controller-runtime';
import { useButtonInputTriggers } from '~/composables/use-button-input-triggers';

const route = useRoute();
const projectId = computed(() => route.params.id as string);

const engineStore = useEngineStore();
engineStore.initEngine();

provide('effectEngine', engineStore.engine);

const { projectLoading, projectError, missingExtensions } = storeToRefs(engineStore);

const collab = useCollaboration(projectId.value);

// Connected controllers (APC Mini, …) and device input bindings (MIDI) work on
// every page of the project, following the last open live page — not only
// while the live page is on screen. Keyboard bindings stay on the live page.
startControllerRuntime();
useButtonInputTriggers('global');

onMounted(async () => {
  await engineStore.loadProject(projectId.value);
  // Local-only projects never talk to the server (ADR 0004 D3).
  if (engineStore.projectOrigin === 'cloud') collab.connect();
});

onUnmounted(() => {
  const leftProjectId = projectId.value;
  stopControllerRuntime();
  collab.cleanup();
  // Hand queued changes to the outbox/sync, then end the project's session:
  // no sync engine, timers, unload handlers or snapshot writer may outlive
  // the page (they would act for this account after a sign-out or switch).
  void (async () => {
    try { await engineStore.commitPendingPersistence(); }
    catch (err) { console.warn('[project] committing pending changes failed:', err); }
    // Another project may have been opened meanwhile; its session stays.
    if (engineStore.currentProjectId === leftProjectId) await engineStore.closeSession();
  })();
});
</script>

<template>
  <div class="flex flex-col h-screen">
    <AppHeader class="fullscreen-hide" />
    <div class="flex-1 min-h-0">
      <div v-if="projectLoading" class="flex items-center justify-center h-full text-muted-foreground text-sm">
        Loading project…
      </div>

      <div v-else-if="projectError === 'unauthorized'" class="flex items-center justify-center h-full">
        <div class="text-center space-y-3 max-w-sm px-4">
          <div class="text-4xl">🔒</div>
          <h2 class="text-lg font-semibold">No access</h2>
          <p class="text-sm text-muted-foreground">You don't have permission to view this project. Ask the owner to invite you.</p>
          <NuxtLink to="/" class="inline-block mt-2 text-sm text-primary hover:underline">← Back to projects</NuxtLink>
        </div>
      </div>

      <div v-else-if="projectError === 'incompatible'" class="flex items-center justify-center h-full">
        <div class="text-center space-y-3 max-w-sm px-4">
          <h2 class="text-lg font-semibold">Incompatible project</h2>
          <p class="text-sm text-muted-foreground">This project was created with an incompatible version of Pixelmapper and cannot be opened.</p>
          <NuxtLink to="/" class="inline-block mt-2 text-sm text-primary hover:underline">← Back to projects</NuxtLink>
        </div>
      </div>

      <div v-else-if="projectError === 'offline-unavailable'" class="flex items-center justify-center h-full">
        <div class="text-center space-y-3 max-w-sm px-4">
          <h2 class="text-lg font-semibold">Not available offline</h2>
          <p class="text-sm text-muted-foreground">This project has not been downloaded to this device yet. Connect to the internet (and sign in) to open it once; afterwards it also opens offline.</p>
          <NuxtLink to="/" class="inline-block mt-2 text-sm text-primary hover:underline">← Back to projects</NuxtLink>
        </div>
      </div>

      <MissingExtensionDialog v-else-if="projectError === 'missing-extensions'" :missing="missingExtensions" />

      <div v-else-if="projectError === 'error'" class="flex items-center justify-center h-full">
        <div class="text-center space-y-3 max-w-sm px-4">
          <h2 class="text-lg font-semibold">Failed to load project</h2>
          <p class="text-sm text-muted-foreground">Something went wrong. Please try again.</p>
          <NuxtLink to="/" class="inline-block mt-2 text-sm text-primary hover:underline">← Back to projects</NuxtLink>
        </div>
      </div>

      <slot v-else />
    </div>
  </div>
</template>

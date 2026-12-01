/**
 * Provides the global scopes (`project`, `selection`, `viewport`) at the app
 * root from the engine store (ADR §5.2).
 */
import { shallowRef } from 'vue';
import { useRoute } from 'vue-router';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import type { ProjectInfo } from '@pixelmapper/extension-api';
import { selectionView, stableFixtureSummaries, viewportView, type PageViewportMode } from '~/utils/extensions/scope-views';
import { provideScope } from './provide-scope';

/** Viewport mode of the project page's mode switcher (set by that page). */
const pageViewportMode = shallowRef<PageViewportMode>('2d');

/** Called by the project page when its viewport mode changes. */
export function setPageViewportMode(mode: PageViewportMode): void {
  pageViewportMode.value = mode;
}

/** Provides the global scopes. Call once in `app.vue` setup. */
export function provideRootScopes(): void {
  const engineStore = useEngineStore();
  const { currentProjectId, selectedIds, sceneNodes, requires, flatFixtures } = storeToRefs(engineStore);
  const route = useRoute();

  // The previous view is returned while nothing in it changed, so the
  // scope keeps its identity (and stays frozen) across drags and value edits.
  let previousProject: ProjectInfo | undefined;
  provideScope('project', () => {
    const next = {
      id: currentProjectId.value,
      // The project name is not loaded into the engine store yet.
      name: '',
      // Base tempo (the music); the speed multiplier is not part of it.
      bpm: engineStore.baseBpm,
      requires: requires.value.map(r => ({ ...r })),
      fixtures: stableFixtureSummaries(flatFixtures.value, previousProject?.fixtures),
    };
    const p = previousProject;
    if (p && p.id === next.id && p.bpm === next.bpm && p.fixtures === next.fixtures
      && JSON.stringify(p.requires) === JSON.stringify(next.requires)) return p;
    previousProject = next;
    return next;
  });

  provideScope('selection', () => selectionView(selectedIds.value, sceneNodes.value));

  provideScope('viewport', () => viewportView(pageViewportMode.value, route.path));
}

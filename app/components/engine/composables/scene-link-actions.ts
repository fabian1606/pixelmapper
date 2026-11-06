import type { InjectionKey } from 'vue';
import type { FixtureGroup } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';

/**
 * Link-row actions provided by `FixtureSidebar` to every (recursively nested)
 * `FixtureSidebarLinkRow`, so they don't have to bubble through each tree
 * level as events. The sidebar forwards them to the workspace (history).
 */
export interface SceneLinkActions {
  removeLink: (group: FixtureGroup, fixture: Fixture) => void;
  makePrimary: (group: FixtureGroup, fixture: Fixture) => void;
}

export const SCENE_LINK_ACTIONS: InjectionKey<SceneLinkActions> = Symbol('scene-link-actions');

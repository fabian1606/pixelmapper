import { computed } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Point } from './use-camera';
import { useSceneDragStore } from '~/stores/scene-drag-store';
import { useEngineStore } from '~/stores/engine-store';
import { createFixtureListLookup } from '~/utils/engine/live-fixture-lookup';
import { fixtureCenterWorld, fixtureFootprint } from '~/utils/engine/swap-positions';
import type { ViewFace } from '~/utils/views/view-faces';

/** Viewport-space outline of one fixture of the highlighted drop group. */
export interface DropHighlight {
  id: string | number;
  x: number;
  y: number;
  halfW: number;
  halfH: number;
  rotation: number;
}

export interface CanvasSceneDropOptions {
  /** Fixtures drawn in the canvas (hit-test ids are matched against these). */
  getFixtures: () => Fixture[];
  /** WASM hit test in viewport px → stringified fixture id or null. */
  hitTest: (vx: number, vy: number) => string | null;
  /** Viewport element bounds. */
  rect: () => DOMRect;
  worldToViewport: (x: number, y: number) => Point;
  /** Camera scale (world px → viewport px). */
  getScale: () => number;
  worldWidth: number;
  worldHeight: number;
  /** Face the canvas shows (view faces); omitted → `top` (classic 2D). */
  getFace?: () => ViewFace;
}

/**
 * 2D canvas as a drop surface for sidebar drags (`scene-drag-store`): every
 * fixture of a group is a drop zone for that group (the dragged nodes are
 * appended to it), and all fixtures of the group the drop would land in are
 * outlined — also while the drag is still over the sidebar.
 */
export function useCanvasSceneDrop(opts: CanvasSceneDropOptions) {
  const drag = useSceneDragStore();
  /** Hit ids → fixtures (the store's fixture index for the live list; a scan otherwise). */
  const fixtureLookup = createFixtureListLookup(opts.getFixtures, useEngineStore());

  /** Group of the fixture under the pointer (innermost group), or null. */
  function groupAt(e: DragEvent) {
    const r = opts.rect();
    const id = opts.hitTest(e.clientX - r.left, e.clientY - r.top);
    if (id === null) return null;
    const fixture = fixtureLookup.byStringId(id);
    return fixture?.parent ?? null;
  }

  function onDragOver(e: DragEvent) {
    if (!drag.isDragging) return;
    drag.onDragOverGroup(e, groupAt(e));
  }

  function onDragLeave(e: DragEvent) {
    if (drag.isDragging) drag.onDragLeave(e);
  }

  function onDrop(e: DragEvent) {
    if (drag.isDragging) drag.onDrop(e);
  }

  /** Outlines of every fixture in the current drop group. */
  const highlights = computed<DropHighlight[]>(() => {
    const group = drag.dropGroup;
    if (!group) return [];
    const scale = opts.getScale();
    // Outlines sit where the current face draws each fixture.
    const face = opts.getFace?.() ?? 'top';
    return group.getAllFixtures().map((f) => {
      const c = fixtureCenterWorld(f, opts.worldWidth, opts.worldHeight, face);
      const v = opts.worldToViewport(c.x, c.y);
      const fp = fixtureFootprint(f, face);
      return { id: f.id, x: v.x, y: v.y, halfW: fp.halfW * scale + 3, halfH: fp.halfH * scale + 3, rotation: fp.rotation };
    });
  });

  return { highlights, onDragOver, onDragLeave, onDrop };
}

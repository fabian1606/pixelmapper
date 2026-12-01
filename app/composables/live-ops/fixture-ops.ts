import { triggerRef } from 'vue';
import { registerLiveOp } from '~/stores/live-bus-store';
import { fixtureDragKey } from './coalesce-keys';
import { createIdLookup } from '~/utils/engine/id-index';
import type { Fixture } from '~/utils/engine/core/fixture';

interface FixtureDragPayload {
  fixtures: Array<{ id: string | number; x: number; y: number; z?: number }>;  // normalized 0-1
}

registerLiveOp<FixtureDragPayload>('fixture.drag', {
  scope: 'shared',
  throttle: 'raf',
  merge: 'replace',
  persistent: true,
  // Per dragged fixture set — dragging A then B keeps both positions (ADR 0004 D8).
  coalesceKey: fixtureDragKey,
  apply: ({ fixtures }, _userId, ctx) => {
    // One id index per frame (was a fixture scan per dragged fixture).
    const byId = createIdLookup(ctx.engineStore.flatFixtures as Fixture[], fixtures.length);
    // Moved fixtures: the store syncs only these (sync hint).
    const moved: Fixture[] = [];
    for (const f of fixtures) {
      const target = byId(f.id);
      if (target) {
        target.fixturePosition.x = f.x;
        target.fixturePosition.y = f.y;
        if (f.z !== undefined) target.positionZ = f.z;
        moved.push(target);
      }
    }
    if (moved.length > 0) {
      ctx.engineStore.triggerCanvasSync(moved);
      triggerRef(ctx.engineStore.sceneNodes);
    }
  },
});

interface SelectionSetPayload {
  ids: (string | number)[];
}

registerLiveOp<SelectionSetPayload>('selection.set', {
  scope: 'per-user',
  throttle: 'immediate',
  merge: 'replace',
  apply: ({ ids }, userId, ctx) => {
    ctx.remoteSelections.set(userId, new Set(ids));
    ctx.triggerSelectionUpdate();
  },
});

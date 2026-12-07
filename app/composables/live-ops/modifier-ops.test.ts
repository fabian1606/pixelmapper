/**
 * Modifier edits name no fixture as changed: at 1M channels an unknown hint
 * made every slider step a full sync over all fixtures and marked every
 * fixture's save fragment stale (a full re-serialization per edit).
 */
import { beforeAll, describe, expect, it } from 'vitest';
// Module order of the app: the store graph (live-op registry) before the ops.
import '~/stores/engine-store';
import { getLiveOpConfig } from '~/stores/live-bus-store';
import { SetModifiersCommand } from '~/components/engine/commands/set-modifiers-command';
import { touchedFixturesOf } from '~/stores/engine-sync/touched';
import { serialTouchedFixtures } from '~/utils/sync/snapshot-doc/serial-touched';
import { stubOperationGlobals } from '~/utils/operations/test-utils';
import './modifier-ops';

beforeAll(stubOperationGlobals);

/** Op context recording the sync hints. */
function ctx(modifiers: Record<string, unknown>[]) {
  const hints: unknown[] = [];
  const engineStore = { modifiers, engine: { modifiers }, triggerCanvasSync: (fixtures?: unknown) => { hints.push(fixtures); } };
  return { hints, ctx: { engineStore } as never };
}

describe('modifier live ops', () => {
  it('modifier.update applies the change and syncs with an empty fixture hint', () => {
    const mod = { id: 'm1', strength: 1, params: { a: 1 } };
    const { hints, ctx: c } = ctx([mod]);
    getLiveOpConfig('modifier.update')!.apply({ effectId: 'm1', changes: { strength: 0.5 }, paramChanges: { b: 2 } }, 'u', c, '');
    expect(mod).toEqual({ id: 'm1', strength: 0.5, params: { a: 1, b: 2 } });
    expect(hints).toEqual([[]]);
  });

  it('modifier.sync replaces the list and syncs with an empty fixture hint', () => {
    const list: Record<string, unknown>[] = [{ id: 'old' }];
    const { hints, ctx: c } = ctx(list);
    getLiveOpConfig('modifier.sync')!.apply({ modifiers: [{ id: 'new', params: {} }] }, 'u', c, '');
    expect(list.map(m => m.id)).toEqual(['new']);
    expect(hints).toEqual([[]]);
  });
});

describe('SetModifiersCommand', () => {
  it('declares no touched fixture (engine sync and save fragments)', () => {
    const cmd = new SetModifiersCommand({ setModifiers() {} } as never, [], [], 'test');
    expect(touchedFixturesOf(cmd)).toEqual([]);
    expect(serialTouchedFixtures(cmd)).toEqual([]);
  });
});

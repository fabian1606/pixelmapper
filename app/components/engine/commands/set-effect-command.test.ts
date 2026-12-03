/**
 * `SetEffect` snapshot command: create / edit / delete, undo, payload
 * round-trip and the composite for split flows.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createTexture } from '~/utils/effects/defaults';
import { resolveEffectForEdit } from '~/utils/effects/effect-identity';
import type { Effect } from '~/utils/effects/types';
import { CompositeCommand } from './composite-command';
import {
  SetEffectCommand,
  buildEffectEditCommand,
  setEffectCommandFromPayload,
  type EffectsHost,
} from './set-effect-command';

/** In-memory host that counts writes. */
function host(initial: Effect[] = []): EffectsHost & { list: Effect[]; writes: number } {
  const h = {
    list: initial,
    writes: 0,
    getEffects: () => h.list,
    setEffects: (next: Effect[]) => { h.list = next; h.writes++; },
  };
  return h;
}

describe('SetEffectCommand', () => {
  it('creates, undoes and redoes an effect', () => {
    const h = host();
    const e = createEffect('color', 'motion', [1], 'e1');
    const cmd = new SetEffectCommand(h, 'e1', null, e);
    cmd.execute();
    expect(h.list.map(x => x.id)).toEqual(['e1']);
    cmd.undo();
    expect(h.list).toEqual([]);
    cmd.execute();
    expect(h.list[0]).toEqual(e);
  });

  it('replaces an effect in place and deletes it', () => {
    const a = createEffect('color', 'motion', [1], 'a');
    const b = createEffect('color', 'motion', [2], 'b');
    const h = host([a, b]);
    const edited = { ...a, texture: { ...a.texture, items: [createTexture('noise')] } };
    new SetEffectCommand(h, 'a', a, edited).execute();
    expect(h.list.map(x => [x.id, x.texture.items.length])).toEqual([['a', 1], ['b', 0]]);
    const del = new SetEffectCommand(h, 'b', b, null);
    del.execute();
    expect(h.list.map(x => x.id)).toEqual(['a']);
    del.undo();
    expect(h.list.map(x => x.id)).toEqual(['a', 'b']);
  });

  it('keeps its snapshots isolated from later edits of the live objects', () => {
    const a = createEffect('color', 'motion', [1], 'a');
    const h = host();
    const cmd = new SetEffectCommand(h, 'a', null, a);
    a.fixtureIds.push(99);
    cmd.execute();
    expect(h.list[0]!.fixtureIds).toEqual([1]);
    h.list[0]!.fixtureIds.push(5);
    expect(cmd.toPayload().after!.fixtureIds).toEqual([1]);
  });

  it('round-trips through its payload', () => {
    const a = createEffect('intensity', 'motion', ['x'], 'a');
    const payload = JSON.parse(JSON.stringify(new SetEffectCommand(host(), 'a', null, a, 'Add').toPayload()));
    const h = host();
    const replayed = setEffectCommandFromPayload(h, payload);
    expect(replayed.description).toBe('Add');
    replayed.execute();
    expect(h.list).toEqual([a]);
  });
});

describe('buildEffectEditCommand', () => {
  it('returns null without changes and a plain command for one change', () => {
    const h = host();
    expect(buildEffectEditCommand(h, [])).toBeNull();
    const one = buildEffectEditCommand(h, [{ effectId: 'a', before: null, after: createEffect('color', 'motion', [1], 'a') }]);
    expect(one).toBeInstanceOf(SetEffectCommand);
  });

  it('groups a split into one composite undo step', () => {
    const a = createEffect('color', 'motion', [1, 2, 3], 'a');
    const h = host([a]);
    const r = resolveEffectForEdit(h.list, 'color', 'motion', [3], { newId: () => 'copy' })!;
    const cmd = buildEffectEditCommand(h, r.changes, 'Split');
    expect(cmd).toBeInstanceOf(CompositeCommand);
    cmd!.execute();
    expect(h.list.map(x => [x.id, x.fixtureIds])).toEqual([['a', [1, 2]], ['copy', [3]]]);
    cmd!.undo();
    expect(h.list.map(x => [x.id, x.fixtureIds])).toEqual([['a', [1, 2, 3]]]);
  });
});

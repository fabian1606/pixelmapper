/**
 * `useActiveEffect` against the real stores: the first edit creates the
 * effect of the active layer in one undo step (the session key stays); a
 * drag previews without history and commits one step; Esc restores. A mixed
 * selection shows one group per effect; a selected element focuses its
 * group, and member mode moves fixtures between groups.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope, nextTick } from 'vue';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup } from '~/utils/engine/core/group';
import { createEffect, createTexture } from '~/utils/effects/defaults';
import { addTexture, updateTexture } from '~/utils/effects/effect-edits';

beforeAll(() => {
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  vi.stubGlobal('useRoute', () => ({ params: { id: 'p1' }, path: '/project/p1' }));
  vi.stubGlobal('useSupabaseClient', () => ({}));
  vi.stubGlobal('useSupabaseUser', () => ({ value: null }));
});

beforeEach(() => setActivePinia(createPinia()));

/** Panel open on Color for two fixtures, sync installed. */
async function setup() {
  const { useEffectEditorStore } = await import('~/stores/effect-editor-store');
  const { useEngineStore } = await import('~/stores/engine-store');
  const { useHistory } = await import('~/components/engine/composables/use-history');
  const { useActiveEffect, useActiveEffectSync } = await import('./use-active-effect');
  const editor = useEffectEditorStore();
  const engine = useEngineStore();
  const fixtures = [Fixture.createRGBFixture('a'), Fixture.createRGBFixture('b')];
  // A sidebar group "Pair" with both fixtures plus a loose third one ('c').
  const loose = Fixture.createRGBFixture('c');
  const pair = new FixtureGroup('g-pair', 'Pair');
  for (const f of fixtures) pair.addChild(f);
  engine.sceneNodes = [pair, loose];
  editor.setPanelContext('color', fixtures);
  const { useEffectMembership } = await import('./use-effect-membership');
  const scope = effectScope();
  const { active, membership } = scope.run(() => {
    useActiveEffectSync();
    return { active: useActiveEffect(), membership: useEffectMembership() };
  })!;
  await nextTick();
  // Edits go to the active tab's layer.
  editor.selectTab('texture');
  return { editor, engine, history: useHistory(), active, membership, scope, fixtures, loose };
}

/** A texture effect with one noise texture (id `t-<id>`). */
function textureEffect(id: string, fixtureIds: string[]) {
  const e = createEffect('color', 'texture', fixtureIds, id);
  e.texture.items.push(createTexture('noise', { id: `t-${id}` }));
  return e;
}

describe('useActiveEffect', () => {
  it('creates the effect on the first edit as one undo step; the session key stays', async () => {
    const { editor, engine, history, active } = await setup();
    expect(active.effect.value).toBeNull();
    const key = editor.effectId;
    expect(key).toMatch(/^sel:color:/);

    let id = '';
    active.update((e) => {
      const res = addTexture(e, createTexture('noise'));
      id = res.id;
      return res.effect;
    }, 'Add Noise');
    editor.elementCreated('texture', id);

    expect(engine.effects).toHaveLength(1);
    expect(engine.effects[0]!.layer).toBe('texture');
    expect(editor.effectId).toBe(key);
    expect(editor.selection).toEqual({ layer: 'texture', id });

    history.undo();
    expect(engine.effects).toHaveLength(0);
  });

  it('previews a drag without history, commits one step, and Esc restores', async () => {
    const { engine, history, active } = await setup();
    let id = '';
    active.update((e) => {
      const res = addTexture(e, createTexture('noise'));
      id = res.id;
      return res.effect;
    }, 'Add Noise');
    const undoBefore = history.canUndo.value;

    active.preview(e => updateTexture(e, id, { params: { frequency: 0.9 } }));
    // Readers (timeline, panel) see the drag live; the model does not change.
    expect(active.effect.value!.texture.items[0]!.params.frequency).toBe(0.9);
    active.cancelPreview();
    expect(engine.effects[0]!.texture.items[0]!.params.frequency).toBe(0.5);
    expect(active.effect.value!.texture.items[0]!.params.frequency).toBe(0.5);

    active.preview(e => updateTexture(e, id, { params: { frequency: 0.7 } }));
    active.preview(e => updateTexture(e, id, { params: { frequency: 0.8 } }));
    expect(engine.effects[0]!.texture.items[0]!.params.frequency).toBe(0.5);
    active.commitPreview('Change Noise');
    expect(engine.effects[0]!.texture.items[0]!.params.frequency).toBe(0.8);
    expect(undoBefore).toBe(true);
    history.undo();
    expect(engine.effects[0]!.texture.items[0]!.params.frequency).toBe(0.5);
  });

  it('shows one group per effect of a mixed selection and edits the focused one', async () => {
    const { editor, engine, active, fixtures } = await setup();
    const [a, b] = fixtures.map(f => f.id) as [string, string];
    engine.setEffects([textureEffect('ea', [a]), textureEffect('eb', [b])]);
    await nextTick();
    expect(active.groups.value.texture.map(e => e.id)).toEqual(['ea', 'eb']);
    // Nothing focused: a mixed selection edits no single effect.
    expect(active.effect.value).toBeNull();

    editor.select('texture', 't-eb');
    expect(active.focused.value?.id).toBe('eb');
    active.update(e => updateTexture(e, 't-eb', { params: { frequency: 0.9 } }), 'Change Noise');
    expect(engine.effects.find(e => e.id === 'eb')!.texture.items[0]!.params.frequency).toBe(0.9);
    expect(engine.effects.find(e => e.id === 'ea')!.texture.items[0]!.params.frequency).toBe(0.5);
  });

  it('member mode moves a clicked fixture into the focused effect (one undo step)', async () => {
    const { editor, engine, history, active, membership, fixtures } = await setup();
    const [a, b] = fixtures.map(f => f.id) as [string, string];
    engine.setEffects([textureEffect('ea', [a]), textureEffect('eb', [b])]);
    await nextTick();
    editor.select('texture', 't-ea');
    // Focus alone does not arm it: the assign button does.
    expect(membership.candidate.value?.id).toBe('ea');
    expect(membership.target.value).toBeNull();
    expect(membership.toggle(b)).toBe(false);
    editor.setAssigning(true);
    expect(membership.target.value?.id).toBe('ea');
    // b sits in the sidebar group "Pair": a click works on the group.
    expect(membership.hint(b)).toMatchObject({ join: true, label: expect.stringMatching(/^Pair → Texture/) });

    expect(membership.toggle(b)).toBe(true);
    expect(engine.effects.map(e => [e.id, e.fixtureIds])).toEqual([['ea', [a, b]]]);
    // The focus survives (element still shown).
    await nextTick();
    expect(editor.selection).toEqual({ layer: 'texture', id: 't-ea' });
    expect(active.groups.value.texture.map(e => e.id)).toEqual(['ea']);

    history.undo();
    expect(engine.effects.map(e => e.id)).toEqual(['ea', 'eb']);
  });

  it('assign mode needs an effect: none → nothing; the only group works without focus', async () => {
    const { editor, engine, membership, fixtures } = await setup();
    editor.setAssigning(true);
    expect(membership.target.value).toBeNull();
    expect(membership.toggle(fixtures[0]!.id)).toBe(false);

    const [a, b] = fixtures.map(f => f.id) as [string, string];
    engine.setEffects([textureEffect('ea', [a])]);
    await nextTick();
    expect(membership.target.value?.id).toBe('ea');
    expect(membership.hint(a)).toMatchObject({ join: true, label: expect.stringMatching(/^Pair → Texture/) });
    expect(membership.toggle(b)).toBe(true);
    expect(engine.effects[0]!.fixtureIds).toEqual([a, b]);
  });

  it('a tab switch or closing the panel ends assign mode', async () => {
    const { editor } = await setup();
    editor.setAssigning(true);
    editor.selectTab('motion');
    expect(editor.assigning).toBe(false);
    editor.setAssigning(true);
    editor.closeEffect();
    expect(editor.assigning).toBe(false);
  });

  it('assign clicks work on the group first; a double-click goes to the fixture (one step)', async () => {
    const { editor, engine, history, membership, fixtures, loose } = await setup();
    const [a, b] = fixtures.map(f => f.id) as [string, string];
    engine.setEffects([textureEffect('ea', [loose.id as string]), textureEffect('eb', [a, b])]);
    editor.setPanelContext('color', [...fixtures, loose]);
    await nextTick();
    editor.select('texture', 't-ea');
    editor.setAssigning(true);

    // Single click on a: the whole group "Pair" joins.
    expect(membership.hint(a)).toMatchObject({ join: true, label: expect.stringMatching(/^Pair → Texture/) });
    membership.toggle(a);
    expect(engine.effects.map(e => [e.id, e.fixtureIds])).toEqual([['ea', [loose.id, a, b]]]);

    // Second click on a right away: double-click → only a (the group step is replaced).
    const undoDepth = history.canUndo.value;
    membership.toggle(a);
    expect(undoDepth).toBe(true);
    expect(engine.effects.map(e => [e.id, e.fixtureIds])).toEqual([['ea', [loose.id, a]], ['eb', [b]]]);
    history.undo();
    expect(engine.effects.map(e => [e.id, e.fixtureIds])).toEqual([['ea', [loose.id]], ['eb', [a, b]]]);
  });

  it('removing puts fixtures back into the effect they came from (re-created when emptied)', async () => {
    const { editor, engine, membership, fixtures, loose } = await setup();
    const [a, b] = fixtures.map(f => f.id) as [string, string];
    engine.setEffects([textureEffect('ea', [loose.id as string]), textureEffect('eb', [a, b])]);
    editor.setPanelContext('color', [...fixtures, loose]);
    await nextTick();
    editor.select('texture', 't-ea');
    editor.setAssigning(true);
    membership.toggle(a); // the group joins, eb empties and is deleted
    expect(engine.effects.map(e => e.id)).toEqual(['ea']);
    await new Promise(r => setTimeout(r, 350)); // no double-click
    membership.toggle(a); // the group leaves again
    expect(engine.effects.map(e => [e.id, e.fixtureIds])).toEqual([['ea', [loose.id]], ['eb', [a, b]]]);
  });

  it('applies a timeline category request once the session of that category is open', async () => {
    const { editor, engine, fixtures } = await setup();
    const [a, b] = fixtures.map(f => f.id) as [string, string];
    engine.setEffects([textureEffect('ea', [a, b])]);
    editor.setPanelContext('intensity', fixtures);
    await nextTick();
    editor.requestCategory('color', { select: { layer: 'texture', id: 't-ea' } });
    // The panel (sidebar) opens the category.
    editor.setPanelContext('color', fixtures);
    await nextTick();
    expect(editor.selection).toEqual({ layer: 'texture', id: 't-ea' });
    expect(editor.activeTab).toBe('texture');
    expect(editor.categoryRequest).toBeNull();
  });
});


/**
 * `useActiveEffect` against the real stores: the first edit creates the
 * effect in one undo step and re-keys the editor store; a drag previews
 * without history and commits one step; Esc restores.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope, nextTick } from 'vue';
import { Fixture } from '~/utils/engine/core/fixture';
import { createTexture } from '~/utils/effects/defaults';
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
  editor.setPanelContext('color', fixtures);
  const scope = effectScope();
  const active = scope.run(() => {
    useActiveEffectSync();
    return useActiveEffect();
  })!;
  await nextTick();
  return { editor, engine, history: useHistory(), active, scope };
}

describe('useActiveEffect', () => {
  it('creates the effect on the first edit as one undo step and re-keys the store', async () => {
    const { editor, engine, history, active } = await setup();
    expect(active.effect.value).toBeNull();
    expect(editor.effectId).toMatch(/^pending:color:/);

    let id = '';
    active.update((e) => {
      const res = addTexture(e, createTexture('noise'));
      id = res.id;
      return res.effect;
    }, 'Add Noise');
    editor.elementCreated('texture', id);

    expect(engine.effects).toHaveLength(1);
    expect(editor.effectId).toBe(active.effect.value!.id);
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
});

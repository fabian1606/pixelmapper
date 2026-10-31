/**
 * Delete/Backspace gate (rule 29, "Darf nie passieren: im Motion-/Texture-
 * Tab wird ein Fixture ausgewählt"): on Motion/Texture the key deletes the
 * selected element or nothing, and never reaches the page's fixture delete;
 * on Steps / without an effect it keeps today's behaviour.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import type { EditorSelection } from '~/utils/effects/editor-state';
import type { EffectLayer } from '~/utils/effects/types';
import { useShortcuts } from '~/components/engine/composables/use-shortcuts';
import { effectDeleteAction, useEffectDeleteKey } from './effect-delete-key';

/** Minimal editor state. */
function state(activeTab: EffectLayer, selection: EditorSelection | null = null, effectId: string | null = 'e1') {
  return { effectId, activeTab, selection };
}

describe('effectDeleteAction', () => {
  it('deletes the selected motion segment / texture on their tabs', () => {
    expect(effectDeleteAction(state('motion', { layer: 'motion', id: 'a' }), 'Delete')).toEqual({ type: 'delete', layer: 'motion', id: 'a' });
    expect(effectDeleteAction(state('texture', { layer: 'texture', id: 't' }), 'Backspace')).toEqual({ type: 'delete', layer: 'texture', id: 't' });
  });

  it('swallows the key on Motion/Texture without a selection (never deletes fixtures)', () => {
    expect(effectDeleteAction(state('motion'), 'Delete')).toEqual({ type: 'swallow' });
    expect(effectDeleteAction(state('texture'), 'Backspace')).toEqual({ type: 'swallow' });
  });

  it('keeps today\'s behaviour on Steps and without an effect', () => {
    expect(effectDeleteAction(state('steps', { layer: 'steps', id: '0' }), 'Delete')).toEqual({ type: 'pass' });
    expect(effectDeleteAction(state('motion', null, null), 'Delete')).toEqual({ type: 'pass' });
  });

  it('ignores other keys and typing in text fields', () => {
    expect(effectDeleteAction(state('motion'), 'a')).toEqual({ type: 'pass' });
    const input = document.createElement('input');
    expect(effectDeleteAction(state('motion', { layer: 'motion', id: 'a' }), 'Backspace', input)).toEqual({ type: 'pass' });
  });
});

describe('useEffectDeleteKey', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  /** Mounts the gate (installed before the page, like the host) and the page's fixture delete. */
  function mountPage(current: () => ReturnType<typeof state>) {
    const remove = vi.fn();
    const deleteFixtures = vi.fn();
    const Page = defineComponent({
      setup() {
        useEffectDeleteKey(current, remove);
        useShortcuts([
          { key: 'Delete', label: 'Delete Selected', handler: deleteFixtures },
          { key: 'Backspace', label: 'Delete Selected', handler: deleteFixtures },
        ]);
        return () => h('div');
      },
    });
    const wrapper = mount(Page, { attachTo: document.body });
    return { remove, deleteFixtures, wrapper };
  }

  it('on Motion the fixture delete never fires; the selected segment is deleted', () => {
    const { remove, deleteFixtures, wrapper } = mountPage(() => state('motion', { layer: 'motion', id: 'a' }));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    expect(deleteFixtures).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('motion', 'a');
    wrapper.unmount();
  });

  it('on Texture without a selection nothing is deleted at all', () => {
    const { remove, deleteFixtures, wrapper } = mountPage(() => state('texture'));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect(deleteFixtures).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('on Steps the page keeps deleting fixtures as today', () => {
    const { remove, deleteFixtures, wrapper } = mountPage(() => state('steps'));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    expect(deleteFixtures).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('a focused widget that handles the key itself (e.g. a curve editor) wins', () => {
    const { remove, deleteFixtures, wrapper } = mountPage(() => state('texture', { layer: 'texture', id: 't' }));
    const editor = document.createElement('div');
    editor.addEventListener('keydown', e => e.stopPropagation());
    document.body.appendChild(editor);
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect(remove).not.toHaveBeenCalled();
    expect(deleteFixtures).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

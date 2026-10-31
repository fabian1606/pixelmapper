/**
 * Delete/Backspace gate of the effect editor (design rule 29, "Darf nie
 * passieren: im Motion-/Texture-Tab wird ein Fixture ausgewählt" — and
 * therefore never deleted either).
 *
 * The page deletes the selected fixtures on Delete/Backspace
 * (`useShortcuts` in components/engine/ProjectEditor.vue). While the panel shows an
 * effect on the Motion or Texture tab the fixtures are not editable, so the
 * key must delete the selected effect element — or do nothing — and never
 * reach the fixture delete. On the Steps tab (and without an effect) the
 * key keeps today's behaviour; a step selected in the timeline is deleted
 * by the timeline's own key handler while it has focus.
 *
 * `effectDeleteAction` is the pure decision; `useEffectDeleteKey` installs
 * it on `document` in the bubble phase: focused widgets that use the key
 * themselves (the timeline, the panel's curve and envelope editors) handle
 * and stop it first, and the document listener still runs before the
 * page's window-level shortcut.
 */
import { onBeforeUnmount, onMounted } from 'vue';
import type { EditorState } from '~/utils/effects/editor-state';
import { canvasPointerOwner } from '~/components/engine/canvas-tools/canvas-gating';

/** What a Delete/Backspace press does. */
export type DeleteKeyAction =
  /** Not ours: let the page handle it (fixture delete, inputs, other keys). */
  | { type: 'pass' }
  /** Ours, but nothing to delete: swallow it so no fixture is deleted. */
  | { type: 'swallow' }
  /** Delete this motion segment / texture. */
  | { type: 'delete'; layer: 'motion' | 'texture'; id: string };

/** Whether the key event comes from a text field (typing a Backspace). */
function isTextInput(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

/** Decides what Delete/Backspace does in the current editor state. */
export function effectDeleteAction(
  state: Pick<EditorState, 'effectId' | 'activeTab' | 'selection'>,
  key: string,
  target: EventTarget | null = null,
): DeleteKeyAction {
  if (key !== 'Delete' && key !== 'Backspace') return { type: 'pass' };
  if (isTextInput(target)) return { type: 'pass' };
  // Steps tab or no effect shown: fixtures own the canvas (today's behaviour).
  if (canvasPointerOwner(state) !== 'effect') return { type: 'pass' };
  const sel = state.selection;
  if (sel && (sel.layer === 'motion' || sel.layer === 'texture')) return { type: 'delete', layer: sel.layer, id: sel.id };
  return { type: 'swallow' };
}

/**
 * Installs the gate (document keydown, bubble phase). `getState` reads the
 * editor state, `remove` deletes an element as one undo step.
 */
export function useEffectDeleteKey(
  getState: () => Pick<EditorState, 'effectId' | 'activeTab' | 'selection'>,
  remove: (layer: 'motion' | 'texture', id: string) => void,
): void {
  function onKeyDown(event: KeyboardEvent) {
    const action = effectDeleteAction(getState(), event.key, event.target);
    if (action.type === 'pass') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (action.type === 'delete') remove(action.layer, action.id);
  }
  onMounted(() => document.addEventListener('keydown', onKeyDown));
  onBeforeUnmount(() => document.removeEventListener('keydown', onKeyDown));
}

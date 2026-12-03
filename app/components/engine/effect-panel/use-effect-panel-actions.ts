/**
 * Actions of the Motion and Texture tabs shared by chips, empty states,
 * the trash and the panel's Delete key. Every action goes through
 * `useActiveEffect` (one undo step per finished action); fader drags use
 * `scrub` (preview while dragging, one commit on release — rule 10).
 */
import { computed } from 'vue';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { createTexture } from '~/utils/effects/defaults';
import { addTexture, deleteElement, setLayerTiming, updateSegment } from '~/utils/effects/effect-edits';
import type { ItemLayer } from '~/utils/effects/effect-edits';
import { setPatternRanks } from '~/utils/effects/pattern';
import type { Effect, LayerTiming, TextureKind } from '~/utils/effects/types';
import { withFace } from '~/utils/views/bound-views';
import { TEXTURE_KINDS } from './element-kinds';

/** One edit that may be part of a drag. */
type Mutator = (e: Effect) => Effect;

export function useEffectPanelActions() {
  const active = useActiveEffect();
  const editor = useEffectEditorStore();
  /** Canvas face: new textures compute in it (view per element). */
  const canvasView = useCanvasViewStore();

  /** Selected element id of a layer (null when the selection is elsewhere). */
  function selectedId(layer: ItemLayer) {
    return computed(() => (editor.selection?.layer === layer ? editor.selection.id : null));
  }

  /** Motion "+" / "Draw Arrow": arms the Arrow tool (the canvas gesture creates the segment). */
  function armArrow() {
    editor.setTool('motion', 'arrow');
  }

  /**
   * Adds a texture of a kind over the whole section (rule 17 changed) and
   * selects it. On an empty texture layer it adopts the longest layer length
   * (steps included), see `addTexture`.
   */
  function addTextureOf(kind: TextureKind) {
    let id: string | null = null;
    active.update((effect) => {
      const res = addTexture(effect, withFace(createTexture(kind), canvasView.face), active.stepsChaser.value);
      id = res.id;
      return res.effect;
    }, `Add ${TEXTURE_KINDS[kind].label}`);
    if (id) editor.elementCreated('texture', id);
  }

  /** Texture "+" / "Add Noise" (the "+" chip still adds Noise, approved §4.6). */
  function addNoise() {
    addTextureOf('noise');
  }

  /** Deletes the selected element of a layer (rule 29); false when nothing was selected. */
  function deleteSelected(layer: ItemLayer): boolean {
    const sel = editor.selection;
    if (sel?.layer !== layer) return false;
    active.update(effect => deleteElement(effect, layer, sel.id), layer === 'motion' ? 'Delete Segment' : 'Delete Texture');
    return true;
  }

  /** New timing of a layer (length, offset, mode or playback): one undo step. */
  function setTiming(layer: ItemLayer, timing: LayerTiming) {
    active.update(effect => setLayerTiming(effect, layer, timing), 'Change Timing');
  }

  // ── Pattern Reassign (approved UX R) ────────────────────────────────────

  /**
   * Ends the running Reassign session (Done, Enter) and commits its ranks
   * as one undo step; the order source goes back to "Drawn". A session
   * without clicks changes nothing.
   */
  function finishReassign() {
    const segmentId = editor.reassign?.segmentId;
    const ranks = editor.finishReassign();
    if (!segmentId || !ranks || Object.keys(ranks).length === 0) return;
    active.update((effect) => {
      const seg = effect.motion.items.find(s => s.id === segmentId);
      if (!seg) return effect;
      const next = setPatternRanks(seg, ranks);
      return updateSegment(effect, segmentId, { pattern: { ...next.pattern!, order: 'drawn' } });
    }, 'Reassign Order');
  }

  // ── Scrubbing (faders, curves) ──────────────────────────────────────────

  let scrubbing = false;

  /** Fader/curve drag helpers: start → value* → end. A value outside a drag is one undo step. */
  const scrub = {
    start() { scrubbing = true; },
    value(mutator: Mutator, description: string) {
      if (scrubbing) active.preview(mutator);
      else active.update(mutator, description);
    },
    end(description: string) {
      if (!scrubbing) return;
      scrubbing = false;
      active.commitPreview(description);
    },
    cancel() {
      scrubbing = false;
      active.cancelPreview();
    },
  };

  return { active, editor, selectedId, armArrow, addTextureOf, addNoise, deleteSelected, setTiming, finishReassign, scrub };
}

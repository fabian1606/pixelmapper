/**
 * Element-creating actions of the canvas toolbar that need no canvas gesture
 * (rule 14 for one-shot tools, TB-A): Noise, Sparkle and Strobe are added
 * over the whole section (rule 17 as changed by the plan), selected, and
 * the tool stays on Select.
 */
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { createTexture } from '~/utils/effects/defaults';
import { addTexture } from '~/utils/effects/effect-edits';
import type { ToolId } from '~/utils/effects/editor-state';
import { withFace } from '~/utils/views/bound-views';
import { TEXTURE_TOOL_KIND } from './tool-defs';

/** Undo labels of the one-shot texture tools. */
const LABELS = { noise: 'Add Noise', sparkle: 'Add Sparkle', strobe: 'Add Strobe' } as const;

export function useCanvasEffectActions() {
  const editor = useEffectEditorStore();
  const active = useActiveEffect();
  /** Canvas face: new textures compute in it (view per element). */
  const canvasView = useCanvasViewStore();

  /** Runs a one-shot tool of a layer (Texture: Noise, Sparkle, Strobe). */
  function handleOneShotTool(layer: 'texture', tool: ToolId) {
    if (layer !== 'texture' || !(tool in TEXTURE_TOOL_KIND)) return;
    const kind = TEXTURE_TOOL_KIND[tool as keyof typeof TEXTURE_TOOL_KIND];
    let createdId: string | null = null;
    active.update((effect) => {
      const res = addTexture(effect, withFace(createTexture(kind), canvasView.face));
      createdId = res.id;
      return res.effect;
    }, LABELS[kind]);
    if (createdId) editor.elementCreated('texture', createdId);
  }

  return { handleOneShotTool };
}

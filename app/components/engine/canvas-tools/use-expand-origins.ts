/**
 * Several Expand origins on the canvas (stateful part, used by
 * `EffectCanvasOverlay.vue`):
 *
 * - Alt-click on the canvas (not on a handle) adds an origin to the selected
 *   Expand (handles mode) and selects it.
 * - Alt-click on an origin handle (the main one too) removes that origin;
 *   the last origin stays.
 * - A plain click on an origin handle selects it (while there are several);
 *   Backspace / Delete then removes it. The key is taken in a document
 *   *capture* listener so the Motion-tab delete gate (which would delete the
 *   whole segment) never sees it.
 * - Dragging is the overlay's handle drag; `dragPatch` maps the pointer.
 *
 * Random mode has no handle origins: nothing here applies to it.
 */
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import type { ComputedRef, Ref } from 'vue';
import { updateSegment } from '~/utils/effects/effect-edits';
import type { Effect, MotionSegment, Vec2 } from '~/utils/effects/types';
import type { ViewFace } from '~/utils/views/view-faces';
import type { WorldBounds } from './motion-gestures';
import { addOriginPatch, editsOrigins, isOriginDeleteKey, moveOriginPatch, ORIGIN_LABELS, originCount, removeOriginPatch } from './expand-origins';

/** What the composable needs from the overlay. */
export interface ExpandOriginsDeps {
  /** The selected motion segment as drawn (in the current face, Motion tab), or null. */
  selectedSegment: ComputedRef<MotionSegment | null>;
  /** One undo step on the active effect. */
  update: (mutator: (e: Effect) => Effect, label: string) => void;
  /** Current canvas face (clamping). */
  face: () => ViewFace;
  /** World the points are clamped into (room grown around the effect's fixtures); unit room when absent. */
  bounds?: () => WorldBounds;
  /** Pointer event → normalized world. */
  worldAt: (e: MouseEvent) => Vec2;
  /** Overlay root (key target check) and whether it is on screen. */
  root: Ref<HTMLElement | null>;
  isOnScreen: () => boolean;
}

/** A selected origin: its segment and origin index (0 = `origin`). */
interface OriginSelection {
  segId: string;
  index: number;
}

/** Origin editing of the selected Expand (see the file comment). */
export function useExpandOrigins(deps: ExpandOriginsDeps) {
  const picked = shallowRef<OriginSelection | null>(null);

  /** The selected origin while it is still valid (same segment, handles mode, several origins). */
  const selected = computed<OriginSelection | null>(() => {
    const p = picked.value;
    const seg = deps.selectedSegment.value;
    if (!p || !seg || seg.id !== p.segId) return null;
    const count = originCount(seg);
    return count > 1 && p.index < count ? p : null;
  });

  // A new segment selection, or the segment no longer editing origins, drops the pick.
  // (Separate sources: compared one by one, so an edit of the same segment keeps the pick.)
  watch([() => deps.selectedSegment.value?.id ?? null, () => editsOrigins(deps.selectedSegment.value)], () => {
    picked.value = null;
  });

  /** Whether origin `index` of segment `segId` is the selected one (handle highlight). */
  function isSelected(segId: string, index: number): boolean {
    const s = selected.value;
    return !!s && s.segId === segId && s.index === index;
  }

  /** Consumes a press (no fixture, glyph or gesture below sees it). */
  function consume(e: MouseEvent) {
    e.stopPropagation();
    e.preventDefault();
  }

  /** Removes origin `index` of the segment `segId` (no-op for the last one); true when removed. */
  function remove(segId: string, index: number): boolean {
    const seg = deps.selectedSegment.value;
    if (!editsOrigins(seg) || seg.id !== segId) return false;
    const patch = removeOriginPatch(seg, index);
    if (!patch) return false;
    deps.update(e => updateSegment(e, segId, patch), ORIGIN_LABELS.remove);
    picked.value = null;
    return true;
  }

  /**
   * Alt-press on the canvas or a glyph (not a handle): adds an origin at the
   * pointer to the selected Expand and selects it. True = handled.
   */
  function addAt(e: MouseEvent): boolean {
    const seg = deps.selectedSegment.value;
    if (e.button !== 0 || !e.altKey || !editsOrigins(seg)) return false;
    consume(e);
    const patch = addOriginPatch(seg, deps.worldAt(e), deps.face(), deps.bounds?.());
    deps.update(effect => updateSegment(effect, seg.id, patch), ORIGIN_LABELS.add);
    picked.value = { segId: seg.id, index: patch.origins!.length };
    return true;
  }

  /**
   * Press on an origin handle: Alt removes it ('done'); otherwise it gets
   * selected and the caller starts the drag ('drag').
   */
  function onOriginDown(e: MouseEvent, segId: string, index: number): 'drag' | 'done' {
    if (e.button !== 0) return 'done';
    const seg = deps.selectedSegment.value;
    if (!editsOrigins(seg) || seg.id !== segId) return 'drag';
    if (e.altKey) {
      consume(e);
      remove(segId, index);
      return 'done';
    }
    picked.value = originCount(seg) > 1 ? { segId, index } : null;
    return 'drag';
  }

  /** Segment fields while origin `index` is dragged to `p` (normalized world). */
  function dragPatch(seg: MotionSegment, index: number, p: Vec2): Partial<MotionSegment> {
    return moveOriginPatch(seg, index, p, deps.face(), deps.bounds?.());
  }

  /** Backspace / Delete (document capture): removes the selected origin before the segment delete gate. */
  function onKeyCapture(e: KeyboardEvent) {
    const s = selected.value;
    if (!isOriginDeleteKey(e, !!s, deps.root.value) || !s || !deps.isOnScreen()) return;
    remove(s.segId, s.index);
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  onMounted(() => document.addEventListener('keydown', onKeyCapture, true));
  onBeforeUnmount(() => document.removeEventListener('keydown', onKeyCapture, true));

  return { selected, isSelected, addAt, onOriginDown, dragPatch, label: ORIGIN_LABELS.move };
}

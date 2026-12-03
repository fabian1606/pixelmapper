/**
 * Current view face of the 2D editor canvas (view faces plan, Phase 2).
 *
 * Pure UI state: not saved with the project and not part of the undo
 * history. Each face remembers its own camera so switching back restores
 * where the user was; a face without a stored camera fits on first visit.
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { DEFAULT_VIEW_FACE, type ViewFace } from '~/utils/views/view-faces';

/** Camera of the 2D canvas (same shape as the canvas `set_camera`). */
export interface ViewCamera {
  x: number;
  y: number;
  scale: number;
}

export const useCanvasViewStore = defineStore('canvas-view', () => {
  /** Face the 2D canvas currently shows. */
  const face = ref<ViewFace>(DEFAULT_VIEW_FACE);
  /** Last camera per face (missing = fit on first visit). */
  const cameras = ref<Partial<Record<ViewFace, ViewCamera>>>({});

  /** Switches the canvas to a face (no-op when unchanged). */
  function setFace(next: ViewFace) {
    if (face.value !== next) face.value = next;
  }

  /** Remembers the camera of a face. */
  function saveCamera(f: ViewFace, cam: ViewCamera) {
    cameras.value = { ...cameras.value, [f]: { ...cam } };
  }

  /** Stored camera of a face, or undefined when it was never visited. */
  function cameraOf(f: ViewFace): ViewCamera | undefined {
    return cameras.value[f];
  }

  /** Back to the top view, forgetting stored cameras (project switch). */
  function reset() {
    face.value = DEFAULT_VIEW_FACE;
    cameras.value = {};
  }

  return { face, cameras, setFace, saveCamera, cameraOf, reset };
});

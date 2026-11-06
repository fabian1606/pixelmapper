/**
 * One camera per view face (view faces plan, Phase 2 / F3).
 *
 * On a face change the camera of the face being left is stored in the
 * canvas view store and the new face's camera restored; a face visited for
 * the first time is fitted to its projected fixtures instead.
 *
 * Runs synchronously with the face change (`flush: 'sync'`) so the stored
 * camera is always the one of the old face, also when `reset()` switches
 * back to top and clears the stored cameras right after.
 */
import { watch } from 'vue';
import { useCanvasViewStore, type ViewCamera } from '~/stores/canvas-view-store';
import type { ViewFace } from '~/utils/views/view-faces';
import type { Camera } from './use-camera';

/**
 * Applies a face change to a camera: saves the old face's camera, then
 * restores the new one's (true) or reports that a fit is needed (false).
 */
export function switchFaceCamera(
  camera: Camera,
  from: ViewFace,
  to: ViewFace,
  store: { saveCamera(f: ViewFace, c: ViewCamera): void; cameraOf(f: ViewFace): ViewCamera | undefined },
): boolean {
  store.saveCamera(from, { x: camera.x, y: camera.y, scale: camera.scale });
  const stored = store.cameraOf(to);
  if (!stored) return false;
  camera.x = stored.x;
  camera.y = stored.y;
  camera.scale = stored.scale;
  return true;
}

/**
 * Keeps `camera` per face. `fit` frames the fixtures in the (already
 * switched) current face; `redraw` repaints after a restored camera.
 */
export function useFaceCamera(camera: Camera, fit: () => void, redraw: () => void): void {
  const view = useCanvasViewStore();
  watch(() => view.face, (to, from) => {
    if (switchFaceCamera(camera, from, to, view)) redraw();
    else fit();
  }, { flush: 'sync' });
}

/**
 * Which side of the presets panel is shown: `Presets | Layers` (plan L8).
 *
 * Remembered per browser session (module state plus `sessionStorage`, so a
 * reload in the same tab keeps it); never stored in the project.
 */
import { effectScope, ref, watch, type Ref } from 'vue';

/** The two sides of the panel switch. */
export type PanelSide = 'presets' | 'layers';

/** sessionStorage key of the remembered side. */
const STORAGE_KEY = 'pm.presetsPanel.side';

/** Reads the remembered side; storage can be unavailable (private mode, tests). */
function readStored(): PanelSide {
  try {
    const v = globalThis.sessionStorage?.getItem(STORAGE_KEY);
    return v === 'layers' ? 'layers' : 'presets';
  } catch {
    return 'presets';
  }
}

/** Shared state: one side for every mount of the panel in this session. */
let side: Ref<PanelSide> | null = null;

/** The shown side (shared, session-scoped). */
export function usePanelSide(): Ref<PanelSide> {
  if (side) return side;
  const shared = ref<PanelSide>(readStored());
  side = shared;
  // Detached scope: the watcher must outlive the panel that created it
  // (inside the component's scope it stopped on that panel's unmount, and
  // later panels no longer remembered the side).
  effectScope(true).run(() => {
    watch(shared, (v) => {
      try {
        globalThis.sessionStorage?.setItem(STORAGE_KEY, v);
      } catch {
        // Storage blocked: the module state still remembers it for this page.
      }
    });
  });
  return shared;
}

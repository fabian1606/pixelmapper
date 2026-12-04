/**
 * Collapsed state of the sections on the Layers side (Values / Motion /
 * Texture): each section header has a chevron that folds its list away.
 *
 * Remembered per browser session like the panel side (`use-panel-side.ts`):
 * module state plus `sessionStorage`; never stored in the project.
 */
import { effectScope, reactive, watch } from 'vue';
import type { EffectLayer } from '~/utils/effects/types';

/** sessionStorage key of the collapsed sections. */
const STORAGE_KEY = 'pm.presetsPanel.collapsedLayerSections';

/** Collapsed flag per layer kind. */
type CollapsedSections = Record<EffectLayer, boolean>;

/** Reads the remembered state; storage can be unavailable (private mode, tests). */
function readStored(): CollapsedSections {
  const out: CollapsedSections = { steps: false, motion: false, texture: false };
  try {
    const raw = globalThis.sessionStorage?.getItem(STORAGE_KEY);
    const kinds: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(kinds)) {
      for (const k of kinds as unknown[]) {
        if (k === 'steps' || k === 'motion' || k === 'texture') out[k] = true;
      }
    }
  } catch {
    // Unreadable entry: start with every section open.
  }
  return out;
}

/** Shared state: one set of flags for every mount of the panel in this session. */
let collapsed: CollapsedSections | null = null;

/** The collapsed flags (shared, session-scoped, reactive). */
export function useSectionCollapse(): CollapsedSections {
  if (collapsed) return collapsed;
  const shared = reactive(readStored());
  collapsed = shared;
  // Detached scope: the watcher outlives the panel that created it.
  effectScope(true).run(() => {
    watch(() => [shared.steps, shared.motion, shared.texture], () => {
      try {
        const kinds = (Object.keys(shared) as EffectLayer[]).filter(k => shared[k]);
        globalThis.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify(kinds));
      } catch {
        // Storage blocked: the module state still remembers it for this page.
      }
    });
  });
  return shared;
}

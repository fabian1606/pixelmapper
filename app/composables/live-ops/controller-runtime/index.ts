import { computed, effectScope, watch, type EffectScope } from 'vue';
import { useLiveModeStore } from '~/stores/live-mode-store';
import { onWidgetSlide, onWidgetTrigger } from '~/composables/live-ops/live-widget-ops';
import { registerTwinState } from '~/composables/live-ops/twin-state-hub';
import { createTwinSession, type TwinSession } from './twin-session';
import { resetTwinState, setTwinFader, setTwinPressed, twinFaderValues, twinPressed } from './twin-state';

export { pressTwinControl, releaseTwinControl, slideTwinControl, twinPadKey, type TwinTarget } from './twin-actions';
export { twinFaderValues, twinPressed } from './twin-state';

/**
 * Controller runtime: keeps every connected hardware controller working on
 * every page of a project, not only while the live page is on screen.
 *
 * Each controller instance follows the twin bound to it on the *active*
 * live page (`liveStore.activePageId`, which survives route changes — the
 * last live page you had open). For every such twin a `TwinSession` routes
 * the driver's input and keeps the LEDs in sync. The on-screen twin
 * component only renders the shared state (`twin-state.ts`) and forwards
 * pointer presses through the same actions (`twin-actions.ts`).
 *
 * Started once per project by `layouts/project.vue`; idempotent.
 */

let runtimeScope: EffectScope | null = null;

/** Twins on the active page: widget id → bound controller instance (if any). */
interface ActiveTwin {
  pageId: string;
  widgetId: string;
  instanceId: string | null;
}

/** Starts the runtime (no-op when it already runs). */
export function startControllerRuntime(): void {
  if (runtimeScope) return;
  runtimeScope = effectScope(true);
  runtimeScope.run(() => {
    const liveStore = useLiveModeStore();

    const activeTwins = computed<ActiveTwin[]>(() => {
      const page = liveStore.activePage;
      if (!page) return [];
      return page.widgets
        .filter(w => w.type === 'controller-twin')
        .map(w => ({ pageId: page.id, widgetId: w.id, instanceId: w.controllerInstanceId ?? null }));
    });

    // ── Sessions: one per controller instance (the first twin bound to it wins) ──
    const sessions = new Map<string, TwinSession>();
    const reconcileSessions = (twins: ActiveTwin[]) => {
      const wanted = new Map<string, ActiveTwin>();
      const claimed = new Set<string>();
      for (const t of twins) {
        // Two twins of one device would fight over its LEDs: only the first drives it.
        if (!t.instanceId || claimed.has(t.instanceId)) continue;
        claimed.add(t.instanceId);
        wanted.set(`${t.pageId}|${t.widgetId}|${t.instanceId}`, t);
      }
      for (const [key, s] of sessions) {
        if (!wanted.has(key)) { s.dispose(); sessions.delete(key); }
      }
      for (const [key, t] of wanted) {
        if (!sessions.has(key)) {
          sessions.set(key, createTwinSession({ pageId: t.pageId, widgetId: t.widgetId, instanceId: t.instanceId! }));
        }
      }
    };
    // Compared by content: the computed re-runs on every page edit, sessions only on real changes.
    watch(
      () => activeTwins.value.map(t => `${t.pageId}|${t.widgetId}|${t.instanceId ?? ''}`).join(','),
      () => reconcileSessions(activeTwins.value),
      { immediate: true },
    );

    // ── Late-joining peers get the twins' pressed / fader state ───────────────
    const providers = new Map<string, () => void>();
    watch(
      () => activeTwins.value.map(t => `${t.pageId}|${t.widgetId}`).join(','),
      () => {
        const ids = new Set(activeTwins.value.map(t => `${t.pageId}|${t.widgetId}`));
        for (const [key, off] of providers) {
          if (!ids.has(key)) { off(); providers.delete(key); }
        }
        for (const t of activeTwins.value) {
          const key = `${t.pageId}|${t.widgetId}`;
          if (providers.has(key)) continue;
          providers.set(key, registerTwinState({
            pageId: t.pageId,
            widgetId: t.widgetId,
            getPressed: () => Array.from(twinPressed(t.widgetId)),
            getFaderValues: () => Array.from(twinFaderValues(t.widgetId).entries()),
          }));
        }
      },
      { immediate: true },
    );

    // ── Remote presses / fader moves (other tabs, input bindings) → twin look ──
    const offTrigger = onWidgetTrigger((_pageId, widgetId, active, controlId) => {
      if (controlId) setTwinPressed(widgetId, controlId, active);
    });
    const offSlide = onWidgetSlide((_pageId, widgetId, value, _v2, controlId) => {
      if (controlId) setTwinFader(widgetId, controlId, value);
    });

    runtimeCleanup = () => {
      offTrigger();
      offSlide();
      for (const s of sessions.values()) s.dispose();
      sessions.clear();
      for (const off of providers.values()) off();
      providers.clear();
      resetTwinState();
    };
  });
}

/** Cleanup of the running runtime's non-reactive parts. */
let runtimeCleanup: (() => void) | null = null;

/** Stops the runtime: drops every session and forgets the twin state (project closed). */
export function stopControllerRuntime(): void {
  runtimeCleanup?.();
  runtimeCleanup = null;
  runtimeScope?.stop();
  runtimeScope = null;
}

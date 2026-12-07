import { computed, effectScope, toRaw, watch } from 'vue';
import type { LiveWidget } from '~/utils/live/types';
import { useLiveModeStore } from '~/stores/live-mode-store';
import { useEngineStore } from '~/stores/engine-store';
import { useControllerStore } from '~/stores/controller-store';
import { getControllerDefinition } from '~/utils/controllers/catalog';
import { usePageBindings } from '~/composables/live-ops/use-page-bindings';
import { useTwinPadState } from '~/composables/live-ops/use-twin-pad-state';
import { hasPendingLongPress, isButtonActive } from '~/composables/live-ops/button-runtime';
import { isAnimatedLook } from '~/utils/live/button-actions';
import { createCoalescedFlush, createLedFeedbackCache } from '~/utils/live/led-feedback';
import type { ControlInputEvent } from '~/utils/controllers/types';
import { clearTwinPressed, twinPressed } from './twin-state';
import { pressTwinControl, releaseTwinControl, slideTwinControl, twinPadKey } from './twin-actions';

/**
 * One controller twin bound to its hardware (controller runtime): routes the
 * driver's input to the twin's pads / faders and keeps the device's LEDs in
 * sync with the twin's state — independent of whether the twin component is
 * mounted, i.e. on every page of the project.
 *
 * Runs in its own effect scope; `dispose()` stops every watcher, the input
 * subscription and the LED animation.
 */

/** LED animation tick (blink = 150 ms halves, pulse = one beat). */
const LED_ANIMATION_MS = 40;

/**
 * Full LED resends after a device connects, on top of the immediate one. A
 * freshly plugged controller may still be booting, and output writes can
 * fail asynchronously (native MIDI opens the port on the first send) —
 * neither is visible to the LED cache, so without these the pads stay dark
 * until each one changes (is pressed).
 */
const LED_RESYNC_DELAYS_MS = [400, 1500];

export interface TwinSessionOptions {
  pageId: string;
  widgetId: string;
  instanceId: string;
}

export interface TwinSession {
  dispose(): void;
}

export function createTwinSession(opts: TwinSessionOptions): TwinSession {
  const scope = effectScope(true);
  let offInput: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  /** Session cleanup that needs the scope's state (set inside `scope.run`). */
  let onDispose: (() => void) | null = null;
  /** Pending resends after a connect. */
  const resyncTimers = new Set<ReturnType<typeof setTimeout>>();
  function clearResyncs() {
    for (const t of resyncTimers) clearTimeout(t);
    resyncTimers.clear();
  }

  scope.run(() => {
    const liveStore = useLiveModeStore();
    const engineStore = useEngineStore();
    const controllerStore = useControllerStore();
    const pageBindings = usePageBindings();

    // The twin as stored on the page (follows edits; last known while it is being removed).
    let lastWidget: LiveWidget | null = null;
    const widget = computed<LiveWidget | null>(() => {
      const w = liveStore.activePage?.widgets.find(x => x.id === opts.widgetId) ?? null;
      if (w) lastWidget = w;
      return w ?? lastWidget;
    });
    const definition = computed(() => {
      const key = widget.value?.controllerKey;
      return key ? getControllerDefinition(key) : null;
    });
    /** Driver of the bound instance, unwrapped so `status` stays a ref and MIDI handles are not proxied. */
    const driver = computed(() => {
      const d = controllerStore.getBindingFor(opts.instanceId);
      return d ? toRaw(d) : null;
    });

    const pad = useTwinPadState({
      widget: () => widget.value!,
      definition: () => definition.value,
      pressed: () => twinPressed(opts.widgetId),
    });

    /** Button controls of the definition (LED targets). */
    const buttonIds = computed(() => (definition.value?.controls ?? []).filter(c => c.type === 'button').map(c => c.id));

    // ── LEDs ────────────────────────────────────────────────────────────────
    const ledCache = createLedFeedbackCache();
    function sendLed(controlId: string, nowMs = performance.now()) {
      ledCache.send(driver.value, controlId, pad.ledStateFor(controlId, nowMs));
    }

    /** Pads whose LED moves over time (active blink / pulse look). */
    function animatedPads(): string[] {
      return buttonIds.value.filter(id => pad.isPadActive(id) && isAnimatedLook(pad.padAppearance(id)));
    }
    /** Interval (not rAF): keeps blinking while the window is hidden or on another page. */
    function tick() {
      const ids = animatedPads();
      const now = performance.now();
      for (const id of ids) sendLed(id, now);
      if (ids.length === 0 && timer) { clearInterval(timer); timer = null; }
    }
    function kickAnimation() {
      if (!timer && animatedPads().length > 0) timer = setInterval(tick, LED_ANIMATION_MS);
    }

    /** One coalesced pass over every LED per tick (writes are deduped in `ledCache`). */
    const repaint = createCoalescedFlush<'leds'>(() => {
      if (!widget.value) return;
      const now = performance.now();
      for (const id of buttonIds.value) sendLed(id, now);
      kickAnimation();
    });

    // ── Hardware input ──────────────────────────────────────────────────────
    /** Pads this session saw go down: a release only counts for those (no stray "on release" after a page switch). */
    const hwHeld = new Set<string>();
    function onInput(ev: ControlInputEvent) {
      const w = widget.value;
      if (!w) return;
      const target = { pageId: opts.pageId, widget: w };
      if (ev.type === 'press') {
        hwHeld.add(ev.controlId);
        pressTwinControl(target, ev.controlId);
      } else if (ev.type === 'release') {
        if (!hwHeld.delete(ev.controlId)) return;
        releaseTwinControl(target, ev.controlId);
      } else if (ev.type === 'value' && ev.value !== undefined) {
        slideTwinControl(target, ev.controlId, ev.value);
      }
      repaint.schedule('leds');
    }

    function attachDriver() {
      offInput?.();
      offInput = null;
      // A new device starts dark: forget what was sent and resend every LED state.
      ledCache.reset();
      repaint.schedule('leds');
      const d = driver.value;
      if (d) offInput = d.onInput(onInput);
    }
    attachDriver();
    watch(driver, attachDriver);

    /** Forgets what was sent and writes every LED again. */
    function resendAll() {
      ledCache.reset();
      repaint.schedule('leds');
    }
    // Connected (first connect, reconnect, replug): the device's LEDs are unknown → resend all,
    // now and again once the device has settled.
    watch(() => driver.value?.status.value, (status) => {
      clearResyncs();
      if (status !== 'connected') return;
      resendAll();
      for (const ms of LED_RESYNC_DELAYS_MS) {
        const t = setTimeout(() => { resyncTimers.delete(t); resendAll(); }, ms);
        resyncTimers.add(t);
      }
    });

    // ── What changes an LED ─────────────────────────────────────────────────
    watch(() => twinPressed(opts.widgetId), () => repaint.schedule('leds'));
    watch(() => widget.value?.controllerChildren, () => repaint.schedule('leds'), { deep: true });
    watch(
      [
        pageBindings,
        () => liveStore.activeSectionMembers,
        () => liveStore.activePage?.sections,
        () => engineStore.savedPresets,
        () => engineStore.selectedPresetId,
        // Layer section slots are lit from the active assignments (replaced, never mutated).
        () => engineStore.activeLayers,
      ],
      () => repaint.schedule('leds'),
      { deep: true },
    );
    // Button runtime (actions started / stopped, long press armed).
    watch(
      () => buttonIds.value
        .map(id => `${isButtonActive(twinPadKey(opts.widgetId, id), pad.getChild(id)?.actions)}:${hasPendingLongPress(twinPadKey(opts.widgetId, id))}`)
        .join(','),
      () => repaint.schedule('leds'),
    );
    // New definition (extension reloaded) → every LED again.
    watch(definition, () => { ledCache.reset(); repaint.schedule('leds'); });

    onDispose = () => {
      repaint.cancel();
      // Nobody drives this device any more (page without its twin, project closed):
      // blank its LEDs instead of leaving a stale page lit. A following session resends all.
      const d = driver.value;
      if (d && d.status.value === 'connected') {
        for (const id of buttonIds.value) {
          try { d.sendFeedback({ controlId: id, state: 'off' }); } catch { /* port gone */ }
        }
      }
      // The twin left the active page: its pads no longer count as held
      // (no release actions — like unmounting the twin did before).
      hwHeld.clear();
      clearTwinPressed(opts.widgetId);
    };
  });

  return {
    dispose() {
      clearResyncs();
      onDispose?.();
      onDispose = null;
      offInput?.();
      offInput = null;
      if (timer) { clearInterval(timer); timer = null; }
      scope.stop();
    },
  };
}

import type { ControlFeedbackState } from '~/utils/controllers/types';

/**
 * LED feedback for controller twins (ADR 0005 P0): what a pad's LED shows,
 * a dedup cache that only remembers LEDs that really went out, and a
 * microtask-coalesced repaint so one press causes one repaint pass.
 */

/** Minimal driver surface the LED cache needs (raw driver, `status` is a ref). */
export interface LedFeedbackDriver {
  status: { value: string };
  sendFeedback(fb: { controlId: string; state: ControlFeedbackState }): void;
}

/** Parses `#rrggbb` / `rrggbb`; null for anything else (e.g. `rgb()` strings). */
export function parseHexColor(hex: string): { r: number; g: number; b: number } | null {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!m) return null;
  return { r: parseInt(m[1]!, 16), g: parseInt(m[2]!, 16), b: parseInt(m[3]!, 16) };
}

/** `{r,g,b}` → `#rrggbb` (channels rounded and clamped), so LED colors can be parsed downstream. */
export function rgbToHex(c: { r: number; g: number; b: number }): string {
  return '#' + [c.r, c.g, c.b]
    .map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'))
    .join('');
}

/**
 * LED state of a pad. `level` is the Appearance brightness (0–1), quantized
 * to quarters so blink / pulse don't flood the device; inactive pads are
 * scaled to ~57 % (LEDs read brighter than the screen).
 */
export function ledFeedbackState(color: string | null, level: number, active: boolean): ControlFeedbackState {
  const q = Math.round(level * 4) / 4;
  const rgb = color ? parseHexColor(color) : null;
  if (!rgb) return q > 0 ? 'on' : 'off';
  const f = active ? q : q * 0.57;
  return { type: 'rgb', r: Math.round(rgb.r * f), g: Math.round(rgb.g * f), b: Math.round(rgb.b * f) };
}

/** Stable dedup signature of a feedback state. */
function stateSignature(state: ControlFeedbackState): string {
  return typeof state === 'string' ? state : `rgb:${state.r},${state.g},${state.b}`;
}

/**
 * Dedup cache for LED writes. An LED only counts as sent when the driver is
 * `connected` and `sendFeedback` returned without throwing — otherwise the
 * next repaint tries again. `reset()` forgets everything (new device, replug).
 */
export function createLedFeedbackCache() {
  const last = new Map<string, string>();
  return {
    /** Sends unless identical to the last sent state; returns whether a message went out. */
    send(driver: LedFeedbackDriver | null, controlId: string, state: ControlFeedbackState): boolean {
      if (!driver || driver.status.value !== 'connected') return false;
      const sig = stateSignature(state);
      if (last.get(controlId) === sig) return false;
      try {
        driver.sendFeedback({ controlId, state });
      } catch (e) {
        console.warn('[led-feedback] sendFeedback failed:', e);
        return false;
      }
      last.set(controlId, sig);
      return true;
    },
    /** Forgets all sent states, so the next repaint resends every LED. */
    reset() {
      last.clear();
    },
    /** Whether a state is recorded as sent for a control (tests / diagnostics). */
    has(controlId: string): boolean {
      return last.has(controlId);
    },
  };
}

/**
 * Coalesces repaint requests into one run per microtask. Parts accumulate
 * (e.g. `'fill'` + `'label'`), so several watchers firing for one press
 * produce a single pass that does the union of their work. A microtask
 * (not rAF / setTimeout) keeps LED feedback unthrottled in hidden windows.
 */
export function createCoalescedFlush<P extends string>(run: (parts: ReadonlySet<P>) => void) {
  let pending: Set<P> | null = null;
  return {
    /** Requests a run that includes `parts` (idempotent within a tick). */
    schedule(...parts: P[]) {
      if (pending) {
        for (const p of parts) pending.add(p);
        return;
      }
      pending = new Set(parts);
      queueMicrotask(() => {
        const p = pending;
        pending = null;
        if (p) run(p);
      });
    },
    /** Drops a scheduled run (unmount). */
    cancel() {
      pending = null;
    },
  };
}

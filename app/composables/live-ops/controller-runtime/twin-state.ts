import { shallowReactive } from 'vue';

/**
 * Runtime state of every controller twin (pressed pads, fader positions),
 * keyed by widget id. Lives outside the twin component so a hardware press
 * keeps working — and is shown correctly again — when the live page is not
 * on screen (controller runtime, see `./index.ts`).
 *
 * Both maps are `shallowReactive` and every write replaces the per-widget
 * value, so a reader of one widget only re-runs when that widget changes.
 */

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_MAP: ReadonlyMap<string, number> = new Map();

/** widget id → control ids held right now (pointer, hardware, remote). */
const pressedByWidget = shallowReactive(new Map<string, ReadonlySet<string>>());
/** widget id → control id → fader position 0–1. */
const faderByWidget = shallowReactive(new Map<string, ReadonlyMap<string, number>>());

/** Controls of a twin held right now. Reactive. */
export function twinPressed(widgetId: string): ReadonlySet<string> {
  return pressedByWidget.get(widgetId) ?? EMPTY_SET;
}

/**
 * Marks a control held / released. Returns false when nothing changed (the
 * bus echoes our own triggers back), so callers can skip the side effects.
 */
export function setTwinPressed(widgetId: string, controlId: string, active: boolean): boolean {
  const cur = twinPressed(widgetId);
  if (cur.has(controlId) === active) return false;
  const next = new Set(cur);
  if (active) next.add(controlId); else next.delete(controlId);
  pressedByWidget.set(widgetId, next);
  return true;
}

/** Releases every held control of a twin (its runtime went away). */
export function clearTwinPressed(widgetId: string): void {
  if (twinPressed(widgetId).size > 0) pressedByWidget.set(widgetId, EMPTY_SET);
}

/** Fader positions of a twin. Reactive. */
export function twinFaderValues(widgetId: string): ReadonlyMap<string, number> {
  return faderByWidget.get(widgetId) ?? EMPTY_MAP;
}

/** Stores a fader position (clamped to 0–1). */
export function setTwinFader(widgetId: string, controlId: string, value: number): void {
  const next = new Map(twinFaderValues(widgetId));
  next.set(controlId, Math.max(0, Math.min(1, value)));
  faderByWidget.set(widgetId, next);
}

/** Forgets all twin state (project closed, tests). */
export function resetTwinState(): void {
  pressedByWidget.clear();
  faderByWidget.clear();
}

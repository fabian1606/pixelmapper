import type { LiveWidget } from '~/utils/live/types';
import { useLiveBusStore } from '~/stores/live-bus-store';
import { sectionPress, sectionRelease } from '~/composables/live-ops/use-section-binding';
import { applyMapping } from '~/composables/live-ops/apply-mapping';
import { pressButton, releaseButton } from '~/composables/live-ops/button-runtime';
import { setTwinFader, setTwinPressed } from './twin-state';

/**
 * What a twin control does when it is pressed, released or moved — shared
 * by the hardware (controller runtime) and the on-screen twin (pointer), so
 * both behave identically wherever the press comes from.
 */

/** The twin a control belongs to. */
export interface TwinTarget {
  pageId: string;
  widget: LiveWidget;
}

/** Button-runtime key of a pad (same key the section / flash stacks use). */
export function twinPadKey(widgetId: string, controlId: string): string {
  return `${widgetId}::${controlId}`;
}

/** Child binding (actions, mapping) of a control. */
function childOf(widget: LiveWidget, controlId: string) {
  return widget.controllerChildren?.find(c => c.controlId === controlId);
}

/** Pad press: section membership wins, otherwise the pad's actions run; plus pressed look and bus echo. */
export function pressTwinControl(t: TwinTarget, controlId: string): void {
  setTwinPressed(t.widget.id, controlId, true);
  if (!sectionPress({ widgetId: t.widget.id, controlId })) {
    pressButton(childOf(t.widget, controlId)?.actions, { key: twinPadKey(t.widget.id, controlId) });
  }
  useLiveBusStore().dispatch('widget.trigger', {
    pageId: t.pageId, widgetId: t.widget.id, active: true, controlId,
  });
}

/** Pad release: mirror of `pressTwinControl`. */
export function releaseTwinControl(t: TwinTarget, controlId: string): void {
  setTwinPressed(t.widget.id, controlId, false);
  if (!sectionRelease({ widgetId: t.widget.id, controlId })) {
    releaseButton(childOf(t.widget, controlId)?.actions, { key: twinPadKey(t.widget.id, controlId) });
  }
  useLiveBusStore().dispatch('widget.trigger', {
    pageId: t.pageId, widgetId: t.widget.id, active: false, controlId,
  });
}

/** Fader move: stores the position, applies the fader's mapping and broadcasts the value. */
export function slideTwinControl(t: TwinTarget, controlId: string, value: number): void {
  setTwinFader(t.widget.id, controlId, value);
  const child = childOf(t.widget, controlId);
  if (child) applyMapping(child.mapping, true, { key: twinPadKey(t.widget.id, controlId), value });
  useLiveBusStore().dispatch('widget.slide', {
    pageId: t.pageId, widgetId: t.widget.id, controlId, value,
  });
}

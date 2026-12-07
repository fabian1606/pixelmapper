import { computed } from 'vue';
import type { ButtonAppearance, ControllerChildBinding, LiveWidget } from '~/utils/live/types';
import { useLiveModeStore } from '~/stores/live-mode-store';
import { useEngineStore } from '~/stores/engine-store';
import { selectFeedbackColor } from '~/composables/live-ops/selection-ops';
import { usePageBindings } from '~/composables/live-ops/use-page-bindings';
import { isButtonActive } from '~/composables/live-ops/button-runtime';
import { layerSlotLit } from '~/composables/live-ops/layer-lit';
import { appearanceLevel, autoColor, autoLabel, sectionTrigger } from '~/utils/live/button-actions';
import { findPresetColor, getPresetMainColor } from '~/utils/engine/preset-color';
import { memberKey } from '~/utils/live/sections';
import { lookupBinding, type BoundSlot, type MemberBinding } from '~/utils/live/section-bindings';
import { ledFeedbackState, rgbToHex } from '~/utils/live/led-feedback';
import type { ControlFeedbackState, ControllerControl, ControllerDefinition } from '~/utils/controllers/types';

/**
 * Derived look of every pad of a controller twin (ADR 0005 P0).
 *
 * All helpers read the section slot from the shared page-wide bindings map
 * (`usePageBindings`) and children / controls from id maps, so a repaint of
 * all ~80 controls is O(controls) map lookups; sections are only resolved
 * when their inputs change, never per helper call.
 */
export function useTwinPadState(opts: {
  /** The twin widget (reactive getter). */
  widget: () => LiveWidget;
  /** Its controller definition (reactive getter). */
  definition: () => ControllerDefinition | null;
  /** Controls held right now (pointer or hardware). */
  pressed: () => ReadonlySet<string>;
}) {
  const store = useLiveModeStore();
  const engineStore = useEngineStore();
  const pageBindings = usePageBindings();

  // ── Id maps (were linear `find`s per call) ────────────────────────────────
  /** Child binding per control id; the first entry wins like `Array.find`. */
  const childById = computed(() => {
    const map = new Map<string, ControllerChildBinding>();
    for (const c of opts.widget().controllerChildren ?? []) {
      if (!map.has(c.controlId)) map.set(c.controlId, c);
    }
    return map;
  });
  /** Definition control per id; the first entry wins like `Array.find`. */
  const controlById = computed(() => {
    const map = new Map<string, ControllerControl>();
    for (const c of opts.definition()?.controls ?? []) {
      if (!map.has(c.id)) map.set(c.id, c);
    }
    return map;
  });

  /** Child binding (actions, color, label, mapping) of a control. */
  function getChild(controlId: string): ControllerChildBinding | undefined {
    return childById.value.get(controlId);
  }
  /** Definition entry (rect, type) of a control. */
  function getControl(controlId: string): ControllerControl | undefined {
    return controlById.value.get(controlId);
  }

  /** Button-runtime key of a pad (same key the section / flash stacks use). */
  function padKey(controlId: string): string {
    return `${opts.widget().id}::${controlId}`;
  }

  // ── Section binding ───────────────────────────────────────────────────────
  /** Section membership + slot of a control (null outside sections). */
  function memberBinding(controlId: string): MemberBinding | null {
    return lookupBinding(pageBindings.value, opts.widget().id, controlId);
  }
  /** Section slot a control is bound to (null when unbound). */
  function boundSlotFor(controlId: string): BoundSlot | null {
    return memberBinding(controlId)?.bound ?? null;
  }
  /** Section the control belongs to, independent of whether a slot is bound. */
  function sectionIdFor(controlId: string): string | null {
    return memberBinding(controlId)?.membership.section.id ?? null;
  }

  /** Whether the control's section has it latched as active. */
  function isSectionActive(controlId: string): boolean {
    const bound = boundSlotFor(controlId);
    if (!bound) return false;
    // Layer slots follow the active assignments (shared computed, one Set lookup).
    const layerLit = layerSlotLit(bound);
    if (layerLit !== null) return layerLit;
    const key = memberKey({ widgetId: opts.widget().id, controlId });
    return store.activeSectionMembers.get(bound.membership.section.id)?.has(key) ?? false;
  }

  /** Whether the pad acts while held (⚡ icon): hold sections, flash presets, "While pressing" actions. */
  function isFlashControl(controlId: string): boolean {
    const bound = boundSlotFor(controlId);
    if (bound) {
      if (sectionTrigger(bound.membership.section) === 'hold') return true;
      return bound.preset.type === 'flash';
    }
    return getChild(controlId)?.actions?.some(a => a.trigger === 'hold' && a.action.type !== 'none') ?? false;
  }

  /**
   * Color shown on screen: the section's shared color wins, then the slot's
   * color override (color variants), then the preset's main color; unbound
   * pads use the child color, else the first preset action's color.
   */
  function boundColorFor(controlId: string): string | null {
    const bound = boundSlotFor(controlId);
    if (bound) {
      if (bound.membership.section.color) return bound.membership.section.color;
      const c = bound.colorOverride;
      if (c) return `rgb(${c.r}, ${c.g}, ${c.b})`;
      return getPresetMainColor(bound.preset, engineStore.savedPresets);
    }
    const child = getChild(controlId);
    // A select pad turns red while its fixtures are selected.
    return selectFeedbackColor(child?.actions) || child?.color || autoColor(child?.actions, engineStore.savedPresets);
  }

  /**
   * Same precedence as `boundColorFor`, but overrides as hex so the LED path
   * can parse it, and null (→ white LED) instead of the neutral gray when a
   * preset carries no color at all — a gray LED reads as "broken".
   */
  function ledColorFor(controlId: string): string | null {
    const bound = boundSlotFor(controlId);
    if (bound) {
      return bound.membership.section.color
        || (bound.colorOverride ? rgbToHex(bound.colorOverride) : findPresetColor(bound.preset, engineStore.savedPresets));
    }
    const child = getChild(controlId);
    const selectColor = selectFeedbackColor(child?.actions);
    if (selectColor) return selectColor;
    if (child?.color) return child.color;
    for (const a of child?.actions ?? []) {
      if (a.action.type !== 'preset' || !a.action.presetId) continue;
      const p = engineStore.savedPresets.find(x => x.id === a.action.presetId);
      if (p) return findPresetColor(p, engineStore.savedPresets);
    }
    return null;
  }

  /**
   * Whether a pad does anything: a bound section slot, an action that is not
   * "none", or an own color. Unassigned pads stay dark on the hardware.
   */
  function isPadAssigned(controlId: string): boolean {
    if (boundSlotFor(controlId)) return true;
    const child = getChild(controlId);
    if (!child) return false;
    if (child.color) return true;
    return child.actions?.some(a => a.action.type !== 'none') ?? false;
  }

  /** LED state of a pad right now (color × level; dark when unassigned). */
  function ledStateFor(controlId: string, nowMs = performance.now()): ControlFeedbackState {
    if (!isPadAssigned(controlId)) return 'off';
    return ledFeedbackState(ledColorFor(controlId), padLevel(controlId, nowMs), isPadActive(controlId));
  }

  /** Look of a pad: its section's shared one for members, its own otherwise. */
  function padAppearance(controlId: string): ButtonAppearance | undefined {
    const bound = boundSlotFor(controlId);
    return bound ? bound.membership.section.appearance : getChild(controlId)?.appearance;
  }

  /** Whether a pad looks active: held, latched section slot, or a running action. */
  function isPadActive(controlId: string): boolean {
    return opts.pressed().has(controlId)
      || isSectionActive(controlId)
      || isButtonActive(padKey(controlId), getChild(controlId)?.actions);
  }

  /** Brightness 0–1 of a pad right now (appearance × active state × time). */
  function padLevel(controlId: string, nowMs = performance.now()): number {
    return appearanceLevel(padAppearance(controlId), isPadActive(controlId), nowMs, engineStore.engine?.globalBpm?.value ?? 120);
  }

  /** Label: slot label / preset name for members, else the child label or the first action's name. */
  function labelFor(controlId: string): string {
    const bound = boundSlotFor(controlId);
    if (bound) return bound.label ?? bound.preset.name ?? '';
    const child = getChild(controlId);
    if (child?.label) return child.label;
    return autoLabel(child?.actions, engineStore.savedPresets) ?? '';
  }

  return {
    getChild,
    getControl,
    padKey,
    boundSlotFor,
    sectionIdFor,
    isSectionActive,
    isFlashControl,
    boundColorFor,
    ledColorFor,
    isPadAssigned,
    ledStateFor,
    padAppearance,
    isPadActive,
    padLevel,
    labelFor,
  };
}

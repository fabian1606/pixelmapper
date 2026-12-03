/**
 * Controller-twin pad state (ADR 0005 P0): every helper gives the same
 * answer as the old per-call `findBoundPreset` path, a full repaint of the
 * 8×8 grid resolves each section once (not controls × helpers times), and a
 * benchmark of one full repaint before vs after.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { FAKE_APC, fixturePage, fixturePresets, padId } from '~/utils/live/twin-page.fixture';
import type { LivePage } from '~/utils/live/types';
import type { Preset } from '~/utils/engine/preset-types';

// ── Mocks ────────────────────────────────────────────────────────────────────
vi.mock('~/utils/controllers/catalog', async () => {
  const f = await import('~/utils/live/twin-page.fixture');
  return { getControllerDefinition: (key: string) => (key === f.FAKE_APC_KEY ? f.FAKE_APC : null) };
});
vi.mock('~/utils/live/sections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/utils/live/sections')>();
  return { ...actual, resolveSectionSource: vi.fn(actual.resolveSectionSource) };
});
/** Reactive store stand-ins (the shared bindings computed tracks them). */
const liveStore = reactive({
  activePage: null as LivePage | null,
  activeSectionMembers: new Map<string, Set<string>>(),
});
const engineStore = reactive({
  savedPresets: [] as Preset[],
  selectedPresetId: null as string | null,
  flatFixtures: [] as never[],
  engine: { globalBpm: { value: 120 } },
});
vi.mock('~/stores/live-mode-store', () => ({ useLiveModeStore: () => liveStore }));
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => engineStore }));
vi.mock('~/stores/live-bus-store', () => ({ useLiveBusStore: () => ({ dispatch: () => {} }) }));
vi.mock('~/components/engine/composables/preset-activation', () => ({}));
vi.mock('~/composables/live-ops/color-override-ops', () => ({}));
vi.mock('~/composables/live-ops/live-history', () => ({}));
/** Pads whose button-runtime action is running. */
const runningPads = new Set<string>();
vi.mock('~/composables/live-ops/button-runtime', () => ({
  isButtonActive: (key: string, actions: unknown[] | undefined) => !!actions?.length && runningPads.has(key),
}));

const { resolveSectionSource, memberKey } = await import('~/utils/live/sections');
const { findBoundPreset } = await import('~/composables/live-ops/use-section-binding');
const { useTwinPadState } = await import('./use-twin-pad-state');
const { appearanceLevel, autoColor, autoLabel, sectionTrigger } = await import('~/utils/live/button-actions');
const { getPresetMainColor } = await import('~/utils/engine/preset-color');
const { ledFeedbackState } = await import('~/utils/live/led-feedback');
const resolveSpy = vi.mocked(resolveSectionSource);

const NOW = 1234;
const BUTTONS = FAKE_APC.controls.filter(c => c.type === 'button').map(c => c.id);

/**
 * The widget's helpers as they were before P0 (verbatim logic): every
 * helper resolves the control's section via `findBoundPreset`.
 */
function legacyPadState(page: LivePage, pressed: ReadonlySet<string>) {
  const widget = page.widgets.find(w => w.id === 'twin')!;
  const getChild = (id: string) => widget.controllerChildren?.find(c => c.controlId === id);
  const padKey = (id: string) => `twin::${id}`;
  const boundPresetFor = (id: string) =>
    findBoundPreset(page, 'twin', id, engineStore.savedPresets, engineStore.selectedPresetId, engineStore.flatFixtures);
  const isSectionActive = (id: string) => {
    const bound = boundPresetFor(id);
    if (!bound) return false;
    return liveStore.activeSectionMembers.get(bound.membership.section.id)?.has(memberKey({ widgetId: 'twin', controlId: id })) ?? false;
  };
  const isPadActive = (id: string) => pressed.has(id) || isSectionActive(id)
    || (!!getChild(id)?.actions?.length && runningPads.has(padKey(id)));
  const padAppearance = (id: string) => {
    const bound = boundPresetFor(id);
    return bound ? bound.membership.section.appearance : getChild(id)?.appearance;
  };
  const padLevel = (id: string) => appearanceLevel(padAppearance(id), isPadActive(id), NOW, 120);
  const isFlashControl = (id: string) => {
    const bound = boundPresetFor(id);
    if (bound) return sectionTrigger(bound.membership.section) === 'hold' || bound.preset.type === 'flash';
    return getChild(id)?.actions?.some(a => a.trigger === 'hold' && a.action.type !== 'none') ?? false;
  };
  const boundColorFor = (id: string) => {
    const bound = boundPresetFor(id);
    if (bound) {
      if (bound.membership.section.color) return bound.membership.section.color;
      const c = bound.colorOverride;
      if (c) return `rgb(${c.r}, ${c.g}, ${c.b})`;
      return getPresetMainColor(bound.preset);
    }
    const child = getChild(id);
    return child?.color || autoColor(child?.actions, engineStore.savedPresets);
  };
  const ledColorFor = (id: string) => {
    const bound = boundPresetFor(id);
    const sectionColor = bound
      ? bound.membership.section.color || (bound.colorOverride
          ? '#' + [bound.colorOverride.r, bound.colorOverride.g, bound.colorOverride.b]
              .map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')
          : getPresetMainColor(bound.preset))
      : null;
    const child = getChild(id);
    return sectionColor ?? (child?.color || autoColor(child?.actions, engineStore.savedPresets));
  };
  const labelFor = (id: string) => {
    const bound = boundPresetFor(id);
    if (bound) return bound.label ?? bound.preset.name ?? '';
    const child = getChild(id);
    if (child?.label) return child.label;
    return autoLabel(child?.actions, engineStore.savedPresets) ?? '';
  };
  return { isPadActive, padAppearance, padLevel, isFlashControl, boundColorFor, ledColorFor, labelFor };
}

type Helpers = ReturnType<typeof legacyPadState>;

/** What one button shows: the union of every helper the widget's repaint calls. */
function snapshot(h: Helpers, id: string) {
  return {
    active: h.isPadActive(id),
    appearance: h.padAppearance(id),
    level: h.padLevel(id),
    flash: h.isFlashControl(id),
    color: h.boundColorFor(id),
    ledColor: h.ledColorFor(id),
    label: h.labelFor(id),
  };
}

/**
 * One full repaint as the widget does it per button: fill (active, color,
 * level), label + flash icon, LED (LED color, level, active → state).
 */
function fullRepaint(h: Helpers) {
  let sink = 0;
  for (const id of BUTTONS) {
    const active = h.isPadActive(id);
    const color = h.boundColorFor(id);
    const level = h.padLevel(id);
    const label = h.labelFor(id);
    const flash = h.isFlashControl(id);
    const led = ledFeedbackState(h.ledColorFor(id), h.padLevel(id), h.isPadActive(id));
    sink += (active ? 1 : 0) + (color?.length ?? 0) + level + label.length + (flash ? 1 : 0) + (typeof led === 'string' ? 0 : led.r);
  }
  return sink;
}

/** The new composable bound to the fixture twin. */
function newPadState(pressed: Set<string>) {
  const pad = useTwinPadState({
    widget: () => liveStore.activePage!.widgets.find(w => w.id === 'twin')!,
    definition: () => FAKE_APC,
    pressed: () => pressed,
  });
  // Same signature as the legacy helpers (fixed clock for comparisons).
  return { ...pad, padLevel: (id: string) => pad.padLevel(id, NOW) } as Helpers;
}

beforeEach(() => {
  liveStore.activePage = fixturePage();
  liveStore.activeSectionMembers = new Map([['s-all', new Set(['twin::' + padId(7, 2)])], ['s-hold', new Set(['twin::' + padId(4, 0)])]]);
  engineStore.savedPresets = fixturePresets();
  engineStore.selectedPresetId = 'p-red-v1';
  runningPads.clear();
  runningPads.add('twin::' + padId(0, 1));
  resolveSpy.mockClear();
});

describe('useTwinPadState', () => {
  it('gives the same answers as the old per-call path for every button', () => {
    const pressed = new Set([padId(6, 3), padId(0, 0)]);
    const next = newPadState(pressed);
    for (const selected of ['p-red-v1', 'p-blue', null]) {
      engineStore.selectedPresetId = selected;
      const legacy = legacyPadState(liveStore.activePage!, pressed);
      for (const id of BUTTONS) expect(snapshot(next, id), `${id} @ ${selected}`).toEqual(snapshot(legacy, id));
    }
  });

  it('resolves each section once per change, not per control and helper', () => {
    const sections = liveStore.activePage!.sections!.length;
    const next = newPadState(new Set());
    fullRepaint(next);
    expect(resolveSpy).toHaveBeenCalledTimes(sections);

    // A second repaint without changes (e.g. the pressed watcher after the sections watcher) resolves nothing.
    resolveSpy.mockClear();
    fullRepaint(next);
    expect(resolveSpy).toHaveBeenCalledTimes(0);

    // A press that latches a section and switches the preset: each section once again.
    resolveSpy.mockClear();
    liveStore.activeSectionMembers = new Map([['s-all', new Set(['twin::' + padId(7, 1)])]]);
    engineStore.selectedPresetId = 'p-blue';
    fullRepaint(next);
    expect(resolveSpy).toHaveBeenCalledTimes(sections);

    // The old path for comparison: one resolution per section member per helper call
    // (36 twin members × 10 helper calls per button in one repaint).
    resolveSpy.mockClear();
    fullRepaint(legacyPadState(liveStore.activePage!, new Set()));
    expect(resolveSpy).toHaveBeenCalledTimes(36 * 10);
  });

  it('benchmark: one full repaint of the 8×8 twin, before vs after', () => {
    // The old path is slow: few runs keep the suite fast; the new path gets many runs for a stable mean.
    const legacyRuns = 5;
    const runs = 50;
    const legacy = legacyPadState(liveStore.activePage!, new Set());
    const next = newPadState(new Set());
    fullRepaint(legacy); fullRepaint(next); // warm-up

    let t = performance.now();
    for (let i = 0; i < legacyRuns; i++) fullRepaint(legacy);
    const beforeMs = (performance.now() - t) / legacyRuns;

    // After: every run follows a preset switch, so the bindings are recomputed each time (worst case of a press).
    t = performance.now();
    for (let i = 0; i < runs; i++) {
      engineStore.selectedPresetId = i % 2 ? 'p-blue' : 'p-red-v1';
      fullRepaint(next);
    }
    const afterMs = (performance.now() - t) / runs;

    // Unchanged inputs (a second watcher's pass in the same press): map lookups only.
    t = performance.now();
    for (let i = 0; i < runs; i++) fullRepaint(next);
    const cachedMs = (performance.now() - t) / runs;

    console.log(`[bench] full repaint, ${BUTTONS.length} buttons, 4 sections: before ${beforeMs.toFixed(3)} ms, after ${afterMs.toFixed(3)} ms (after a change), ${cachedMs.toFixed(3)} ms (unchanged) → ${(beforeMs / afterMs).toFixed(0)}× faster`);
    expect(afterMs).toBeLessThan(beforeMs);
  }, 30_000);
});

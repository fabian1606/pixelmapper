/**
 * Page-wide section bindings (ADR 0005 P0): identical results to the old
 * per-control `findBoundPreset`, and each section source resolved once.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKE_APC, fixturePage, fixturePresets, padId } from './twin-page.fixture';

// Controller catalog → the fake 8×8 definition (orders twin members by pad position).
vi.mock('~/utils/controllers/catalog', async () => {
  const f = await import('./twin-page.fixture');
  return { getControllerDefinition: (key: string) => (key === f.FAKE_APC_KEY ? f.FAKE_APC : null) };
});
// Count section-source resolutions (shared by the old and the new path).
vi.mock('~/utils/live/sections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sections')>();
  return { ...actual, resolveSectionSource: vi.fn(actual.resolveSectionSource) };
});
// findBoundPreset's module pulls in stores and preset activation; none of it runs here.
vi.mock('~/stores/live-mode-store', () => ({ useLiveModeStore: () => ({}) }));
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => ({}) }));
vi.mock('~/stores/live-bus-store', () => ({ useLiveBusStore: () => ({ dispatch: () => {} }) }));
vi.mock('~/components/engine/composables/preset-activation', () => ({}));
vi.mock('~/composables/live-ops/color-override-ops', () => ({}));
vi.mock('~/composables/live-ops/live-history', () => ({}));

const { resolveSectionSource } = await import('./sections');
const { findBoundPreset } = await import('~/composables/live-ops/use-section-binding');
const { lookupBinding, resolvePageBindings } = await import('./section-bindings');
const resolveSpy = vi.mocked(resolveSectionSource);

/** Every member a widget could ask about: all twin controls plus the canvas button. */
const QUERIES: Array<[string, string | undefined]> = [
  ...FAKE_APC.controls.map(c => ['twin', c.id] as [string, string]),
  ['btn1', undefined],
  ['twin', undefined],
];

beforeEach(() => resolveSpy.mockClear());

describe('resolvePageBindings', () => {
  it('matches findBoundPreset for every control (sections, overlap, hold, recolor, variants)', () => {
    const page = fixturePage();
    const presets = fixturePresets();
    for (const selected of ['p-red-v1', 'p-blue', null]) {
      const bindings = resolvePageBindings(page, { savedPresets: presets, selectedPresetId: selected });
      for (const [widgetId, controlId] of QUERIES) {
        const expected = findBoundPreset(page, widgetId, controlId, presets, selected);
        expect(lookupBinding(bindings, widgetId, controlId)?.bound ?? null, `${widgetId}/${controlId} @ ${selected}`).toEqual(expected);
      }
    }
  });

  it('covers the interesting slots of the fixture', () => {
    const page = fixturePage();
    const b = resolvePageBindings(page, { savedPresets: fixturePresets(), selectedPresetId: 'p-red-v1' });
    // all-presets: top row left → first top-level preset; overlap pad stays in s-all.
    expect(lookupBinding(b, 'twin', padId(7, 0))?.bound?.preset.id).toBe('p-red');
    expect(lookupBinding(b, 'twin', padId(7, 0))?.membership.section.id).toBe('s-all');
    // Trailing all-presets members have no slot but are still members.
    expect(lookupBinding(b, 'btn1')?.bound).toBeNull();
    expect(lookupBinding(b, 'btn1')?.membership.section.id).toBe('s-all');
    // Recolor: slot 1 carries the stored red override and a color name label.
    expect(lookupBinding(b, 'twin', padId(5, 1))?.bound?.colorOverride).toEqual({ r: 255, g: 0, b: 0 });
    expect(lookupBinding(b, 'twin', padId(5, 0))?.bound?.label).toBe('Preset');
    // Hold section with a flash preset first.
    expect(lookupBinding(b, 'twin', padId(4, 0))?.bound?.preset.type).toBe('flash');
    // Variants of the selected preset's root.
    expect(lookupBinding(b, 'twin', padId(3, 0))?.bound?.preset.id).toBe('p-red');
    expect(lookupBinding(b, 'twin', padId(3, 1))?.bound?.preset.id).toBe('p-red-v1');
    // Non-members.
    expect(lookupBinding(b, 'twin', padId(0, 0))).toBeNull();
  });

  it('resolves each section once, the old per-control path once per call', () => {
    const page = fixturePage();
    const presets = fixturePresets();
    resolvePageBindings(page, { savedPresets: presets, selectedPresetId: 'p-red-v1' });
    expect(resolveSpy).toHaveBeenCalledTimes(page.sections!.length);

    resolveSpy.mockClear();
    for (const [widgetId, controlId] of QUERIES) findBoundPreset(page, widgetId, controlId, presets, 'p-red-v1');
    // One resolution per section member queried (37 distinct members of 4 sections).
    expect(resolveSpy.mock.calls.length).toBe(37);
  });
});

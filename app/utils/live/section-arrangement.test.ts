/**
 * Arrangement of automatic section sources: a stored order moves presets to
 * the front, hidden presets get no slot, and the list stays automatic.
 */
import { describe, expect, it } from 'vitest';
import type { Preset } from '~/utils/engine/preset-types';
import { resolveSectionSource } from './sections';
import { movePresetInOrder, togglePresetHidden } from './section-arrangement';

/** Minimal top-level preset. */
function preset(id: string, basePresetId?: string): Preset {
  return { id, name: id, createdAt: '', categories: [], basePresetId };
}

/** Minimal layer preset of the default slot (values · color). */
function layer(id: string): Preset {
  return {
    id, name: id, createdAt: '', categories: [], layer: 'steps',
    content: { layer: 'steps', parts: [{ category: 'color' }] } as unknown as Preset['content'],
  };
}

const presets: Preset[] = [preset('a'), preset('b'), preset('c'), preset('d')];
const ids = (slots: { preset: Preset }[]) => slots.map(s => s.preset.id);

describe('section arrangement', () => {
  it('leaves the natural order alone without an arrangement', () => {
    expect(ids(resolveSectionSource('all-presets', { savedPresets: presets, selectedPresetId: null }))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('puts ordered presets first and appends new ones in natural order', () => {
    const slots = resolveSectionSource('all-presets', {
      savedPresets: presets, selectedPresetId: null, presetOrder: ['c', 'gone', 'a'],
    });
    expect(ids(slots)).toEqual(['c', 'a', 'b', 'd']);
  });

  it('gives hidden presets no slot', () => {
    const slots = resolveSectionSource('all-presets', {
      savedPresets: presets, selectedPresetId: null, presetOrder: ['d'], hiddenPresetIds: ['b'],
    });
    expect(ids(slots)).toEqual(['d', 'a', 'c']);
  });

  it('arranges the variants of the active preset', () => {
    const withVariants = [preset('a'), preset('a1', 'a'), preset('a2', 'a')];
    const slots = resolveSectionSource('preset-variants', {
      savedPresets: withVariants, selectedPresetId: 'a', presetOrder: ['a2'], hiddenPresetIds: ['a1'],
    });
    expect(ids(slots)).toEqual(['a2', 'a']);
  });

  it('keeps the "Preset" slot of a layers section first and visible', () => {
    const slots = resolveSectionSource('layers', {
      savedPresets: [preset('a'), layer('red'), layer('blue')],
      selectedPresetId: 'a',
      presetOrder: ['blue'],
      hiddenPresetIds: ['a', 'red'],
    });
    expect(slots[0]!.clearsLayerSlot).toBeTruthy();
    expect(ids(slots.slice(1))).toEqual(['blue']);
  });

  it('uses a curated list as picked: its own order, no hiding', () => {
    const slots = resolveSectionSource('selected-presets', {
      savedPresets: presets, selectedPresetId: null, selectedPresetIds: ['c', 'b', 'a'], presetOrder: ['a'], hiddenPresetIds: ['b'],
    });
    expect(ids(slots)).toEqual(['c', 'b', 'a']);
  });

  it('skips hidden colors and fills the slot with the next one', () => {
    const red = { r: 255, g: 0, b: 0 };
    const green = { r: 0, g: 255, b: 0 };
    const blue = { r: 0, g: 0, b: 255 };
    const slots = resolveSectionSource('color-variants', {
      savedPresets: presets, selectedPresetId: 'a', slotCount: 3,
      storedColorVariants: [null, { ...red, hidden: true }, green, blue],
    });
    expect(slots.map(s => s.colorOverride)).toEqual([undefined, green, blue]);
  });
});

describe('arrangement edits', () => {
  it('moves an entry and keeps ordered IDs that are not listed', () => {
    expect(movePresetInOrder(['a', 'b', 'c'], 2, 0, ['x', 'b'])).toEqual(['c', 'a', 'b', 'x']);
  });

  it('toggles a hidden preset', () => {
    expect(togglePresetHidden(undefined, 'a')).toEqual(['a']);
    expect(togglePresetHidden(['a', 'b'], 'a')).toEqual(['b']);
  });
});

describe('assign to button', () => {
  it('moves an entry onto a button and shifts the others', async () => {
    const { placeAtVisiblePosition } = await import('./section-arrangement');
    expect(placeAtVisiblePosition(['a', 'b', 'c', 'd'], new Set(), 'd', 2)).toEqual(['a', 'd', 'b', 'c']);
    expect(placeAtVisiblePosition(['a', 'b', 'c', 'd'], new Set(), 'a', 3)).toEqual(['b', 'c', 'a', 'd']);
  });

  it('skips hidden entries when counting buttons', async () => {
    const { placeAtVisiblePosition } = await import('./section-arrangement');
    // b is hidden: button 2 is c, so d lands in front of c.
    expect(placeAtVisiblePosition(['a', 'b', 'c', 'd'], new Set(['b']), 'd', 2)).toEqual(['a', 'b', 'd', 'c']);
    // A position behind the last visible entry goes to the end.
    expect(placeAtVisiblePosition(['a', 'b', 'c'], new Set(['b']), 'a', 5)).toEqual(['b', 'c', 'a']);
  });

  it('offers the reachable buttons with their occupants', async () => {
    const { buttonChoices, arrangementSummary } = await import('./section-arrangement');
    expect(buttonChoices(['A', 'B'], 1, 8)).toEqual([
      { button: 2, occupant: 'A' }, { button: 3, occupant: 'B' }, { button: 4, occupant: '' },
    ]);
    expect(buttonChoices(['A', 'B', 'C'], 0, 2)).toEqual([{ button: 1, occupant: 'A' }, { button: 2, occupant: 'B' }]);
    expect(arrangementSummary(6, 1, 4)).toBe('4 of 4 buttons · 2 without button · 1 hidden');
  });
});

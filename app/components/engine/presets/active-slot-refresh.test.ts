/**
 * Refresh of the active state after a stored preset / layer changed: the
 * part of the composite inside a slot, the stop → mutate → apply order with
 * one effect write and one flush, and the command wrapper (persists as the
 * inner command, refreshes only when the change is visible).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Command } from '~/components/engine/composables/use-history';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';

// ── Mocks (activation context and apply / stop) ──────────────────────────────

const calls: string[] = [];
/** Composite returned by `compositeOf` (changes when the test mutates). */
let composite: Preset | null = null;
const setEffects = vi.fn();
const triggerCanvasSync = vi.fn();
vi.mock('~/components/engine/composables/preset-activation', () => ({
  engineActivationContext: () => ({
    flatFixtures: [],
    getEffects: () => [],
    setEffects,
    getSelectedPresetId: () => 'look',
    getActiveLayers: () => [],
    triggerCanvasSync,
  }),
}));
vi.mock('~/components/engine/composables/preset-transition', () => ({ compositeOf: () => composite }));
vi.mock('~/components/engine/composables/preset-apply', () => ({
  stopPreset: (p: Preset, _f: unknown, e: unknown[]) => { calls.push(`stop:${p.categories.map(r => r.label).join(',')}`); return [...e]; },
  applyPreset: (p: Preset, _f: unknown, e: unknown[]) => { calls.push(`apply:${p.categories.map(r => r.label).join(',')}`); return [...e]; },
}));

const { slotPart, refreshActiveSlot, ActiveSlotRefreshCommand } = await import('./active-slot-refresh');

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Row of `type` / `layer` on `ids`, labelled for the call log. */
function row(label: string, type: 'color' | 'dimmer', ids: number[], layer?: 'motion'): PresetCategory {
  return { type, label, fixtureIds: ids, channels: [], ...(layer ? { layer } : {}) };
}

/** Composite with a colour row on 1–2, one on 3 and a motion row on 1–2. */
function look(colorLabel = 'red'): Preset {
  return { id: 'look', name: 'Look', createdAt: '', categories: [row(colorLabel, 'color', [1, 2]), row('far', 'color', [3]), row('sweep', 'dimmer', [1, 2], 'motion')] };
}

beforeEach(() => {
  calls.length = 0;
  setEffects.mockReset();
  triggerCanvasSync.mockReset();
});

describe('slotPart', () => {
  it('keeps the rows of the slot touching the fixtures', () => {
    const part = slotPart(look(), { slot: { layer: 'steps', category: 'color' }, fixtureIds: [2] });
    expect(part!.categories.map(r => r.label)).toEqual(['red']);
    const all = slotPart(look(), { slot: { layer: 'steps', category: 'color' } });
    expect(all!.categories.map(r => r.label)).toEqual(['red', 'far']);
  });

  it('is null without rows in the slot', () => {
    expect(slotPart(look(), { slot: { layer: 'texture', category: 'color' } })).toBeNull();
    expect(slotPart(null, { slot: { layer: 'steps', category: 'color' } })).toBeNull();
  });
});

describe('refreshActiveSlot', () => {
  it('stops the old slot content, mutates, applies the new one, flushes once', () => {
    composite = look('red');
    refreshActiveSlot({ slot: { layer: 'steps', category: 'color' }, fixtureIds: [1] }, () => {
      calls.push('mutate');
      composite = look('blue');
    });
    expect(calls).toEqual(['mutate', 'stop:red', 'apply:blue']);
    expect(setEffects).toHaveBeenCalledTimes(1);
    expect(triggerCanvasSync).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the slot is empty before and after', () => {
    composite = look();
    refreshActiveSlot({ slot: { layer: 'texture', category: 'dimmer' } });
    expect(calls).toEqual([]);
    expect(triggerCanvasSync).not.toHaveBeenCalled();
  });
});

describe('ActiveSlotRefreshCommand', () => {
  /** Serializable inner command recording execute / undo. */
  function inner() {
    return {
      commandType: 'OverwritePreset',
      description: 'Overwrite Preset "Look"',
      toPayload: () => ({ presetId: 'look' }),
      execute: () => { calls.push('execute'); },
      undo: () => { calls.push('undo'); },
    };
  }

  it('persists as the inner command', () => {
    const cmd = new ActiveSlotRefreshCommand(inner(), { slot: { layer: 'steps', category: 'color' } }, () => false);
    expect(cmd.commandType).toBe('OverwritePreset');
    expect(cmd.description).toBe('Overwrite Preset "Look"');
    expect(cmd.toPayload()).toEqual({ presetId: 'look' });
  });

  it('refreshes only while the change is visible', () => {
    composite = look();
    let visible = false;
    const cmd: Command = new ActiveSlotRefreshCommand(inner(), { slot: { layer: 'steps', category: 'color' } }, () => visible);
    cmd.execute();
    expect(calls).toEqual(['execute']);
    visible = true;
    calls.length = 0;
    cmd.undo();
    expect(calls).toEqual(['undo', 'stop:red,far', 'apply:red,far']);
  });
});

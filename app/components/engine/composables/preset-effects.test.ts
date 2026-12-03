/**
 * Presets with effects (effect-editor plan §4.1): capture of effect
 * snapshots, apply/stop on the effect list (fixture stealing, stable ids),
 * chaser fields in channel snapshots, variant diffs and variant resolution.
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, ChannelType } from '~/utils/engine/types';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Effect } from '~/utils/effects/types';
import { applyPreset, stopPreset } from './preset-apply';
import { extractCategories } from './preset-diff';
import { resolvePreset } from './preset-resolve';
import {
  effectCategoriesForPresetType,
  isEffectCategory,
  presetTypeForEffectCategory,
} from './preset-effects';

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Default chaser: one step at `value`, beat mode. */
function chaser(value: number): ChannelChaserConfig {
  const speed = { mode: 'beat' as const, timeMs: 1000, beatValue: 1, beatOffset: 0 };
  return { stepValues: [value], stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: { ...speed }, fadeDuration: { ...speed, beatValue: 0 } };
}

/** Minimal fixture with a DIMMER and a RED channel (defaults 0). */
function fixture(id: string): Fixture {
  const ch = (type: ChannelType) => ({ type, defaultValue: 0, currentBaseValue: 0, chaserConfig: chaser(0) });
  return { id, name: id, channels: [ch('DIMMER'), ch('RED')] } as unknown as Fixture;
}

/** Effect with one motion segment (non-empty) on a category. */
function motionEffect(id: string, category: ChannelCategoryKey, fixtureIds: string[], beats = 8): Effect {
  const e = createEffect(category, 'motion', fixtureIds, id);
  e.motion.items = [createMotionSegment('travel', { id: `${id}-seg` })];
  e.motion.timing.speed.beatValue = beats;
  return e;
}

/** Preset built from rows. */
function preset(categories: PresetCategory[], extra: Partial<Preset> = {}): Preset {
  return { id: 'p', name: 'P', createdAt: '', categories, ...extra };
}

// ── Category mapping ─────────────────────────────────────────────────────────

describe('preset type ↔ effect category mapping', () => {
  it('maps every effect category onto the preset row type of its channels', () => {
    expect(presetTypeForEffectCategory('intensity')).toBe('dimmer');
    expect(presetTypeForEffectCategory('position')).toBe('movement');
    expect(presetTypeForEffectCategory('shaping')).toBe('beam');
    expect(effectCategoriesForPresetType('beam')).toEqual(['beam', 'shaping']);
    expect(effectCategoriesForPresetType('other')).toEqual(['effects', 'control']);
  });
});

// ── Capture ──────────────────────────────────────────────────────────────────

describe('extractCategories (capture)', () => {
  it('captures one effect row per non-empty effect, targets on the row', () => {
    const fixtures = [fixture('a'), fixture('b')];
    const live = [
      motionEffect('fx1', 'intensity', ['a', 'b', 'gone']),
      createEffect('color', 'motion', ['a'], 'empty'),
    ];
    const rows = extractCategories(fixtures, live);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(isEffectCategory(row)).toBe(true);
    expect(row.type).toBe('dimmer');
    expect(row.fixtureIds).toEqual(['a', 'b']);
    expect(row.effect?.id).toBe('fx1');
    expect(row.effect?.fixtureIds).toEqual([]);
    expect(row.effect?.motion.items).toHaveLength(1);
    // A deep copy: editing the live effect leaves the snapshot alone.
    live[0]!.motion.items[0]!.strength = 0.1;
    expect(row.effect?.motion.items[0]?.strength).toBe(1);
  });

  it('copies the step chaser fields (stepLengths, playback, cycle) into channel snapshots', () => {
    const f = fixture('a');
    const cfg = f.channels[1]!.chaserConfig;
    Object.assign(cfg, { stepValues: [255, 0], stepsCount: 2, isPlaying: true, stepLengths: [1, 3], playback: 'pingpong', cycle: 8 });
    const [row] = extractCategories([f], []);
    const snap = row!.channels[0]!.chaserConfig!;
    expect(snap).toMatchObject({ stepLengths: [1, 3], playback: 'pingpong', cycle: 8 });
    expect(snap.stepLengths).not.toBe(cfg.stepLengths);
  });
});

// ── Apply / stop ─────────────────────────────────────────────────────────────

describe('applyPreset / stopPreset', () => {
  const snapshotRow = (fixtureIds: string[]): PresetCategory => ({
    type: 'dimmer',
    label: 'Dimmer',
    fixtureIds,
    channels: [],
    effect: { ...motionEffect('saved', 'intensity', []), fixtureIds: [] },
  });

  it('adds the snapshot with the row fixtures and steals them from other effects of the category', () => {
    const live = [
      motionEffect('other', 'intensity', ['a', 'c']),
      motionEffect('color', 'color', ['a']),
      motionEffect('onlyA', 'intensity', ['b']),
    ];
    const next = applyPreset(preset([snapshotRow(['a', 'b'])]), [], live);
    expect(next.map(e => [e.id, e.fixtureIds])).toEqual([
      ['other', ['c']],
      ['color', ['a']],
      ['saved', ['a', 'b']],
    ]);
    // The input list is not mutated.
    expect(live[0]!.fixtureIds).toEqual(['a', 'c']);
  });

  it('keeps the snapshot id stable when the same preset is applied again', () => {
    const p = preset([snapshotRow(['a'])]);
    const once = applyPreset(p, [], []);
    const twice = applyPreset(p, [], once);
    expect(twice.map(e => e.id)).toEqual(['saved']);
  });

  it('gives a fresh id when the snapshot id is still used outside the preset', () => {
    const next = applyPreset(preset([snapshotRow(['a'])]), [], [motionEffect('saved', 'intensity', ['z'])]);
    expect(next).toHaveLength(2);
    expect(next[1]!.id).not.toBe('saved');
    expect(next[1]!.fixtureIds).toEqual(['a']);
  });

  it('channel rows release their fixtures from effects of the category too', () => {
    const row: PresetCategory = { type: 'color', label: 'Color', fixtureIds: ['a'], channels: [] };
    const next = applyPreset(preset([row]), [], [motionEffect('c', 'color', ['a', 'b'])]);
    expect(next[0]!.fixtureIds).toEqual(['b']);
  });

  it('restores chaser fields from the channel snapshot', () => {
    const f = fixture('a');
    const cfg: ChannelChaserConfig = { ...chaser(255), stepValues: [255, 10], stepsCount: 2, isPlaying: true, stepLengths: [2, 6], playback: 'once-hold', cycle: 8 };
    const row: PresetCategory = { type: 'color', label: 'Color', fixtureIds: ['a'], channels: [{ channelIndex: 1, channelType: 'RED', stepValues: [255, 10], chaserConfig: cfg }] };
    applyPreset(preset([row]), [f], []);
    expect(f.channels[1]!.chaserConfig).toMatchObject({ stepValues: [255, 10], stepLengths: [2, 6], playback: 'once-hold', cycle: 8 });
    stopPreset(preset([row]), [f], []);
    expect(f.channels[1]!.chaserConfig.stepLengths).toBeUndefined();
    expect(f.channels[1]!.chaserConfig.stepValues).toEqual([0]);
  });

  it('stop removes the preset fixtures from its categories', () => {
    const live = [motionEffect('saved', 'intensity', ['a', 'b']), motionEffect('col', 'color', ['a'])];
    const next = stopPreset(preset([snapshotRow(['a'])]), [], live);
    expect(next.map(e => [e.id, e.fixtureIds])).toEqual([['saved', ['b']], ['col', ['a']]]);
  });
});

// ── Variants ─────────────────────────────────────────────────────────────────

describe('variant diff with effects', () => {
  const fixtures = [fixture('a'), fixture('b')];
  const base = (): Preset => preset(extractCategories(fixtures, [motionEffect('fx', 'intensity', ['a', 'b'])]), { id: 'base' });

  it('reports no change when the live effect equals the preset snapshot', () => {
    expect(extractCategories(fixtures, [motionEffect('fx', 'intensity', ['a', 'b'])], base())).toEqual([]);
  });

  it('reports a differing effect snapshot as a variant row', () => {
    const changed = motionEffect('fx', 'intensity', ['a', 'b'], 4);
    const rows = extractCategories(fixtures, [changed], base());
    expect(rows).toHaveLength(1);
    expect(rows[0]!.fixtureIds).toEqual(['a', 'b']);
    expect(rows[0]!.effect?.motion.timing.speed.beatValue).toBe(4);
  });

  it('reports a changed fixture set of the effect', () => {
    const rows = extractCategories(fixtures, [motionEffect('fx', 'intensity', ['a'])], base());
    // The effect now only covers 'a'; 'b' lost its effect (empty marker).
    expect(rows.map(r => [r.fixtureIds, r.effect?.motion.items.length])).toEqual([[['a'], 1], [['b'], 0]]);
  });

  it('resolves a variant on top of its base (variant effect wins)', () => {
    const b = base();
    const variantRows = extractCategories(fixtures, [motionEffect('fx', 'intensity', ['a', 'b'], 2)], b);
    const variant = preset(variantRows, { id: 'v', basePresetId: 'base' });
    const resolved = resolvePreset(variant, [b, variant]);
    const effectRows = resolved.categories.filter(isEffectCategory);
    expect(effectRows).toHaveLength(1);
    expect(effectRows[0]!.fixtureIds).toEqual(['a', 'b']);
    expect(effectRows[0]!.effect?.motion.timing.speed.beatValue).toBe(2);
  });
});

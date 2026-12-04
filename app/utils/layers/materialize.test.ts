/**
 * Layer content → preset rows (plan §3.2), and the round trip
 * `materializeLayer(abstractLayer(rows))` on the same and on other fixtures.
 */
import { describe, expect, it } from 'vitest';
import { extractCategories } from '~/components/engine/composables/preset-diff';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { PresetCategory } from '~/utils/engine/preset-types';
import { abstractLayer } from './abstract';
import { materializedEffectId } from './layer-ids';
import { materializeLayer } from './materialize';
import { chaser, fixture, layerPreset } from './test-helpers';
import type { LayerContent, LayerValues, LegacyLayerContent } from './types';

/** Shared timing of a two-step chase. */
const timing = (): LayerValues['chaser'] => {
  const { stepValues: _ignored, ...rest } = chaser([0, 0]);
  return rest;
};

describe('materializeLayer · values', () => {
  // Old single-category shape: `layerPreset` normalizes it to one part.
  const content: Extract<LegacyLayerContent, { layer: 'steps' }> = {
    layer: 'steps',
    category: 'color',
    values: { steps: [{ RED: 255, GREEN: 0 }, { RED: 0, GREEN: 255 }], chaser: timing() },
  };
  const layer = layerPreset('L', content, 'Red/Green');

  it('writes named types, resets the others, groups equal layouts and skips fixtures without the category', () => {
    const fixtures = [
      fixture(1, 0, 0, ['RED', 'GREEN', 'DIMMER']),
      fixture(2, 1, 0, ['RED', 'GREEN', 'DIMMER']),
      fixture(3, 2, 0, ['DIMMER', 'RED', { type: 'WHITE', defaultValue: 10 }]),
      fixture(4, 3, 0, ['DIMMER']),
    ];
    const rows = materializeLayer(layer, fixtures, [1, 2, 3, 4]);
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.layer === 'steps' && r.type === 'color')).toBe(true);
    expect(rows[0]!.fixtureIds).toEqual([1, 2]);
    expect(rows[0]!.channels.map(c => [c.channelIndex, c.channelType, c.stepValues])).toEqual([
      [0, 'RED', [255, 0]],
      [1, 'GREEN', [0, 255]],
    ]);
    expect(rows[0]!.channels[0]!.chaserConfig).toMatchObject({ stepsCount: 2, isPlaying: true, stepValues: [255, 0] });
    expect(rows[1]!.fixtureIds).toEqual([3]);
    expect(rows[1]!.channels).toEqual([
      { channelIndex: 1, channelType: 'RED', stepValues: [255, 0], chaserConfig: expect.objectContaining({ stepsCount: 2 }) },
      { channelIndex: 2, channelType: 'WHITE', stepValues: [10] },
    ]);
  });

  it('turns gradients into a steps effect row in world coordinates', () => {
    const withGradient: LegacyLayerContent = {
      ...content,
      values: { ...content.values, gradients: [{ stepIndex: 0, from: { x: 0, y: 0.5 }, to: { x: 1, y: 0.5 }, stops: [{ pos: 0, values: { RED: 255 } }, { pos: 1, values: { RED: 0 } }] }] },
    };
    const fixtures = [fixture('a', 0.2, 0.3, ['RED']), fixture('b', 0.6, 0.3, ['RED'])];
    const rows = materializeLayer(layerPreset('G', withGradient), fixtures, ['a', 'b']);
    const row = rows.find(r => r.effect)!;
    expect(row.layer).toBe('steps');
    expect(row.fixtureIds).toEqual(['a', 'b']);
    expect(row.effect!.layer).toBe('steps');
    expect(row.effect!.category).toBe('color');
    const g = row.effect!.gradients![0]!;
    expect(g.fixtureIds).toEqual(['a', 'b']);
    expect(g.from.x).toBeCloseTo(0.2);
    expect(g.to.x).toBeCloseTo(0.6);
  });

  it('returns nothing for an ordinary preset or a target without the category', () => {
    expect(materializeLayer({ id: 'p', name: 'p', createdAt: '', categories: [] }, [fixture(1, 0, 0, ['RED'])], [1])).toEqual([]);
    expect(materializeLayer(layer, [fixture(1, 0, 0, ['DIMMER'])], [1])).toEqual([]);
  });
});

describe('materializeLayer · motion / texture', () => {
  /** Motion layer in frame coordinates: travel across the frame. */
  const motion = createEffect('color', 'motion', [], 'src');
  motion.motion.items = [createMotionSegment('travel', { id: 's', origin: { x: 0, y: 0.5 }, target: { x: 1, y: 0.5 }, width: 0.5 })];
  const layer = layerPreset('M', { layer: 'motion', category: 'color', effect: motion });

  it('maps onto the target bounding box with stable, target-dependent ids', () => {
    const fixtures = [fixture(1, 0.1, 0.1, ['RED']), fixture(2, 0.5, 0.3, ['RED']), fixture(3, 0.9, 0.9, ['RED'])];
    const [row] = materializeLayer(layer, fixtures, [1, 2]);
    expect(row!.layer).toBe('motion');
    expect(row!.fixtureIds).toEqual([1, 2]);
    const e = row!.effect!;
    expect(e.fixtureIds).toEqual([]);
    expect(e.motion.items[0]!.origin.x).toBeCloseTo(0.1);
    expect(e.motion.items[0]!.target!.x).toBeCloseTo(0.5);
    expect(e.motion.items[0]!.origin.y).toBeCloseTo(0.2);
    expect(e.motion.items[0]!.width).toBeCloseTo(0.2);
    expect(e.id).toBe(materializedEffectId('M', 'motion', 'color', [2, 1]));
    expect(materializeLayer(layer, fixtures, [2, 1])[0]!.effect!.id).toBe(e.id);
    expect(materializeLayer(layer, fixtures, [1, 3])[0]!.effect!.id).not.toBe(e.id);
    expect(e.motion.items[0]!.id).toBe(`${e.id}/s`);
    // The layer's content is untouched.
    expect(motion.motion.items[0]!.target!.x).toBe(1);
  });
});

// ── Round trip ───────────────────────────────────────────────────────────────

/** Live step values of a fixture's channel, padded to `n` steps. */
function liveSteps(f: Fixture, index: number, n: number): number[] {
  const v = f.channels[index]!.chaserConfig.stepValues;
  return Array.from({ length: n }, (_, i) => v[Math.min(i, v.length - 1)]!);
}

describe('round trip', () => {
  /** A rig of four RGB fixtures with a two-step red/blue chase. */
  function rig(): Fixture[] {
    const ch = (values: number[]) => ({ values });
    return [0, 1, 2, 3].map(i => fixture(i + 1, 0.2 + i * 0.2, 0.3 + (i % 2) * 0.2, [
      { type: 'RED', ...ch([255, 0]) },
      { type: 'GREEN', ...ch([0]) },
      { type: 'BLUE', ...ch([0, 255]) },
      'DIMMER',
    ]));
  }

  it('reproduces the channel values on the same fixtures', () => {
    const fixtures = rig();
    const rows = extractCategories(fixtures, []);
    const res = abstractLayer({ layer: 'steps', category: 'color', rows, fixtures });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const out = materializeLayer(layerPreset('L', res.content), fixtures, res.fixtureIds);
    const byId = new Map(fixtures.map(f => [f.id, f] as const));
    for (const row of out as PresetCategory[]) {
      for (const id of row.fixtureIds) {
        for (const snap of row.channels) {
          expect(snap.stepValues).toEqual(liveSteps(byId.get(id)!, snap.channelIndex, snap.stepValues.length));
        }
      }
    }
    expect(out.flatMap(r => r.fixtureIds)).toEqual([1, 2, 3, 4]);
    expect(res.suggestedName).toBe('Red/Blue');
  });

  it('reproduces motion and texture coordinates on the same fixtures and maps them onto a subset', () => {
    const fixtures = rig();
    const live = createEffect('color', 'motion', [1, 2, 3, 4], 'live');
    live.motion.items = [createMotionSegment('expand', { origin: { x: 0.5, y: 0.4 }, radius: 0.3 })];
    const tex = createEffect('color', 'texture', [1, 2, 3, 4], 'tex');
    tex.texture.items = [createTexture('noise', { anchor: 'space', area: { center: { x: 0.4, y: 0.4 }, size: { x: 0.2, y: 0.1 } } })];
    const rows = extractCategories(fixtures, [live, tex]);

    const m = abstractLayer({ layer: 'motion', category: 'color', rows, fixtures });
    const t = abstractLayer({ layer: 'texture', category: 'color', rows, fixtures });
    if (!m.ok || !t.ok) throw new Error('abstraction failed');

    const seg = materializeLayer(layerPreset('M', m.content), fixtures, [1, 2, 3, 4])[0]!.effect!.motion.items[0]!;
    expect(seg.origin.x).toBeCloseTo(0.5, 10);
    expect(seg.origin.y).toBeCloseTo(0.4, 10);
    expect(seg.radius).toBeCloseTo(0.3, 10);
    const area = materializeLayer(layerPreset('T', t.content), fixtures, [1, 2, 3, 4])[0]!.effect!.texture.items[0]!.area!;
    expect(area.center.x).toBeCloseTo(0.4, 10);
    expect(area.size.y).toBeCloseTo(0.1, 10);

    // Subset 1–2: box x 0.2–0.4, y 0.3–0.5 (scale 0.2, half the source's 0.6 → radius × 1/3).
    const sub = materializeLayer(layerPreset('M', m.content), fixtures, [1, 2])[0]!.effect!.motion.items[0]!;
    expect(sub.origin.x).toBeCloseTo(0.2 + 0.5 * 0.2, 10);
    expect(sub.origin.y).toBeCloseTo(0.4, 10);
    expect(sub.radius).toBeCloseTo(0.1, 10);
  });
});

// ── Several categories ───────────────────────────────────────────────────────

describe('multi-category layers', () => {
  it('abstracts every category of a kind into one content and materializes part by part', () => {
    // Fixtures 1–2 have color + dimmer, fixture 3 only a dimmer.
    const fixtures = [
      fixture(1, 0.1, 0.1, [{ type: 'RED', values: [255] }, { type: 'DIMMER', values: [200] }]),
      fixture(2, 0.5, 0.1, [{ type: 'RED', values: [255] }, { type: 'DIMMER', values: [200] }]),
      fixture(3, 0.9, 0.1, [{ type: 'DIMMER', values: [200] }]),
    ];
    const rows = extractCategories(fixtures, []);
    const res = abstractLayer({ layer: 'steps', rows, fixtures });
    expect(res.ok).toBe(true);
    if (!res.ok || res.content.layer !== 'steps') return;
    expect(res.content.parts.map(p => p.category)).toEqual(['color', 'dimmer']);
    expect(res.fixtureIds).toEqual([1, 2, 3]);
    expect(res.suggestedName).toBe('Red');

    const out = materializeLayer(layerPreset('S', res.content), fixtures, [1, 2, 3]);
    const color = out.filter(r => r.type === 'color');
    const dimmer = out.filter(r => r.type === 'dimmer');
    // Fixture 3 lacks color: it skips only the color part.
    expect(color.flatMap(r => r.fixtureIds)).toEqual([1, 2]);
    expect(dimmer.flatMap(r => r.fixtureIds)).toEqual([1, 2, 3]);
    expect(dimmer[0]!.channels.find(c => c.channelType === 'DIMMER')!.stepValues).toEqual([200]);
  });

  it('reports values-differ with the category', () => {
    const fixtures = [
      fixture(1, 0, 0, [{ type: 'RED', values: [255] }, { type: 'DIMMER', values: [10] }]),
      fixture(2, 1, 0, [{ type: 'RED', values: [255] }, { type: 'DIMMER', values: [90] }]),
    ];
    const res = abstractLayer({ layer: 'steps', rows: extractCategories(fixtures, []), fixtures });
    expect(res).toEqual({ ok: false, reason: 'values-differ', category: 'dimmer' });
  });

  it('gives each part its own effect id (motion on color and dimmer)', () => {
    const a = createEffect('color', 'motion', [], 'a');
    a.motion.items = [createMotionSegment('travel', { id: 's1' })];
    const b = createEffect('intensity', 'motion', [], 'b');
    b.motion.items = [createMotionSegment('expand', { id: 's2' })];
    const layer = layerPreset('MM', { layer: 'motion', parts: [{ category: 'color', effect: a }, { category: 'dimmer', effect: b }] });
    const fixtures = [fixture(1, 0, 0, ['RED', 'DIMMER']), fixture(2, 1, 0, ['DIMMER'])];
    const rows = materializeLayer(layer, fixtures, [1, 2]);
    expect(rows.map(r => [r.type, r.fixtureIds, r.effect!.id])).toEqual([
      ['color', [1], materializedEffectId('MM', 'motion', 'color', [1])],
      ['dimmer', [1, 2], materializedEffectId('MM', 'motion', 'intensity', [1, 2])],
    ]);
  });
});


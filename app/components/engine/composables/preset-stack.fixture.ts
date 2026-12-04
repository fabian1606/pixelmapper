/**
 * Builders shared by the preset-stack tests (plain objects shaped like the
 * engine's `Fixture` / `Preset` / `Effect`, no Vue reactivity), plus a fake
 * `materializeLayer` so the tests do not depend on `~/utils/layers/materialize`.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, ChannelType } from '~/utils/engine/types';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Effect, EffectLayer } from '~/utils/effects/types';
import type { LayerContent } from '~/utils/layers/types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';

/** One-step chaser at `value`. */
export function chaser(value: number): ChannelChaserConfig {
  const speed = { mode: 'beat' as const, timeMs: 1000, beatValue: 1, beatOffset: 0 };
  return { stepValues: [value], stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: { ...speed }, fadeDuration: { ...speed, beatValue: 0 } };
}

/** Fixture with DIMMER (index 0) and RED (index 1) channels at (x, 0). */
export function fixture(id: string, x = 0): Fixture {
  const ch = (type: ChannelType) => ({ type, defaultValue: 0, currentBaseValue: 0, chaserConfig: chaser(0) });
  return {
    id, name: id, channels: [ch('DIMMER'), ch('RED')],
    fixturePosition: { x, y: 0 }, positionZ: 0, rotation: 0, tiltX: 0, rollZ: 0, beams: [],
  } as unknown as Fixture;
}

/** Non-empty effect of `layer` on `category` (motion: one segment; texture: one texture item). */
export function effect(id: string, category: ChannelCategoryKey, layer: EffectLayer, fixtureIds: string[] = []): Effect {
  const e = createEffect(category, layer, fixtureIds, id);
  e.motion.items = [createMotionSegment('travel', { id: `${id}-seg` })];
  return e;
}

/** Channel row (color: RED at index 1; dimmer: DIMMER at index 0). */
export function channelRow(type: 'color' | 'dimmer', fixtureIds: string[], value: number): PresetCategory {
  const snap = type === 'color'
    ? { channelIndex: 1, channelType: 'RED' as const, stepValues: [value], chaserConfig: chaser(value) }
    : { channelIndex: 0, channelType: 'DIMMER' as const, stepValues: [value], chaserConfig: chaser(value) };
  return { type, label: type, fixtureIds, channels: [snap] };
}

/** Effect row of a preset (snapshot without targets). */
export function effectRow(e: Effect, fixtureIds: string[]): PresetCategory {
  return { type: e.category === 'intensity' ? 'dimmer' : 'color', label: 'fx', fixtureIds, channels: [], effect: { ...e, fixtureIds: [] } };
}

/** Ordinary preset. */
export function preset(id: string, categories: PresetCategory[], extra: Partial<Preset> = {}): Preset {
  return { id, name: id, createdAt: '', categories, ...extra };
}

/** Color values layer: RED = `red`. */
export function valuesLayer(id: string, red: number): Preset {
  const content: LayerContent = {
    layer: 'steps',
    parts: [{
      category: 'color',
      values: { steps: [{ RED: red }], chaser: { stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: chaser(0).stepDuration, fadeDuration: chaser(0).fadeDuration } },
    }],
  } as unknown as LayerContent;
  return { id, name: id, createdAt: '', categories: [], layer: 'steps', content };
}

/** Color motion / texture layer. */
export function effectLayer(id: string, layer: 'motion' | 'texture'): Preset {
  const content: LayerContent = { layer, parts: [{ category: 'color', effect: effect(`${id}-fx`, 'color', layer) }] };
  return { id, name: id, createdAt: '', categories: [], layer, content };
}

/**
 * Fake `materializeLayer` (contract of plan §10 "A"): values → one RED
 * channel row, motion / texture → one effect row; every row has `layer`.
 */
export function fakeMaterialize(layer: Preset, fixtures: readonly Fixture[], ids: readonly (string | number)[]): PresetCategory[] {
  const content = layer.content;
  if (!layer.layer || !content) return [];
  const known = new Set(fixtures.map(f => String(f.id)));
  const fixtureIds = ids.filter(id => known.has(String(id)));
  if (fixtureIds.length === 0) return [];
  if (content.layer === 'steps') {
    return content.parts.map((part) => {
      const red = (part.values.steps[0] as Record<string, number>).RED ?? 0;
      return { type: part.category, label: layer.name, fixtureIds, channels: [{ channelIndex: 1, channelType: 'RED', stepValues: [red], chaserConfig: chaser(red) }], layer: 'steps' as const };
    });
  }
  return content.parts.map(part => ({ type: part.category, label: layer.name, fixtureIds, channels: [], effect: { ...part.effect, id: `${layer.id}:fx`, fixtureIds: [] }, layer: content.layer }));
}

/** Fake `layerSlotsOf` (same rule as the contract: one slot per part). */
export function fakeLayerSlotsOf(p: Preset) {
  return p.layer && p.content ? p.content.parts.map(part => ({ layer: p.layer!, category: part.category })) : [];
}

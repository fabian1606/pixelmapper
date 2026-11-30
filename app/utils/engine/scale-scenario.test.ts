// @vitest-environment node
/**
 * The scale scenario generator: counts, universes, unique addresses, own
 * vs. shared chasers and determinism (packets cannot carry the large rigs
 * yet, so only the model is checked here).
 */
import { describe, expect, it } from 'vitest';
import {
  buildScaleFixtures,
  CHANNELS_PER_STRIP,
  MAX_SCALE_CHANNELS,
  PIXELS_PER_STRIP,
  SCALE_STEPS,
  UNIVERSE_SIZE,
  type ScaleVariant,
} from './scale-scenario';

/** Absolute 0-based DMX indices of every channel. */
const addresses = (n: number, v: ScaleVariant) => buildScaleFixtures({ channels: n, variant: v }).flatMap(f => f.channels.map(c => f.startAddress - 1 + c.addressOffset));

describe('scale scenario generator', () => {
  it.each([1, 509, 510, 511, 2000])('builds %i channels in whole-universe strips', (n) => {
    const fixtures = buildScaleFixtures({ channels: n, variant: 'own-static' });
    expect(fixtures).toHaveLength(Math.ceil(n / CHANNELS_PER_STRIP));
    expect(fixtures.reduce((s, f) => s + f.channels.length, 0)).toBe(n);
    for (const [u, f] of fixtures.entries()) {
      expect(f.startAddress).toBe(u * UNIVERSE_SIZE + 1);
      expect(f.beams.length).toBeLessThanOrEqual(PIXELS_PER_STRIP);
      // Every channel stays inside its universe and on an existing beam.
      const beams = new Set(f.beams.map(b => b.id));
      for (const c of f.channels) {
        expect(c.addressOffset).toBeLessThan(UNIVERSE_SIZE);
        expect(beams.has(c.beamId!)).toBe(true);
      }
    }
    const all = addresses(n, 'own-static');
    expect(new Set(all).size).toBe(n);
  });

  it('gives every channel its own static value (own-static)', () => {
    const fixtures = buildScaleFixtures({ channels: 2000, variant: 'own-static' });
    const configs = fixtures.flatMap(f => f.channels.map(c => c.chaserConfig));
    expect(new Set(configs).size).toBe(2000);
    expect(configs.every(c => c.stepsCount === 1 && !c.isPlaying)).toBe(true);
    // Values spread over (nearly) the whole byte range.
    expect(new Set(configs.map(c => c.stepValues[0])).size).toBeGreaterThan(250);
  });

  it('gives every channel its own playing steps (own-playing)', () => {
    const configs = buildScaleFixtures({ channels: 2000, variant: 'own-playing' }).flatMap(f => f.channels.map(c => c.chaserConfig));
    expect(configs.every(c => c.isPlaying && c.stepsCount === SCALE_STEPS && c.stepValues.length === SCALE_STEPS)).toBe(true);
    expect(new Set(configs.map(c => c.stepValues.join(','))).size).toBe(2000);
  });

  it('shares one chaser config across every channel (shared)', () => {
    const configs = buildScaleFixtures({ channels: 2000, variant: 'shared' }).flatMap(f => f.channels.map(c => c.chaserConfig));
    expect(new Set(configs).size).toBe(1);
    expect(configs[0]!.isPlaying).toBe(true);
  });

  it('is deterministic', () => {
    const values = (v: ScaleVariant) => JSON.stringify(buildScaleFixtures({ channels: 1500, variant: v }).map(f => [f.id, f.startAddress, f.fixturePosition, f.channels.map(c => [c.type, c.addressOffset, c.beamId, c.chaserConfig.stepValues])]));
    for (const v of ['own-static', 'own-playing', 'shared'] as const) expect(values(v)).toBe(values(v));
  });

  it('builds the full million-channel rig (shared configs)', () => {
    const fixtures = buildScaleFixtures({ channels: MAX_SCALE_CHANNELS, variant: 'shared' });
    expect(fixtures).toHaveLength(Math.ceil(MAX_SCALE_CHANNELS / CHANNELS_PER_STRIP));
    expect(fixtures.reduce((s, f) => s + f.channels.length, 0)).toBe(MAX_SCALE_CHANNELS);
    const last = fixtures[fixtures.length - 1]!;
    expect(last.startAddress - 1 + last.channels[last.channels.length - 1]!.addressOffset).toBe((fixtures.length - 1) * UNIVERSE_SIZE + (MAX_SCALE_CHANNELS - (fixtures.length - 1) * CHANNELS_PER_STRIP) - 1);
  });

  it('rejects channel counts out of range', () => {
    expect(() => buildScaleFixtures({ channels: 0, variant: 'shared' })).toThrow();
    expect(() => buildScaleFixtures({ channels: MAX_SCALE_CHANNELS + 1, variant: 'shared' })).toThrow();
  });
});

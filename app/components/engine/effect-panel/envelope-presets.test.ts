// @vitest-environment node
/**
 * Envelope presets and breakpoint geometry (effect panel, variant 2B).
 */
import { describe, expect, it } from 'vitest';
import {
  ENVELOPE_PRESETS,
  applyEnvelopePreset,
  breakpointsToEnvelope,
  envelopeToBreakpoints,
  matchEnvelopePreset,
  moveBreakpoint,
  scaleBreakpoints,
} from './envelope-presets';

describe('matchEnvelopePreset', () => {
  it('matches every preset by id', () => {
    for (const p of ENVELOPE_PRESETS) expect(matchEnvelopePreset(p.parts)).toBe(p.id);
  });

  it('matches scaled (unnormalized) parts and tolerates float noise', () => {
    expect(matchEnvelopePreset({ attack: 0.6, hold: 0.2, release: 0.6, gap: 0.6 })).toBe('soft-wave');
    expect(matchEnvelopePreset({ attack: 0.0501, hold: 0.1499, release: 0.3, gap: 0.5 })).toBe('chase');
  });

  it('returns null for custom shapes', () => {
    expect(matchEnvelopePreset({ attack: 0.22, hold: 0.14, release: 0.34, gap: 0.3 })).toBeNull();
  });
});

describe('applyEnvelopePreset', () => {
  it('sets the preset parts and keeps repeat', () => {
    expect(applyEnvelopePreset({ attack: 0.1, hold: 0.1, release: 0.1, gap: 0.7, repeat: 3 }, 'pulse'))
      .toEqual({ attack: 0.02, hold: 0.08, release: 0.1, gap: 0.8, repeat: 3 });
    expect(applyEnvelopePreset({ attack: 0, hold: 0, release: 0, gap: 1, repeat: 1 }, 'nope')).toBeNull();
  });
});

describe('breakpoints', () => {
  it('round-trips and normalizes to one pass', () => {
    const b = envelopeToBreakpoints({ attack: 0.6, hold: 0.2, release: 0.6, gap: 0.6 });
    expect(b[0]).toBeCloseTo(0.3);
    expect(b[1]).toBeCloseTo(0.4);
    expect(b[2]).toBeCloseTo(0.7);
    const env = breakpointsToEnvelope(b, 2);
    expect(env.attack + env.hold + env.release + env.gap).toBeCloseTo(1);
    expect(env.gap).toBeCloseTo(0.3);
    expect(env.repeat).toBe(2);
  });

  it('moveBreakpoint keeps order with min spacing; boundaries need no spacing', () => {
    const b: [number, number, number] = [0.2, 0.4, 0.7];
    expect(moveBreakpoint(b, 1, 0.9)[1]).toBeCloseTo(0.69);
    expect(moveBreakpoint(b, 1, 0)[1]).toBeCloseTo(0.21);
    expect(moveBreakpoint(b, 0, -1)[0]).toBe(0);
    expect(moveBreakpoint(b, 2, 2)[2]).toBe(1);
  });

  it('scaleBreakpoints compresses the active part so the gap grows', () => {
    const s = scaleBreakpoints([0.2, 0.4, 0.8], 0.5);
    expect(s).toEqual([0.1, 0.2, 0.4]);
    expect(breakpointsToEnvelope(s, 1).gap).toBeCloseTo(0.6);
  });
});

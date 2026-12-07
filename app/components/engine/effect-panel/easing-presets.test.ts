// @vitest-environment node
/**
 * Easing presets of the Motion tab (`easing-presets.ts`) and the envelope
 * presets added for Pulse.
 */
import { describe, expect, it } from 'vitest';
import { createMotionSegment } from '~/utils/effects/defaults';
import { applyEasingPreset, CUSTOM_EASING_ID, EASING_PRESETS, easingOptions, easingPresetId, editorPoints } from './easing-presets';
import { ENVELOPE_PRESETS, matchEnvelopePreset } from './envelope-presets';

describe('easing presets', () => {
  it('offer the enum easings and the curve presets in order', () => {
    expect(EASING_PRESETS.map(p => p.label)).toEqual(['Linear', 'Ease in', 'Ease out', 'Ease in-out', 'Hold', 'Ping-pong', 'Steps']);
  });

  it('enum presets keep using `easing` (no curve stored)', () => {
    expect(applyEasingPreset('ease-out')).toEqual({ easing: 'ease-out', curve: undefined });
    expect(easingPresetId(createMotionSegment('travel', { easing: 'ease-in' }))).toBe('ease-in');
  });

  it('curve presets store points and are recognized again', () => {
    const patch = applyEasingPreset('ping-pong')!;
    const seg = createMotionSegment('travel', patch);
    expect(seg.curve).toHaveLength(3);
    expect(easingPresetId(seg)).toBe('ping-pong');
    expect(easingPresetId(createMotionSegment('travel', applyEasingPreset('steps')!))).toBe('steps');
  });

  it('a drawn curve matching no preset is Custom (offered only while active)', () => {
    const seg = createMotionSegment('travel', { curve: [{ pos: 0, value: 0.2 }, { pos: 1, value: 0.7 }] });
    expect(easingPresetId(seg)).toBe(CUSTOM_EASING_ID);
    expect(easingOptions(CUSTOM_EASING_ID).at(-1)).toEqual({ value: CUSTOM_EASING_ID, label: 'Custom' });
    expect(easingOptions('linear').some(o => o.value === CUSTOM_EASING_ID)).toBe(false);
    expect(applyEasingPreset(CUSTOM_EASING_ID)).toBeNull();
  });

  it('the editor shows the enum easing as points', () => {
    expect(editorPoints(createMotionSegment('travel'))).toEqual([{ pos: 0, value: 0 }, { pos: 1, value: 1 }]);
    const ease = editorPoints(createMotionSegment('travel', { easing: 'ease-in' }));
    expect(ease).toHaveLength(5);
    expect(ease[2]!.value).toBeCloseTo(0.25);
  });
});

describe('pulse envelope presets', () => {
  it('Blink, Breathe and Flash exist and match uniquely', () => {
    for (const id of ['blink', 'breathe', 'flash']) {
      const preset = ENVELOPE_PRESETS.find(p => p.id === id)!;
      expect(matchEnvelopePreset(preset.parts)).toBe(id);
    }
    expect(new Set(ENVELOPE_PRESETS.map(p => p.id)).size).toBe(ENVELOPE_PRESETS.length);
  });

  it('a new pulse breathes', () => {
    expect(matchEnvelopePreset(createMotionSegment('pulse').envelope)).toBe('breathe');
  });
});

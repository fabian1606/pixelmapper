/**
 * StrengthCurveEditor: add via double-click, delete via Backspace,
 * pinned endpoints, drag preview/commit/cancel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import type { CurvePoint } from '~/utils/effects/types';
import StrengthCurveEditor from './StrengthCurveEditor.vue';

/** Curve box: 256 × 60 px at the origin; pos → x = 6 + pos * 244, value → y = 54 - value * 48. */
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, width: 256, height: 60, right: 256, bottom: 60, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
});
afterEach(() => vi.restoreAllMocks());

const cx = (pos: number) => 6 + pos * 244;
const cy = (value: number) => 54 - value * 48;

const THREE: CurvePoint[] = [{ pos: 0, value: 0.9 }, { pos: 0.4, value: 1 }, { pos: 1, value: 0.1 }];

describe('StrengthCurveEditor', () => {
  it('renders labels and an empty curve as two points', () => {
    const w = mount(StrengthCurveEditor, { props: { modelValue: [], startLabel: '6.1', lengthLabel: '3 bars', endLabel: '9.1' } });
    expect(w.findAll('[data-handle]').length).toBe(2);
    expect(w.find('[data-label="start"]').text()).toBe('6.1');
    expect(w.find('[data-label="length"]').text()).toBe('3 bars');
    expect(w.find('[data-label="end"]').text()).toBe('9.1');
  });

  it('double-click on empty area emits update with 3 points and selects the new one', async () => {
    const w = mount(StrengthCurveEditor, { props: { modelValue: [] } });
    await w.find('[data-testid="strength-svg"]').trigger('dblclick', { clientX: cx(0.5), clientY: cy(0.25) });
    const pts = w.emitted('update')![0]![0] as CurvePoint[];
    expect(pts.length).toBe(3);
    expect(pts[1]!.pos).toBeCloseTo(0.5);
    expect(pts[1]!.value).toBeCloseTo(0.25);
    await w.setProps({ modelValue: pts });
    expect(w.find('[data-handle="1"]').attributes('data-selected')).toBe('true');
  });

  it('Backspace deletes the selected inner point but never an endpoint', async () => {
    const outer = vi.fn();
    const w = mount({ components: { StrengthCurveEditor }, template: '<div @keydown="outer"><StrengthCurveEditor :model-value="pts" /></div>', setup: () => ({ outer, pts: THREE }) });
    const editor = w.findComponent(StrengthCurveEditor);
    const svg = w.find('[data-testid="strength-svg"]');
    // Endpoint selected: nothing deleted, still swallowed.
    await w.find('[data-handle="0"]').trigger('pointerdown', { button: 0, pointerId: 1 });
    await svg.trigger('pointerup', { pointerId: 1 });
    await svg.trigger('keydown', { key: 'Backspace' });
    expect(editor.emitted('update')).toBeUndefined();
    expect(outer).not.toHaveBeenCalled();
    // Inner point selected: deleted.
    await w.find('[data-handle="1"]').trigger('pointerdown', { button: 0, pointerId: 1 });
    await svg.trigger('pointerup', { pointerId: 1 });
    await svg.trigger('keydown', { key: 'Delete' });
    expect(editor.emitted('update')![0]![0]).toEqual([THREE[0], THREE[2]]);
    expect(editor.emitted('commit')).toBeUndefined();
    expect(outer).not.toHaveBeenCalled();
  });

  it('endpoints only move vertically; inner points cannot pass neighbours', async () => {
    const w = mount(StrengthCurveEditor, { props: { modelValue: THREE } });
    const svg = w.find('[data-testid="strength-svg"]');
    await w.find('[data-handle="2"]').trigger('pointerdown', { button: 0, pointerId: 1 });
    await svg.trigger('pointermove', { clientX: cx(0.5), clientY: cy(0.5), pointerId: 1 });
    let pts = w.emitted('preview')!.at(-1)![0] as CurvePoint[];
    expect(pts[2]).toEqual({ pos: 1, value: 0.5 });
    await svg.trigger('pointerup', { pointerId: 1 });
    expect(w.emitted('commit')!.length).toBe(1);
    await w.find('[data-handle="1"]').trigger('pointerdown', { button: 0, pointerId: 1 });
    await svg.trigger('pointermove', { clientX: cx(1), clientY: cy(1), pointerId: 1 });
    pts = w.emitted('preview')!.at(-1)![0] as CurvePoint[];
    expect(pts[1]!.pos).toBeCloseTo(0.99);
    expect(THREE[1]!.pos).toBe(0.4); // prop not mutated
  });

  it('Escape during a drag emits cancel without commit', async () => {
    const w = mount(StrengthCurveEditor, { props: { modelValue: THREE } });
    const svg = w.find('[data-testid="strength-svg"]');
    await w.find('[data-handle="1"]').trigger('pointerdown', { button: 0, pointerId: 1 });
    await svg.trigger('pointermove', { clientX: cx(0.6), clientY: cy(0.2), pointerId: 1 });
    await svg.trigger('keydown', { key: 'Escape' });
    await svg.trigger('pointerup', { pointerId: 1 });
    expect(w.emitted('cancel')!.length).toBe(1);
    expect(w.emitted('commit')).toBeUndefined();
  });
});

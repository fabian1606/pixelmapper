/**
 * EnvelopeEditor: preset selection, drag preview/commit/cancel, repeat,
 * and the "Custom" label for non-preset shapes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { Select } from '@/components/ui/select';
import type { Envelope } from '~/utils/effects/types';
import EnvelopeEditor from './EnvelopeEditor.vue';

/** Curve box: 256 × 84 px at the origin; pass positions map to x = 6 + p * 244. */
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, width: 256, height: 84, right: 256, bottom: 84, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
});
afterEach(() => vi.restoreAllMocks());

/** Client x of a pass position. */
const cx = (p: number) => 6 + p * 244;

const SOFT: Envelope = { attack: 0.3, hold: 0.1, release: 0.3, gap: 0.3, repeat: 2 };

/** Drags handle `key` to pass position `p` (no pointer up). */
async function dragTo(w: ReturnType<typeof mount>, key: string, p: number) {
  await w.find(`[data-handle="${key}"]`).trigger('pointerdown', { button: 0, pointerId: 1 });
  await w.find('[data-testid="envelope-svg"]').trigger('pointermove', { clientX: cx(p), pointerId: 1 });
}

describe('EnvelopeEditor', () => {
  it('shows the matched preset label and part labels', () => {
    const w = mount(EnvelopeEditor, { props: { modelValue: SOFT } });
    expect(w.find('[data-testid="envelope-preset"]').text()).toContain('Soft Wave');
    expect(w.find('[data-label="Attack"]').text()).toContain('30%');
    expect(w.find('[data-label="Gap"]').text()).toContain('30%');
  });

  it('preset selection emits update with the preset parts and keeps repeat', async () => {
    const w = mount(EnvelopeEditor, { props: { modelValue: SOFT } });
    w.findComponent(Select).vm.$emit('update:modelValue', 'chase');
    expect(w.emitted('update')!.at(-1)![0]).toEqual({ attack: 0.05, hold: 0.15, release: 0.3, gap: 0.5, repeat: 2 });
  });

  it('drag previews, commits once, and the label becomes "Custom"', async () => {
    const w = mount(EnvelopeEditor, { props: { modelValue: SOFT } });
    await dragTo(w, 'attack', 0.2);
    const preview = w.emitted('preview')!.at(-1)![0] as Envelope;
    expect(preview.attack).toBeCloseTo(0.2);
    expect(preview.hold).toBeCloseTo(0.2);
    expect(w.find('[data-testid="envelope-preset"]').text()).toContain('Custom');
    await w.find('[data-testid="envelope-svg"]').trigger('pointerup', { pointerId: 1 });
    const committed = w.emitted('commit')![0]![0] as Envelope;
    expect(w.emitted('commit')!.length).toBe(1);
    expect(committed.repeat).toBe(2);
    expect(SOFT.attack).toBe(0.3); // prop not mutated
    await w.setProps({ modelValue: committed });
    expect(w.find('[data-testid="envelope-preset"]').text()).toContain('Custom');
  });

  it('gap-end drag scales the active part so the gap grows', async () => {
    const w = mount(EnvelopeEditor, { props: { modelValue: SOFT } });
    await dragTo(w, 'gap', 0.5);
    const preview = w.emitted('preview')!.at(-1)![0] as Envelope;
    expect(preview.attack).toBeCloseTo(0.15);
    expect(preview.gap).toBeCloseTo(0.65);
  });

  it('Escape during a drag emits cancel and no commit', async () => {
    const w = mount(EnvelopeEditor, { props: { modelValue: SOFT } });
    await dragTo(w, 'hold', 0.6);
    await w.find('[data-testid="envelope-svg"]').trigger('keydown', { key: 'Escape' });
    expect(w.emitted('cancel')!.length).toBe(1);
    await w.find('[data-testid="envelope-svg"]').trigger('pointerup', { pointerId: 1 });
    expect(w.emitted('commit')).toBeUndefined();
    expect(w.find('[data-testid="envelope-preset"]').text()).toContain('Soft Wave');
  });

  it('repeat input emits update with an integer ≥ 1', async () => {
    const w = mount(EnvelopeEditor, { props: { modelValue: SOFT } });
    const input = w.find('[data-testid="envelope-repeat"]');
    await input.setValue('4');
    expect(w.emitted('update')!.at(-1)![0]).toEqual({ ...SOFT, repeat: 4 });
    await input.setValue('0');
    expect(w.emitted('update')!.length).toBe(1);
  });

  it('Backspace does not propagate out of the editor', async () => {
    const outer = vi.fn();
    const w = mount({ components: { EnvelopeEditor }, template: '<div @keydown="outer"><EnvelopeEditor :model-value="env" /></div>', setup: () => ({ outer, env: SOFT }) });
    await w.find('[data-testid="envelope-svg"]').trigger('keydown', { key: 'Backspace' });
    expect(outer).not.toHaveBeenCalled();
  });
});

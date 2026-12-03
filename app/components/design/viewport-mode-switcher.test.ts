/**
 * The Raw/2D/3D switcher is a floating overlay for the properties panel's
 * outside-click handler: switching the view must not close the panel, so
 * the effect editor (panel + timeline) keeps working in every view
 * (effect-editor plan §4.3; regression found in the integrated QA).
 */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { isInFloatingOverlay } from '~/utils/floating-overlay';
import ViewportModeSwitcher from './ViewportModeSwitcher.vue';

describe('ViewportModeSwitcher', () => {
  it('counts as a floating overlay, so a view switch keeps the properties panel open', () => {
    const wrapper = mount(ViewportModeSwitcher, { props: { modelValue: '2d' }, attachTo: document.body });
    const buttons = wrapper.findAll('button');
    expect(buttons.length).toBe(3);
    for (const b of buttons) expect(isInFloatingOverlay(b.element)).toBe(true);
    wrapper.unmount();
  });
});

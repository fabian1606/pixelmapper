/**
 * `Presets | Layers` switch: emits the side, shows the dot on `Layers` only
 * while a layer is active and the Presets side is shown.
 */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import PanelSideSwitch from './PanelSideSwitch.vue';

/** Mounts the switch with the given state. */
function mountSwitch(modelValue: 'presets' | 'layers', layersActive: boolean) {
  return mount(PanelSideSwitch, { props: { modelValue, count: 3, layersActive } });
}

describe('PanelSideSwitch', () => {
  it('emits the clicked side and shows the count', async () => {
    const w = mountSwitch('presets', false);
    expect(w.text()).toContain('3');
    await w.find('[data-side="layers"]').trigger('click');
    expect(w.emitted('update:modelValue')?.[0]).toEqual(['layers']);
  });

  it('shows the dot only on the Presets side while layers are active', () => {
    expect(mountSwitch('presets', true).find('[data-testid="layers-dot"]').exists()).toBe(true);
    expect(mountSwitch('layers', true).find('[data-testid="layers-dot"]').exists()).toBe(false);
    expect(mountSwitch('presets', false).find('[data-testid="layers-dot"]').exists()).toBe(false);
  });
});

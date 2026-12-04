/**
 * The shown panel side is remembered for the session, also after the panel
 * that first asked for it unmounted (its watcher used to stop with it).
 */
import { describe, expect, it } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { usePanelSide } from './use-panel-side';

describe('usePanelSide', () => {
  it('keeps writing the side to sessionStorage after the first panel unmounted', async () => {
    const Panel = defineComponent({ setup() { usePanelSide(); return () => h('div'); } });
    mount(Panel).unmount();
    const side = usePanelSide();
    side.value = 'layers';
    await nextTick();
    expect(sessionStorage.getItem('pm.presetsPanel.side')).toBe('layers');
    side.value = 'presets';
    await nextTick();
    expect(sessionStorage.getItem('pm.presetsPanel.side')).toBe('presets');
  });
});

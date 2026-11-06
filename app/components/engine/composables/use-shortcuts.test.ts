/**
 * `useShortcuts` gate: a disabled shortcut leaves the key untouched (no
 * `preventDefault`, a later shortcut on the same key still fires); enabled
 * and ungated shortcuts behave as before.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { useShortcuts, type ShortcutDef } from './use-shortcuts';

/** Mounts a component that installs `defs`. */
function install(defs: ShortcutDef[]) {
  const Host = defineComponent({
    setup() {
      useShortcuts(defs);
      return () => h('div');
    },
  });
  return mount(Host, { attachTo: document.body });
}

/** Dispatches a cancelable keydown on the window; returns the event. */
function press(key: string): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  window.dispatchEvent(e);
  return e;
}

describe('useShortcuts enabled gate', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('passes the key through untouched while disabled', () => {
    const handler = vi.fn();
    let on = false;
    const wrapper = install([{ keys: [{ key: '1' }], enabled: () => on, handler }]);
    expect(press('1').defaultPrevented).toBe(false);
    expect(handler).not.toHaveBeenCalled();
    on = true;
    expect(press('1').defaultPrevented).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('lets a later shortcut on the same key fire while the first is disabled', () => {
    const first = vi.fn();
    const second = vi.fn();
    const wrapper = install([
      { keys: [{ key: '2' }], enabled: () => false, handler: first },
      { keys: [{ key: '2' }], handler: second },
    ]);
    press('2');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});

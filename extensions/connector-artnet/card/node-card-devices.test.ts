/**
 * RDM devices in the Art-Net card's port blocks (WP13; logic of plan M6.1):
 * each port lists its own devices, the header line counts them and flags
 * conflicts, "Set up devices…" (Place: blink → click → Next; Patch: Fix
 * overlaps), the TodNak hint, the list hidden while RDM is off on the port,
 * Identify (flashlight) switched off when the card closes, Rediscover of
 * one port, and a row click opening the device dialog.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defineComponent, h as render, nextTick, type PropType } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { listFixtures, type FixtureId } from '@pixelmapper/extension-api';
import { installSharedGlobals } from '~/utils/extensions/shared-globals';
import { bumpModelTick } from '~/utils/extensions/model-tick';
import { RDM_PID } from '../bridge/rdm-constants';
import { makeTodNak } from '../bridge/testing/fixtures';
import { createHarness, stubEngineGlobals, type Harness } from '../devices/testing/harness.test-support';
import NodeCard from './NodeCard.vue';

const A = '7FF0:00000001';
const B = '7FF0:00000002';
const C = '7FF0:00000003';

let h: Harness;

beforeAll(stubEngineGlobals);
afterEach(async () => {
  document.body.innerHTML = '';
  await h.dispose();
});

/**
 * Host views without WebGL (jsdom): the canvas renders one button per
 * fixture that picks it when pickable; the grid lists its universes.
 */
const SceneCanvasStub = defineComponent({
  props: {
    highlight: { type: Array as PropType<FixtureId[]>, default: () => [] },
    pickable: { type: Function as PropType<(id: FixtureId) => boolean>, default: undefined },
    marks: { type: Function as PropType<(id: FixtureId) => string | null>, default: undefined },
  },
  emits: ['pick'],
  setup(props, { emit }) {
    return () => render('div', listFixtures().map(f => render('button', {
      'data-map-fixture': f.id,
      'data-highlight': props.highlight.includes(f.id) ? '' : undefined,
      'data-mark': props.marks?.(f.id) ?? undefined,
      'onClick': () => { if (props.pickable?.(f.id)) emit('pick', f.id); },
    }, f.name)));
  },
});
const AddressGridStub = defineComponent({
  props: { universes: { type: Array as PropType<number[]>, default: () => [] } },
  setup: props => () => render('div', { 'data-grid-stub': props.universes.join(',') }),
});

/** Mounts the card of the harness node. */
function mountCard() {
  return mount(NodeCard, { props: { connector: h.connector, runtime: h.runtime }, attachTo: document.body });
}

/** Lets the bridge and the model tick settle. */
async function refresh() {
  await h.settle();
  bumpModelTick();
  await nextTick();
}

/** Block of the port at BindIndex `bind`. */
const port = (w: VueWrapper, bind: number) => w.find(`[data-port="${bind}.0"]`);
/** Opens the block of port `bind`. */
async function openPort(w: VueWrapper, bind: number) {
  await w.find(`[data-section="port:${bind}.0"] > div > [data-section-toggle]`).trigger('click');
  await refresh();
}
/** Clicks a button and lets everything settle. */
async function click(el: { trigger: (e: string) => Promise<void> }) {
  await el.trigger('click');
  await refresh();
}

describe('NodeCard devices', () => {
  it('lists the devices per port without adding them', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 1 }, 'Left');
      t.add(B, 2, { dmxStartAddress: 7, currentPersonality: 3 });
      t.add(C, 2, { dmxStartAddress: 20 });
    });
    const w = mountCard();
    await refresh();
    expect(port(w, 1).find('[data-port-count]').text()).toBe('1 device');
    expect(port(w, 2).find('[data-port-count]').text()).toBe('2 devices');

    await openPort(w, 1);
    const list = port(w, 1).find('[data-port-devices]');
    expect(list.text()).toContain('U1.1');
    expect(list.text()).toContain('Left · XBAR500 LED Tube');
    expect(list.findAll('[data-device]')).toHaveLength(1);
    expect(list.find('[data-device-state]').text()).toBe('new');
    // Devices come into the project only through Set up devices….
    expect(w.find('[data-add-all]').exists()).toBe(false);
    expect(list.find('[data-add]').exists()).toBe(false);
    expect(w.find('[data-setup-devices]').exists()).toBe(true);
    w.unmount();
  });

  it('places the blinking device with a click, moves on with Next and fixes overlaps in Patch', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 1 });
      t.add(B, 1, { dmxStartAddress: 5 }); // overlaps A
    });
    installSharedGlobals({ hostViews: { sceneCanvas: SceneCanvasStub, addressGrid: AddressGridStub } });
    const w = mountCard();
    await refresh();
    expect(port(w, 1).find('[data-port-problems]').text()).toBe('2 conflicts');
    await click(w.find('[data-setup-devices]'));
    await refresh();
    const $ = (selector: string) => document.body.querySelector(selector) as HTMLElement | null;
    expect($('[data-setup-dialog]')).not.toBeNull();

    // First the confirmation: two devices without a fixture; nothing exists yet.
    expect($('[data-placeholder-confirm]')!.textContent).toContain('XBAR500 LED Tube');
    expect(listFixtures()).toHaveLength(0);
    $('[data-placeholder-add]')!.click();
    await refresh();
    expect($('[data-placeholder-confirm]')).toBeNull();
    // Two placeholders were created; A blinks first.
    const ids = listFixtures().map(f => f.id);
    expect(ids).toHaveLength(2);
    expect(h.tubes.devices.get(A)!.identify).toBe(true);
    expect($('[data-place-next]')!.textContent).toContain('Skip');

    // Click → placed immediately, A keeps blinking with its fixture until Next.
    $(`[data-map-fixture="${ids[1]}"]`)!.click();
    await refresh();
    expect(h.runtime.fixturesOfUid(A).map(f => f.fixtureId)).toEqual([ids[1]]);
    expect($(`[data-map-fixture="${ids[1]}"]`)!.hasAttribute('data-highlight')).toBe(true); // drawn selected
    expect(h.tubes.devices.get(A)!.identify).toBe(true);
    expect($('[data-setup-hint]')!.textContent).toContain('blink together');
    $('[data-place-next]')!.click();
    await refresh();
    expect(h.tubes.devices.get(A)!.identify).toBe(false);
    expect(h.tubes.devices.get(B)!.identify).toBe(true);
    // B blinks: both are candidates; the one with A on it is marked taken.
    expect($(`[data-map-fixture="${ids[0]}"]`)!.getAttribute('data-mark')).toBe('available');
    expect($(`[data-map-fixture="${ids[1]}"]`)!.getAttribute('data-mark')).toBe('taken');
    $(`[data-map-fixture="${ids[0]}"]`)!.click();
    await refresh();
    expect($('[data-place-progress]')!.textContent).toBe('2 of 2 placed'); // all placed: the footer offers Patch
    $('[data-place-to-patch]')!.click();
    await refresh();

    // Patch: the app's grid shows the universe of the placed devices; the overlap shows; Fix overlaps moves only B (left of A on the canvas: B keeps 5, A moves).
    expect($('[data-grid-stub]')!.getAttribute('data-grid-stub')).toBe('1');
    expect($('[data-patch-overlaps]')!.textContent).toBe('2 fixtures overlap');
    $('[data-fix-overlaps]')!.click();
    await refresh();
    await refresh();
    expect($('[data-patch-overlaps]')).toBeNull();
    expect([h.tubes.devices.get(B)!.info.dmxStartAddress, h.tubes.devices.get(A)!.info.dmxStartAddress]).toEqual([5, 17]);

    // Closing keeps everything and switches Identify off.
    $('[data-setup-dialog] [data-close]')!.click();
    await refresh();
    expect($('[data-setup-dialog]')).toBeNull();
    expect(h.runtime.linkedFixtures()).toHaveLength(2);
    expect(h.tubes.devices.get(B)!.identify).toBe(false);
    w.unmount();
  });

  it('explains empty ports and ports without RDM', async () => {
    h = await createHarness(t => t.add(A, 1));
    const w = mountCard();
    await refresh();
    await openPort(w, 2);
    expect(port(w, 2).find('[data-no-devices]').text()).toBe('No RDM devices found on this port. Connected fixtures without RDM still receive DMX.');
    h.backend.emit({ type: 'tod', ...makeTodNak(h.tubes.node.nodeId, 2) });
    await refresh();
    expect(port(w, 2).find('[data-no-rdm]').text()).toBe('RDM is not available on this port (off, input, or RDM disabled).');
    expect(port(w, 2).find('[data-no-devices]').exists()).toBe(false);
    w.unmount();
  });

  it('hides the device list while RDM is off on the port', async () => {
    h = await createHarness(t => t.add(A, 1));
    const w = mountCard();
    await refresh();
    await openPort(w, 1);
    expect(port(w, 1).find('[data-port-devices]').exists()).toBe(true);
    const node = h.tubes.node;
    h.backend.emit({ type: 'node', node: { ...node, ports: node.ports.map(p => (p.port.bind === 1 ? { ...p, output: { ...p.output, rdm: false } } : p)) } });
    await refresh();
    expect(port(w, 1).find('[data-port-devices]').exists()).toBe(false);
    expect(port(w, 1).find('[data-port-count]').exists()).toBe(false);
    w.unmount();
  });

  it('identifies with the flashlight, switches it off when the card closes, and rediscovers one port', async () => {
    h = await createHarness(t => t.add(A, 1));
    const w = mountCard();
    await refresh();
    await openPort(w, 1);
    const identify = port(w, 1).find('[data-device] [data-identify-button]');
    expect(identify.attributes('title')).toBe('Identify');
    await click(identify);
    expect(h.tubes.devices.get(A)!.identify).toBe(true);
    expect(port(w, 1).find('[data-device] [data-identify-button]').attributes('aria-pressed')).toBe('true');
    expect(document.body.querySelector('[data-device-dialog]')).toBeNull(); // the button does not open the dialog

    await click(port(w, 1).find('[data-rediscover]'));
    expect(h.backend.requests.filter(r => r.type === 'todControl').map(r => r.args)).toEqual([
      { nodeId: h.tubes.node.nodeId, port: { bind: 1, index: 0 }, action: 'flush' },
    ]);
    w.unmount();
    await h.settle();
    expect(h.tubes.devices.get(A)!.identify).toBe(false);
    expect(h.tubes.sets.filter(s => s.pid === RDM_PID.IDENTIFY_DEVICE).map(s => s.value)).toEqual([true, false]);
  });

  it('opens the device dialog from a row', async () => {
    h = await createHarness(t => t.add(A, 1, { dmxStartAddress: 1 }, 'Left'));
    const w = mountCard();
    await refresh();
    await openPort(w, 1);
    await click(port(w, 1).find('[data-device]'));
    await flushPromises();
    const dialog = document.body.querySelector('[data-device-dialog]');
    expect(dialog?.hasAttribute('data-overlay-root')).toBe(true);
    expect(dialog?.textContent).toContain('Left');
    w.unmount();
  });
});

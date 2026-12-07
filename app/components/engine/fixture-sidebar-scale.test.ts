/**
 * Scale check of the fixture sidebar's scene tree: mounts the sidebar with
 * 2,000 root fixtures and with one expanded group of 20,000 children and
 * checks that only a viewport-sized window of rows is mounted. Logs the
 * mount times (compare with `PM_SIDEBAR_BENCH=1 bunx vitest run <file>`).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { resetRegistry } from '~/utils/extensions/registry';

// ── Environment stubs ───────────────────────────
beforeAll(() => {
  // EffectEngine spawns a worker in the browser; not needed here.
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  vi.stubGlobal('useRoute', () => ({ params: { id: 'p1' }, path: '/project/p1' }));
  vi.stubGlobal('useSupabaseClient', () => ({}));
  vi.stubGlobal('useSupabaseUser', () => ({ value: null }));
});

beforeEach(() => {
  setActivePinia(createPinia());
  resetRegistry();
});

const NuxtLink = defineComponent({ props: ['to'], setup: (_, { slots }) => () => h('a', slots.default?.()) });
/** The tree is measured on its own: the selection inspector and presets tab are stubbed. */
const global = { stubs: { NuxtLink, ClientOnly: true, SelectionInfoSection: true, PresetsSidebar: true } };

/** `count` cheap fixtures named `Par <i>`. */
function makeFixtures(count: number, prefix: string): Fixture[] {
  const out: Fixture[] = [];
  for (let i = 0; i < count; i++) {
    const f = new Fixture(`${prefix}${i}`);
    f.name = `Par ${i}`;
    out.push(f);
  }
  return out;
}

/** Mounts the sidebar on `nodes` and returns the wrapper plus the mount time in ms. */
async function mountSidebar(nodes: SceneNode[], fixtures: Fixture[]) {
  const { SidebarProvider } = await import('@/components/ui/sidebar');
  const FixtureSidebar = (await import('./FixtureSidebar.vue')).default;
  const t0 = performance.now();
  const w = mount(() => h(SidebarProvider, () => h(FixtureSidebar, {
    nodes, selectedIds: new Set<string | number>(), fixtures,
  })), { global, attachTo: document.body });
  await flushPromises();
  const ms = performance.now() - t0;
  return { w, ms };
}

describe('fixture sidebar scale', () => {
  it('2,000 root fixtures mount only a window of rows', async () => {
    const fixtures = makeFixtures(2000, 'r');
    const { w, ms } = await mountSidebar(fixtures, fixtures);
    const rows = w.findAll('[data-scene-node-id]').length;
    console.info(`[sidebar-scale] 2000 root fixtures: ${rows} rows mounted in ${ms.toFixed(0)} ms`);
    expect(rows).toBeLessThan(200);
    w.unmount();
  }, 120_000);

  it('a group with 20,000 expanded children mounts only a window of rows', async () => {
    const fixtures = makeFixtures(20_000, 'c');
    const group = new FixtureGroup('g', 'Big');
    for (const f of fixtures) group.addChild(f);
    group.expanded = true;
    const { w, ms } = await mountSidebar([group], fixtures);
    const rows = w.findAll('[data-scene-node-id]').length;
    console.info(`[sidebar-scale] group with 20000 children: ${rows} rows mounted in ${ms.toFixed(0)} ms`);
    expect(rows).toBeLessThan(200);
    w.unmount();
  }, 300_000);
});

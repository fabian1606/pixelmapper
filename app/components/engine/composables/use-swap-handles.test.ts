/**
 * Swap handles report exactly the fixtures each step moved (`onLayoutChange`),
 * so the editor syncs them as a move instead of a full sync over every
 * fixture per pointer move (seconds per drag at 1M channels).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';

vi.setConfig({ testTimeout: 30_000 });

/** Stubbed engine worker (the store creates its engine host on first use). */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  postMessage() {}
  terminate() {}
}

beforeEach(() => {
  vi.stubGlobal('Worker', FakeWorker);
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const W = 1000;
const H = 1000;

/** Mouse event at viewport (x, y). */
function mouse(x: number, y: number): MouseEvent {
  return { button: 0, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, clientX: x, clientY: y } as MouseEvent;
}

describe('useSwapHandles onLayoutChange hints', () => {
  it('names the grabbed fixture, the partner moving in / going home, and both at the end', async () => {
    const { Fixture } = await import('~/utils/engine/core/fixture');
    const { useSwapHandles } = await import('./use-swap-handles');
    const fixtures: Fixture[] = [0, 1, 2, 3].map((i) => {
      const f = Fixture.createRGBFixture(`f${i}`);
      f.fixturePosition = { x: 0.1 + i * 0.2, y: 0.5 };
      return f;
    });
    const [a, b, c, d] = fixtures as [Fixture, Fixture, Fixture, Fixture];
    const layout = vi.fn<(moved: Fixture[]) => void>();
    const swaps = vi.fn();
    const swap = useSwapHandles({
      getFixtures: () => fixtures,
      selectedIds: ref(new Set<string | number>(['f0', 'f1', 'f2'])),
      worldWidth: W,
      worldHeight: H,
      worldToViewport: (x, y) => ({ x, y }),
      viewportToWorld: (x, y) => ({ x, y }),
      getScale: () => 1,
      isAvailable: () => true,
      onLayoutChange: layout,
      onSwap: swaps,
    });
    const handles = swap.handles.value;
    expect(handles.map(h => h.id)).toEqual(['f0', 'f1', 'f2']);
    const rect = { left: 0, top: 0 } as DOMRect;
    const ha = handles[0]!;
    const hb = handles[1]!;
    const hc = handles[2]!;
    const dPos = { ...d.fixturePosition };

    expect(swap.onMouseDown(mouse(ha.x, ha.y), rect)).toBe(true);
    // Small move: only the grabbed fixture moves.
    swap.onMouseMove(mouse(ha.x + 5, ha.y), rect);
    expect(layout.mock.calls.at(-1)![0]).toEqual([a]);
    // Over b: b moves into a's place.
    swap.onMouseMove(mouse(hb.x, hb.y), rect);
    expect(layout.mock.calls.at(-1)![0]).toEqual([a, b]);
    // Over c: b goes home, c moves in.
    swap.onMouseMove(mouse(hc.x, hc.y), rect);
    expect(layout.mock.calls.at(-1)![0]).toEqual([a, b, c]);
    // Release: both go home (the commit itself is `onSwap`).
    expect(swap.onMouseUp()).toBe(true);
    expect(layout.mock.calls.at(-1)![0]).toEqual([a, c]);
    expect(swaps).toHaveBeenCalledTimes(1);
    // A fixture outside the drag was never written.
    expect(d.fixturePosition).toEqual(dPos);
    for (const call of layout.mock.calls) expect(call[0]).not.toContain(d);
  });
});

// @vitest-environment node
import { it } from 'vitest';
import { buildScaleProject } from '~/utils/engine/scale-project';
import { EngineSync } from '~/stores/engine-sync/engine-sync';

it('sync bench', () => {
  for (const shape of ['strips', 'pixels'] as const) {
    const fixtures = buildScaleProject(shape, 1_000_000);
    const bases = { RED: 0, GREEN: 0, BLUE: 0, DIMMER: 0 };
    const sync = new EngineSync({ fixtures: () => fixtures, cycleEffects: () => [], gradientEffects: () => [], globalBases: () => bases });
    let t = performance.now(); sync.syncAll(); sync.takePackets();
    const first = performance.now() - t;
    const sh = sync.shadow;
    const time = (n: string, fn: () => void) => { const t0 = performance.now(); fn(); return `${n} ${(performance.now() - t0).toFixed(1)}`; };
    const out: string[] = [];
    for (let k = 0; k < 3; k++) {
      out.push(time('get', () => { for (const f of fixtures) sh.get(f); }));
      out.push(time('layout', () => { for (const f of fixtures) sh.diffLayout(f, () => {}); }));
      out.push(time('chasers', () => { for (const f of fixtures) sh.diffChasers(f, bases); }));
      out.push(time('shares', () => { for (const f of fixtures) sh.sharesSlot(f); }));
      out.push(time('ALL', () => { sync.hint(); sync.syncAll(); }));
    }
    console.log(shape, 'first', first.toFixed(0), out.join(' | '));
  }
}, 600000);

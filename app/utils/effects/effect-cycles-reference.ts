/**
 * Test reference of the former host-side effect cycles: wrote the common
 * restart length of each effect into the chasers of its channels
 * (`ChannelChaserConfig.cycle`, plan §2.3). The app no longer does this —
 * the effects packet (0x17 v8) carries one cycle pair per effect and the
 * engine derives every member's cycle (rs-engine `chaser_cycles.rs`). Tests
 * build "old pipeline" packets with it to prove the engine's output is
 * bit-identical (`engine-sync-equivalence.test.ts`,
 * `effect-chaser-cycles.test.ts`).
 *
 * The representative steps chaser of an effect is the chaser of its first
 * category channel, the same one `buildEffectsBin` uses for the motion and
 * texture cycles; a channel whose own steps are longer keeps them whole.
 */
import { CHANNEL_CATEGORIES } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { chaserSection, cycleFor, effectSections, speedUnit } from './timing';
import type { LayerSection } from './timing';
import type { Effect } from './types';

/** Channel types of a category (empty for unknown categories). */
function categoryTypes(category: Effect['category']): ReadonlySet<string> {
  return new Set<string>(CHANNEL_CATEGORIES.find(c => c.id === category)?.types ?? []);
}

/**
 * Updates `cycle` on every chaser; chasers outside every effect lose it.
 * Returns true when any value changed (the channels packet must be rebuilt).
 *
 * With one effect per layer a fixture can sit in a motion effect and in a
 * texture effect at once: its chasers restart with the longest of all of
 * them — every motion/texture layer of every effect the fixture is in plus
 * the effect's representative steps (the same sections `buildEffectsBin`
 * sends per effect) — and a channel whose own steps are longer keeps them.
 *
 * `fixtures` may be a subset of the rig (in flat order) as long as it holds
 * every fixture of every effect: then only its chasers are updated (the
 * engine store passes the effect members plus the edited fixtures).
 * `changedFixtures` collects the fixtures whose chasers changed.
 */
export function applyEffectCyclesReference(effects: readonly Effect[], fixtures: readonly Fixture[], changedFixtures?: Set<Fixture>): boolean {
  const byId = new Map(fixtures.map(f => [f.id, f] as const));
  /** Sections of every effect each chaser belongs to. */
  const sections = new Map<ChannelChaserConfig, LayerSection[]>();

  for (const effect of effects) {
    const types = categoryTypes(effect.category);
    const chasers: ChannelChaserConfig[] = [];
    for (const id of effect.fixtureIds) {
      const f = byId.get(id);
      if (!f) continue;
      for (const ch of f.channels) if (types.has(ch.type)) chasers.push(ch.chaserConfig);
    }
    const own = effectSections(effect, chasers[0] ?? null);
    for (const chaser of chasers) {
      const list = sections.get(chaser);
      if (list) list.push(...own);
      else sections.set(chaser, [...own]);
    }
  }

  const next = new Map<ChannelChaserConfig, number>();
  for (const [chaser, list] of sections) {
    const unit = speedUnit(chaser.stepDuration);
    const own = chaserSection(chaser);
    const ownLength = own && own.unit === unit ? own.length : 0;
    next.set(chaser, Math.max(cycleFor(list, unit), ownLength));
  }

  let changed = false;
  for (const f of fixtures) {
    for (const ch of f.channels) {
      const cfg = ch.chaserConfig;
      const cycle = next.get(cfg);
      if (cycle === undefined || cycle === 0) {
        // Outside every effect (or nothing to align): no common cycle.
        if (cfg.cycle !== undefined) {
          delete cfg.cycle;
          changed = true;
          changedFixtures?.add(f);
        }
      }
      else if (cfg.cycle !== cycle) {
        cfg.cycle = cycle;
        changed = true;
        changedFixtures?.add(f);
      }
    }
  }
  return changed;
}

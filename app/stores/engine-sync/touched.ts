/**
 * Sync hints of history commands: a command that knows which fixtures it
 * changes declares `touchedFixtures(): Fixture[] | null`, so the engine
 * store compares only those after it ran (instead of every fixture).
 * Fixture list changes (added / removed / reordered fixtures) need not be
 * declared: every sync compares the fixture list.
 */
import type { Fixture } from '~/utils/engine/core/fixture';

/** The fixtures `command` declares as changed; null = unknown (compare all). */
export function touchedFixturesOf(command: object): readonly Fixture[] | null {
  const fn = (command as { touchedFixtures?: () => readonly Fixture[] | null }).touchedFixtures;
  return typeof fn === 'function' ? fn.call(command) : null;
}

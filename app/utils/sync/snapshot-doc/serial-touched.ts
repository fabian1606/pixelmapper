import type { Fixture } from '~/utils/engine/core/fixture';
import { touchedFixturesOf } from '~/stores/engine-sync/touched';

/**
 * Fixtures whose *serialization* a history command may have changed.
 *
 * Commands declare `touchedFixtures()` for the engine sync: the fixtures
 * whose engine fields (placement, patch, channels) changed; tree-only
 * commands declare `[]`. Every field a declared fixture has is re-serialized,
 * and tree changes (add / delete / reorder / group / link) are seen by the
 * capture's tree walk, so the declaration is complete for persistence too —
 * except for `RenameNode`, which changes a fixture's `name` (not an engine
 * field) and declares `[]`. Renamed fixtures are added here, also inside
 * composites. Unknown commands (no declaration) return null = every fixture.
 */

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Duck type of the commands this module looks into (private fields read on purpose). */
interface Inspectable {
  commandType?: string;
  /** `RenameNodeCommand.node`. */
  node?: unknown;
  /** `CompositeCommand.children`. */
  children?: unknown[];
  /** Built command of a lazily built composite child. */
  built?: unknown;
}

/** True for a fixture (a scene node with channels). */
function isFixture(node: unknown): node is Fixture {
  return !!node && typeof node === 'object' && Array.isArray((node as { channels?: unknown }).channels) && !Array.isArray((node as { children?: unknown }).children);
}

/** Collects renamed fixtures of `command` (recursing into composites). */
function collectRenamed(command: unknown, out: Fixture[], depth = 0): void {
  if (!command || typeof command !== 'object' || depth > 32) return;
  const c = command as Inspectable;
  if (c.commandType === 'RenameNode' && isFixture(c.node)) out.push(c.node);
  if (Array.isArray(c.children)) for (const child of c.children) collectRenamed(child, out, depth + 1);
  if (c.built) collectRenamed(c.built, out, depth + 1);
}

// ── API ──────────────────────────────────────────────────────────────────────

/** Fixtures whose serialization `command` may have changed; null = unknown (all). */
export function serialTouchedFixtures(command: object): readonly Fixture[] | null {
  const touched = touchedFixturesOf(command);
  if (!touched) return null;
  const renamed: Fixture[] = [];
  collectRenamed(command, renamed);
  return renamed.length > 0 ? [...touched, ...renamed] : touched;
}

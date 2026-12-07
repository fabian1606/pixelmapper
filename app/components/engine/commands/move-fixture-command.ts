import type { Command } from '../composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import { type SerializableCommand, registerCommand } from './serializable-command';
import { createIdLookup } from '~/utils/engine/id-index';

export interface FixturePositionSnapshot {
  id: string | number;
  x: number;
  y: number;
  /** Height above the floor, normalized like x/y. Omitted by 2D-only callers. */
  z?: number;
}

/**
 * Reversible move command. Stores world-space normalized positions 
 * (0-1) before and after a drag operation.
 *
 * To add new undoable actions in the future, create a new file in
 * `/commands/` and implement the `Command` interface.
 */
export class MoveFixtureCommand implements SerializableCommand {
  readonly commandType = 'MoveFixture';
  readonly description: string;

  constructor(
    private readonly fixtures: Fixture[],
    private readonly before: FixturePositionSnapshot[],
    private readonly after: FixturePositionSnapshot[],
  ) {
    const count = before.length;
    this.description = count === 1
    //@ts-ignore
      ? `Move Fixture ${before[0].id}`
      : `Move ${count} Fixtures`;
  }

  execute() {
    this.applySnapshots(this.after);
  }

  undo() {
    this.applySnapshots(this.before);
  }

  toPayload() {
    return { before: this.before, after: this.after };
  }

  /** Fixtures moved by the last execute / undo. */
  private moved: Fixture[] = [];

  /** Fixtures this command changes (engine store: sync only these; see `touchedFixturesOf`). */
  touchedFixtures(): Fixture[] {
    return this.moved;
  }

  private applySnapshots(snapshots: FixturePositionSnapshot[]) {
    // One id index per apply (was a fixture scan per snapshot).
    const byId = createIdLookup(this.fixtures, snapshots.length);
    this.moved = [];
    for (const snap of snapshots) {
      const f = byId(snap.id);
      if (f) {
        this.moved.push(f);
        f.fixturePosition.x = snap.x;
        f.fixturePosition.y = snap.y;
        if (snap.z !== undefined) f.positionZ = snap.z;
      }
    }
  }
}

registerCommand('MoveFixture', (payload, ctx) => {
  const afterIds = new Set(payload.after.map((s: FixturePositionSnapshot) => s.id));
  const fixtures = ctx.flatFixtures.filter(f => afterIds.has(f.id));
  return new MoveFixtureCommand(fixtures, payload.before, payload.after);
});

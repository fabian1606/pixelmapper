import type { Command } from '../composables/use-history';
import type { Fixture } from '../../../utils/engine/core/fixture';
import { type SerializableCommand, registerCommand } from './serializable-command';
import { createIdLookup } from '~/utils/engine/id-index';

export interface FixtureRotationSnapshot {
    id: string | number;
    rotation: number;
    /** Pitch/roll in degrees (3D viewport). Omitted by 2D-only callers. */
    tiltX?: number;
    rollZ?: number;
    /** Normalized position. Set only when the fixture orbits a rotated group's center. */
    x?: number;
    y?: number;
    /** Normalized height. Set only when a group member orbits in a side face (view faces). */
    z?: number;
}

export class RotateFixtureCommand implements SerializableCommand {
    readonly commandType = 'RotateFixture';
    public description = 'Rotate Fixture(s)';

    constructor(
        private allFixtures: Fixture[],
        private stateBefore: FixtureRotationSnapshot[],
        private stateAfter: FixtureRotationSnapshot[]
    ) { }

    execute() {
        this.applyState(this.stateAfter);
    }

    undo() {
        this.applyState(this.stateBefore);
    }

    toPayload() {
        return { before: this.stateBefore, after: this.stateAfter };
    }

    /** Fixtures changed by the last execute / undo. */
    private rotated: Fixture[] = [];

    /** Fixtures this command changes (engine store: sync only these; see `touchedFixturesOf`). */
    touchedFixtures(): Fixture[] {
        return this.rotated;
    }

    private applyState(state: FixtureRotationSnapshot[]) {
        // One id index per apply (was a fixture scan per snapshot).
        const byId = createIdLookup(this.allFixtures, state.length);
        this.rotated = [];
        for (const snapshot of state) {
            const fixture = byId(snapshot.id);
            if (fixture) {
                this.rotated.push(fixture);
                fixture.rotation = snapshot.rotation;
                if (snapshot.tiltX !== undefined) fixture.tiltX = snapshot.tiltX;
                if (snapshot.rollZ !== undefined) fixture.rollZ = snapshot.rollZ;
                if (snapshot.x !== undefined) fixture.fixturePosition.x = snapshot.x;
                if (snapshot.y !== undefined) fixture.fixturePosition.y = snapshot.y;
                if (snapshot.z !== undefined) fixture.positionZ = snapshot.z;
            }
        }
    }
}

registerCommand('RotateFixture', (payload, ctx) => {
    const afterIds = new Set(payload.after.map((s: FixtureRotationSnapshot) => s.id));
    const fixtures = ctx.flatFixtures.filter(f => afterIds.has(f.id));
    return new RotateFixtureCommand(fixtures, payload.before, payload.after);
});

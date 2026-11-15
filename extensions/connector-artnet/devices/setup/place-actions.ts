/**
 * Context-menu actions of the Place tab ("Set up devices"), each ONE undo
 * step run as this extension (nothing is written to the device):
 *
 * - **Unlink** — the fixture loses its device; the device goes back to the
 *   queue, the fixture stays where it is.
 * - **Add as new fixture** — a new fixture for the device even when
 *   fixtures of its model exist: built from the device's definition, at its
 *   address and mode (the device wins, like placing), named "<model> <n>",
 *   linked right away (a previous fixture of the device loses its link).
 *   At the given canvas position, else below the scene. Two undo steps
 *   (add + link, then position): `move` resolves its fixture when it is
 *   created, so it cannot share the batch with the fixture's creation.
 */
import { getFixture } from '@pixelmapper/extension-api';
import type { Command, FixtureId, Vec2 } from '@pixelmapper/extension-api';
import type { RdmUid } from '../../bridge/protocol-model';
import type { DeviceRuntime } from '../device-runtime';
import { matchDevice } from '../add-devices';
import { absoluteAddress } from '../link';
import { canvasFootprints, highestIndex, linkCommand, modelName } from './place';
import { rowPositions } from './row-layout';

/** Removes the device link of `fixtureId` (one undo step). Throws a user-facing Error. */
export function unlinkFixture(runtime: DeviceRuntime, fixtureId: FixtureId): void {
  const view = getFixture(fixtureId);
  if (!view) throw new Error('The fixture is gone');
  if (!runtime.linkedFixtures().some(f => f.fixtureId === fixtureId)) return;
  runtime.api.run(runtime.api.commands.batch([linkCommand(runtime, fixtureId, null)], `Unlink ${view.name}`));
}

/**
 * Adds a new fixture for the device `uid` and links it — at `position`
 * (normalized) or below the scene. Returns the new fixture's id. Throws a
 * user-facing Error when the device cannot become a fixture.
 */
export async function addDeviceAsNew(runtime: DeviceRuntime, uid: RdmUid, position: Vec2 | null = null): Promise<FixtureId> {
  const prepared = await matchDevice(runtime, uid);
  if (typeof prepared === 'string') throw new Error(prepared);
  const base = modelName(prepared);
  const before = canvasFootprints();
  const { commands } = runtime.api;
  const add = await commands.addFixtures([{
    definition: prepared.match.key,
    modeIndex: prepared.match.modeIndex,
    startAddress: absoluteAddress(prepared.universe, Math.max(1, prepared.description.deviceInfo.dmxStartAddress)),
    name: `${base} ${highestIndex(base) + 1}`,
  }]);
  const id = add.fixtureIds[0]!;
  const steps: Command[] = [add];
  // One fixture per device: the device's previous fixtures lose the link.
  for (const f of runtime.linkedFixtures()) if (f.link.uid === uid) steps.push(linkCommand(runtime, f.fixtureId, null));
  steps.push(linkCommand(runtime, id, prepared.device));
  runtime.api.run(commands.batch(steps, `Add ${base} as new fixture`));

  // At the clicked spot, else below the scene (spaced by the new fixture's real size).
  const size = { ...(getFixture(id)?.size ?? { x: 0.05, y: 0.05 }) };
  const target = position ?? rowPositions(before, [size])[0]!;
  runtime.api.run(commands.move({ moves: [{ fixtureId: id, position: target }] }));
  return id;
}

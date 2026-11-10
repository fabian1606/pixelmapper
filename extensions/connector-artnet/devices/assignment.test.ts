/**
 * Assign Devices (dialog logic) against the fake bridge: assigning a device
 * to an existing fixture (fixture wins: address written to the device),
 * reassigning (the previous partner loses its link), a new fixture at the
 * next free address when the device's is taken, Unlink, the model/universe
 * rule, and the draft (one click assigns and moves on; only the selected
 * device blinks).
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { effectScope, nextTick } from 'vue';
import { getFixture, listFixtures, type FixtureId } from '@pixelmapper/extension-api';
import { useHistory } from '~/components/engine/composables/use-history';
import { bumpModelTick } from '~/utils/extensions/model-tick';
import { addDevices } from './add-devices';
import { applyAssignment, assignFixtures, isAssignable, newFixtureAddress, writeAssignments, type AssignChange } from './assignment';
import { readLink } from './link';
import { useAssignDraft } from './use-assign-draft';
import { createHarness, stubEngineGlobals, type Harness } from './testing/harness.test-support';

const A = '7FF0:00000001';
const B = '7FF0:00000002';
const PORT_1 = { bind: 1, index: 0 };

let h: Harness;
const history = useHistory();

beforeAll(stubEngineGlobals);
afterEach(async () => h.dispose());

/** Adds a plain XBAR fixture (no link) as the user would. */
async function addFixture(name: string, startAddress: number): Promise<FixtureId> {
  const add = await h.runtime.api.commands.addFixtures([{ definition: h.xbarKey, startAddress, name }]);
  h.runAsUser(add);
  await h.settle();
  bumpModelTick();
  return add.fixtureIds[0]!;
}

/** UID linked to a fixture, or null. */
const linkOf = (id: FixtureId) => readLink(getFixture(id)?.extensionData as never)?.uid ?? null;

/** Saves `changes` and writes the devices, like the card does after Save. */
async function save(changes: AssignChange[]) {
  const outcomes = await applyAssignment(h.runtime, changes);
  const written = await writeAssignments(h.runtime, changes, outcomes);
  await h.settle();
  return { outcomes, written };
}

describe('applyAssignment / writeAssignments', () => {
  it('assigns a device to an existing fixture; the fixture wins', async () => {
    h = await createHarness(t => t.add(A, 1, { dmxStartAddress: 1 }));
    const fixture = await addFixture('Tube 2', 25);
    const { outcomes, written } = await save([{ uid: A, target: { kind: 'fixture', fixtureId: fixture } }]);
    expect(outcomes).toEqual([{ uid: A, fixtureId: fixture }]);
    expect(written.every(w => !w.error)).toBe(true);
    expect(linkOf(fixture)).toBe(A);
    expect(getFixture(fixture)!.localAddress).toBe(25);
    expect(h.tubes.devices.get(A)!.info.dmxStartAddress).toBe(25);
    expect(history.lastDescription.value).toBe('Assign device');
    history.undo();
    expect(linkOf(fixture)).toBeNull();
  });

  it('reassigns: the previous device of the fixture loses its link', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 1 });
      t.add(B, 1, { dmxStartAddress: 100 });
    });
    await addDevices(h.runtime, [A]);
    const fixture = h.runtime.fixturesOfUid(A)[0]!.fixtureId;
    await save([{ uid: B, target: { kind: 'fixture', fixtureId: fixture } }, { uid: A, target: { kind: 'none' } }]);
    expect(linkOf(fixture)).toBe(B);
    expect(h.runtime.fixturesOfUid(A)).toHaveLength(0);
    expect(h.tubes.devices.get(B)!.info.dmxStartAddress).toBe(1);
    expect(history.lastDescription.value).toBe('Assign 2 devices');
  });

  it('adds a new fixture at the next free address when the device’s is taken', async () => {
    h = await createHarness(t => t.add(A, 1, { dmxStartAddress: 1 }));
    await addFixture('Taken', 1);
    const device = h.runtime.store.get(A)!;
    const address = newFixtureAddress(h.runtime, device, 1);
    expect(address).toBe(13); // 12 ch at 1 are taken
    const { outcomes } = await save([{ uid: A, target: { kind: 'new', localAddress: address! } }]);
    const added = getFixture(outcomes[0]!.fixtureId!)!;
    expect([added.localAddress, linkOf(added.id)]).toEqual([13, A]);
    expect(h.tubes.devices.get(A)!.info.dmxStartAddress).toBe(13);
    expect(listFixtures()).toHaveLength(2);
  });

  it('unlinks: the fixture stays, without link', async () => {
    h = await createHarness(t => t.add(A, 1));
    await addDevices(h.runtime, [A]);
    const fixture = h.runtime.fixturesOfUid(A)[0]!.fixtureId;
    await save([{ uid: A, target: { kind: 'none' } }]);
    expect(getFixture(fixture)).toBeDefined();
    expect(linkOf(fixture)).toBeNull();
  });
});

describe('isAssignable', () => {
  it('needs the port universe and the device model’s definition', async () => {
    h = await createHarness(t => t.add(A, 1));
    await addFixture('U1', 1);
    await addFixture('U2', 513);
    const [u1, u2] = assignFixtures();
    expect(isAssignable(u1!, 1, h.xbarKey)).toBe(true);
    expect(isAssignable(u2!, 1, h.xbarKey)).toBe(false);
    expect(isAssignable(u1!, 1, 'custom/other')).toBe(false);
    expect(isAssignable(u1!, 1, null)).toBe(false);
  });
});

describe('useAssignDraft', () => {
  it('assigns with one click, moves on, and blinks only the selected device', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 1 });
      t.add(B, 1, { dmxStartAddress: 1 });
    });
    const f1 = await addFixture('Tube 1', 1);
    const scope = effectScope();
    const draft = scope.run(() => useAssignDraft(h.runtime, h.tubes.node.nodeId, PORT_1))!;
    await h.settle();
    await nextTick();
    expect(draft.selected.value).toBe(A);
    expect(h.tubes.devices.get(A)!.identify).toBe(true);

    draft.assign(f1);
    expect(draft.targetOf(A)).toEqual({ kind: 'fixture', fixtureId: f1 });
    expect(draft.selected.value).toBe(B);
    await h.settle();
    expect([h.tubes.devices.get(A)!.identify, h.tubes.devices.get(B)!.identify]).toEqual([false, true]);

    // Taking the fixture for B frees A again.
    draft.assign(f1);
    expect(draft.targetOf(A)).toEqual({ kind: 'none' });
    expect(draft.changes.value.map(c => c.uid)).toEqual([B]);

    scope.stop();
    await h.settle();
    expect(h.tubes.devices.get(B)!.identify).toBe(false);
  });
});

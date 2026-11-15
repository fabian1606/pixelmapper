/**
 * "Set up devices" against the fake bridge (`architecture/rdm-device-setup.md`):
 * the device list across ports, placeholders, Place (the device wins, one
 * undo step, nothing written to the device), Fix overlaps around fixtures
 * without RDM and mode per model.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getFixture, listFixtures, type FixtureId } from '@pixelmapper/extension-api';
import { useHistory } from '~/components/engine/composables/use-history';
import { matchDevice, type Prepared } from '../add-devices';
import { autoAddress } from '../addressing';
import { readLink } from '../link';
import { createHarness, stubEngineGlobals, type Harness } from '../testing/harness.test-support';
import { RDM_PID } from '../../bridge/rdm-constants';
import { createPlaceholders, placeDevice, planPlaceholders } from './place';
import { addDeviceAsNew, unlinkFixture } from './place-actions';
import { modelGroups, setModelMode } from './patch';
import { setupDeviceList } from './setup-devices';

const A = '7FF0:00000001';
const B = '7FF0:00000002';
const C = '7FF0:00000003';

let h: Harness;
const history = useHistory();

beforeAll(stubEngineGlobals);
afterEach(async () => h.dispose());

/** Matches devices like the Place session does on open. */
async function prepare(uids: string[]): Promise<Prepared[]> {
  const results = await Promise.all(uids.map(uid => matchDevice(h.runtime, uid)));
  return results.filter((r): r is Prepared => typeof r !== 'string');
}

/** Creates the placeholders for `uids` and returns their ids in creation order. */
async function placeholders(uids: string[]): Promise<FixtureId[]> {
  const plan = planPlaceholders(await prepare(uids), new Set(uids));
  if (plan) await createPlaceholders(h.runtime, plan);
  return listFixtures().map(f => f.id);
}

/** UID linked to a fixture, else null. */
const linkOf = (id: FixtureId) => readLink(getFixture(id)?.extensionData as never)?.uid ?? null;

describe('Device list', () => {
  it('lists answering devices of all ports and keeps silent ones apart', async () => {
    h = await createHarness((t) => {
      t.add(A, 1);
      t.add(C, 2);
      t.add(B, 1).failWith = 'timeout';
    });
    const list = setupDeviceList(h.runtime.store);
    expect(list.ready.map(d => d.uid)).toEqual([A, C]);
    expect(list.silent.map(d => d.uid)).toEqual([B]);
  });
});

describe('Placeholders', () => {
  it('creates one unlinked fixture per device without a candidate, named "<model> n", in a row', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 1 });
      t.add(B, 1, { dmxStartAddress: 13, currentPersonality: 2 });
      t.add(C, 2, { dmxStartAddress: 1 });
    });
    const ids = await placeholders([A, B, C]);
    const views = ids.map((id) => {
      const v = getFixture(id)!;
      return { name: v.name, universe: v.universe, localAddress: v.localAddress, position: { x: v.position.x, y: v.position.y } };
    });
    expect(views.map(v => v.name)).toEqual(['XBAR500 LED Tube 1', 'XBAR500 LED Tube 2', 'XBAR500 LED Tube 3']);
    expect(views.map(v => [v.universe, v.localAddress])).toEqual([[1, 1], [1, 13], [2, 1]]);
    expect(ids.map(linkOf)).toEqual([null, null, null]);
    // One row: same height, left to right.
    expect(new Set(views.map(v => v.position.y)).size).toBe(1);
    expect(views[0]!.position.x).toBeLessThan(views[1]!.position.x);
    expect(views[1]!.position.x).toBeLessThan(views[2]!.position.x);

    // Every device has a candidate now: nothing more is created.
    expect(planPlaceholders(await prepare([A, B, C]), new Set([A, B, C]))).toBeNull();
  });

  it('counts existing fixtures of the model as candidates', async () => {
    h = await createHarness((t) => {
      t.add(A, 1);
      t.add(B, 1, { dmxStartAddress: 50 });
    });
    const add = await h.runtime.api.commands.addFixtures([{ definition: h.xbarKey, startAddress: 200, name: 'Bar 1' }]);
    h.runAsUser(add);
    const plan = planPlaceholders(await prepare([A, B]), new Set([A, B]))!;
    // Planned only: nothing exists until confirmed.
    expect(plan.byModel).toEqual([{ name: 'XBAR500 LED Tube', count: 1 }]);
    expect(listFixtures().map(f => f.name)).toEqual(['Bar 1']);
    expect(await createPlaceholders(h.runtime, plan)).toBe(1);
    expect(listFixtures().map(f => f.name)).toEqual(['Bar 1', 'XBAR500 LED Tube 1']);
  });
});

describe('Place', () => {
  it('links the device and moves the fixture to its address and mode — one undo step, nothing sent', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 40, currentPersonality: 2 });
    });
    const add = await h.runtime.api.commands.addFixtures([{ definition: h.xbarKey, startAddress: 513, name: 'Bar 1' }]);
    h.runAsUser(add);
    const id = add.fixtureIds[0]!;
    const sets = h.tubes.sets.length;

    await placeDevice(h.runtime, A, id);
    await h.settle();
    const v = getFixture(id)!;
    expect([v.name, v.universe, v.localAddress, v.source?.modeIndex, linkOf(id)]).toEqual(['Bar 1', 1, 40, 1, A]);
    expect(history.lastDescription.value).toBe('Place Bar 1');
    expect(h.tubes.sets.slice(sets).filter(s => s.pid !== RDM_PID.IDENTIFY_DEVICE)).toEqual([]);

    history.undo();
    await h.settle();
    expect([getFixture(id)!.universe, getFixture(id)!.localAddress, linkOf(id)]).toEqual([2, 1, null]);
  });

  it('moves the link when another device is placed on the fixture', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 1 });
      t.add(B, 1, { dmxStartAddress: 13 });
    });
    const [p1, p2] = await placeholders([A, B]);
    await placeDevice(h.runtime, A, p1!);
    await placeDevice(h.runtime, B, p1!); // wrong click → B is the one on p1
    expect([linkOf(p1!), linkOf(p2!)]).toEqual([B, null]);
    expect(getFixture(p1!)!.localAddress).toBe(13);
    await placeDevice(h.runtime, A, p2!);
    await placeDevice(h.runtime, A, p1!); // A again on p1: B and A's old fixture lose their links
    expect([linkOf(p1!), linkOf(p2!)]).toEqual([A, null]);
  });
});

describe('Context actions', () => {
  it('unlinks a fixture (the fixture stays) and adds a device as a new fixture despite existing ones', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 7, currentPersonality: 2 });
    });
    const [p1] = await placeholders([A]);
    await placeDevice(h.runtime, A, p1!);

    unlinkFixture(h.runtime, p1!);
    expect([linkOf(p1!), listFixtures().length]).toEqual([null, 1]);
    expect(history.lastDescription.value).toBe('Unlink XBAR500 LED Tube 1');

    // A fixture of the model exists, but the device gets a new one — at the given spot, linked, one step.
    const id = await addDeviceAsNew(h.runtime, A, { x: 0.3, y: 0.4 });
    const v = getFixture(id)!;
    expect([v.name, v.localAddress, v.source?.modeIndex, linkOf(id), v.position.x, v.position.y]).toEqual(['XBAR500 LED Tube 2', 7, 1, A, 0.3, 0.4]);
    history.undo(); // the position step; the add + link step remains
    expect(history.lastDescription.value).toBe('Add XBAR500 LED Tube as new fixture');
    history.redo();
    // Again: the device moves to the newest fixture, the previous one loses it.
    const id2 = await addDeviceAsNew(h.runtime, A);
    expect([linkOf(id), linkOf(id2)]).toEqual([null, A]);
  });
});

describe('Patch', () => {
  it('fix-overlaps keeps valid addresses and moves only overlapping devices around fixtures without RDM', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 1 });
      t.add(B, 1, { dmxStartAddress: 7 }); // overlaps A (1–12)
      t.add(C, 1, { dmxStartAddress: 100 });
    });
    const [pa, pb, pc] = await placeholders([A, B, C]);
    for (const [uid, id] of [[A, pa], [B, pb], [C, pc]] as const) await placeDevice(h.runtime, uid, id!);
    // A fixture without RDM at 13–24: an obstacle that never moves.
    const add = await h.runtime.api.commands.addFixtures([{ definition: h.xbarKey, startAddress: 13, name: 'No RDM' }]);
    h.runAsUser(add);
    await h.settle();

    const outcomes = await autoAddress(h.runtime, null, 'fix-overlaps');
    expect(outcomes.every(o => !o.error)).toBe(true);
    expect([pa, pb, pc].map(id => getFixture(id!)!.localAddress)).toEqual([1, 25, 100]);
    expect(h.tubes.devices.get(B)!.info.dmxStartAddress).toBe(25);
    expect(getFixture(add.fixtureIds[0]!)!.localAddress).toBe(13);
  });

  it('sets one mode for every fixture of a model and writes the personality to the devices', async () => {
    h = await createHarness((t) => {
      t.add(A, 1, { dmxStartAddress: 1 });
      t.add(B, 1, { dmxStartAddress: 13, currentPersonality: 3 });
    });
    const [pa, pb] = await placeholders([A, B]);
    await placeDevice(h.runtime, A, pa!);
    await placeDevice(h.runtime, B, pb!);
    const [group] = modelGroups(h.runtime);
    expect([group!.fixtureIds.length, group!.modeIndex]).toEqual([2, null]); // modes differ: "Mixed"

    const errors = await setModelMode(h.runtime, group!, 1); // RGB (3 ch) = personality 2
    expect(errors.size).toBe(0);
    expect([pa, pb].map(id => getFixture(id!)!.source?.modeIndex)).toEqual([1, 1]);
    expect([A, B].map(uid => h.tubes.devices.get(uid)!.info.currentPersonality)).toEqual([2, 2]);
    expect(modelGroups(h.runtime)[0]!.modeIndex).toBe(1);
  });
});

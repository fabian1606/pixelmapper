/**
 * Place step of "Set up devices": which fixture on the canvas each RDM
 * device is. The device blinks, the user clicks its fixture.
 *
 * - **The device wins.** Placing only links: the fixture takes the device's
 *   current address (in the universe of the device's port) and the mode of
 *   its personality. Nothing is written to the device here — addresses and
 *   modes are the Patch step's job. So any fixture of the device's model is
 *   a candidate, whatever universe it is in.
 * - **One fixture per device.** A fixture that had another device loses it
 *   (that device goes back to the queue); the device's old fixture loses
 *   its link.
 * - Every placement is ONE undo step, run as this extension (the patch sync
 *   does not echo it to the device).
 *
 * `planPlaceholders` / `createPlaceholders`: the fixtures the user clicks
 * when the project has none for some devices yet — one per device without
 * a candidate, named "<model> <n>", in a row below the existing fixtures.
 * Created only after the user confirmed (the Place tab asks).
 */
import { getFixture, listFixtures } from '@pixelmapper/extension-api';
import type { Command, FixtureDefinitionKey, FixtureId, Json } from '@pixelmapper/extension-api';
import type { RdmUid } from '../../bridge/protocol-model';
import type { DeviceEntry } from '../device-store';
import type { DeviceRuntime } from '../device-runtime';
import type { Prepared } from '../add-devices';
import { absoluteAddress, LINK_KEY, linkJson, readLink } from '../link';
import { portUniverse } from '../node-ports';
import { rowPositions, type Footprint2D } from './row-layout';

// ── Candidates ─────────────────────────────────

/** The fixture fields this module reads. */
export interface PlaceFixture {
  id: FixtureId;
  definitionKey: FixtureDefinitionKey | null;
  /** UID of the device linked to it (`linked` state), else null. */
  linkedUid: RdmUid | null;
}

/** A fixture can be the device: it was built from the definition of the device's model. */
export function isCandidate(fixture: Pick<PlaceFixture, 'definitionKey'>, deviceKey: FixtureDefinitionKey | null | undefined): boolean {
  return !!deviceKey && fixture.definitionKey === deviceKey;
}

/** Every fixture of the project with its definition and linked device. */
export function placeFixtures(): PlaceFixture[] {
  return listFixtures().map((s) => {
    const link = readLink(s.extensionData as Record<string, Record<string, Json>> | undefined);
    const view = getFixture(s.id);
    return { id: s.id, definitionKey: view?.source?.key ?? null, linkedUid: link?.state === 'linked' ? link.uid : null };
  });
}

/** The fixture placed for `uid` (a `linked` link), else null. */
export function placedFixtureOf(fixtures: readonly PlaceFixture[], uid: RdmUid): FixtureId | null {
  return fixtures.find(f => f.linkedUid === uid)?.id ?? null;
}

// ── Place ──────────────────────────────────────

/** Link command of `fixtureId` → device, or removing a link (`device` null). */
export function linkCommand(runtime: DeviceRuntime, fixtureId: FixtureId, device: DeviceEntry | null): Command {
  const value = device
    ? linkJson({ uid: device.uid, nodeId: device.nodeId, port: device.port, portAddress: device.portAddress, state: 'linked' })
    : undefined;
  return runtime.api.commands.setExtensionData({ owner: 'fixture', ownerId: fixtureId, key: LINK_KEY, value });
}

/**
 * Places the device `uid` on `fixtureId`: links them and moves the fixture
 * to the device's address and mode — one undo step. Throws a user-facing
 * Error when the device or fixture is gone or the device cannot be read.
 */
export async function placeDevice(runtime: DeviceRuntime, uid: RdmUid, fixtureId: FixtureId): Promise<void> {
  const device = runtime.store.get(uid);
  if (!device?.present) throw new Error('The device is offline');
  const info = device.info;
  if (!info) throw new Error('The device has not answered yet');
  const universe = portUniverse(device.nodeId, device.port);
  if (universe === null) throw new Error('The node port has no universe');
  const view = getFixture(fixtureId);
  if (!view) throw new Error('The fixture is gone');

  const { commands } = runtime.api;
  const steps: Command[] = [];
  // Old links: of the device's other fixtures and of the fixture's other device.
  for (const f of runtime.linkedFixtures()) {
    if (f.fixtureId !== fixtureId && f.link.uid === uid) steps.push(linkCommand(runtime, f.fixtureId, null));
  }
  steps.push(linkCommand(runtime, fixtureId, device));

  // The device wins: the fixture follows its personality and address.
  if (view.source) {
    const maps = await runtime.loadPersonalityMaps(view.source.key, device);
    const modeIndex = maps?.modeByPersonality[info.currentPersonality];
    if (modeIndex !== undefined && modeIndex !== view.source.modeIndex) steps.push(await commands.setFixtureMode({ fixtureId, modeIndex }));
  }
  if (info.dmxStartAddress >= 1 && info.dmxStartAddress <= 512) {
    const startAddress = absoluteAddress(universe, info.dmxStartAddress);
    if (startAddress !== view.startAddress) steps.push(commands.setStartAddress({ fixtureId, startAddress }));
  }
  runtime.api.run(commands.batch(steps, `Place ${view.name}`));
}

// ── Placeholders ───────────────────────────────

/** Name base of a device's placeholders: its model, else the definition name. */
export function modelName(p: Prepared): string {
  return p.description.deviceModelDescription?.trim() || p.match.name;
}

/** Highest `n` of fixtures named "<base> <n>" (0 when none). */
export function highestIndex(base: string): number {
  const pattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (\\d+)$`);
  let max = 0;
  for (const f of listFixtures()) {
    const m = pattern.exec(f.name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/** Footprint of the existing fixtures on the canvas (for the row below them). */
export function canvasFootprints(): Footprint2D[] {
  return listFixtures().flatMap((s) => {
    const v = getFixture(s.id);
    return v ? [{ position: { ...v.position }, size: { ...v.size } }] : [];
  });
}

/** Placeholders to create, waiting for the user's confirmation. */
export interface PlaceholderPlan {
  /** The devices that get a placeholder (one each). */
  devices: Prepared[];
  /** Count per model name, for the confirmation ("XBAR500 LED Tube × 12"). */
  byModel: { name: string; count: number }[];
}

/**
 * Plans placeholder fixtures for the devices in `prepared` that have no
 * candidate yet: per definition, as many as devices exceed the free
 * candidates (fixtures of that definition without a present device).
 * Null when nothing is missing. Creates nothing (see `createPlaceholders`).
 */
export function planPlaceholders(prepared: readonly Prepared[], present: ReadonlySet<RdmUid>): PlaceholderPlan | null {
  const fixtures = placeFixtures();
  const placed = new Set(fixtures.flatMap(f => (f.linkedUid ? [f.linkedUid] : [])));
  const byKey = new Map<FixtureDefinitionKey, Prepared[]>();
  for (const p of prepared) {
    if (placed.has(p.device.uid)) continue;
    byKey.set(p.match.key, [...(byKey.get(p.match.key) ?? []), p]);
  }
  const devices: Prepared[] = [];
  for (const [key, list] of byKey) {
    const free = fixtures.filter(f => f.definitionKey === key && (f.linkedUid === null || !present.has(f.linkedUid))).length;
    devices.push(...list.slice(free));
  }
  if (!devices.length) return null;
  const counts = new Map<string, number>();
  for (const p of devices) counts.set(modelName(p), (counts.get(modelName(p)) ?? 0) + 1);
  return { devices, byModel: [...counts].map(([name, count]) => ({ name, count })) };
}

/**
 * Creates the planned placeholders: not linked, at the address of "their"
 * device, named "<model> <n>" (continuing existing numbers), in a row below
 * the existing fixtures — two undo steps (add, arrange). Returns the number
 * created.
 */
export async function createPlaceholders(runtime: DeviceRuntime, plan: PlaceholderPlan): Promise<number> {
  const next = new Map<string, number>();
  const items = plan.devices.map((p) => {
    const base = modelName(p);
    const n = (next.get(base) ?? highestIndex(base)) + 1;
    next.set(base, n);
    return {
      definition: p.match.key,
      modeIndex: p.match.modeIndex,
      startAddress: absoluteAddress(p.universe, Math.max(1, p.description.deviceInfo.dmxStartAddress)),
      name: `${base} ${n}`,
    };
  });
  if (!items.length) return 0;

  const before = canvasFootprints();
  const { commands } = runtime.api;
  const add = await commands.addFixtures(items);
  runtime.api.run(add);

  // Row below the existing fixtures, spaced by the new fixtures' real size.
  const sizes = add.fixtureIds.map(id => ({ ...(getFixture(id)?.size ?? { x: 0.05, y: 0.05 }) }));
  const positions = rowPositions(before, sizes);
  const moves = add.fixtureIds.map((fixtureId, i) => ({ fixtureId, position: positions[i]! }));
  if (moves.length) runtime.api.run(commands.move({ moves }));
  return items.length;
}

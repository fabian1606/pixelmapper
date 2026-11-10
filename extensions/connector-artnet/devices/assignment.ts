/**
 * Assign Devices (dialog of one node port): which fixture each RDM device of
 * the port belongs to. The dialog edits a draft of targets per device; Save
 * applies it here:
 *
 * - **Fixture target** — the fixture gets the link (`rdmLink`); the fixture
 *   wins: its address and mode are written to the device afterwards
 *   (`writeAssignments` → *Write to device*). Only fixtures of the device's
 *   model in the port's universe are offered (`isAssignable`).
 * - **New target** — the device becomes a new fixture (like *Add*) at its
 *   own address, or at the next free one when that is taken
 *   (`newFixtureAddress`); a changed address is written to the device.
 * - **None** — the device has no fixture (Unlink): the old link is removed.
 *
 * A device or fixture losing its partner loses the link data completely, so
 * one UID is never claimed by two fixtures. All project changes are ONE undo
 * step, run as this extension (the patch sync does not echo them); the RDM
 * writes follow in the background, per device in order.
 */
import { findFixtureDefinitionByRdm, findFreeAddressSpan, getFixture, listFixtures } from '@pixelmapper/extension-api';
import type { AddressOccupant, Command, FixtureDefinitionKey, FixtureId, FixtureSummary } from '@pixelmapper/extension-api';
import type { RdmUid } from '../bridge/protocol-model';
import type { DeviceEntry } from './device-store';
import type { DeviceRuntime } from './device-runtime';
import { deviceName, matchDevice, type Prepared } from './add-devices';
import { presentDeviceSpans } from './addressing';
import { addressOccupants, overlaps } from './conflicts';
import { manufacturerIdOfUid } from './fixture-matching';
import { absoluteAddress, LINK_KEY, linkedFixturesOf, linkJson, localAddressOf, UNIVERSE_SIZE } from './link';
import { writeToDevice } from './patch-sync';

// ── Targets ────────────────────────────────────

/** What a device is assigned to in the draft. */
export type AssignTarget =
  | { kind: 'none' }
  | { kind: 'fixture'; fixtureId: FixtureId }
  | { kind: 'new'; localAddress: number };

/** The target “no fixture”. */
export const NO_TARGET: AssignTarget = { kind: 'none' };

/** True when both targets are the same. */
export function sameTarget(a: AssignTarget, b: AssignTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'fixture') return a.fixtureId === (b as typeof a).fixtureId;
  if (a.kind === 'new') return a.localAddress === (b as typeof a).localAddress;
  return true;
}

/** Saved targets of `uids`: the fixture with a `linked` link to the UID, else none. */
export function currentTargets(uids: readonly RdmUid[], fixtures: readonly Readonly<FixtureSummary>[]): Map<RdmUid, AssignTarget> {
  const linked = new Map<RdmUid, FixtureId>();
  for (const f of linkedFixturesOf(fixtures)) if (f.link.state === 'linked') linked.set(f.link.uid, f.fixtureId);
  return new Map(uids.map((uid) => {
    const fixtureId = linked.get(uid);
    return [uid, fixtureId === undefined ? NO_TARGET : { kind: 'fixture', fixtureId }];
  }));
}

// ── Fixtures of the preview ────────────────────

/** A fixture as the dialog lists and draws it. */
export interface AssignFixture {
  id: FixtureId;
  name: string;
  universe: number;
  localAddress: number;
  /** Definition it was created from, null for kinds / unknown. */
  definitionKey: FixtureDefinitionKey | null;
  /** Normalized world position (centre), size and rotation (degrees). */
  position: { x: number; y: number };
  size: { x: number; y: number };
  rotation: number;
}

/** Every fixture of the project with what the dialog needs (reactive through the model tick). */
export function assignFixtures(): AssignFixture[] {
  return listFixtures().flatMap((s) => {
    const v = getFixture(s.id);
    if (!v) return [];
    return [{
      id: v.id,
      name: v.name,
      universe: v.universe,
      localAddress: v.localAddress,
      definitionKey: v.source?.key ?? null,
      position: { x: v.position.x, y: v.position.y },
      size: { x: v.size.x, y: v.size.y },
      rotation: v.rotation,
    }];
  });
}

/** A fixture can take a device: same universe as the port and the definition of the device's model. */
export function isAssignable(fixture: AssignFixture, universe: number | null, definitionKey: FixtureDefinitionKey | null): boolean {
  return universe !== null && definitionKey !== null && fixture.universe === universe && fixture.definitionKey === definitionKey;
}

/**
 * Definition lookup of a device's model by its RDM IDs (no generation, no
 * side effects), cached per manufacturer + model for one dialog.
 */
export function createDefinitionLookup(): (device: Pick<DeviceEntry, 'uid' | 'info' | 'description'>) => Promise<FixtureDefinitionKey | null> {
  const cache = new Map<string, Promise<FixtureDefinitionKey | null>>();
  return (device) => {
    const modelId = device.info?.deviceModelId ?? device.description?.deviceInfo.deviceModelId;
    if (modelId === undefined) return Promise.resolve(null);
    const manufacturer = manufacturerIdOfUid(device.uid);
    const key = `${manufacturer}:${modelId}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = findFixtureDefinitionByRdm(manufacturer, modelId)
        .then(match => match?.key ?? null)
        .catch((err) => {
          console.warn('[artnet] definition lookup failed:', err);
          return null;
        });
      cache.set(key, pending);
    }
    return pending;
  };
}

// ── Address of a new fixture ───────────────────

/**
 * Local address a new fixture of `device` gets in `universe`: the device's
 * own address when its footprint is free there, else the first free span.
 * `reserved` are the spans of other new fixtures in the draft. Null when the
 * footprint is unknown or the universe is full.
 */
export function newFixtureAddress(runtime: DeviceRuntime, device: DeviceEntry, universe: number, reserved: readonly AddressOccupant[] = []): number | null {
  const footprint = device.info?.dmxFootprint ?? 0;
  if (footprint < 1) return null;
  const linked = runtime.fixturesOfUid(device.uid).map(f => f.fixtureId);
  const occupants = [
    ...addressOccupants(listFixtures(), presentDeviceSpans(runtime.store), { fixtureIds: linked, uids: [device.uid] }),
    ...reserved,
  ];
  const own = device.info!.dmxStartAddress;
  if (own >= 1 && own + footprint - 1 <= UNIVERSE_SIZE) {
    const span = { startAddress: absoluteAddress(universe, own), channelCount: footprint };
    if (!occupants.some(o => overlaps(o, span))) return own;
  }
  const start = findFreeAddressSpan(occupants, footprint, 1, { universe });
  return start === null ? null : localAddressOf(start);
}

// ── Save ───────────────────────────────────────

/** One changed device of the draft. */
export interface AssignChange {
  uid: RdmUid;
  target: AssignTarget;
}

/** What happened to one change. */
export interface AssignOutcome {
  uid: RdmUid;
  /** Fixture the device belongs to now (fixture and new targets). */
  fixtureId?: FixtureId;
  /** Why it was not applied / not written (user-facing). */
  error?: string;
}

/** Link command of `fixtureId` → device. */
function linkCommand(runtime: DeviceRuntime, fixtureId: FixtureId, device: DeviceEntry): Command {
  const value = linkJson({ uid: device.uid, nodeId: device.nodeId, port: device.port, portAddress: device.portAddress, state: 'linked' });
  return runtime.api.commands.setExtensionData({ owner: 'fixture', ownerId: fixtureId, key: LINK_KEY, value });
}

/**
 * Applies the changes to the project as ONE undo step: removes the old
 * links of every changed device and of every target fixture, adds the new
 * fixtures and sets the new links. Changes that cannot be applied (device
 * gone, no definition) are reported and left out.
 */
export async function applyAssignment(runtime: DeviceRuntime, changes: readonly AssignChange[]): Promise<AssignOutcome[]> {
  const outcomes: AssignOutcome[] = changes.map(c => ({ uid: c.uid }));
  const outcomeOf = (uid: RdmUid) => outcomes.find(o => o.uid === uid)!;

  // New fixtures need a definition first.
  const news: { change: AssignChange & { target: { kind: 'new'; localAddress: number } }; prepared: Prepared }[] = [];
  for (const change of changes) {
    if (!runtime.store.get(change.uid)) outcomeOf(change.uid).error = 'The device is gone';
    if (change.target.kind !== 'new' || outcomeOf(change.uid).error) continue;
    const prepared = await matchDevice(runtime, change.uid);
    if (typeof prepared === 'string') outcomeOf(change.uid).error = prepared;
    else news.push({ change: change as (typeof news)[number]['change'], prepared });
  }
  const applied = changes.filter(c => !outcomeOf(c.uid).error);
  if (!applied.length) return outcomes;

  const { commands } = runtime.api;
  const steps: Command[] = [];
  const add = news.length
    ? await commands.addFixtures(news.map(({ change, prepared }) => ({
      definition: prepared.match.key,
      modeIndex: prepared.match.modeIndex,
      startAddress: absoluteAddress(prepared.universe, change.target.localAddress),
      name: deviceName(prepared),
    })))
    : null;
  if (add) steps.push(add);

  // Old links: of the changed devices and of the fixtures they move to.
  const uids = new Set(applied.map(c => c.uid));
  const targets = new Set(applied.flatMap(c => (c.target.kind === 'fixture' ? [c.target.fixtureId] : [])));
  for (const f of linkedFixturesOf(listFixtures())) {
    if (uids.has(f.link.uid) || targets.has(f.fixtureId)) {
      steps.push(commands.setExtensionData({ owner: 'fixture', ownerId: f.fixtureId, key: LINK_KEY, value: undefined }));
    }
  }
  // New links.
  for (const change of applied) {
    const device = runtime.store.get(change.uid)!;
    if (change.target.kind === 'fixture') {
      steps.push(linkCommand(runtime, change.target.fixtureId, device));
      outcomeOf(change.uid).fixtureId = change.target.fixtureId;
    }
  }
  news.forEach(({ change }, i) => {
    const fixtureId = add!.fixtureIds[i]!;
    steps.push(linkCommand(runtime, fixtureId, runtime.store.get(change.uid)!));
    outcomeOf(change.uid).fixtureId = fixtureId;
  });

  runtime.api.run(commands.batch(steps, applied.length === 1 ? 'Assign device' : `Assign ${applied.length} devices`));
  return outcomes;
}

/**
 * Writes the saved assignments to the devices, one after another: a fixture
 * target sends the fixture's mode and address (*Write to device*), a new
 * fixture at another address sends that address. Returns per device what
 * failed (the outcomes of `applyAssignment` that were applied).
 */
export async function writeAssignments(runtime: DeviceRuntime, changes: readonly AssignChange[], applied: readonly AssignOutcome[]): Promise<AssignOutcome[]> {
  const results: AssignOutcome[] = [];
  for (const outcome of applied) {
    const change = changes.find(c => c.uid === outcome.uid);
    if (!change || outcome.error || outcome.fixtureId === undefined) continue;
    try {
      if (change.target.kind === 'fixture') await writeToDevice(runtime, outcome.fixtureId);
      else if (change.target.kind === 'new' && runtime.store.get(change.uid)?.info?.dmxStartAddress !== change.target.localAddress) {
        await runtime.store.setStartAddress(change.uid, change.target.localAddress);
      }
      results.push({ uid: change.uid, fixtureId: outcome.fixtureId });
    }
    catch (err) {
      results.push({ uid: change.uid, fixtureId: outcome.fixtureId, error: (err as Error).message ?? String(err) });
    }
  }
  return results;
}

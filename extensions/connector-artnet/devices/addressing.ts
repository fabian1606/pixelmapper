/**
 * Addressing of linked devices (plan M6.4, D12; Patch step of "Set up
 * devices", `architecture/rdm-device-setup.md`). Targets are the
 * effectively linked devices — of one node, or of all nodes — taken per
 * port universe in canvas order (top-to-bottom rows, left-to-right):
 *
 * - **pack** ("Auto-address in order") — gap-free from the first free
 *   address, in canvas order.
 * - **fix-overlaps** — targets keep their address unless it overlaps
 *   something (another fixture, a device, an earlier target) or leaves the
 *   universe; only those move to the first free gap.
 *
 * Everything that is not a target stays where it is and counts as
 * occupied — in particular fixtures without RDM, whose address the app
 * cannot change. RDM SETs first, then ONE batch moves the fixtures of the
 * devices that acknowledged. Failures are per device. Fixture moves run as
 * this extension, so the patch sync does not send them back.
 */
import { findFreeAddressSpan, getFixture, listFixtures, type AddressOccupant, type Command, type FixtureId } from '@pixelmapper/extension-api';
import type { NodeId, RdmUid } from '../bridge/protocol-model';
import type { DeviceEntry, DeviceStore } from './device-store';
import type { DeviceRuntime } from './device-runtime';
import { addressOccupants, deviceSpanOf, overlaps, type DeviceSpan } from './conflicts';
import { fixtureLinkState } from './fixture-link-state';
import { absoluteAddress, localAddressOf, universeOf, UNIVERSE_SIZE } from './link';
import { portUniverse } from './node-ports';

/** Row tolerance of the canvas order (normalized units). */
const ROW_TOLERANCE = 0.01;

/** Name of a device for lists and messages: label, else model, else UID. */
export function deviceLabel(d: DeviceEntry): string {
  return d.description?.deviceLabel?.trim() || d.description?.deviceModelDescription?.trim() || d.uid;
}

/** Spans of every present device with a known address, footprint and port universe. */
export function presentDeviceSpans(store: DeviceStore): DeviceSpan[] {
  const out: DeviceSpan[] = [];
  for (const d of store.devices.values()) {
    if (!d.present) continue;
    const span = deviceSpanOf(d.uid, deviceLabel(d), portUniverse(d.nodeId, d.port), d.info);
    if (span) out.push(span);
  }
  return out;
}

/** Result of auto-address for one device. */
export interface AutoAddressOutcome {
  uid: RdmUid;
  fixtureId: FixtureId;
  /** New local address (on success). */
  address?: number;
  error?: string;
}

/** How `autoAddress` places the targets. */
export type ReaddressMode = 'pack' | 'fix-overlaps';

/** One device to re-address with its fixture. */
interface Target {
  uid: RdmUid;
  fixtureId: FixtureId;
  universe: number;
  footprint: number;
  position: { x: number; y: number };
  /** Current local address of the fixture and of the device. */
  fixtureLocal: number;
  deviceLocal: number;
}

/** Canvas order: rows top to bottom (within a tolerance), then left to right. */
function byCanvasPosition(a: Target, b: Target): number {
  if (Math.abs(a.position.y - b.position.y) > ROW_TOLERANCE) return a.position.y - b.position.y;
  return a.position.x - b.position.x;
}

/**
 * The target's current span when it can stay (fix-overlaps): inside the
 * universe and free of `occupants`. Null when it has to move.
 */
function keptSpan(target: Target, occupants: readonly AddressOccupant[]): AddressOccupant | null {
  if (target.fixtureLocal < 1 || target.fixtureLocal + target.footprint - 1 > UNIVERSE_SIZE) return null;
  const span = { id: `auto:${target.uid}`, startAddress: absoluteAddress(target.universe, target.fixtureLocal), channelCount: target.footprint };
  return occupants.some(o => overlaps(o, span)) ? null : span;
}

/**
 * Re-addresses the effectively linked devices of `nodeId` (null: of every
 * node) per port universe in canvas order — `pack` gap-free, `fix-overlaps`
 * moving only devices that overlap. One undo step for the fixtures of the
 * devices that acknowledged their new address.
 */
export async function autoAddress(runtime: DeviceRuntime, nodeId: NodeId | null, mode: ReaddressMode = 'pack'): Promise<AutoAddressOutcome[]> {
  const targets: Target[] = [];
  const outcomes: AutoAddressOutcome[] = [];
  for (const f of runtime.linkedFixtures()) {
    if (nodeId !== null && f.link.nodeId !== nodeId) continue;
    const view = getFixture(f.fixtureId);
    const state = view ? fixtureLinkState(runtime, view) : null;
    if (!view || !state?.effective || state.portUniverse === null) continue;
    const device = state.device;
    if (!device?.present || !device.info) {
      outcomes.push({ uid: f.link.uid, fixtureId: f.fixtureId, error: 'The device is offline' });
      continue;
    }
    targets.push({
      uid: f.link.uid,
      fixtureId: f.fixtureId,
      universe: state.portUniverse,
      footprint: Math.max(1, device.info.dmxFootprint, view.channels.length),
      position: { ...view.position },
      fixtureLocal: view.localAddress,
      deviceLocal: device.info.dmxStartAddress,
    });
  }

  // Plan addresses: everything except the targets stays occupied.
  const occupants = addressOccupants(listFixtures(), presentDeviceSpans(runtime.store), {
    fixtureIds: targets.map(t => t.fixtureId),
    uids: targets.map(t => t.uid),
  });
  const planned: { target: Target; local: number }[] = [];
  for (const target of [...targets].sort((a, b) => a.universe - b.universe || byCanvasPosition(a, b))) {
    const kept = mode === 'fix-overlaps' ? keptSpan(target, occupants) : null;
    const start = kept?.startAddress ?? findFreeAddressSpan(occupants, target.footprint, 1, { universe: target.universe });
    if (start === null) {
      outcomes.push({ uid: target.uid, fixtureId: target.fixtureId, error: `No room left in U${target.universe}` });
      continue;
    }
    occupants.push({ id: `auto:${target.uid}`, startAddress: start, channelCount: target.footprint });
    const local = localAddressOf(start);
    // Nothing to do when fixture and device already sit there.
    if (local === target.fixtureLocal && local === target.deviceLocal) {
      outcomes.push({ uid: target.uid, fixtureId: target.fixtureId, address: local });
      continue;
    }
    planned.push({ target, local });
  }

  // RDM first; the fixtures of the devices that acknowledged follow in one step.
  const results = await Promise.all(planned.map(async ({ target, local }) => {
    try {
      const info = await runtime.store.setStartAddress(target.uid, local);
      return { target, address: info?.dmxStartAddress ?? local };
    }
    catch (err) {
      return { target, error: (err as Error).message ?? String(err) };
    }
  }));
  const { commands } = runtime.api;
  const moves: Command[] = [];
  for (const r of results) {
    outcomes.push({ uid: r.target.uid, fixtureId: r.target.fixtureId, address: r.address, error: r.error });
    if (r.address === undefined) continue;
    const startAddress = absoluteAddress(r.target.universe, r.address);
    const view = getFixture(r.target.fixtureId);
    if (view && view.startAddress !== startAddress && universeOf(startAddress) === r.target.universe) {
      moves.push(commands.setStartAddress({ fixtureId: r.target.fixtureId, startAddress }));
    }
  }
  if (moves.length) runtime.api.run(commands.batch(moves, 'Auto-address devices'));
  return outcomes;
}

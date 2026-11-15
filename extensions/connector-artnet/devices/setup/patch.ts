/**
 * Patch step of "Set up devices": mode per model and addresses, applied
 * immediately (no draft, no Save). Project changes run as this extension,
 * so the patch sync does not echo them; the RDM writes are done here
 * explicitly, per device in order, and failures are reported per device.
 *
 * - `modelGroups` — the placed devices grouped by fixture definition, with
 *   the modes that map to an RDM personality (only those can be written).
 * - `setModelMode` — one mode for every placed fixture of a definition
 *   (one undo step), then DMX_PERSONALITY + DMX_START_ADDRESS per device.
 *
 * Moves in the address grid (the app's raw-mode grid) are normal user
 * changes; the patch sync writes them to placed devices.
 */
import { findFixtureDefinitionByRdm, getFixture } from '@pixelmapper/extension-api';
import type { Command, FixtureDefinitionKey, FixtureId, RdmDefinitionMode } from '@pixelmapper/extension-api';
import type { RdmUid } from '../../bridge/protocol-model';
import type { DeviceRuntime } from '../device-runtime';
import { fixtureLinkState } from '../fixture-link-state';
import { manufacturerIdOfUid } from '../fixture-matching';
import { writeToDevice } from '../patch-sync';

// ── Model groups ───────────────────────────────

/** Placed fixtures of one definition. */
export interface ModelGroup {
  key: FixtureDefinitionKey;
  /** Name of the definition's fixtures (first fixture's model). */
  name: string;
  fixtureIds: FixtureId[];
  /** Device of each fixture (same order). */
  uids: RdmUid[];
  /** 0-based mode shared by all fixtures, or null when they differ. */
  modeIndex: number | null;
}

/** Placed (effectively linked, present) fixtures grouped by definition, in first-seen order. */
export function modelGroups(runtime: DeviceRuntime): ModelGroup[] {
  const groups = new Map<FixtureDefinitionKey, ModelGroup>();
  for (const f of runtime.linkedFixtures()) {
    const view = getFixture(f.fixtureId);
    const state = view ? fixtureLinkState(runtime, view) : null;
    if (!view?.source || !state?.effective || !state.device?.present) continue;
    const name = state.device.description?.deviceModelDescription?.trim() || view.manufacturer || view.source.key;
    const group = groups.get(view.source.key) ?? { key: view.source.key, name, fixtureIds: [], uids: [], modeIndex: view.source.modeIndex };
    group.fixtureIds.push(f.fixtureId);
    group.uids.push(f.link.uid);
    if (group.modeIndex !== view.source.modeIndex) group.modeIndex = null;
    groups.set(view.source.key, group);
  }
  return [...groups.values()];
}

/**
 * Modes of a group's definition that map to an RDM personality, from the
 * RDM lookup of its first device's model. Empty when the lookup returns
 * another definition (the modes cannot be written then).
 */
export async function writableModes(runtime: DeviceRuntime, group: ModelGroup): Promise<RdmDefinitionMode[]> {
  const device = runtime.store.get(group.uids[0]!);
  const modelId = device?.info?.deviceModelId ?? device?.description?.deviceInfo.deviceModelId;
  if (!device || modelId === undefined) return [];
  try {
    const match = await findFixtureDefinitionByRdm(manufacturerIdOfUid(device.uid), modelId);
    if (match?.key !== group.key) return [];
    return match.modes.filter(m => m.rdmPersonalityIndex !== undefined);
  }
  catch (err) {
    console.warn('[artnet] mode lookup failed:', err);
    return [];
  }
}

// ── Writes ─────────────────────────────────────

/** What failed for one device (user-facing), by UID. */
export type DeviceErrors = Map<RdmUid, string>;

/** Writes fixture → device for each pair, one after another; collects failures. */
async function writeAll(runtime: DeviceRuntime, pairs: readonly { fixtureId: FixtureId; uid: RdmUid }[]): Promise<DeviceErrors> {
  const errors: DeviceErrors = new Map();
  for (const { fixtureId, uid } of pairs) {
    try {
      await writeToDevice(runtime, fixtureId);
    }
    catch (err) {
      errors.set(uid, (err as Error).message ?? String(err));
    }
  }
  return errors;
}

/**
 * Sets `modeIndex` on every fixture of `group` (one undo step) and writes
 * the personality and address to each device. Returns per device what
 * failed.
 */
export async function setModelMode(runtime: DeviceRuntime, group: ModelGroup, modeIndex: number): Promise<DeviceErrors> {
  const { commands } = runtime.api;
  const steps: Command[] = [];
  const pairs: { fixtureId: FixtureId; uid: RdmUid }[] = [];
  for (const [i, fixtureId] of group.fixtureIds.entries()) {
    const view = getFixture(fixtureId);
    if (!view?.source) continue;
    if (view.source.modeIndex !== modeIndex) steps.push(await commands.setFixtureMode({ fixtureId, modeIndex }));
    pairs.push({ fixtureId, uid: group.uids[i]! });
  }
  if (steps.length) runtime.api.run(steps.length === 1 ? steps[0]! : commands.batch(steps, `Set mode of ${steps.length} fixtures`));
  return writeAll(runtime, pairs);
}

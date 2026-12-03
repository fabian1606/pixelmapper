/**
 * Session of the Place tab ("Set up devices"): the queue of devices still
 * to place, the one that blinks, and the click that places it.
 *
 * - The selected device blinks (RDM Identify); selecting another one or
 *   closing the dialog switches it off.
 * - A click on a candidate fixture places the selected device there right
 *   away (one undo step) — and the device STAYS selected, so device and
 *   fixture blink together and a wrong click is fixed by clicking another
 *   fixture. `next()` (Next / Enter) moves on to the next unplaced device;
 *   on an unplaced device it skips it.
 * - On open, every device is matched to its definition once; devices
 *   without a candidate fixture get placeholders after the user confirmed
 *   (`placeholders`, see `use-placeholders.ts`).
 *
 * Nothing is drafted: closing keeps everything, reopening continues.
 * Call inside a component's `setup` (or an effect scope).
 */
import { computed, onScopeDispose, ref, watch, type ComputedRef, type Ref } from 'vue';
import type { FixtureId, Vec2 } from '@pixelmapper/extension-api';
import type { RdmUid } from '../../bridge/protocol-model';
import type { DeviceEntry } from '../device-store';
import type { DeviceRuntime } from '../device-runtime';
import { isCandidate, placeDevice, placedFixtureOf, placeFixtures, type PlaceFixture } from './place';
import { addDeviceAsNew, unlinkFixture } from './place-actions';
import { setupDeviceList } from './setup-devices';
import { usePlaceholders, type Placeholders } from './use-placeholders';

/** What the Place tab needs. */
export interface PlaceSession {
  /** Answering devices that can be placed, in node → port → address order. */
  devices: ComputedRef<DeviceEntry[]>;
  /** Devices that cannot be placed, with the reason (collapsed group): silent ones and unmatchable ones. */
  unavailable: ComputedRef<{ device: DeviceEntry; reason: string }[]>;
  /** Devices still to place / already placed. */
  queue: ComputedRef<DeviceEntry[]>;
  done: ComputedRef<DeviceEntry[]>;
  /** The blinking device. */
  selected: Ref<RdmUid | null>;
  /** Fixture the selected device is placed on, else null. */
  current: ComputedRef<FixtureId | null>;
  /** Fixture of a placed device, else null. */
  fixtureOf(uid: RdmUid): FixtureId | null;
  /** `fixtureId` can take the selected device. */
  canTake(fixtureId: FixtureId): boolean;
  /** Device placed on `fixtureId`, else null. */
  deviceOn(fixtureId: FixtureId): RdmUid | null;
  /** Matching still running. */
  preparing: Ref<boolean>;
  /** Placeholder plan waiting for confirmation, and the actions on it. */
  placeholders: Placeholders;
  /** Last failure (user-facing), cleared by the next action. */
  error: Ref<string | null>;
  select(uid: RdmUid): void;
  pick(fixtureId: FixtureId): Promise<void>;
  next(): void;
  /** Removes the device link of a fixture (the device goes back to the queue). */
  unlink(fixtureId: FixtureId): void;
  /** New fixture for `uid` (at `position`, else below the scene), linked; selects the device. */
  addAsNew(uid: RdmUid, position?: Vec2 | null): Promise<void>;
}

/** Place session over all devices of the runtime. */
export function usePlaceSession(runtime: DeviceRuntime): PlaceSession {
  const list = computed(() => setupDeviceList(runtime.store));
  const error = ref<string | null>(null);
  const placeholders = usePlaceholders(runtime, () => list.value.ready, (message) => { error.value = message; });
  const { keys, unplaceable, preparing } = placeholders;
  const devices = computed(() => list.value.ready.filter(d => !unplaceable.has(d.uid)));
  const unavailable = computed(() => [
    ...list.value.silent.map(device => ({ device, reason: 'Listed by the node, but does not answer' })),
    ...list.value.ready.filter(d => unplaceable.has(d.uid)).map(device => ({ device, reason: unplaceable.get(device.uid)! })),
  ]);
  const fixtures = computed<PlaceFixture[]>(() => placeFixtures());

  const fixtureOf = (uid: RdmUid) => placedFixtureOf(fixtures.value, uid);
  const queue = computed(() => devices.value.filter(d => fixtureOf(d.uid) === null));
  const done = computed(() => devices.value.filter(d => fixtureOf(d.uid) !== null));

  const selected = ref<RdmUid | null>(null);
  const current = computed(() => (selected.value ? fixtureOf(selected.value) : null));

  const deviceOn = (fixtureId: FixtureId) => fixtures.value.find(f => f.id === fixtureId)?.linkedUid ?? null;

  function canTake(fixtureId: FixtureId): boolean {
    const uid = selected.value;
    const fixture = fixtures.value.find(f => f.id === fixtureId);
    return !!uid && !!fixture && isCandidate(fixture, keys.get(uid));
  }

  // First device to blink once matching is done.
  watch(preparing, (busy) => { if (!busy && !selected.value) selected.value = queue.value[0]?.uid ?? null; }, { immediate: true });

  // ── Actions ──────────────────────────────────
  async function pick(fixtureId: FixtureId) {
    const uid = selected.value;
    if (!uid || !canTake(fixtureId) || current.value === fixtureId) return;
    error.value = null;
    try {
      await placeDevice(runtime, uid, fixtureId);
    }
    catch (err) {
      error.value = (err as Error).message ?? String(err);
    }
  }

  function unlink(fixtureId: FixtureId) {
    error.value = null;
    try {
      unlinkFixture(runtime, fixtureId);
    }
    catch (err) {
      error.value = (err as Error).message ?? String(err);
    }
  }

  async function addAsNew(uid: RdmUid, position: Vec2 | null = null) {
    error.value = null;
    selected.value = uid;
    try {
      await addDeviceAsNew(runtime, uid, position);
    }
    catch (err) {
      error.value = (err as Error).message ?? String(err);
    }
  }

  /**
   * Next unplaced device after the selected one (wrapping). The selected
   * device comes last, so skipping the only unplaced one keeps it; null
   * when all are placed.
   */
  function next() {
    const all = devices.value;
    const start = all.findIndex(d => d.uid === selected.value);
    const ordered = [...all.slice(start + 1), ...all.slice(0, start + 1)];
    selected.value = ordered.find(d => fixtureOf(d.uid) === null)?.uid ?? null;
  }

  // ── Identify: only the selected device blinks ──
  const blinking = new Set<RdmUid>();
  function setIdentify(uid: RdmUid, on: boolean) {
    if (on) blinking.add(uid);
    else blinking.delete(uid);
    void runtime.store.identify(uid, on).catch(err => console.warn(`[artnet] Identify ${on ? 'on' : 'off'} for ${uid} failed:`, err));
  }
  watch(selected, (now, before) => {
    if (before && blinking.has(before)) setIdentify(before, false);
    if (now) setIdentify(now, true);
  });
  onScopeDispose(() => {
    for (const uid of [...blinking]) setIdentify(uid, false);
  });

  return {
    devices, unavailable, queue, done, selected, current, fixtureOf, canTake, deviceOn, preparing, placeholders, error,
    select: (uid) => { selected.value = uid; },
    pick, next, unlink, addAsNew,
  };
}

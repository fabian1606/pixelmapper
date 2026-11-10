/**
 * Draft of the Assign Devices dialog (see `assignment.ts`): the target of
 * every RDM device of one node port, edited by single clicks and applied
 * with one Save.
 *
 * - The selected device blinks (RDM Identify); selecting another one or
 *   closing the dialog switches it off again.
 * - A click on an assignable fixture assigns the selected device to it
 *   (a device that had this fixture loses it) and moves on to the next
 *   device without a fixture; “New fixture” does the same with a new one.
 * - Unlink sets a device back to “no fixture”.
 *
 * Call inside a component's `setup` (or an effect scope).
 */
import { computed, onScopeDispose, reactive, ref, watch, type ComputedRef, type Ref } from 'vue';
import { listFixtures, type AddressOccupant, type FixtureDefinitionKey, type FixtureId } from '@pixelmapper/extension-api';
import { samePort, type NodeId, type PortRef, type RdmUid } from '../bridge/protocol-model';
import type { DeviceEntry } from './device-store';
import type { DeviceRuntime } from './device-runtime';
import {
  assignFixtures, createDefinitionLookup, currentTargets, isAssignable, newFixtureAddress, NO_TARGET, sameTarget,
  type AssignChange, type AssignFixture, type AssignTarget,
} from './assignment';
import { absoluteAddress } from './link';
import { portUniverse } from './node-ports';

/** What the dialog needs. */
export interface AssignDraft {
  /** Present devices of the port, in store order. */
  devices: ComputedRef<DeviceEntry[]>;
  /** Every fixture of the project (preview + list). */
  fixtures: ComputedRef<AssignFixture[]>;
  /** Universe of the port, null without one. */
  universe: ComputedRef<number | null>;
  /** The blinking device. */
  selected: Ref<RdmUid | null>;
  /** Draft target of a device. */
  targetOf(uid: RdmUid): AssignTarget;
  /** Device that has `fixtureId` in the draft, or null. */
  deviceOf(fixtureId: FixtureId): RdmUid | null;
  /** The device's target differs from the saved one. */
  isPending(uid: RdmUid): boolean;
  /** `fixture` can take the selected device. */
  canTake(fixture: AssignFixture): boolean;
  /** Local address a new fixture of `uid` would get, null when none fits. */
  newAddress(uid: RdmUid): number | null;
  /** Definition of the selected device's model: undefined while loading. */
  selectedKey: ComputedRef<FixtureDefinitionKey | null | undefined>;
  /** Changes to save. */
  changes: ComputedRef<AssignChange[]>;
  select(uid: RdmUid): void;
  assign(fixtureId: FixtureId): void;
  addNew(): void;
  unlink(uid: RdmUid): void;
}

/** Draft for the devices on `port` of `nodeId`, starting at `initial` (else the first device without a fixture). */
export function useAssignDraft(runtime: DeviceRuntime, nodeId: NodeId, port: PortRef, initial: RdmUid | null = null): AssignDraft {
  const devices = computed(() => runtime.store.devicesOf(nodeId).filter(d => d.present && samePort(d.port, port)));
  const fixtures = computed(() => assignFixtures());
  const universe = computed(() => portUniverse(nodeId, port));

  // Saved targets (taken once when the dialog opens) and the draft on top.
  const saved = currentTargets(devices.value.map(d => d.uid), listFixtures());
  const draft = reactive(new Map<RdmUid, AssignTarget>(saved));
  const targetOf = (uid: RdmUid): AssignTarget => draft.get(uid) ?? saved.get(uid) ?? NO_TARGET;
  const isPending = (uid: RdmUid) => !sameTarget(targetOf(uid), saved.get(uid) ?? NO_TARGET);
  function deviceOf(fixtureId: FixtureId): RdmUid | null {
    for (const d of devices.value) {
      const t = targetOf(d.uid);
      if (t.kind === 'fixture' && t.fixtureId === fixtureId) return d.uid;
    }
    return null;
  }

  // Definition per device model (async lookup, cached per model).
  const lookup = createDefinitionLookup();
  const keys = reactive(new Map<RdmUid, FixtureDefinitionKey | null>());
  watch(devices, (list) => {
    for (const d of list) if (!keys.has(d.uid)) void lookup(d).then(key => keys.set(d.uid, key));
  }, { immediate: true });

  const firstOpen = () => devices.value.find(d => targetOf(d.uid).kind === 'none')?.uid ?? devices.value[0]?.uid ?? null;
  const selected = ref<RdmUid | null>(initial ?? firstOpen());
  const selectedKey = computed(() => (selected.value ? keys.get(selected.value) : undefined));
  const canTake = (f: AssignFixture) => isAssignable(f, universe.value, selectedKey.value ?? null);

  /** Spans of the other new fixtures in the draft (they occupy their address). */
  function reservedExcept(uid: RdmUid): AddressOccupant[] {
    const u = universe.value;
    if (u === null) return [];
    return devices.value.flatMap((d) => {
      const t = targetOf(d.uid);
      return d.uid !== uid && t.kind === 'new' ? [{ id: `draft:${d.uid}`, startAddress: absoluteAddress(u, t.localAddress), channelCount: Math.max(1, d.info?.dmxFootprint ?? 1) }] : [];
    });
  }
  function newAddress(uid: RdmUid): number | null {
    const device = runtime.store.get(uid);
    return device && universe.value !== null ? newFixtureAddress(runtime, device, universe.value, reservedExcept(uid)) : null;
  }

  /** Selects the next device without a fixture after the current one (wrapping). */
  function advance() {
    const list = devices.value;
    const start = list.findIndex(d => d.uid === selected.value);
    const ordered = [...list.slice(start + 1), ...list.slice(0, start + 1)];
    const next = ordered.find(d => targetOf(d.uid).kind === 'none');
    if (next) selected.value = next.uid;
  }

  function assign(fixtureId: FixtureId) {
    const uid = selected.value;
    const fixture = fixtures.value.find(f => f.id === fixtureId);
    if (!uid || !fixture || !canTake(fixture)) return;
    const current = targetOf(uid);
    if (current.kind === 'fixture' && current.fixtureId === fixtureId) return;
    const other = deviceOf(fixtureId);
    if (other) draft.set(other, NO_TARGET);
    draft.set(uid, { kind: 'fixture', fixtureId });
    advance();
  }

  function addNew() {
    const uid = selected.value;
    const address = uid ? newAddress(uid) : null;
    if (!uid || address === null) return;
    draft.set(uid, { kind: 'new', localAddress: address });
    advance();
  }

  function unlink(uid: RdmUid) {
    draft.set(uid, NO_TARGET);
    selected.value = uid;
  }

  const changes = computed<AssignChange[]>(() => devices.value.filter(d => isPending(d.uid)).map(d => ({ uid: d.uid, target: targetOf(d.uid) })));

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
  }, { immediate: true });
  onScopeDispose(() => {
    for (const uid of [...blinking]) setIdentify(uid, false);
  });

  return {
    devices, fixtures, universe, selected, targetOf, deviceOf, isPending, canTake, newAddress, selectedKey, changes,
    select: (uid) => { selected.value = uid; },
    assign, addNew, unlink,
  };
}

/**
 * Session of the Patch tab ("Set up devices"): the universes that hold
 * placed devices (the app's raw-mode grid shows them, including fixtures
 * without RDM), the mode groups, the selected fixture (its device blinks),
 * the overlap count and per-device write errors of the bulk actions.
 *
 * Dragging in the grid is a normal user change through the history, so the
 * patch sync writes the new address to a placed device by itself. Mode per
 * model and re-addressing run here and report failures per device.
 * Call inside a component's `setup`.
 */
import { computed, onScopeDispose, reactive, ref, watch, type ComputedRef, type Ref } from 'vue';
import { getFixture, listFixtures, type FixtureId } from '@pixelmapper/extension-api';
import type { RdmUid } from '../../bridge/protocol-model';
import type { DeviceRuntime } from '../device-runtime';
import { autoAddress, type ReaddressMode } from '../addressing';
import { fixtureLinkState } from '../fixture-link-state';
import { universeOf } from '../link';
import { overlappingIds, type ChannelSpan } from './overlaps';
import { modelGroups, setModelMode, type ModelGroup } from './patch';

/** What the Patch tab needs. */
export interface PatchSession {
  /** Universes with placed devices, ascending. */
  universes: ComputedRef<number[]>;
  groups: ComputedRef<ModelGroup[]>;
  selected: Ref<FixtureId | null>;
  /** Last write failure per fixture id (mode / re-address). */
  errors: Map<FixtureId, string>;
  /** Fixtures involved in an overlap in those universes. */
  overlapCount: ComputedRef<number>;
  /** An action is running. */
  busy: Ref<boolean>;
  select(id: FixtureId): void;
  setMode(group: ModelGroup, modeIndex: number): Promise<void>;
  readdress(mode: ReaddressMode): Promise<void>;
}

/** Patch session over the placed devices of the runtime. */
export function usePatchSession(runtime: DeviceRuntime): PatchSession {
  /** Placed device of each effectively linked fixture. */
  const placed = computed(() => {
    const out = new Map<FixtureId, RdmUid>();
    for (const f of runtime.linkedFixtures()) {
      const view = getFixture(f.fixtureId);
      const state = view ? fixtureLinkState(runtime, view) : null;
      if (state?.effective) out.set(f.fixtureId, f.link.uid);
    }
    return out;
  });

  const universes = computed(() => {
    const set = new Set(listFixtures().filter(f => placed.value.has(f.id)).map(f => universeOf(f.startAddress)));
    return [...set].sort((a, b) => a - b);
  });
  const groups = computed(() => modelGroups(runtime));
  const overlapCount = computed(() => {
    const shown = new Set(universes.value);
    const spans: ChannelSpan[] = listFixtures().flatMap((f) => {
      const universe = universeOf(f.startAddress);
      return shown.has(universe) ? [{ id: f.id, universe, localAddress: f.startAddress - (universe - 1) * 512, channelCount: f.channelCount }] : [];
    });
    return overlappingIds(spans).size;
  });

  const selected = ref<FixtureId | null>(null);
  const errors = reactive(new Map<FixtureId, string>());
  const busy = ref(false);

  /** Fixture id of a device (for errors reported by UID). */
  const fixtureOfUid = (uid: RdmUid) => [...placed.value].find(([, u]) => u === uid)?.[0];

  /** Runs one bulk action with the busy flag. */
  async function run(action: () => Promise<void>) {
    busy.value = true;
    try {
      await action();
    }
    finally {
      busy.value = false;
    }
  }

  async function setMode(group: ModelGroup, modeIndex: number) {
    for (const id of group.fixtureIds) errors.delete(id);
    await run(async () => {
      const failed = await setModelMode(runtime, group, modeIndex);
      for (const [uid, message] of failed) {
        const id = fixtureOfUid(uid);
        if (id !== undefined) errors.set(id, message);
      }
    });
  }

  async function readdress(mode: ReaddressMode) {
    errors.clear();
    await run(async () => {
      const outcomes = await autoAddress(runtime, null, mode);
      for (const o of outcomes) if (o.error) errors.set(o.fixtureId, o.error);
    });
  }

  // ── Identify: the selected fixture's device blinks ──
  let blinking: RdmUid | null = null;
  function blink(uid: RdmUid | null) {
    if (blinking === uid) return;
    if (blinking) void runtime.store.identify(blinking, false).catch(() => {});
    blinking = uid;
    if (uid) void runtime.store.identify(uid, true).catch(err => console.warn(`[artnet] Identify for ${uid} failed:`, err));
  }
  watch(selected, id => blink(id !== null ? placed.value.get(id) ?? null : null));
  onScopeDispose(() => blink(null));

  return {
    universes, groups, selected, errors, overlapCount, busy,
    select: (id) => { selected.value = id; },
    setMode, readdress,
  };
}

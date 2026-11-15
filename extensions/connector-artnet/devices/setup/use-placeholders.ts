/**
 * Device matching and placeholder confirmation of the Place tab.
 *
 * Every device is matched to its definition once (lookup, else a generated
 * one) — that tells which fixtures can be it (`keys`) or why it cannot be
 * placed (`unplaceable`). Devices without a candidate fixture need
 * placeholders; they are only PLANNED here (`plan`) and created after the
 * user confirmed (`confirm`). `dismiss` keeps the project as it is;
 * `reopen` plans again for the devices that still have no fixture.
 * Call inside a component's `setup` (or an effect scope).
 */
import { computed, reactive, ref, shallowRef, watch, type ComputedRef, type Ref, type ShallowRef } from 'vue';
import type { FixtureDefinitionKey } from '@pixelmapper/extension-api';
import type { RdmUid } from '../../bridge/protocol-model';
import type { DeviceEntry } from '../device-store';
import type { DeviceRuntime } from '../device-runtime';
import { matchDevice, type Prepared } from '../add-devices';
import { createPlaceholders, planPlaceholders, type PlaceholderPlan } from './place';

/** What `usePlaceholders` returns. */
export interface Placeholders {
  /** Definition of each matched device. */
  keys: Map<RdmUid, FixtureDefinitionKey>;
  /** Why a device cannot be placed (no DMX channels, not readable, …). */
  unplaceable: Map<RdmUid, string>;
  /** Matching still running. */
  preparing: Ref<boolean>;
  /** Placeholders waiting for confirmation, null when none. */
  plan: ShallowRef<PlaceholderPlan | null>;
  /** Devices that still have no candidate fixture (for "Add fixtures…" after dismissing). */
  missing: ComputedRef<number>;
  confirm(): Promise<void>;
  dismiss(): void;
  reopen(): void;
}

/** Matching + placeholder plan over the answering devices `ready()`. */
export function usePlaceholders(runtime: DeviceRuntime, ready: () => DeviceEntry[], onError: (message: string) => void): Placeholders {
  const keys = reactive(new Map<RdmUid, FixtureDefinitionKey>());
  const unplaceable = reactive(new Map<RdmUid, string>());
  const prepared = new Map<RdmUid, Prepared>();
  const preparing = ref(true);
  const plan = shallowRef<PlaceholderPlan | null>(null);
  /** Bumped after every change, so `missing` re-plans. */
  const revision = ref(0);

  /** Plan for the devices present now. */
  function currentPlan(): PlaceholderPlan | null {
    const present = new Set(ready().map(d => d.uid));
    return planPlaceholders([...prepared.values()].filter(p => present.has(p.device.uid)), present);
  }
  const missing = computed(() => {
    void revision.value;
    return currentPlan()?.devices.length ?? 0;
  });

  /** Matches the devices not matched yet, then asks for the missing placeholders. */
  async function prepare() {
    preparing.value = true;
    try {
      const fresh = ready().filter(d => !prepared.has(d.uid) && !unplaceable.has(d.uid));
      const results = await Promise.all(fresh.map(d => matchDevice(runtime, d.uid)));
      results.forEach((r, i) => {
        const uid = fresh[i]!.uid;
        if (typeof r === 'string') unplaceable.set(uid, r);
        else {
          keys.set(uid, r.match.key);
          prepared.set(uid, r);
        }
      });
      if (fresh.length) plan.value = currentPlan();
    }
    catch (err) {
      onError((err as Error).message ?? String(err));
    }
    finally {
      preparing.value = false;
      revision.value++;
    }
  }
  void prepare();
  // Devices found later (a scan while the dialog is open) are matched too.
  watch(() => ready().length, () => { if (!preparing.value) void prepare(); });

  async function confirm() {
    const p = plan.value;
    plan.value = null;
    if (!p) return;
    try {
      await createPlaceholders(runtime, p);
    }
    catch (err) {
      onError((err as Error).message ?? String(err));
    }
    revision.value++;
  }

  return {
    keys, unplaceable, preparing, plan, missing, confirm,
    dismiss: () => { plan.value = null; revision.value++; },
    reopen: () => { plan.value = currentPlan(); },
  };
}

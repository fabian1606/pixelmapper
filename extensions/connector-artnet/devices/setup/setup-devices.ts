/**
 * Devices of the "Set up devices" flow (see `architecture/rdm-device-setup.md`):
 * every RDM device of every node that has a connector, across all ports
 * and universes — the user thinks in fixtures, not in ports.
 *
 * - **ready** — listed in its port's TOD and answering.
 * - **silent** — listed in the TOD but not answering (typically a device
 *   the node still remembers from an earlier connection). Shown collapsed,
 *   never offered for placing.
 *
 * `scanAll` runs a full RDM discovery (ArtTodControl flush) on every port
 * of every node with a connector.
 */
import type { NodeId, PortRef } from '../../bridge/protocol-model';
import type { DeviceEntry, DeviceStore } from '../device-store';
import type { DeviceRuntime } from '../device-runtime';
import { activeNodeConnectors } from '../../node/node-connector';

/** The devices of the setup, split by whether they answer. */
export interface SetupDeviceList {
  /** Present and answering, in node → port → address order. */
  ready: DeviceEntry[];
  /** Present (listed in the TOD) but silent. */
  silent: DeviceEntry[];
}

/** A present device counts as silent once a request got no answer and it never answered. */
export function isSilent(d: DeviceEntry): boolean {
  return d.noAnswer && d.info === null;
}

/** Node ids in store order (as first seen), so the list is stable. */
function nodeIdsOf(store: DeviceStore): NodeId[] {
  const ids: NodeId[] = [];
  for (const d of store.devices.values()) if (!ids.includes(d.nodeId)) ids.push(d.nodeId);
  return ids;
}

/** Present devices of all tracked nodes (reactive inside `computed`). */
export function setupDeviceList(store: DeviceStore): SetupDeviceList {
  const ready: DeviceEntry[] = [];
  const silent: DeviceEntry[] = [];
  for (const id of nodeIdsOf(store)) {
    for (const d of store.devicesOf(id)) {
      if (!d.present) continue;
      (isSilent(d) ? silent : ready).push(d);
    }
  }
  return { ready, silent };
}

/** The ports of every node with a connector that can carry RDM devices. */
function scanTargets(): { nodeId: NodeId; ports: PortRef[] }[] {
  const out: { nodeId: NodeId; ports: PortRef[] }[] = [];
  for (const c of activeNodeConnectors) {
    const nodeId = c.nodeId.value;
    const node = c.node.value;
    if (!nodeId || !node?.status.rdmCapable) continue;
    const ports = c.ports.value;
    if (ports.length) out.push({ nodeId, ports: [...ports] });
  }
  return out;
}

/**
 * Full RDM discovery on every port of every node with a connector. Resolves
 * with the number of nodes asked; rejects with the first failure after all
 * nodes were asked.
 */
export async function scanAll(runtime: DeviceRuntime): Promise<number> {
  const targets = scanTargets();
  const results = await Promise.allSettled(targets.map(t => runtime.store.rediscover(t.nodeId, t.ports)));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
  return targets.length;
}

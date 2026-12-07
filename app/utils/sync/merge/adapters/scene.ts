import type { SerializedNode } from '~/utils/engine/serialize';
import type { EntityId, MergeConflict } from '../types';
import { registerRebaseAdapter, passThroughAdapter, type RebaseAdapter } from './registry';
import { checkOverwrite, findNode, ok, removeConflict, skip } from './helpers';
import { indexSceneNodes, type SceneNodeIndex } from './node-index';

/**
 * Rebase adapters for the scene tree (`ProjectSnapshot.sceneNodes`):
 * structural commands that reference fixtures/groups by id.
 */

// ── Payloads ─────────────────────────────────────────────────────────────────

interface DeleteNodesPayload { nodeIds: EntityId[] }
interface GroupNodesPayload { nodeIds: EntityId[]; linkIds?: EntityId[]; groupId: EntityId; groupName: string }
interface UngroupNodesPayload { groupId: EntityId }
interface MoveNodesPayload { nodeIds: EntityId[]; parentId: EntityId | null; index: number }
interface RenameNodePayload { nodeId: EntityId; oldName: string; newName: string }
interface AddLinksPayload { groupId: EntityId; fixtureIds: EntityId[]; index: number }
interface LinkPayload { groupId: EntityId; fixtureId: EntityId }

// ── Adapters ─────────────────────────────────────────────────────────────────

/**
 * `DeleteNodes`: drop ids that no longer exist; with `previous`, keep nodes
 * a collaborator modified meanwhile (`remove-modify`). Skip if nothing is left.
 */
export const deleteNodesAdapter: RebaseAdapter = (payload: DeleteNodesPayload, { current, previous }) => {
  const conflicts: MergeConflict[] = [];
  // One walk per tree and call instead of one per deleted id.
  const nodes = indexSceneNodes(current.sceneNodes);
  const previousNodes = previous ? indexSceneNodes(previous.sceneNodes) : undefined;
  const nodeIds = (payload.nodeIds ?? []).filter((id) => {
    const node = nodes.get(id);
    if (!node) return false;
    const before = previousNodes ? previousNodes.get(id) : undefined;
    const conflict = removeConflict(before, node, id, [id]);
    if (conflict) conflicts.push(conflict);
    return !conflict;
  });
  if (nodeIds.length === 0) return skip(payload, 'nodes to delete no longer exist or were modified remotely', conflicts);
  return ok({ ...payload, nodeIds }, conflicts);
};

/**
 * `GroupNodes`: group only nodes that still exist (the new group is placed
 * where the first remaining node is). Skip if none is left.
 */
export const groupNodesAdapter: RebaseAdapter = (payload: GroupNodesPayload, { current }) => {
  const nodes = indexSceneNodes(current.sceneNodes);
  const nodeIds = (payload.nodeIds ?? []).filter(id => nodes.get(id));
  if (nodeIds.length === 0) return skip(payload, 'nodes to group no longer exist');
  // Set membership = `includes` (both SameValueZero), without a scan per link.
  const kept = new Set(nodeIds);
  const linkIds = payload.linkIds?.filter(id => kept.has(id));
  return ok(linkIds ? { ...payload, nodeIds, linkIds } : { ...payload, nodeIds });
};

/** True when `id` is a group in the indexed tree. */
const isGroupId = (nodes: SceneNodeIndex, id: EntityId) => nodes.get(id)?._type === 'group';

/** True when `id` is a fixture in the indexed tree. */
const isFixtureId = (nodes: SceneNodeIndex, id: EntityId) => {
  const node = nodes.get(id);
  return !!node && node._type !== 'group';
};

/** `AddLinks`: link only fixtures that still exist; skip if the group or all fixtures are gone. */
export const addLinksAdapter: RebaseAdapter = (payload: AddLinksPayload, { current }) => {
  const nodes = indexSceneNodes(current.sceneNodes);
  if (!isGroupId(nodes, payload.groupId)) return skip(payload, `group ${payload.groupId} no longer exists`);
  const fixtureIds = (payload.fixtureIds ?? []).filter(id => isFixtureId(nodes, id));
  if (fixtureIds.length === 0) return skip(payload, 'fixtures to link no longer exist');
  return ok({ ...payload, fixtureIds });
};

/** `RemoveLink` / `MakePrimary`: skip if the group or the fixture is gone. */
export const linkAdapter: RebaseAdapter = (payload: LinkPayload, { current }) => {
  // Two single lookups: plain walks are cheaper than building an index.
  if (findNode(current.sceneNodes, payload.groupId)?._type !== 'group') return skip(payload, `group ${payload.groupId} no longer exists`);
  const fixture = findNode(current.sceneNodes, payload.fixtureId);
  if (!fixture || fixture._type === 'group') return skip(payload, `fixture ${payload.fixtureId} no longer exists`);
  return ok(payload);
};

/** `UngroupNodes`: skip if the group no longer exists. */
export const ungroupNodesAdapter: RebaseAdapter = (payload: UngroupNodesPayload, { current }) => {
  const node = findNode(current.sceneNodes, payload.groupId);
  if (node?._type !== 'group') return skip(payload, `group ${payload.groupId} no longer exists`);
  return ok(payload);
};

/**
 * `MoveNodes`: move only nodes that still exist; skip if none is left or the
 * target group was deleted. The index is clamped on replay.
 */
export const moveNodesAdapter: RebaseAdapter = (payload: MoveNodesPayload, { current }) => {
  if (payload.parentId != null && findNode(current.sceneNodes, payload.parentId)?._type !== 'group') {
    return skip(payload, `target group ${payload.parentId} no longer exists`);
  }
  const nodes = indexSceneNodes(current.sceneNodes);
  const nodeIds = (payload.nodeIds ?? []).filter(id => nodes.get(id));
  if (nodeIds.length === 0) return skip(payload, 'nodes to move no longer exist');
  return ok({ ...payload, nodeIds });
};

/**
 * `RenameNode`: skip if the node is gone; a concurrent remote rename to a
 * different name is a conflict (local wins). `oldName` becomes the current name.
 */
export const renameNodeAdapter: RebaseAdapter = (payload: RenameNodePayload, { current }) => {
  const node: SerializedNode | undefined = findNode(current.sceneNodes, payload.nodeId);
  if (!node) return skip(payload, `node ${payload.nodeId} no longer exists`);
  const conflicts: MergeConflict[] = [];
  checkOverwrite(payload.oldName, payload.newName, node.name, payload.nodeId, [payload.nodeId, 'name'], conflicts);
  return ok({ ...payload, oldName: node.name }, conflicts);
};

// ── Registration ─────────────────────────────────────────────────────────────

/** Register all scene-tree adapters. */
export function registerSceneAdapters(): void {
  // Adds new subtrees with fresh ids at the root → replay as recorded.
  registerRebaseAdapter('AddFixtures', passThroughAdapter);
  registerRebaseAdapter('DeleteNodes', deleteNodesAdapter);
  registerRebaseAdapter('GroupNodes', groupNodesAdapter);
  registerRebaseAdapter('UngroupNodes', ungroupNodesAdapter);
  registerRebaseAdapter('MoveNodes', moveNodesAdapter);
  registerRebaseAdapter('RenameNode', renameNodeAdapter);
  registerRebaseAdapter('AddLinks', addLinksAdapter);
  registerRebaseAdapter('RemoveLink', linkAdapter);
  registerRebaseAdapter('MakePrimary', linkAdapter);
}

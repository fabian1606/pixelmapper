import type { Fixture } from '~/utils/engine/core/fixture';
import { commandFromPayload, type ReplayContext } from '~/components/engine/commands/serializable-command';
import { getLiveOpConfig, type LiveContext } from '~/stores/live-bus-store';
import type { ProjectStatePort, ReplayableChange } from '~/utils/sync/project-state-port';
import { handleRestoreMarker } from '~/utils/sync/remote-restore';
import { serialTouchedFixtures } from '~/utils/sync/snapshot-doc/serial-touched';
import type { SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { runSliced } from '~/utils/sync/snapshot-doc/yield-task';

/**
 * `ProjectStatePort` over the engine store (ADR 0004 §3.2): the same snapshot
 * apply and command / live-op replay registry that loading a project uses.
 */

/** What the engine store provides to build the port. */
export interface EngineStatePortHost {
  /** Doc of the live project (`LiveDoc.capture`). */
  captureDoc(): SnapshotDoc;
  /** Replace the live project (`applyProjectDoc`). */
  applyDoc(doc: SnapshotDoc): void;
  /** One slice of parsing `doc` ahead of `applyDoc` (`LiveDoc.prepare`); true when done. */
  prepareDoc?(doc: SnapshotDoc, deadline: number): boolean;
  /** One slice of rebuilding stale fragments ahead of `captureDoc` (`LiveDoc.prewarm`); true when done. */
  prewarmDoc?(deadline: number): boolean;
  /**
   * Fixtures a replayed command may have changed (null = unknown). Live-ops
   * hint the store themselves (`triggerCanvasSync` / `markChannelsDirty`).
   */
  noteChanged(fixtures: readonly Fixture[] | null): void;
  /** Context for command factories. */
  replayContext(): ReplayContext;
  /** The engine store (live-op handlers mutate it). */
  engineStore: LiveContext['engineStore'];
}

/**
 * Minimal `LiveContext` for replaying live-ops without a realtime channel:
 * only the engine store is needed, awareness fields stay empty.
 */
export function createReplayLiveContext(engineStore: LiveContext['engineStore']): LiveContext {
  return {
    cursors: new Map(),
    remoteSelections: new Map(),
    remoteEditingModifier: new Map(),
    remoteEditSteps: new Map(),
    remoteCameras: new Map(),
    triggerCursorUpdate: () => {},
    triggerSelectionUpdate: () => {},
    triggerEditingModifierUpdate: () => {},
    triggerEditStepUpdate: () => {},
    triggerCameraUpdate: () => {},
    displayNameOf: () => '',
    colorOf: () => '',
    engineStore,
  };
}

/**
 * Replay one change: restore markers first (they schedule a reload from the
 * server instead of changing the state), then the history command registry,
 * then live-ops. `noteChanged` receives what a replayed command changed.
 */
export function replayChange(
  change: ReplayableChange,
  ctx: ReplayContext,
  liveCtx: LiveContext,
  noteChanged?: (fixtures: readonly Fixture[] | null) => void,
): boolean {
  if (handleRestoreMarker(change.type)) return true;
  const cmd = commandFromPayload(change.type, change.payload as object, ctx);
  if (cmd) {
    try {
      cmd.execute();
    }
    finally {
      // Also after a failed execute: it may have changed part of the state.
      noteChanged?.(serialTouchedFixtures(cmd));
    }
    return true;
  }
  const liveOp = getLiveOpConfig(change.type);
  if (!liveOp) return false;
  liveOp.apply(change.payload, change.userId ?? '', liveCtx, '');
  return true;
}

/** Build the port. `capture` returns an immutable doc (never aliases live objects). */
export function createEngineStatePort(host: EngineStatePortHost): ProjectStatePort {
  const liveCtx = createReplayLiveContext(host.engineStore);
  return {
    capture: () => host.captureDoc(),
    apply: doc => host.applyDoc(doc),
    prepare: async (doc) => {
      if (host.prepareDoc) await runSliced(deadline => host.prepareDoc!(doc, deadline));
    },
    prewarm: async () => {
      if (host.prewarmDoc) await runSliced(deadline => host.prewarmDoc!(deadline));
    },
    replay: change => replayChange(change, host.replayContext(), liveCtx, f => host.noteChanged(f)),
  };
}

import { defineStore } from 'pinia';
import { ref, reactive, shallowRef, computed, watch, markRaw, triggerRef, toRaw } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import type { ModifierInstance } from '~/utils/engine/types';
import { EffectEngine } from '~/utils/engine/engine';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { useHistory, setPersistenceHooks, lastSeenSequenceNumber, clearHistory, onHistoryApplied, persistChange } from '~/components/engine/composables/use-history';
import { useConnectionsStore } from '~/stores/connections-store';
import {
  TYPE_INTENSITY_BIN, TYPE_INTENSITY_FACTORS, TYPE_OVERRIDES_BIN, TYPE_HIGHLIGHT_BIN,
  buildModifiersBin, buildEffectsBin, ModifiersPacketMemo,
} from '~/utils/connectors/binary-encoder';
import { EngineSync, touchedFixturesOf } from '~/stores/engine-sync/engine-sync';
import { FixtureIndex } from '~/stores/engine-sync/fixture-index';
import { ChangeFeed, type ChangeCursor } from '~/stores/engine-sync/change-feed';
import { coveredFixtures, indexGroupsById } from '~/stores/engine-sync/selection-cover';
import { FixtureListIndex } from '~/utils/engine/fixture-list-index';
import type { Effect } from '~/utils/effects/types';
import { cloneEffect, cloneEffects } from '~/utils/effects/defaults';
import { applyEffectGradients } from '~/utils/effects/gradient-bake';
import { sidebarPatternGroups } from '~/utils/effects/pattern';
import type { EffectChange } from '~/utils/effects/effect-identity';
import {
  SET_EFFECT_COMMAND_TYPE,
  buildEffectEditCommand,
  setEffectCommandFromPayload,
  type EffectsHost,
} from '~/components/engine/commands/set-effect-command';
import {
  deserializeProject,
  IncompatibleProjectError,
  type ProjectParts,
  type ProjectSnapshot,
  type RestoredProject,
} from '~/utils/engine/serialize';
import { commandFromPayload, type ReplayContext } from '~/components/engine/commands/serializable-command';
import { useLiveModeStore } from '~/stores/live-mode-store';
import { useControllerStore } from '~/stores/controller-store';
import { SetModifiersCommand } from '~/components/engine/commands/set-modifiers-command';
import { cloneModifiers } from '~/utils/engine/modifiers';
import { buildHighlightSlots, encodeHighlight } from '~/utils/engine/highlight-overlay';
import { encodeOverrides } from '~/utils/engine/overrides';
import { createFlushThrottle, createMicrotaskCoalescer } from '~/utils/engine/dispatch-scheduling';
import { buildIntensityMap, encodeIntensityFactors, IntensityMapBuilder, type GroupLevel, type IntensityMap } from '~/utils/engine/intensity';
import { createOutputRouter, type OutputRouter } from '~/utils/engine/output-router';
import type { Connector } from '@pixelmapper/extension-api';
import { getManifest, loadWasm, resolve as resolvePlugin, resolveErrors } from '~/utils/plugins/plugin-store';
import { BUILTIN_PLUGINS } from '~/utils/plugins/builtin-index';
import { registerCommand } from '~/components/engine/commands/serializable-command';
// Side-effect import — registers 'connector.add' / 'connector.remove' /
// 'connector.update' factories so the tail replay can recreate connector
// mutations on project load even before any UI page has been visited.
// Side-effect import — registers the 'SetChannelRange' factory so per-channel
// range edits replay correctly on project load.
import '~/components/engine/commands/set-channel-range-command';
import '~/components/engine/commands/set-fixture-kind-config-command';
// Composite (operations transactions) replay registration (ADR 0002 §4.3).
import '~/components/engine/commands/composite-command';
// Side-effect import — registers all live-op handlers (section.setActive,
// preset-ops, etc.) so getLiveOpConfig() resolves during tail replay even
// before any live-mode UI component has been mounted.
import '~/composables/live-ops/index';
// Side-effect import — registers the preset / layer replay commands
// (SetActivePreset, SetActiveLayers, …) for tail replay before any preset UI mounts.
import '~/components/engine/commands/preset-commands';
import { resetFixtureChannels, applyPreset } from '~/components/engine/composables/preset-apply';
import {
  useLiveBusStore,
  setPersistHook,
  setPersistAckHook,
  setPersistProjectId,
  enqueuePersist,
  flushPersistQueue,
  flushPersistWal,
  clearPersistQueue,
  getPersistQueueSnapshot,
  hasPendingCommandPersist,
  getLiveOpConfig,
  type LiveContext,
} from '~/stores/live-bus-store';
import { isNetworkError, isOnline, reportNetworkFailure, reportNetworkSuccess } from '~/utils/sync/connectivity';
import { createRetryScheduler } from '~/utils/sync/retry-scheduler';
import { resolveUnauthorized } from '~/utils/auth/session-recovery';
import { endSession } from '~/utils/account/sign-out';
import { registerOpenProjectCloser } from '~/utils/account/session-teardown';
import { dropForeignCopyForOpen } from '~/utils/account/foreign-cache';
import { createEngineHost, getAccountPolicy } from '#platform';
import type { GlobalFunctionType, GlobalFunctionConfig, StrobeConfig, BlindConfig } from '~/utils/live/types';
import { parseHexColor } from '~/utils/engine/color-math';
import { trace } from '~/utils/perf';
import { getProjectStore } from '~/utils/persistence/project-store';
import { saveSnapshot as saveServerSnapshot, type RemoteClient } from '~/utils/sync/remote-api';
import { createSnapshotSaveDedupe } from '~/utils/sync/snapshot-content-hash';
import { LiveDoc } from '~/utils/sync/snapshot-doc/live-doc';
import { serialTouchedFixtures } from '~/utils/sync/snapshot-doc/serial-touched';
import { KEEPALIVE_MAX_BYTES, snapshotRequestJson } from '~/utils/sync/snapshot-doc/server-body';
import type { SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { runSliced, SLICE_MS, yieldTask } from '~/utils/sync/snapshot-doc/yield-task';
import type { ProjectStatePort } from '~/utils/sync/project-state-port';
import { createEngineStatePort } from '~/utils/sync/engine-state-port';
import { readLocalProject } from '~/utils/sync/open-project';
import { openFromLocal, openFromServer, type OpenResult } from '~/utils/sync/open-flow';
import { startProjectSession, type ProjectSession } from '~/utils/sync/project-session';
import { setRemoteRestoreHandler } from '~/utils/sync/remote-restore';
import { installUnloadHandlers } from '~/utils/sync/unload-handlers';
import { resolveCurrentUserId } from '~/utils/sync/current-user';
import { ensureLegacyWalMigrated } from '~/utils/sync/legacy-wal';
import { liveHub, type SignatureFrame } from '~/utils/extensions/live-hub';
import { getExtension } from '~/utils/extensions/registry';
import { extensionsReady } from '~/utils/extensions/loader';
import { getKind } from '~/utils/kinds/kind-host';
import {
  addRequirements, extensionDataOwners, missingRequirements, recomputeRequirements, requirementsOfCommand, requirementsToOpen,
  type MissingRequirement, type ProjectRequirement, type RequiresSources,
} from '~/utils/extensions/requires';
import semver from 'semver';
import '~/components/engine/commands/set-extension-data-command';
// Side-effect imports — register the patch commands (plan M4) for tail replay.
import '~/components/engine/commands/add-fixture-command';
import '~/components/engine/commands/update-dmx-command';
import '~/components/engine/commands/set-fixture-mode-command';
import { rebaseFixturePatchObservation, reportExternalFixturePatchChanges } from '~/utils/extensions/fixture-patch-observer';
import { bumpModelTick } from '~/utils/extensions/model-tick';
import { notify } from '~/composables/use-notifications';
import { isBuiltinHash } from '~/utils/plugins/builtin-index';

/** The group class, bound once (module transforms may turn each import read into a getter call). */
const Group = FixtureGroup;

/**
 * Appends the fixtures of `nodes` (depth first, sidebar order) to `out`.
 * Module-level (no closure per call): it runs on every tree trigger, i.e.
 * every history step, over up to ~333k fixtures.
 */
function collectFlatFixtures(nodes: readonly SceneNode[], out: Fixture[]): void {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node instanceof Group) collectFlatFixtures(node.children, out);
    else out.push(node as Fixture);
  }
}

export const useEngineStore = defineStore('engine', () => {
  const savedPresets = ref<Preset[]>([]);
  const selectedPresetId = ref<string | null>(null);
  /**
   * Active layer assignments next to `selectedPresetId` (preset-layers plan
   * §2.3). Replaced, never mutated in place; changed only through the layer
   * activation entry points (`layer-activation.ts`) and project load.
   */
  const activeLayers = shallowRef<LayerAssignment[]>([]);
  /** Press-and-hold flash stack. Each entry = one held flash trigger. Top wins. */
  const flashStack = ref<Array<{ key: string; presetId: string }>>([]);
  /** The preset actually rendering: top of flash stack, or the latched base preset. */
  const effectivePresetId = computed<string | null>(() => flashStack.value.at(-1)?.presetId ?? selectedPresetId.value);

  /** Global overwrite stack (highest priority). Top entry's effect is visible. */
  type OverwriteEntry = {
    key: string;
    type: GlobalFunctionType;
    config: GlobalFunctionConfig;
  };
  const overwriteStack = ref<OverwriteEntry[]>([]);
  const effectiveOverwrite = computed(() => overwriteStack.value.at(-1) ?? null);

  /**
   * One snapshot of the "clean" channel state, captured the moment the stack
   * goes from empty → non-empty. Restored when the stack returns to empty.
   * Per-entry snapshots cannot work because removing a non-top entry would
   * leave the stack-top entry's snapshot referencing already-overwritten state.
   */
  type ChannelSnap = { stepValues: number[]; stepsCount: number; isPlaying: boolean };
  let baseSnapshot: Map<string, ChannelSnap> | null = null;
  /** Effects at the moment the overwrite stack became non-empty. */
  let baseEffectsSnapshot: Effect[] | null = null;

  /** Strobe needs a timer to alternate dimmer values. Only the top-of-stack strobe is active. */
  let strobeTimer: ReturnType<typeof setInterval> | null = null;
  let strobePhase = false;

  function _stopStrobeTimer() {
    if (strobeTimer != null) { clearInterval(strobeTimer); strobeTimer = null; }
    strobePhase = false;
  }

  /** Snapshot ALL channels — an overwrite preset can touch any channel type. */
  function _captureBaseSnapshot(): Map<string, ChannelSnap> {
    const snap = new Map<string, ChannelSnap>();
    for (const f of flatFixtures.value) {
      for (let i = 0; i < f.channels.length; i++) {
        const ch = f.channels[i]!;
        snap.set(`${f.id}:${i}`, {
          stepValues: [...ch.chaserConfig.stepValues],
          stepsCount: ch.chaserConfig.stepsCount,
          isPlaying: ch.chaserConfig.isPlaying,
        });
      }
    }
    return snap;
  }

  /** Puts the effects back to the state before the overwrites. */
  function _restoreEffectsSnapshot(snap: Effect[]) {
    setEffects(cloneEffects(snap));
  }

  function _restoreBaseSnapshot(snap: Map<string, ChannelSnap>) {
    for (const f of flatFixtures.value) {
      for (let i = 0; i < f.channels.length; i++) {
        const key = `${f.id}:${i}`;
        const entry = snap.get(key);
        if (entry) {
          const cfg = f.channels[i]!.chaserConfig;
          cfg.stepValues = [...entry.stepValues];
          cfg.stepsCount = entry.stepsCount;
          cfg.isPlaying = entry.isPlaying;
        }
      }
    }
  }

  /** Flatten a channel to a single static step value, stopping any running chaser. */
  function _setStaticValue(ch: { chaserConfig: { stepValues: number[]; stepsCount: number; isPlaying: boolean } }, value: number) {
    ch.chaserConfig.stepValues[0] = value;
    ch.chaserConfig.stepsCount = 1;
    ch.chaserConfig.isPlaying = false;
  }

  function _findOverwritePreset(type: GlobalFunctionType): Preset | undefined {
    const isMatch = (p: Preset) => p.type === 'overwrite' && p.overwriteTarget === type;
    const activeId = effectivePresetId.value;
    if (activeId) {
      // Prefer an overwrite tied to the active preset's variant family.
      const byId = new Map(savedPresets.value.map(p => [p.id, p]));
      let rootId = activeId;
      for (let i = 0; i < 16; i++) {
        const cur = byId.get(rootId);
        if (!cur?.basePresetId) break;
        rootId = cur.basePresetId;
      }
      const related = savedPresets.value.find(
        p => (p.id === rootId || p.basePresetId === rootId) && isMatch(p)
      );
      if (related) return related;
    }
    // Fall back to a standalone (top-level) overwrite preset for this target,
    // which applies globally regardless of the active preset.
    return savedPresets.value.find(p => !p.basePresetId && isMatch(p));
  }

  /** Apply the current top-of-stack overwrite to channels (start strobe timer if needed). */
  function _applyTopOverwrite() {
    _stopStrobeTimer();
    const top = overwriteStack.value.at(-1);
    if (!top) return;
    const fixtures = flatFixtures.value;

    const overwritePreset = _findOverwritePreset(top.type);
    if (overwritePreset) {
      // Blackout everything first so an overwrite is a clean slate: only the
      // channels/effects the override preset defines should be lit, everything
      // else goes to zero (not the previously-played preset's look).
      // Movement channels (PAN/TILT/…) are excluded — overwrites should not
      // snap moving heads to 0.
      const MOVEMENT_TYPES = new Set(['PAN', 'PAN_CONTINUOUS', 'TILT', 'TILT_CONTINUOUS', 'PANTILT_SPEED']);
      for (const f of fixtures) {
        for (const ch of f.channels) {
          if (MOVEMENT_TYPES.has(ch.type)) continue;
          ch.chaserConfig.stepValues = [0];
          ch.chaserConfig.stepsCount = 1;
          ch.chaserConfig.activeEditStep = 0;
          ch.chaserConfig.isPlaying = false;
        }
      }
      // Use the exact same code path as the preset Play button so the result
      // matches what the user programmed (type-checks snapshots, sets base
      // values, rebuilds the effects); the overwrite starts without effects.
      setEffects(applyPreset(overwritePreset, fixtures, []));
      return;
    }

    if (top.type === 'blackout') {
      for (const f of fixtures) {
        // Prefer killing the dimmer (scales all colors). Fixtures without a
        // dimmer have no master intensity, so zero their COLOR channels instead.
        const hasDimmer = f.channels.some(ch => ch.role === 'DIMMER');
        for (const ch of f.channels) {
          if (hasDimmer ? ch.role === 'DIMMER' : ch.role === 'COLOR') {
            _setStaticValue(ch, 0);
          }
        }
      }
    } else if (top.type === 'blind') {
      const cfg = top.config as BlindConfig;
      const rgb = parseHexColor(cfg.color ?? '#ffffff') ?? { r: 255, g: 255, b: 255 };
      for (const f of fixtures) {
        for (const ch of f.channels) {
          if (ch.role === 'DIMMER') _setStaticValue(ch, 255);
          else if (ch.type === 'RED')   _setStaticValue(ch, rgb.r);
          else if (ch.type === 'GREEN') _setStaticValue(ch, rgb.g);
          else if (ch.type === 'BLUE')  _setStaticValue(ch, rgb.b);
        }
      }
    } else if (top.type === 'strobe') {
      const cfg = top.config as StrobeConfig;
      const hz = cfg.beatSync
        ? (engine.globalBpm.value / 60) * (cfg.beatDivision ?? 8)
        : (cfg.frequency ?? 8);
      const halfPeriodMs = Math.max(10, 500 / Math.max(0.1, hz));
      const tick = () => {
        strobePhase = !strobePhase;
        const v = strobePhase ? 255 : 0;
        for (const f of fixtures) {
          for (const ch of f.channels) {
            if (ch.role === 'DIMMER') _setStaticValue(ch, v);
          }
        }
        flushEngineOutput();
      };
      tick();
      strobeTimer = setInterval(tick, halfPeriodMs);
    }
  }

  function pressOverwrite(key: string, type: GlobalFunctionType, config: GlobalFunctionConfig) {
    // If the same key is already on the stack (e.g. missed release after a
    // dropped pointer event), remove it first so the new press is fresh.
    const existingIdx = overwriteStack.value.findIndex(e => e.key === key);
    const wasEmpty = overwriteStack.value.length === 0;
    if (existingIdx !== -1) overwriteStack.value.splice(existingIdx, 1);
    if (wasEmpty) {
      baseSnapshot = _captureBaseSnapshot();
      baseEffectsSnapshot = cloneEffects(effects.value);
    }
    overwriteStack.value.push({ key, type, config });
    if (baseSnapshot) _restoreBaseSnapshot(baseSnapshot);
    if (baseEffectsSnapshot) _restoreEffectsSnapshot(baseEffectsSnapshot);
    _applyTopOverwrite();
    flushEngineOutput();
  }

  function releaseOverwrite(key: string) {
    const idx = overwriteStack.value.findIndex(e => e.key === key);
    if (idx === -1) return;
    overwriteStack.value.splice(idx, 1);
    _stopStrobeTimer();
    if (overwriteStack.value.length === 0) {
      if (baseSnapshot) _restoreBaseSnapshot(baseSnapshot);
      if (baseEffectsSnapshot) _restoreEffectsSnapshot(baseEffectsSnapshot);
      baseSnapshot = null;
      baseEffectsSnapshot = null;
    } else {
      // Restore base first so a different overwrite type (e.g. strobe → blind)
      // doesn't leak the previous overwrite's values into untouched channels.
      if (baseSnapshot) _restoreBaseSnapshot(baseSnapshot);
      if (baseEffectsSnapshot) _restoreEffectsSnapshot(baseEffectsSnapshot);
      _applyTopOverwrite();
    }
    flushEngineOutput();
  }

  /**
   * Ends every overwrite and restores the state from before them. With
   * `flush: false` nothing is output yet, so a caller that changes more state
   * right after (Stop all) sends a single frame instead of a flash of the
   * restored look.
   */
  function clearOverwriteStack(opts: { flush?: boolean } = {}) {
    _stopStrobeTimer();
    if (overwriteStack.value.length > 0) {
      if (baseSnapshot) _restoreBaseSnapshot(baseSnapshot);
      if (baseEffectsSnapshot) _restoreEffectsSnapshot(baseEffectsSnapshot);
    }
    overwriteStack.value.splice(0);
    baseSnapshot = null;
    baseEffectsSnapshot = null;
    if (opts.flush !== false) flushEngineOutput();
  }

  // Engine host of this platform (ADR 0005 D4: web = worker, desktop = native in P5).
  const engine = markRaw(new EffectEngine(createEngineHost()));
  /** Connector output sinks → engine host (ADR 0005 D2); started in `initEngine`. */
  let outputRouter: OutputRouter | null = null;

  // Base BPM (what tap-tempo writes) and speed multiplier (set by speed buttons).
  // Effective globalBpm = baseBpm * speedMultiplier. multiplier === 0 = freeze.
  const baseBpm = ref(120);
  const speedMultiplier = ref(1);
  function setSpeedMultiplier(m: number) {
    speedMultiplier.value = m;
  }

  // Legacy modifier list (plan D2): still rendered by the engine, but always
  // empty after a load (D10) and no longer edited by the UI.
  const modifiers = ref<import('~/utils/engine/types').ModifierInstance[]>([]);

  // ── Effects (effect-editor plan §2.1) ─────────────────────────────────────
  /**
   * Motion + texture per category and fixture set. Replaced immutably (never
   * mutated in place): every write goes through `setEffects`, which rebuilds
   * the effects packet.
   */
  const effects = shallowRef<Effect[]>([]);
  /** Bumped whenever the effects packet changes (dispatched in a microtask, see *Packet dispatch*). */
  const effectLayersRevision = ref(0);
  /** Editor drag preview (one effect swapped in the packet only; no history, not saved). */
  let effectPreview: Effect | null = null;

  /**
   * Replaces the effect list (no history) and refreshes the engine packets.
   * The chasers' common cycle travels in the effects packet (the engine
   * derives it per member channel); only baked step gradients rewrite
   * chaser values here.
   */
  function setEffects(next: Effect[]): void {
    effects.value = next;
    const touched = new Set<Fixture>();
    bakeEffectGradients(touched);
    if (touched.size > 0) markChannelsDirty(touched);
    rebuildEffectsPacket();
    markEngineDirty();
  }

  /** Read/write port for `SetEffectCommand` (local edits and replay). */
  const effectsHost: EffectsHost = {
    getEffects: () => effects.value,
    setEffects,
  };

  /**
   * Shows `effect` in place of the effect with its id while a drag runs (null
   * ends the preview). Commit the drag with one `SetEffect` on release
   * (`commitEffectChanges`) using the drag-start snapshot as `before`.
   */
  function previewEffect(effect: Effect | null): void {
    if (!effect && !effectPreview) return;
    effectPreview = effect ? cloneEffect(effect) : null;
    // A dragged gradient line / stop shows live.
    const touched = new Set<Fixture>();
    bakeEffectGradients(touched);
    if (touched.size > 0) markChannelsDirty(touched);
    rebuildEffectsPacket();
  }

  /**
   * Bakes step gradients into the chasers' step values (with the drag
   * preview swapped in) when effects change; `touched` collects the
   * fixtures whose values changed. The flush re-bakes them for moved or
   * edited members (`EngineSync`).
   */
  function bakeEffectGradients(touched: Set<Fixture>): void {
    const effectsNow = engineEffects();
    if (!effectsNow.some(e => e.gradients?.length)) return;
    // The gradients' fixtures in flat order (all the bake reads or writes).
    const members = inFlatOrder(sync.membersOf(effectsNow, true));
    const ids = new Set<string | number>();
    applyEffectGradients(effectsNow, members, ids);
    if (ids.size === 0) return;
    for (const f of members) if (ids.has(f.id)) touched.add(f);
  }

  /**
   * Executes the changes of one finished action (e.g. a split from
   * `resolveEffectForEdit` plus the edit) as one undo step.
   */
  function commitEffectChanges(changes: readonly EffectChange[], description = 'Edit Effect'): void {
    effectPreview = null;
    const cmd = buildEffectEditCommand(effectsHost, changes, description);
    if (cmd) useHistory().execute(cmd);
    else rebuildEffectsPacket();
  }

  // ── Extensions: project dependencies + project-level data (ADR D20, §5.8) ──
  /** Extensions the project cannot be opened without. */
  const requires = ref<ProjectRequirement[]>([]);
  /** Holder of project-level namespaced extension data. */
  const projectExtension = reactive<{ extensionData?: Record<string, Record<string, unknown>> }>({});

  /** Host lookups for the requires rules. */
  const requiresSources: RequiresSources = {
    extensionVersion: id => getExtension(id)?.manifest.version,
    kindOwner: (kindId) => {
      const k = getKind(kindId);
      return k ? { extensionId: k.extensionId, required: k.def.requiredWhenUsed !== false } : undefined;
    },
  };

  /** What the fixtures contribute to `requires`: their kind ids and extension data owners. */
  interface FixtureRequirementInputs { kinds: Set<string | undefined>; owners: Set<string> }
  /** Interned (kind, data owners) signatures of fixtures (`requiresIndex` keys). */
  const requirementSignatures = new Map<string, number>();
  /** Signature number of a fixture's requirement inputs. */
  function requirementKey(f: Fixture): number {
    let sig = f.kind?.id ?? '';
    if (f.extensionData) sig += `|${[...extensionDataOwners([f.extensionData])].join('|')}`;
    let key = requirementSignatures.get(sig);
    if (key === undefined) requirementSignatures.set(sig, key = requirementSignatures.size);
    return key;
  }
  /**
   * The fixtures' requirement inputs, rebuilt only when the list changed or
   * a changed fixture (change feed) has other kind / data owners: snapshot
   * captures (several per save) no longer pass over every fixture.
   */
  let requiresIndex: { index: FixtureListIndex<Fixture, FixtureRequirementInputs>; changes: ChangeCursor } | null = null;

  /** Recomputes `requires` from the state (snapshot writes); returns removed ids. */
  function recomputeRequires(): string[] {
    const liveStore = useLiveModeStore();
    requiresIndex ??= {
      index: new FixtureListIndex<Fixture, FixtureRequirementInputs>((list) => {
        // One pass over the fixtures: distinct kind ids and data owners.
        const kinds = new Set<string | undefined>();
        const maps: Record<string, Record<string, unknown>>[] = [];
        let lastKind: string | undefined | null = null;
        for (let i = 0; i < list.length; i++) {
          const f = list[i]!;
          const kind = f.kind?.id;
          if (kind !== lastKind) {
            kinds.add(kind);
            lastKind = kind;
          }
          if (f.extensionData) maps.push(f.extensionData);
        }
        return { kinds, owners: extensionDataOwners(maps) };
      }, requirementKey),
      changes: modelChanges.subscribe(),
    };
    const fromFixtures = requiresIndex.index.get(toRaw(flatFixtures.value), currentIndex().version, requiresIndex.changes.take());
    // Owners in the former order: project data, fixtures (list order), widgets.
    const owners = extensionDataOwners([projectExtension.extensionData]);
    for (const id of fromFixtures.owners) owners.add(id);
    const widgetMaps: (Record<string, Record<string, unknown>> | undefined)[] = [];
    for (const p of liveStore.pages) for (const w of p.widgets) widgetMaps.push(w.extensionData);
    for (const id of extensionDataOwners(widgetMaps)) owners.add(id);
    const { next, removed } = recomputeRequirements(requires.value, {
      fixtureKinds: fromFixtures.kinds,
      extensionDataOwners: owners,
    }, requiresSources);
    // Unchanged list: keep the ref quiet (the project scope reads it).
    if (!sameRequirements(requires.value, next)) requires.value = next;
    return removed;
  }

  /** True when both requirement lists hold the same entries in the same order. */
  function sameRequirements(a: readonly ProjectRequirement[], b: readonly ProjectRequirement[]): boolean {
    return a.length === b.length && a.every((r, i) => r.id === b[i]!.id && r.version === b[i]!.version);
  }

  /**
   * Adds the extensions a persisted command depends on. A new requirement
   * is written to a snapshot right away so clients opening the project see
   * it before replaying the command (ADR §5.10 gate).
   */
  function noteCommandRequirements(commandType: string, payload: object) {
    const ids = requirementsOfCommand(commandType, payload, requiresSources,
      id => getFixtureById(id)?.kind?.id);
    if (ids.length === 0) return;
    const next = addRequirements(requires.value, ids, requiresSources);
    if (next.length === requires.value.length) return;
    requires.value = next;
    void triggerSaveSnapshotInternal().catch(err => console.warn('[engine] requires snapshot failed:', err));
  }
  engine.modifiers = modifiers.value;

  const sceneNodes = shallowRef<SceneNode[]>([]);
  const selectedIds = shallowRef<Set<string | number>>(new Set());

  const globalBases = ref<Record<string, number>>({
    RED: 0,
    GREEN: 0,
    BLUE: 0,
    DIMMER: 0,
  });

  /** Every fixture of the tree in sidebar order (a new array per tree trigger, as before). */
  const flatFixtures = computed(() => {
    const result: Fixture[] = [];
    collectFlatFixtures(sceneNodes.value, result);
    return result;
  });

  const currentElapsed = ref(0);

  // ── Fixture index (id → fixture, fixture → flat index) ────────────────────

  /** Lookup index of `flatFixtures`, rebuilt only when the list content changed. */
  const fixtureIndex = new FixtureIndex();

  /** The index of the current flat list (reading it tracks `flatFixtures` in computeds). */
  function currentIndex(): FixtureIndex {
    fixtureIndex.update(flatFixtures.value);
    return fixtureIndex;
  }

  /** The first fixture with `id` (as `flatFixtures.find(f => f.id === id)`), O(1). */
  function getFixtureById(id: string | number): Fixture | undefined {
    return currentIndex().byId(id);
  }

  /** Flat (layout) index of `fixture` (as `flatFixtures.indexOf`), O(1); -1 when absent. */
  function fixtureIndexOf(fixture: Fixture): number {
    return currentIndex().indexOf(toRaw(fixture));
  }

  /** Groups of the tree by id, per flat list array (a new one per tree trigger). */
  let groupIndex: { list: readonly Fixture[]; groups: Map<string | number, FixtureGroup[]> } | null = null;
  /** Last `coveredBy` result (readers ask repeatedly for the same selection). */
  let coveredMemo: { list: readonly Fixture[]; ids: ReadonlySet<string | number>; out: Fixture[] } | null = null;

  /**
   * Fixtures of the flat list covered by `ids` (selected themselves, through
   * an ancestor group or a group they are linked into), in flat order: the
   * same list as `flatFixtures.filter(f => isCoveredBySelection(f, ids))`,
   * in proportion to the covered fixtures (`engine-sync/selection-cover.ts`).
   * Reading it tracks `flatFixtures`. The result is shared: do not mutate it.
   */
  function coveredBy(ids: ReadonlySet<string | number>): Fixture[] {
    const list = flatFixtures.value;
    const index = currentIndex();
    if (coveredMemo && coveredMemo.list === list && coveredMemo.ids === ids) return coveredMemo.out;
    if (groupIndex?.list !== list) groupIndex = { list, groups: indexGroupsById(sceneNodes.value) };
    const out = coveredFixtures(ids, index, groupIndex.groups);
    coveredMemo = { list, ids, out };
    return out;
  }

  /** `fixtures` in flat list order (absent ones dropped). */
  function inFlatOrder(fixtures: Iterable<Fixture>): Fixture[] {
    const index = currentIndex();
    const out: [number, Fixture][] = [];
    for (const f of fixtures) {
      const i = index.indexOf(f);
      if (i >= 0) out.push([i, f]);
    }
    return out.sort((a, b) => a[0] - b[0]).map(e => e[1]);
  }

  /**
   * Coarse change signal of the fixture model's channel values (chaser
   * configs are plain objects, not reactive). Bumped synchronously by every
   * `markChannelsDirty`, `flushEngineOutput` / `triggerCanvasSync` call and
   * by every history step, i.e. at the moments a deep `reactive()` config
   * used to notify. UI that derives values from `chaserConfig` reads it.
   */
  const channelValuesTick = ref(0);

  /**
   * Model change feed (engine-sync/change-feed.ts): the same notes as the
   * save path's, for derived state updated per change (canvas records,
   * view-switch heights). Unlike `liveDoc`, unknown notes always count.
   */
  const modelChanges = new ChangeFeed();

  // ── Universe tracking ─────────────────────────────────────────────────────

  /**
   * Fixtures by universe (from `startAddress`, list order), recomputed when
   * the fixture list or the patch changed (not on moves).
   */
  const fixturesByUniverse = computed(() => {
    void patchRevision.value;
    // A new Map per change as before, copied from an index that is rebuilt
    // only when the list or a changed fixture's universe changed.
    return new Map(universeLists.get(flatFixtures.value, currentIndex().version, universeChanges.take()));
  });

  /** Fixtures by start universe, kept across list arrays (see `FixtureListIndex`). */
  const universeLists = new FixtureListIndex<Fixture, Map<number, Fixture[]>>((list) => {
    const map = new Map<number, Fixture[]>();
    for (const fixture of list) {
      const u = fixture.universe;
      const at = map.get(u);
      if (at) at.push(fixture);
      else map.set(u, [fixture]);
    }
    return map;
  }, f => f.universe);
  /** Model changes since the last `fixturesByUniverse` run. */
  const universeChanges = modelChanges.subscribe();

  /** Universe numbers currently used by fixtures, as a Set (O(1) `has`). */
  const usedUniverseSet = computed(() => new Set(fixturesByUniverse.value.keys()));

  /** Universe numbers currently used by fixtures (derived from startAddress), ascending. */
  const usedUniverses = computed(() => Array.from(usedUniverseSet.value).sort((a, b) => a - b));

  /** Total number of 512-channel universes the engine buffer can hold. */
  const totalUniverses = computed(() => {
    return Math.max(1, Math.ceil(engine.dmxBuffer.length / 512));
  });

  /** Length of the latest preview's DMX (set in `onPreview`; the engine itself is `markRaw`). */
  const bufferLength = ref(512);
  /** Incremented on every preview — lets fader computeds track individual DMX byte changes. */
  const bufferRevision = ref(0);

  const reactiveTotalUniverses = computed(() => {
    return Math.max(1, Math.ceil(bufferLength.value / 512));
  });

  // ── Binary packet cache + revision counters ───────────────────────────────

  /**
   * Incremental layout / channels sync (engine-sync/engine-sync.ts): what
   * changed since the last sync becomes delta packets (0x1C / 0x1B), a
   * changed fixture list or patch a full packet (0x14 / 0x15). Its first
   * sync always sends full packets, so the engine never gets a 0-byte
   * payload.
   */
  // ── Save path: per-fixture fragments (utils/sync/snapshot-doc) ──────────
  // Every hint the engine sync receives (and the model writes it makes
  // itself) also marks the fixtures' cached serialization stale, so saving
  // re-serializes only what changed (`LiveDoc`).
  const liveDoc = new LiveDoc({
    parts: () => projectParts(),
    fixtures: () => flatFixtures.value,
  });
  /** Notes changed fixtures for the save path and the change feed (no argument = unknown). */
  function noteModel(fixtures?: readonly Fixture[] | ReadonlySet<Fixture> | null): void {
    liveDoc.note(fixtures);
    modelChanges.note(fixtures);
  }

  const sync = new EngineSync({
    fixtures: () => flatFixtures.value,
    cycleEffects: () => effects.value,
    gradientEffects: () => engineEffects(),
    globalBases: () => globalBases.value,
    withId: key => currentIndex().withId(key),
    onModelWrite: fixtures => noteModel(fixtures),
  });
  let modifiersPacket: Uint8Array = new Uint8Array(0);
  /** Effects packet (0x17), framed; empty list until the first rebuild. */
  let effectsPacket: Uint8Array = buildEffectsBin([], []);
  /** Plugin table (index → hash) of the current modifiers packet. */
  let modifierPlugins: string[] = [];

  const layoutRevision   = ref(0);
  /** Bumped when the DMX patch or a channel list changed (intensity / highlight slots, universes). */
  const patchRevision = ref(0);
  const channelsRevision = ref(0);
  const effectsRevision  = ref(0);

  /**
   * Recipe preview (preset picker hover): one instance replaced in the engine
   * packet only — not saved, not synced to collaborators, no history.
   */
  let modifierPreview: ModifierInstance | null = null;

  /** The modifiers the engine renders (with the preview swapped in). */
  function engineModifiers(): ModifierInstance[] {
    const p = modifierPreview;
    return p ? modifiers.value.map(m => (m.id === p.id ? p : m)) : modifiers.value;
  }

  /**
   * Id maps and resolved distributions of the modifiers packet, reused while
   * the layout and patch revisions stay (a slider preview re-encodes without
   * re-ranking every fixture).
   */
  const modifiersMemo = new ModifiersPacketMemo();
  /** `modifiersMemo` for the current fixtures and revisions. */
  const modifiersMemoNow = () => modifiersMemo.at(flatFixtures.value, `${layoutRevision.value}:${patchRevision.value}`);

  /** Rebuilds the modifiers packet (dispatched in a microtask of this task). */
  function rebuildModifiersPacket(): void {
    ({ packet: modifiersPacket, plugins: modifierPlugins } = trace('packet.modifiers', () =>
      buildModifiersBin(engineModifiers(), flatFixtures.value, getManifest, modifiersMemoNow())));
    effectsRevision.value++;
  }

  /** The effects the engine renders (with the drag preview swapped in). */
  function engineEffects(): Effect[] {
    const p = effectPreview;
    return p ? effects.value.map(e => (e.id === p.id ? p : e)) : effects.value;
  }

  /**
   * Rebuilds the effects packet (dispatched in a microtask of this task).
   * Chaser cycles come from the committed effects (a drag preview restarts
   * the steps only once committed, as before).
   */
  function rebuildEffectsPacket(): void {
    const list = engineEffects();
    const committed = effects.value;
    const preview = effectPreview;
    const cycleSource = (e: Effect): Effect | null => (preview && e === preview ? committed.find(c => c.id === e.id) ?? null : e);
    // Pattern groups (sidebar order) only feed pattern segments.
    const groups = list.some(e => e.motion.items.some(m => m.kind === 'pattern')) ? sidebarPatternGroups(sceneNodes.value) : [];
    const index = currentIndex();
    effectsPacket = trace('packet.effects', () => buildEffectsBin(list, flatFixtures.value, groups, {
      indexOf: id => index.lastIndexOfId(id),
      get: (id) => {
        const i = index.lastIndexOfId(id);
        return i === undefined ? undefined : index.at(i);
      },
    }, cycleSource));
    effectLayersRevision.value++;
  }

  /** Shows `m` on the fixtures in place of the instance with its id (null ends the preview). */
  function setModifierPreview(m: ModifierInstance | null): void {
    if (!m && !modifierPreview) return;
    modifierPreview = m ? JSON.parse(JSON.stringify(m)) as ModifierInstance : null;
    rebuildModifiersPacket();
  }

  // ── Override layer ────────────────────────────────────────────────────────

  /**
   * Priority 1 (highest): Manual channel overrides from the Simple Desk.
   * Key = 0-based buffer index, value = 0–255. Applied by the engine onto its
   * final output (packet 0x19, ADR 0005 D1); every write replaces the Map,
   * which schedules the dispatch. Future layers (programmer, background)
   * will be inserted below this.
   */
  const overrideMap = shallowRef(new Map<number, number>());

  /** SSR-safe accessor — Pinia hydration can strip Map objects to undefined. */
  function getOverrideMap(): Map<number, number> {
    return overrideMap.value ?? new Map();
  }

  /**
   * Latest final output frame exactly as the engine produced it (overrides
   * and highlight included, ADR 0005 D1). Read-only preview for faders,
   * connectors and the 3D view: the main thread never modifies it.
   */
  let outputBuffer = new Uint8Array(0);
  /** Accessor for the latest output frame (not reactive — use bufferRevision). */
  function getOutputBuffer(): Uint8Array { return outputBuffer; }

  /**
   * Flush any queued, unsent pushChange commands. Set inside loadProject when
   * persistence hooks are wired up. Call from drag-end / unmount / beforeunload
   * to ensure no commands are lost in the settle window.
   */
  let commitPendingChanges: () => Promise<void> = async () => {};
  function commitPendingPersistence() { return commitPendingChanges(); }
  /**
   * Force an immediate snapshot save (flush persist queue + save-snapshot).
   * Used by the public patch share so the shared link reflects current state.
   * No-op until a project is loaded (hooks wired in loadProject).
   */
  function saveSnapshotNow() { return triggerSaveSnapshotInternal(); }
  /** Builds the current project snapshot (export); null before a project is loaded. */
  let snapshotBuilder: (() => SnapshotDoc) | null = null;
  function currentSnapshot() { return snapshotBuilder?.() ?? null; }

  // ── Time-triggered snapshot persistence ───────────────────────────────────
  // The snapshot captures all "live" state that has no dedicated Command
  // (BPM, direct channel mutations, in-flight modifier params, etc.). It is
  // the safety net that bounds how stale a reload can be. Triggered by:
  //   - 10s of idle after the last dirty mark, OR
  //   - 30s hard cap during continuous editing.
  let engineDirty = false;
  let snapshotInFlight = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let hardCapTimer: ReturnType<typeof setTimeout> | null = null;
  let persistenceHooksReady = false;
  let triggerSaveSnapshotInternal: () => Promise<void> = async () => {};
  const SNAPSHOT_IDLE_MS = 10_000;
  const SNAPSHOT_HARDCAP_MS = 30_000;
  /** Retries a failed snapshot autosave with backoff / on reconnect (ADR 0004 D9). */
  const snapshotRetry = createRetryScheduler(() => { void flushSnapshotIfDirty(); });

  /**
   * Run a snapshot save requested outside the timers (history threshold,
   * Cmd+S). Never rejects: a failure keeps the engine dirty and is retried
   * by `snapshotRetry`, so callers that don't await it can't leak rejections.
   */
  async function saveSnapshotSafely(save: () => Promise<void>): Promise<void> {
    if (!isOnline.value) { engineDirty = true; snapshotRetry.deferUntilOnline(); return; }
    try {
      await save();
      snapshotRetry.succeed();
    } catch (err) {
      console.warn('[engine] snapshot save failed:', err);
      engineDirty = true;
      snapshotRetry.fail(err);
    }
  }

  function markEngineDirty() {
    engineDirty = true;
    // The local working copy follows every change (debounced, ADR 0004 §3.1).
    session?.writer.schedule();
    // Pre-wiring (no session / project loading) the flag is reset before the
    // session starts: only edits of the applied project arm the timers.
    if (!persistenceHooksReady) return;
    if (idleTimer != null) clearTimeout(idleTimer);
    idleTimer = setTimeout(flushSnapshotIfDirty, SNAPSHOT_IDLE_MS);
    if (hardCapTimer == null) {
      hardCapTimer = setTimeout(flushSnapshotIfDirty, SNAPSHOT_HARDCAP_MS);
    }
  }

  /** Disarm the server-snapshot autosave (session closed / next load). */
  function stopSnapshotAutosave(): void {
    if (idleTimer != null) { clearTimeout(idleTimer); idleTimer = null; }
    if (hardCapTimer != null) { clearTimeout(hardCapTimer); hardCapTimer = null; }
    snapshotRetry.cancel();
    persistenceHooksReady = false;
    triggerSaveSnapshotInternal = async () => {};
    engineDirty = false;
  }

  async function flushSnapshotIfDirty() {
    if (snapshotInFlight) {
      // Leave dirty=true; whichever timer fires after the in-flight save will retry.
      return;
    }
    if (idleTimer != null) { clearTimeout(idleTimer); idleTimer = null; }
    if (hardCapTimer != null) { clearTimeout(hardCapTimer); hardCapTimer = null; }
    if (!engineDirty) return;
    // Offline (ADR 0004 D9): keep the dirty flag and save once we are back
    // online instead of failing on every idle/hard-cap timer.
    if (!isOnline.value) { snapshotRetry.deferUntilOnline(); return; }
    engineDirty = false;
    snapshotInFlight = true;
    try {
      await triggerSaveSnapshotInternal();
      snapshotRetry.succeed();
    } catch (err) {
      console.warn('[engine] time-triggered snapshot failed:', err);
      engineDirty = true;
      // Backoff retry (or retry on reconnect when the failure was the network).
      snapshotRetry.fail(err);
    } finally {
      snapshotInFlight = false;
    }
  }

  /**
   * Bumped on every in-place write of `overrideMap` (the Map is mutated,
   * not copied: a fader tick costs O(1), not O(overrides)); readers are
   * notified with `triggerRef`.
   */
  let overridesRevision = 0;

  /** Writes the override Map in place and notifies readers and the dispatch. */
  function touchOverrides(): void {
    overridesRevision++;
    triggerRef(overrideMap);
  }

  function setOverride(bufferIndex: number, value: number) {
    const map = overrideMap.value ?? (overrideMap.value = new Map());
    map.set(bufferIndex, Math.max(0, Math.min(255, Math.round(value))));
    touchOverrides();
  }

  function clearOverride(bufferIndex: number) {
    const cur = overrideMap.value;
    if (!cur?.has(bufferIndex)) return;
    cur.delete(bufferIndex);
    touchOverrides();
  }

  function clearAllOverrides() {
    overrideMap.value = new Map();
    clearHighlight();
    resetFixtureChannels(flatFixtures.value);
    // Channels and effects are cleared, so no layer is on any more. No
    // transition (everything is wiped in this same frame); the other clients
    // get `layers.set`, so their assignments and lit buttons follow.
    if (activeLayers.value.length > 0) {
      activeLayers.value = [];
      persistChange('SetActiveLayers', { assignments: [] });
      const liveBus = useLiveBusStore();
      if (!liveBus.isApplyingRemote()) liveBus.dispatch('layers.set', { assignments: [] });
    }
    // Route the effects clear through history so it's pushed to the change
    // log and survives reloads (otherwise the SetEffect that created an
    // effect would be replayed on load). One undo step for all effects.
    commitEffectChanges(effects.value.map(e => ({ effectId: e.id, before: e, after: null })), 'Clear all');
  }

  function clearUniverseOverrides(universe: number) {
    const start = (universe - 1) * 512;
    const end = start + 512;
    const cur = overrideMap.value;
    if (!cur) return;
    let changed = false;
    for (const key of [...cur.keys()]) {
      if (key >= start && key < end) { cur.delete(key); changed = true; }
    }
    if (changed) touchOverrides();
  }

  // ── Highlight layer ───────────────────────────────────────────────────────

  /**
   * Fixtures currently blinking white (identify on the rig); not persisted.
   * The engine blinks them on top of its output (packet 0x1A, ADR 0005 D1);
   * the slots are rebuilt on dispatch when the set or the patch changes.
   */
  const highlightedFixtureIds = shallowRef(new Set<string | number>());

  /** The 0x1A payload for the highlighted fixtures in the current patch. */
  function buildHighlightPayload(ids: ReadonlySet<string | number>): Uint8Array {
    return encodeHighlight(ids.size === 0 ? [] : buildHighlightSlots(flatFixtures.value.filter(f => ids.has(f.id))));
  }

  /** True when every one of `fixtures` is highlighted. */
  function isHighlighted(fixtures: Fixture[]): boolean {
    return fixtures.length > 0 && fixtures.every(f => highlightedFixtureIds.value.has(f.id));
  }

  /** Starts (or, when all are already highlighted, stops) the highlight of `fixtures`. */
  function toggleHighlight(fixtures: Fixture[]) {
    const stop = isHighlighted(fixtures);
    const next = new Set(highlightedFixtureIds.value);
    for (const f of fixtures) stop ? next.delete(f.id) : next.add(f.id);
    highlightedFixtureIds.value = next;
  }

  function clearHighlight() {
    if (highlightedFixtureIds.value.size > 0) highlightedFixtureIds.value = new Set();
  }

  // ── Master / group dimmers (intensity layer) ──────────────────────────────

  /** Rig-wide intensity 0..1 (master dimmer fader); not persisted. */
  const masterLevel = ref(1);
  /** Group dimmer faders by target key (`group:<id>` / `fixture:<id>`); not persisted. */
  const groupLevels = shallowRef(new Map<string, GroupLevel>());
  // The intensity packet is re-sent when the levels or the patch change
  // (compared on dispatch, see *Packet dispatch*).

  function setMasterLevel(level: number) {
    masterLevel.value = Math.min(1, Math.max(0, level));
  }

  /** Sets one group dimmer (the last fader moved on a target wins). */
  function setGroupLevel(key: string, fixtureIds: readonly (string | number)[], level: number) {
    const next = new Map(groupLevels.value);
    next.set(key, { fixtureIds: [...fixtureIds], level: Math.min(1, Math.max(0, level)) });
    groupLevels.value = next;
  }

  /** Drops all group dimmers (project load: their targets belong to the old patch). */
  function clearGroupLevels() {
    if (groupLevels.value.size > 0) groupLevels.value = new Map();
  }

  /**
   * Intensity map (0x18: every intensity slot → its class = the set of
   * group dimmers covering its fixture) of the current patch and group
   * membership; rebuilt only when one of them changed. A fader tick only
   * sends the class factors (0x1D), independent of the channel count.
   */
  let intensityMap: IntensityMap | null = null;
  /** Map without slots (nothing dimmed); class 0 only. */
  const EMPTY_INTENSITY_MAP: IntensityMap = buildIntensityMap([], []);
  /** Patch revision and group membership (key → fixture ids) of `intensityMap`. */
  let intensityMapPatch = -1;
  let intensityMapGroups: [string, readonly (string | number)[]][] = [];

  /**
   * The map without group dimmers (what the master fader needs), built ahead
   * in idle slices while nothing is dimmed, for the patch revision and
   * fixture list it was built from: the first master tick below full then
   * sends it instead of building it (an O(channels) pass, ~100 ms at 1M
   * channels in WebKit). Rebuilt after patch changes, `INTENSITY_PREWARM_MS`
   * after the last one.
   */
  let prewarmedIntensity: { patch: number; list: readonly Fixture[]; map: IntensityMap } | null = null;
  /** Debounce timer / running build of `prewarmedIntensity`. */
  let intensityPrewarmTimer: ReturnType<typeof setTimeout> | null = null;
  let intensityPrewarmRunning = false;
  const INTENSITY_PREWARM_MS = 1500;

  /** True when `prewarmedIntensity` matches the current patch and fixture list. */
  function prewarmedIntensityCurrent(): boolean {
    return !!prewarmedIntensity && prewarmedIntensity.patch === patchRevision.value && prewarmedIntensity.list === flatFixtures.value;
  }

  /** Schedules the idle build of the no-group map unless it is current or under way. */
  function scheduleIntensityPrewarm(): void {
    if (prewarmedIntensityCurrent() || intensityPrewarmRunning) return;
    if (intensityPrewarmTimer != null) clearTimeout(intensityPrewarmTimer);
    intensityPrewarmTimer = setTimeout(() => {
      intensityPrewarmTimer = null;
      void prewarmIntensity();
    }, INTENSITY_PREWARM_MS);
  }

  /** Builds the no-group map in slices; dropped when the patch or list changes meanwhile. */
  async function prewarmIntensity(): Promise<void> {
    if (prewarmedIntensityCurrent() || intensityPrewarmRunning) return;
    const patch = patchRevision.value;
    const list = flatFixtures.value;
    intensityPrewarmRunning = true;
    try {
      const builder = new IntensityMapBuilder(list, []);
      while (!builder.step(performance.now() + SLICE_MS)) {
        await yieldTask();
        if (patchRevision.value !== patch || flatFixtures.value !== list) return;
      }
      prewarmedIntensity = { patch, list, map: builder.result() };
    }
    finally {
      intensityPrewarmRunning = false;
    }
    // A change during the build: the next dispatch schedules again.
  }

  /** True when the group dimmers cover other fixtures than `intensityMap` was built for. */
  function groupMembershipChanged(levels: ReadonlyMap<string, GroupLevel>): boolean {
    if (levels.size !== intensityMapGroups.length) return true;
    let i = 0;
    for (const [key, g] of levels) {
      const [k, ids] = intensityMapGroups[i++]!;
      if (k !== key) return true;
      if (ids === g.fixtureIds) continue;
      if (ids.length !== g.fixtureIds.length) return true;
      for (let j = 0; j < ids.length; j++) if (ids[j] !== g.fixtureIds[j]) return true;
    }
    return false;
  }

  // ── Dispatch state ────────────────────────────────────────────────────────

  // Extension scope views re-project when the (mostly non-reactive) model changes.
  watch([layoutRevision, channelsRevision, sceneNodes], bumpModelTick);

  const clockEpoch = ref(Date.now());
  function setClockEpoch(ms: number) { clockEpoch.value = ms; engine.postEpoch(ms); }
  /** Nudges the beat grid onto a tap at `tapMs` (wall clock); presets keep running, no jump. */
  function alignBeat(tapMs: number = Date.now()) { engine.postBeatAlign(tapMs); }
  /** Effective beats (base × speed) since the epoch at `nowMs`, as rendered. */
  function beatTimeAt(nowMs: number = Date.now()): number { return engine.beatTimeAt(nowMs); }
  /** Base beats (the music, incl. tap nudges) since the epoch at `nowMs`. */
  function baseBeatAt(nowMs: number = Date.now()): number { return engine.clockAt(nowMs).baseBeat; }
  /** Speed time (ms, scaled by the multiplier) at `nowMs` — time-mode modifier phase. */
  function speedTimeAt(nowMs: number = Date.now()): number { return engine.clockAt(nowMs).speedTimeMs; }

  /** True once `initEngine` was called (flushes are dispatched from then on). */
  let initialized = false;
  /** Engine wiring started by `initEngine` (null until the first call). */
  let initPromise: Promise<void> | null = null;
  let lastDispatchedEffects  = -1;
  let lastDispatchedEffectLayers = -1;
  /** (master level, group levels Map) of the last intensity factors packet (null = never sent). */
  let lastIntensityFactors: [number, ReadonlyMap<string, GroupLevel>] | null = null;
  /** Override Map and its revision of the last overrides packet (null = never sent). */
  let lastOverrides: ReadonlyMap<number, number> | null = null;
  let lastOverridesRevision = -1;
  /** Highlight set and patch revision of the last highlight packet (null = never sent). */
  let lastHighlightIds: ReadonlySet<string | number> | null = null;
  let lastHighlightLayout = -1;
  /** True once the engine is ready: from then on changes are dispatched. */
  let dispatchReady = false;
  /** Modifiers packet bytes last queued for dispatch (unchanged bytes are not re-sent). */
  let modifiersBuiltFor: { layout: number; empty: boolean } | null = null;

  /**
   * Syncs the model into the engine packets: layout and chasers of the
   * fixtures changed since the last sync (hinted, else all compared; see
   * `EngineSync`), the effects packet when the layout or an effect member's
   * timing changed, the modifiers packet when the layout or the modifiers
   * changed. Revisions bump as before: `layoutRevision` when the layout
   * changed, `channelsRevision` on every call. Dispatch happens in the
   * caller's flush or the microtask (`dispatchChanged`).
   *
   * Any caller that mutates fixtures must invoke this through
   * `flushEngineOutput` / `markChannelsDirty` (with the changed fixtures
   * when known): the model is not reactive.
   */
  function rebuildLayoutAndChannels(): void {
    const result = trace('sync.all', () => sync.syncAll());
    // Bases, effect cycles or gradients may have rewritten values.
    if (result.channelsSent) channelValuesTick.value++;
    if (result.patchChanged) {
      patchRevision.value++;
      // A fixture id may have changed in place.
      fixtureIndex.invalidate();
    }
    if (result.layoutChanged) layoutRevision.value++;
    channelsRevision.value++;
    if (result.layoutChanged || result.effectMembers) rebuildEffectsPacket();
    // Modifiers (legacy, usually none): rebuilt while any exist, else once.
    // An empty list's packet does not depend on the fixtures.
    const empty = modifiers.value.length === 0 && !modifierPreview;
    if (!empty || !modifiersBuiltFor || !modifiersBuiltFor.empty) {
      const built = trace('packet.modifiers', () => buildModifiersBin(engineModifiers(), flatFixtures.value, getManifest, modifiersMemoNow()));
      modifiersBuiltFor = { layout: layoutRevision.value, empty };
      if (!sameBytes(built.packet, modifiersPacket) || built.plugins.join() !== modifierPlugins.join()) {
        ({ packet: modifiersPacket, plugins: modifierPlugins } = built);
        effectsRevision.value++;
      }
    }
    ensurePluginsLoaded(modifierPlugins);
    resolveUnknownPlugins(modifiers.value);
  }

  /** True when two packets have equal bytes. */
  function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /**
   * Sends plugin modules the worker does not have yet. When a module arrives
   * the worker re-prepares instances that were disabled for lack of it.
   */
  function ensurePluginsLoaded(hashes: string[]): void {
    for (const hash of hashes) {
      if (engine.hasPlugin(hash)) continue;
      void loadWasm(hash).then((wasm) => {
        if (wasm && !engine.hasPlugin(hash)) engine.loadPlugin(hash, wasm);
      });
    }
  }

  /**
   * Resolves plugins referenced by modifiers whose manifest is unknown here
   * (shared projects, live collaboration). The modifiers packet skips such
   * instances; once a plugin resolves the packet is rebuilt.
   */
  function resolveUnknownPlugins(list: readonly import('~/utils/engine/types').ModifierInstance[]): void {
    for (const m of list) {
      // Known, or already failed (no retry storm on every flush).
      if (getManifest(m.plugin) || resolveErrors.value.has(m.plugin)) continue;
      void resolvePlugin(m.plugin).then((known) => {
        if (known) flushEngineOutput();
      });
    }
  }

  /**
   * Start the engine wiring once (idempotent): wait for WASM, then install
   * watchers, plugin hooks and the microtask packet dispatch. Returns the same promise to
   * every caller, so `loadProject` can await it before applying a project.
   * MUST NOT touch project state (scene, presets, modifiers, pages, bases,
   * BPM): it may finish after a project was applied.
   */
  const initEngine = (): Promise<void> => {
    if (typeof window === 'undefined') return Promise.resolve();
    initialized = true;
    initPromise ??= startEngine();
    return initPromise;
  };

  /** Body of `initEngine` (runs once). */
  async function startEngine(): Promise<void> {
    // Engine failures (missing/stale WASM, ABI mismatch, rejected packets)
    // must be visible: otherwise the output just stays black. A fatal one
    // may already have happened before this ran.
    engine.onFailure = (failure) => {
      notify({
        variant: failure.fatal ? 'error' : 'warning',
        title: failure.fatal ? 'Render engine unavailable' : 'Render engine error',
        description: failure.message,
      }, failure.fatal ? 0 : 10000);
    };
    if (engine.failure.value) engine.onFailure(engine.failure.value);

    // Wait for the engine host before setting up watchers and packet dispatch
    await engine.ready;

    const history = useHistory();
    const connectionsStore = useConnectionsStore();
    const liveStore = useLiveModeStore();

    // Clear overwrite stack on page switch (avoids stuck overwrite after navigation).
    watch(() => liveStore.activePageId, () => {
      overwriteStack.value.splice(0);
    });

    // Sync UI trigger on history undo/redo. Also re-flush the engine pipeline
    // since the deep-watcher rebuilds are gone — without an explicit flush
    // here, undoing a fixture/effect change wouldn't propagate to WASM.
    // Fixtures the applied commands touched (`touchedFixtures()`), so the
    // flush compares only those; a command without it = unknown = all.
    let historyTouched: Set<Fixture> | null = new Set();
    let historyNoted = false;
    onHistoryApplied((_origin, command) => {
      historyNoted = true;
      // Save path: the fixtures whose serialization the command may have changed.
      const serialTouched = serialTouchedFixtures(command);
      liveDoc.note(serialTouched);
      const touched = touchedFixturesOf(command);
      // Change feed: everything the command may have changed (both hints).
      modelChanges.note(serialTouched && touched ? [...serialTouched, ...touched] : null);
      // Value readers follow a history step synchronously when it may have
      // changed values (unknown commands, or touched fixtures whose chasers
      // differ from the last sync), as a deep reactive config notified.
      if (!touched || sync.valuesChanged(touched)) channelValuesTick.value++;
      if (!touched) historyTouched = null;
      else if (historyTouched) for (const f of touched) historyTouched.add(f);
    });
    watch(() => history.version.value, () => {
      triggerRef(sceneNodes);

      // History undo/redo replaces the effects array entirely in SetModifiersCommand
      if (engine.modifiers !== modifiers.value) {
        modifiers.value.splice(0, modifiers.value.length, ...engine.modifiers);
        engine.modifiers = modifiers.value;
      }

      // A version bump without an applied command (history cleared) = unknown.
      const hint = historyNoted ? historyTouched : null;
      historyTouched = new Set();
      historyNoted = false;
      flushEngineOutput(hint ?? undefined);
    });

    // No default/demo fixtures: the engine never seeds or replaces project
    // state. Every route that shows the engine loads a project, and a load may
    // already have applied its snapshot while WASM was still starting (fast
    // local open, ADR 0004 D1) — seeding here overwrote that project.

    // Initial packet build for whatever state is present. Subsequent
    // rebuilds happen explicitly from `_doFlush()` (preset/flash/color paths),
    // `markChannelsDirty()` (drag paths), or direct callers of
    // `flushEngineOutput()` (fixture add/remove/move/address-edit, undo/redo,
    // project load). The two old deep watchers on `flatFixtures` have been
    // replaced with these explicit calls to avoid the Vue dependency-traversal
    // cost on every channel mutation.
    rebuildLayoutAndChannels();

    // Global bases are baked into unprogrammed channels by every sync
    // (`EngineSync`); a change of the bases re-bakes and re-sends every channel.
    // Save path: bases reach the model only through `bakeBase`, which reports
    // every fixture it changed (`onModelWrite`), so this unknown hint is not one.
    watch(globalBases, () => liveDoc.whileApplying(() => markChannelsDirty()), { deep: true });

    // Tempo layers to the worker: base tempo (the music) and the speed
    // multiplier separately — the engine switches speed on the next common beat.
    watch(baseBpm, (bpm) => engine.postBpm(bpm));
    watch(speedMultiplier, (m) => engine.postSpeed(m));

    // Effective BPM (base × multiplier, 0 → freeze) for preview math and chasers on the main thread.
    watch([baseBpm, speedMultiplier], ([base, mult]) => {
      engine.globalBpm.value = base * mult;
    });

    // Built-in modifier plugins are loaded up front so adding one is instant.
    ensurePluginsLoaded(BUILTIN_PLUGINS.map(p => p.hash));

    // Plugin runtime events: errors disable the instance in the worker; tell the user.
    engine.isTrustedPlugin = isBuiltinHash;
    engine.onPluginEvent = (ev) => {
      if (ev.type === 'plugin-error') {
        notify({ variant: 'error', title: 'Modifier stopped', description: ev.message });
      }
      else if (import.meta.dev) {
        console.info(`[plugin ${ev.hash.slice(7, 15)}] ${ev.message}`);
      }
    };
    engine.onRespawn = (suspended) => {
      notify({
        variant: 'warning',
        title: 'Engine restarted',
        description: suspended.length > 0
          ? `The render engine stopped responding. ${suspended.length} generated modifier(s) were suspended.`
          : 'The render engine stopped responding and was restarted.',
      });
    };

    /** The last fixture with `id` (as a `Map` built over the list), O(1) via the store index. */
    const lastFixtureWithId = (id: string | number): Fixture | undefined => {
      const index = currentIndex();
      const i = index.lastIndexOfId(id);
      return i === undefined ? undefined : index.at(i);
    };
    // Live-value hub (extension API): per-frame address lookups go through
    // the store index (rebuilt only when the fixture list changes).
    liveHub.configure({
      resolveChannelAddress(fixtureId, channelIndex) {
        const fixture = lastFixtureWithId(fixtureId);
        const ch = fixture?.channels[channelIndex];
        return fixture && ch ? fixture.startAddress + ch.addressOffset : null;
      },
      // Extensions get the music: base tempo and base beat.
      beatSource: nowMs => ({ bpm: baseBpm.value, beatTime: engine.clockAt(nowMs).baseBeat }),
      // Signature tuples are read by the worker; fixtures map to their layout
      // group index (position in flatFixtures).
      requestSignatures(targets, generation) {
        const index = currentIndex();
        const ids = { scalar: 0, rgb: 1, panTilt: 2 } as const;
        const flat = new Uint32Array(targets.length * 2);
        targets.forEach((t, i) => {
          flat[i * 2] = index.lastIndexOfId(t.fixtureId) ?? 0xffffffff;
          flat[i * 2 + 1] = ids[t.signature];
        });
        engine.requestSignatures(flat, generation);
      },
    });
    // Group indexes change with the layout.
    watch(layoutRevision, () => liveHub.refreshSignatureRequests());

    // Engine output (ADR 0005 D2/D3): connectors with a running sink are
    // served by the engine host itself (web: in the worker, every frame,
    // independent of this thread). Everything else reads previews: the
    // latest frame, at most once per display frame (dropped, not queued,
    // while the main thread is busy). Frames are final (overrides and
    // highlight are applied in the engine, D1) and never modified here.

    // Connector output sinks → engine host; sink status back onto connectors.
    outputRouter?.stop();
    outputRouter = createOutputRouter({
      // shallowReactive list: the instances are not unwrapped at runtime.
      connectors: () => connectionsStore.connectors as unknown as readonly Connector[],
      setSinks: sinks => engine.setSinks(sinks),
      supportsSink: spec => engine.supportsSink(spec),
    });

    // Preview consumers: faders / address grid (`bufferRevision` +
    // `getOutputBuffer`), live hub, live bus, agent screenshots, and the
    // legacy connectors (`sendFrame` / `onEngineState`, not real-time).
    engine.onPreview = (dmx: Uint8Array, elapsedMs: number, signatures?: SignatureFrame) => {
      bufferLength.value = dmx.length;
      bufferRevision.value++;
      currentElapsed.value = elapsedMs;
      // dmx comes from a transferred ArrayBuffer — owned by us, safe to keep
      // (a view on it, typed as ArrayBuffer-backed; no copy, no change).
      outputBuffer = new Uint8Array(dmx.buffer as ArrayBuffer, dmx.byteOffset, dmx.byteLength);
      // Legacy connectors (those without a running sink).
      const running = outputRouter?.running();
      connectionsStore.sendFrame(outputBuffer, running);
      connectionsStore.notifyEngineState({
        bpm: engine.globalBpm.value,
        elapsedMs,
        beatTime: engine.beatTimeAt(),
        dmxBuffer: outputBuffer,
      }, running);
      // Extension live values (no-op without subscribers).
      liveHub.ingest(outputBuffer, elapsedMs, Date.now(), signatures);
    };
    engine.onSinkEvent = event => outputRouter?.handleEvent(event);

    // Packet dispatch without rAF (ADR 0005 D8): every change of a packet's
    // inputs schedules one coalesced dispatch in a microtask of the same task.
    // Sync watchers see each ref write immediately, wherever it comes from
    // (store actions, watchers, live ops, timers, MIDI handlers).
    watch(
      [layoutRevision, channelsRevision, effectsRevision, effectLayersRevision, masterLevel, groupLevels, overrideMap, highlightedFixtureIds],
      packetDispatch.schedule,
      { flush: 'sync' },
    );
    dispatchReady = true;
    packetDispatch.schedule();
  }

  // ── Packet dispatch (ADR 0005 D8) ─────────────────────────────────────────

  /**
   * Sends every packet whose inputs changed since it was last sent. Runs in
   * a microtask (`packetDispatch`), so all changes of one task go out
   * together, once per packet type, without waiting for a frame.
   */
  function dispatchChanged(): void {
    if (!dispatchReady) return;
    const pr = patchRevision.value;
    const er = effectsRevision.value;
    const xr = effectLayersRevision.value;
    // Layout / channels: full packets and deltas in sync order.
    for (const p of sync.takePackets()) engine.dispatch(p.type, p.payload);
    if (er !== lastDispatchedEffects)  { engine.syncModifiers(modifiersPacket.subarray(5), modifierPlugins); lastDispatchedEffects = er; }
    if (xr !== lastDispatchedEffectLayers) { engine.syncEffects(effectsPacket); lastDispatchedEffectLayers = xr; }

    // Intensity: the map when the patch or the group membership changed,
    // the class factors when a level (or the map) changed.
    const levels = groupLevels.value;
    // Nothing dimmed: every factor is ≥ 1 and the engine's list is empty
    // whatever the map holds, so an empty map stands in for the O(channels)
    // one until a fader leaves full (add / delete stay cheap meanwhile).
    let dimming = !(masterLevel.value >= 1);
    if (!dimming) for (const g of levels.values()) if (!(g.level >= 1)) { dimming = true; break; }
    if (!dimming) {
      if (intensityMap !== EMPTY_INTENSITY_MAP) {
        intensityMap = EMPTY_INTENSITY_MAP;
        engine.dispatch(TYPE_INTENSITY_BIN, EMPTY_INTENSITY_MAP.payload);
        lastIntensityFactors = null;
      }
      // The master fader's map of this patch, ahead of its first move.
      scheduleIntensityPrewarm();
    }
    else if (!intensityMap || intensityMap === EMPTY_INTENSITY_MAP || pr !== intensityMapPatch || groupMembershipChanged(levels)) {
      // Master only (no group dimmer): the map built in idle slices when current.
      const prewarmed = levels.size === 0 && prewarmedIntensityCurrent() ? prewarmedIntensity!.map : null;
      intensityMap = prewarmed ?? trace('packet.intensity-map', () =>
        buildIntensityMap(flatFixtures.value, [...levels].map(([key, g]) => ({ key, fixtureIds: g.fixtureIds }))));
      intensityMapPatch = pr;
      intensityMapGroups = [...levels].map(([key, g]) => [key, g.fixtureIds]);
      engine.dispatch(TYPE_INTENSITY_BIN, intensityMap.payload);
      lastIntensityFactors = null;
    }
    if (!lastIntensityFactors || lastIntensityFactors[0] !== masterLevel.value || lastIntensityFactors[1] !== levels) {
      engine.dispatch(TYPE_INTENSITY_FACTORS, encodeIntensityFactors(intensityMap.classes, masterLevel.value, levels));
      lastIntensityFactors = [masterLevel.value, levels];
    }

    // Fader overrides: every write bumps `overridesRevision`.
    const overrides = getOverrideMap();
    if (overrides !== lastOverrides || overridesRevision !== lastOverridesRevision) {
      engine.dispatch(TYPE_OVERRIDES_BIN, encodeOverrides(overrides));
      lastOverrides = overrides;
      lastOverridesRevision = overridesRevision;
    }

    // Highlight: the set changed, or the patch moved highlighted fixtures.
    const ids = highlightedFixtureIds.value;
    if (ids !== lastHighlightIds || (ids.size > 0 && pr !== lastHighlightLayout)) {
      engine.dispatch(TYPE_HIGHLIGHT_BIN, buildHighlightPayload(ids));
      lastHighlightIds = ids;
      lastHighlightLayout = pr;
    }
  }

  /** One coalesced `dispatchChanged` per task (microtask). */
  const packetDispatch = createMicrotaskCoalescer(dispatchChanged);

  /**
   * Forgets what the engine has (after `engine.reset()`, which starts a
   * blank engine): the next dispatch re-sends every packet. Does not
   * schedule one itself — the caller's flush rebuilds the packets first, so
   * the fresh engine never sees the previous project's packets.
   */
  function invalidateDispatched(): void {
    sync.invalidate();
    lastDispatchedEffects = -1;
    lastDispatchedEffectLayers = -1;
    intensityMap = null;
    lastIntensityFactors = null;
    lastOverrides = null;
    lastOverridesRevision = -1;
    lastHighlightIds = null;
    lastHighlightLayout = -1;
  }

  /**
   * Inner flush: rebuild packets and dispatch them to the engine host.
   * The host renders on its own clock; results come back as previews
   * (`onPreview`) — no render or `sendFrame` here.
   */
  function _doFlush(): void {
    trace('flush.rebuild', rebuildLayoutAndChannels);
    trace('flush.dispatch', dispatchChanged);
  }

  // Leading + trailing throttle: the first call runs immediately (low
  // latency), later calls within one frame window (16 ms) are coalesced into
  // one trailing flush so the last state is always sent without flooding the
  // main thread. Timer-based, not rAF (ADR 0005 D8): rAF stops in a hidden
  // window, which used to stall every flush after the first one.
  const throttledFlush = createFlushThrottle(_doFlush);

  /**
   * Rebuilds and dispatches the engine packets (leading + trailing throttle).
   * `fixtures` = the fixtures changed since the last call (values and / or
   * placement); omit it when unknown (every fixture is compared then).
   */
  function flushEngineOutput(fixtures?: Iterable<Fixture>): void {
    const list = fixtures && !Array.isArray(fixtures) && !(fixtures instanceof Set) ? [...fixtures] : fixtures;
    // Value readers follow only when values may have changed (a drag that
    // moves fixtures leaves them alone, as the former deep reactivity did).
    if (!list || sync.valuesChanged(list)) channelValuesTick.value++;
    sync.hint(list);
    noteModel(list as readonly Fixture[] | ReadonlySet<Fixture> | undefined);
    if (!initialized) return;
    throttledFlush();
  }

  /**
   * `flushEngineOutput` for canvas edits (drags; same `fixtures` hint).
   * `positionsOnly`: the fixtures' positions alone changed (drag frames),
   * so their values are neither compared nor re-sent.
   */
  const triggerCanvasSync = (fixtures?: Iterable<Fixture>, positionsOnly = false) => {
    if (positionsOnly && fixtures) moveFixtures(fixtures);
    else flushEngineOutput(fixtures);
  };

  /** `flushEngineOutput` for fixtures whose positions alone changed (values untouched). */
  function moveFixtures(fixtures: Iterable<Fixture>): void {
    const list = Array.isArray(fixtures) || fixtures instanceof Set ? fixtures : [...fixtures];
    sync.hintMoved(list);
    noteModel(list as readonly Fixture[] | ReadonlySet<Fixture>);
    if (!initialized) return;
    throttledFlush();
  }

  /**
   * Lightweight alternative to triggerCanvasSync for use during continuous
   * drags (e.g. color wheel): syncs only chaser values (a channels delta of
   * `fixtures`, or of every changed fixture when omitted) and bumps
   * `channelsRevision`; the coalesced microtask dispatch sends it at the end
   * of the current task. No layout, effect cycles or gradients (the next
   * flush does those).
   */
  function markChannelsDirty(fixtures?: Iterable<Fixture>): void {
    channelValuesTick.value++;
    // One-shot iterables are read once, for both consumers.
    const list = fixtures && !Array.isArray(fixtures) && !(fixtures instanceof Set) ? [...fixtures] : fixtures;
    sync.hint(list, false);
    noteModel(list as readonly Fixture[] | ReadonlySet<Fixture> | undefined);
    if (!initialized) return;
    // A changed fixture list needs the full sync (layout first).
    if (sync.listChanged()) {
      rebuildLayoutAndChannels();
      return;
    }
    trace('sync.channels', () => sync.syncChannels());
    channelsRevision.value++;
  }

  // ── Project persistence ───────────────────────────────────────────────────

  const currentProjectId = ref<string | null>(null);
  const projectLoading = ref(false);
  /** `offline-unavailable`: a cloud project without local copy opened offline (ADR 0004). */
  const projectError = ref<'unauthorized' | 'error' | 'incompatible' | 'missing-extensions' | 'offline-unavailable' | null>(null);
  /** Extensions a project needs but this client lacks (ADR §5.10 gate). */
  const missingExtensions = ref<MissingRequirement[]>([]);

  // Register SetModifiers replay here to avoid circular imports
  registerCommand('SetModifiers', (payload, _ctx) => {
    const before = cloneModifiers(payload.before ?? []);
    const after  = cloneModifiers(payload.after  ?? []);
    return new SetModifiersCommand(engine, before, after, 'SetModifiers (replay)');
  });

  // SetEffect replay needs the live effect list (same reason as SetModifiers).
  registerCommand(SET_EFFECT_COMMAND_TYPE, (payload, _ctx) => setEffectCommandFromPayload(effectsHost, payload));

  function getReplayContext(): ReplayContext {
    return {
      sceneNodes: sceneNodes.value,
      flatFixtures: flatFixtures.value,
      modifiers: modifiers.value,
      getEffects: () => effects.value,
      setEffects,
      savedPresets: savedPresets.value,
      setSavedPresets: (p) => { savedPresets.value = p; },
      getSelectedPresetId: () => selectedPresetId.value,
      setSelectedPresetId: (id) => { selectedPresetId.value = id; },
      getActiveLayers: () => activeLayers.value,
      setActiveLayers: (next) => { activeLayers.value = next; },
    };
  }

  function applyProjectSnapshot(snapshot: ProjectSnapshot) {
    applyRestored(deserializeProject(snapshot), snapshot.liveControllers ?? []);
  }

  /**
   * Replace the live project with a `SnapshotDoc` (open, rebase): fixtures
   * are parsed from their fragments (which seed the save path's cache);
   * live fixtures whose serialization equals the doc's are kept.
   */
  function applyProjectDoc(doc: SnapshotDoc) {
    const restored = liveDoc.deserialize(doc, true);
    // The full flush of the install says "unknown": the cache is exact here.
    liveDoc.whileApplying(() => applyRestored(restored, doc.head.liveControllers ?? []));
  }

  /** Installs a deserialized project (shared by `applyProjectSnapshot` / `applyProjectDoc`). */
  function applyRestored(restored: RestoredProject, liveControllers: NonNullable<ProjectSnapshot['liveControllers']>) {
    const { sceneNodes: nodes, savedPresets: presets, globalBases: bases, modifiers: legacyModifiers, effects: restoredEffects, livePages, selectedPresetId: restoredPresetId, globalBpm: restoredBpm, clockEpoch: restoredEpoch, activeSectionMembers: restoredSectionMembers, savedPositions: restoredPositions } = restored;
    sceneNodes.value = nodes;
    savedPresets.value = presets;
    globalBases.value = bases;
    // Old modifiers are dropped on load (plan D10): `legacyModifiers` is always [].
    modifiers.value = legacyModifiers;
    engine.modifiers = modifiers.value;
    effectPreview = null;
    effects.value = restoredEffects;
    selectedPresetId.value = restoredPresetId;
    activeLayers.value = restored.activeLayers;
    // Restore global engine state captured in the snapshot (BPM + shared clock).
    // Snapshot stores the base BPM; the persistent `engine.speed` live-op
    // re-applies any latched multiplier.
    baseBpm.value = restoredBpm;
    speedMultiplier.value = 1;
    engine.globalBpm.value = restoredBpm;
    engine.postBpm(restoredBpm);
    engine.postSpeed(1);
    clockEpoch.value = restoredEpoch;
    engine.postEpoch(restoredEpoch);
    triggerRef(sceneNodes);
    // Load live pages SYNCHRONOUSLY so the tail replay (which runs immediately
    // after this in loadProject) sees the pages and can mutate them. Earlier
    // dynamic-import version dropped any tail live-widget commands silently.
    const liveStore = useLiveModeStore();
    liveStore.loadPages(livePages);
    // Restore latched section state so buttons remain lit after reload.
    // loadPages resets activeSectionMembers — this re-populates it from snapshot.
    liveStore.activeSectionMembers = new Map(
      Object.entries(restoredSectionMembers).map(([k, v]) => [k, new Set(v)]),
    );
    liveStore.loadLiveControllers(liveControllers);
    liveStore.loadPositions(restoredPositions);
    requires.value = restored.requires;
    projectExtension.extensionData = restored.extensionData;
    // Reset the worker engine so no stale state from a previous project leaks
    // into the first frames, then dispatch fresh packets.
    engine.reset();
    // The fresh engine has no packets: re-send all of them (incl. intensity,
    // overrides and highlight, which the flush does not rebuild).
    invalidateDispatched();
    flushEngineOutput();
  }

  // ── Local-first open + sync session (ADR 0004 D1, §3) ─────────────────────
  // Open flow, sync engine, working snapshot and unload handling live in
  // `~/utils/sync/*`; the store only wires its state into them.

  /** Session of the open project (null before the first load). */
  let session: ProjectSession | null = null;
  /** Removes the page-lifecycle handlers of the open session. */
  let disposeUnload: (() => void) | null = null;
  /** Bumped by `closeSession`; a load whose generation changed is abandoned. */
  let loadGeneration = 0;
  /** Origin of the open project (`local` = never uploaded, D3). */
  const projectOrigin = ref<'local' | 'cloud' | null>(null);

  /** The live project state to serialize (export, snapshots, working copy). */
  function projectParts(): ProjectParts {
    // Extensions no longer used leave `requires` with this snapshot, so the
    // change log after it contains none of their commands (ADR §5.8).
    const removed = recomputeRequires();
    if (removed.length > 0) console.info('[engine] extensions no longer required:', removed.join(', '));
    const liveStore = useLiveModeStore();
    return {
      sceneNodes: sceneNodes.value,
      savedPresets: savedPresets.value,
      globalBases: globalBases.value,
      modifiers: modifiers.value,
      livePages: liveStore.pages,
      liveControllers: liveStore.liveControllers,
      selectedPresetId: selectedPresetId.value,
      globalBpm: baseBpm.value,
      clockEpoch: clockEpoch.value,
      activeSectionMembers: Object.fromEntries(
        [...liveStore.activeSectionMembers.entries()].map(([k, v]) => [k, [...v]]),
      ),
      savedPositions: liveStore.savedPositions,
      requires: requires.value,
      extensionData: projectExtension.extensionData,
      effects: effects.value,
      activeLayers: activeLayers.value,
    };
  }

  /** Doc of the live project (fragments of unchanged fixtures are reused). */
  function buildSnapshot(): SnapshotDoc {
    return liveDoc.capture();
  }

  /** Live-state port for the sync layer (lazy: needs the store instance). */
  let statePort: ProjectStatePort | null = null;
  function getStatePort(): ProjectStatePort {
    statePort ??= createEngineStatePort({
      captureDoc: buildSnapshot,
      applyDoc: applyProjectDoc,
      prepareDoc: (doc, deadline) => liveDoc.prepare(doc, deadline),
      prewarmDoc: deadline => liveDoc.prewarm(deadline),
      noteChanged: fixtures => noteModel(fixtures),
      replayContext: getReplayContext,
      engineStore: useEngineStore(),
    });
    return statePort;
  }

  /** Extension gate (ADR §5.10): false (and the dialog state) when blocked. */
  function gateRequirements(snapshotRequires: readonly ProjectRequirement[], changeTypes: string[]): boolean {
    const required = requirementsToOpen(snapshotRequires, changeTypes);
    const missing = missingRequirements(required, id => getExtension(id)?.manifest.version, (v, r) => semver.satisfies(v, r));
    missingExtensions.value = missing;
    return missing.length === 0;
  }

  /** Clear the previous project before a snapshot is applied. */
  async function resetForLoad(): Promise<void> {
    sceneNodes.value = [];
    savedPresets.value = [];
    selectedPresetId.value = null;
    activeLayers.value = [];
    // Disconnect hardware-controller instances of the previous project so
    // MIDI/HID ports don't leak across loads. Output connectors are per
    // user/device (ADR D18) and survive project switches.
    await useControllerStore().reset();
  }

  /** Auto-connect controllers persisted with the project (fire-and-forget). */
  function connectProjectControllers(): void {
    const controllerStore = useControllerStore();
    for (const inst of useLiveModeStore().liveControllers) {
      const driver = controllerStore.createDriver(inst.id, inst.definitionKey);
      if (driver) driver.connect().catch((e: unknown) => console.warn('[engine] auto-connect failed:', inst.id, e));
    }
  }

  /**
   * End the open session (project switch, leaving the project page, sign-out
   * or account switch); `discard` skips the working write. Removes the unload
   * handlers and the token listener, stops the sync engine (waiting for a
   * running cycle) and the working-snapshot writer, and drops the undo/redo
   * history (it belongs to the closed project). Idempotent.
   */
  async function closeSession(discard = false): Promise<void> {
    // A load still in flight must not start its session afterwards.
    loadGeneration++;
    const prev = session;
    session = null;
    // Safety gate: no project state is applied → nothing may be persisted
    // (outbox rows of live-ops / commands) until the next load applied its own.
    setPersistProjectId(null);
    // The closed session's server-snapshot autosave must not capture the live
    // state of whatever comes next (Cmd+S / timers during the next load).
    stopSnapshotAutosave();
    registerOpenProjectCloser(null);
    disposeUnload?.();
    disposeUnload = null;
    clearHistory();
    if (prev) await prev.close(discard);
  }

  /**
   * Open a project local-first: the working snapshot when one exists (also
   * offline), else download it (first open). Then start the sync session.
   * `allowAuthRetry` permits one reload after a 401 was fixed by a token
   * refresh; `fromServer` ignores the local copy and downloads the project
   * (after a remote restore; falls back to the local copy when the download
   * fails). Internal — callers pass only the project id.
   */
  async function loadProject(projectId: string, allowAuthRetry = true, fromServer = false): Promise<void> {
    try {
      await loadProjectUnguarded(projectId, allowAuthRetry, fromServer);
    }
    catch (err) {
      // IndexedDB or other unexpected failures: show the error state instead
      // of loading forever (and no unhandled rejection in the layout).
      console.error('[engine] loading the project failed:', err);
      if (currentProjectId.value === projectId) {
        projectError.value = 'error';
        projectLoading.value = false;
      }
    }
  }

  /** Upper bound for waiting on WASM before a project is applied anyway. */
  const ENGINE_READY_TIMEOUT_MS = 15_000;

  /**
   * Await `initEngine()` (bounded). On timeout the load continues: the engine
   * wiring never touches project state, so finishing later is harmless.
   */
  async function waitForEngine(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), ENGINE_READY_TIMEOUT_MS); });
    try {
      const late = await Promise.race([initEngine().then(() => false), timedOut]);
      if (late) console.warn('[engine] engine not ready after 15 s; opening the project anyway');
    }
    finally {
      clearTimeout(timer);
    }
  }

  /** `loadProject` body; may throw. `fromServer` skips the local copy (remote restore). */
  async function loadProjectUnguarded(projectId: string, allowAuthRetry: boolean, fromServer: boolean): Promise<void> {
    const supabase = useSupabaseClient();
    // Write the previous project's working copy before its state is replaced.
    await closeSession();
    const generation = loadGeneration;
    currentProjectId.value = projectId;
    // Highlight is a transient identify aid; it never carries into another project.
    clearHighlight();
    clearGroupLevels();
    projectLoading.value = true;
    projectError.value = null;
    // Installed extension bundles must be registered before fixtures (kinds)
    // are deserialized and `requires` is checked (ADR §5.9 boot order).
    await extensionsReady();
    // The engine wiring must be in place before project state is applied:
    // the local open is fast and used to finish before WASM was ready.
    await waitForEngine();

    // Reset snapshot timer state in case a previous project was loaded.
    if (idleTimer != null) { clearTimeout(idleTimer); idleTimer = null; }
    if (hardCapTimer != null) { clearTimeout(hardCapTimer); hardCapTimer = null; }
    engineDirty = false;
    snapshotInFlight = false;
    persistenceHooksReady = false;
    // Drop the previous project's queue (its rows are durable in the outbox)
    // so nothing is pushed against the wrong project.
    clearPersistQueue();
    setPersistHook(null);
    setPersistAckHook(null);
    snapshotRetry.cancel();
    lastSeenSequenceNumber.value = 0;

    await ensureLegacyWalMigrated();
    const store = await getProjectStore();
    const userId = await resolveCurrentUserId(useSupabaseUser().value as { id?: string; sub?: string } | null, supabase.auth);
    const localCopy = await readLocalProject(store, projectId);
    let meta = localCopy?.meta ?? await store.getProject(projectId);
    // Remote restore: the local copy is the pre-restore state → download.
    let local = fromServer && userId && meta?.origin !== 'local' ? null : localCopy;
    // Web (D16): a stale copy of another account with nothing pending (left
    // by an automatic sign-out) is dropped so the project opens from the
    // server for the signed-in account.
    if (!getAccountPolicy().showForeignProjects && await dropForeignCopyForOpen(store, meta, userId)) {
      local = null;
      meta = null;
    }
    const origin = meta?.origin ?? 'cloud';
    projectOrigin.value = origin;

    const host = { port: getStatePort(), reset: resetForLoad, gate: gateRequirements };
    const client = supabase as unknown as RemoteClient;
    let result: OpenResult = local || origin === 'local'
      ? await openFromLocal(host, local, meta)
      : userId
        ? await openFromServer(host, { store, client, projectId, userId, meta })
        : { ok: false, error: 'offline-unavailable' };
    // Download after a remote restore failed (e.g. offline): keep working on
    // the local copy; the restore is picked up on the next fresh open.
    if (!result.ok && local !== localCopy && localCopy && (result.error === 'offline-unavailable' || result.error === 'error')) {
      console.warn('[engine] reload after remote restore failed, opening the local copy:', result.error);
      result = await openFromLocal(host, localCopy, meta);
    }

    if (!result.ok) {
      if (result.error === 'auth') {
        // ADR 0004 D10: a 401 may only mean the access token expired while
        // it could not be refreshed (offline period). Refresh first; sign out
        // only if the auth server definitively rejects the session.
        const action = await resolveUnauthorized(supabase.auth);
        if (action === 'retry' && allowAuthRetry) return loadProject(projectId, false, fromServer);
        projectLoading.value = false;
        if (action === 'sign-out') {
          const router = useRouter();
          // Rejected session: end it without touching local data, which
          // stays bound to the account until it signs in again (WP-ACCOUNT).
          await endSession(supabase.auth);
          router.push(`/auth/login?redirect=/project/${projectId}`);
        } else {
          projectError.value = 'error';
        }
        return;
      }
      projectError.value = result.error;
      projectLoading.value = false;
      return;
    }
    // Closed while loading (page left, sign-out, account switch): no session.
    if (generation !== loadGeneration) {
      projectLoading.value = false;
      return;
    }
    // Safety gate: only now — the project's state is applied — may changes
    // become this project's outbox rows (cloud only, D8). Until here the
    // persist queue dropped them (`setPersistProjectId(null)` in closeSession).
    setPersistProjectId(projectId, { outbox: origin === 'cloud' });
    // Dirty marks from before the apply (load, replay) describe no user edit.
    engineDirty = false;

    // The load replaced the scene outside the history: patch observers
    // (plan M4.6) take the loaded state as their new baseline.
    rebaseFixturePatchObservation();
    triggerRef(sceneNodes);
    // The fragment cache holds exactly what the open deserialized (named
    // replay notes included): this unknown hint is for the engine sync only
    // and must not mark every fixture's save fragment stale (a full
    // re-serialization of the project right after the open).
    // Nothing replayed on top of the snapshot: the apply's flush sent exactly
    // this state, and a second unknown-hint sync would only compare every
    // fixture again (a whole-project task at 1M channels) to send nothing.
    if (result.project.replayed > 0) liveDoc.whileApplying(() => flushEngineOutput());
    connectProjectControllers();

    const current = startProjectSession({
      projectId,
      store,
      client,
      port: getStatePort(),
      userId,
      opened: result.project,
      hasQueuedEntries: () => getPersistQueueSnapshot().length > 0,
      // Remote changes are part of the working copy: persist them too.
      onLiveChanged: () => {
        triggerRef(sceneNodes);
        flushEngineOutput();
        // Collaborators' changes applied by the sync engine (outside the
        // history) reach patch observers as `remote` (plan M4.6).
        reportExternalFixturePatchChanges('remote');
        session?.writer.schedule();
      },
      onRebased: clearHistory,
      // Working writes rebuild stale fragments in slices, then capture.
      prewarm: deadline => liveDoc.prewarm(deadline),
      scrub: (deadline) => { liveDoc.scrub(deadline); },
      onSequence: (seq) => { if (seq > lastSeenSequenceNumber.value) lastSeenSequenceNumber.value = seq; },
      discardSession: () => closeSession(true),
      reload: () => loadProject(projectId),
    });
    session = current;
    // Sign-out / account switch close the session without the store (D15/D16).
    registerOpenProjectCloser(() => closeSession());
    lastSeenSequenceNumber.value = result.project.position.highest();
    wirePersistence(projectId, current, supabase as unknown as ReturnType<typeof useSupabaseClient>);
    projectLoading.value = false;
  }

  /**
   * A collaborator restored a snapshot (a `restore-snapshot` marker arrived,
   * see remote-restore.ts): wait until the sync engine is idle (its running
   * cycle must not write the local base after the reload), then reopen the
   * project from the server, which starts at the restored snapshot.
   * Pending local changes stay in the outbox and are replayed on top.
   */
  async function reloadAfterRemoteRestore(): Promise<void> {
    const projectId = currentProjectId.value;
    const engine = session?.engine;
    if (!projectId || !engine || engine.projectId !== projectId) return;
    await engine.whenIdle();
    // Project switched meanwhile: nothing to do.
    if (currentProjectId.value !== projectId || session?.engine !== engine) return;
    notify({ title: 'Earlier version restored', description: 'A collaborator restored an earlier version. Reloading the project.' });
    await loadProject(projectId, true, true);
  }
  setRemoteRestoreHandler(reloadAfterRemoteRestore);

  /** Persist queue + history hooks, server-snapshot autosave, unload handling. */
  function wirePersistence(projectId: string, current: ProjectSession, supabase: ReturnType<typeof useSupabaseClient>): void {
    // Every persisted change is an outbox row first; the session's push hook
    // sends the outbox (cloud) or nothing (local-only / unbound copies).
    setPersistHook(current.pushHook);
    commitPendingChanges = flushPersistQueue;
    snapshotBuilder = buildSnapshot;

    // Content hash of the last snapshot this session saved: an autosave with
    // the same content (only clockEpoch / group `expanded` differ) is skipped.
    const snapshotDedupe = createSnapshotSaveDedupe();

    /** Server snapshot: cloud projects only, online, nothing pending (D9). */
    async function doSaveSnapshot() {
      // Only the open session may save its project's state (safety gate).
      if (!current.engine || session !== current) return;
      await flushPersistQueue();
      // Stale fragments are rebuilt in slices first: the capture below is synchronous.
      await runSliced(deadline => liveDoc.prewarm(deadline), () => session !== current);
      // A history command still queued has no sequence number yet: a snapshot
      // now would make a later replay apply it twice. Retry later.
      if (hasPendingCommandPersist() || !(await current.canSaveServerSnapshot())) {
        throw new Error('[engine] snapshot skipped: changes still pending');
      }
      const snapshot = buildSnapshot();
      const { hash, unchanged } = await snapshotDedupe.check(snapshot);
      // No content change since the last save: nothing to store (counts as success).
      if (unchanged) return;
      const res = await saveServerSnapshot(supabase as unknown as RemoteClient, {
        projectId,
        snapshot,
        sequenceNumber: lastSeenSequenceNumber.value,
      });
      // Too large even compact (wire/snapshot-codec.ts): the change log stays
      // authoritative, retrying the same content is pointless (counts as done),
      // and the sync status shows the error until a later save succeeds.
      if (!res.ok && res.error.kind === 'too-large') {
        console.warn('[engine] server snapshot not saved:', res.error.message);
        current.engine?.reportSnapshotSave(res.error);
        snapshotDedupe.saved(hash);
        return;
      }
      if (!res.ok) throw res.error.kind === 'network' ? new TypeError(res.error.message) : new Error(res.error.message);
      current.engine?.reportSnapshotSave(null);
      snapshotDedupe.saved(hash);
    }

    setPersistenceHooks({
      // History commands flow into the same persist queue; each carries its
      // resolve/reject so use-history can chain its snapshot threshold.
      pushChange: (commandType, payload, changeId) =>
        new Promise<number | undefined>((resolve, reject) => {
          enqueuePersist({ type: commandType, payload, changeId, kind: 'command', resolve, reject });
        }),
      // Fire-and-forget callers (history threshold, Cmd+S): never reject.
      saveSnapshot: () => saveSnapshotSafely(doSaveSnapshot),
      markDirty: markEngineDirty,
      onPersist: noteCommandRequirements,
    });

    triggerSaveSnapshotInternal = doSaveSnapshot;
    persistenceHooksReady = true;
    // A live op fired during the load (before hooks were ready) left the
    // dirty flag without armed timers: arm them now.
    if (engineDirty) markEngineDirty();

    // Cache the JWT so the unload handler can use it synchronously.
    let cachedToken = '';
    void supabase.auth.getSession().then(({ data }) => { cachedToken = data.session?.access_token ?? ''; });
    const { data: tokenListener } = supabase.auth.onAuthStateChange((_, s) => { cachedToken = s?.access_token ?? ''; });
    const runtimeConfig = useRuntimeConfig();
    const supabaseUrl: string = (runtimeConfig.public as { supabase?: { url?: string } }).supabase?.url
      ?? (supabase as unknown as { supabaseUrl?: string }).supabaseUrl
      ?? '';
    const disposeHandlers = installUnloadHandlers({
      projectId,
      session: current,
      token: () => cachedToken,
      functionsUrl: `${supabaseUrl}/functions/v1`,
      queued: getPersistQueueSnapshot,
      isDirty: () => engineDirty,
      // Keepalive bodies are capped at 64 KB: larger snapshots are not sent.
      snapshotJson: (fields) => snapshotRequestJson(fields, buildSnapshot(), KEEPALIVE_MAX_BYTES - 1024).json,
      lastSequence: () => lastSeenSequenceNumber.value,
      beforeLeave: () => {
        if (idleTimer != null) { clearTimeout(idleTimer); idleTimer = null; }
        if (hardCapTimer != null) { clearTimeout(hardCapTimer); hardCapTimer = null; }
        snapshotRetry.cancel();
      },
    });
    // One disposer for the session's page-lifecycle wiring (closeSession).
    disposeUnload = () => {
      disposeHandlers();
      tokenListener.subscription.unsubscribe();
    };
  }

  return {
    setModifierPreview,
    savedPresets,
    selectedPresetId,
    activeLayers,
    flashStack,
    effectivePresetId,
    overwriteStack,
    effectiveOverwrite,
    pressOverwrite,
    releaseOverwrite,
    clearOverwriteStack,
    clockEpoch,
    setClockEpoch,
    alignBeat,
    beatTimeAt,
    baseBeatAt,
    speedTimeAt,
    baseBpm,
    speedMultiplier,
    setSpeedMultiplier,
    engine,
    modifiers,
    effects,
    effectLayersRevision,
    setEffects,
    effectsHost,
    previewEffect,
    commitEffectChanges,
    sceneNodes,
    requires,
    projectExtension,
    recomputeRequires,
    selectedIds,
    flatFixtures,
    getFixtureById,
    fixtureIndexOf,
    /** Version of the flat list's content (bumps when fixtures are added, removed or reordered). */
    fixtureListVersion: () => currentIndex().version,
    coveredBy,
    /** Every fixture of the flat list whose id is one of `ids` (list order per id). */
    fixturesWithIds: (ids: Iterable<string | number>): Fixture[] => {
      const index = currentIndex();
      const out: Fixture[] = [];
      for (const id of ids) for (const f of index.withId(String(id))) if (f.id === id) out.push(f);
      return out;
    },
    /** A cursor on the model change feed (see `engine-sync/change-feed.ts`). */
    subscribeModelChanges: () => modelChanges.subscribe(),
    fixturesByUniverse,
    usedUniverseSet,
    globalBases,
    currentElapsed,
    usedUniverses,
    totalUniverses: reactiveTotalUniverses,
    bufferRevision,
    channelsRevision,
    layoutRevision,
    patchRevision,
    channelValuesTick,
    overrideMap,
    setOverride,
    clearOverride,
    clearAllOverrides,
    clearUniverseOverrides,
    highlightedFixtureIds,
    isHighlighted,
    toggleHighlight,
    clearHighlight,
    masterLevel,
    setMasterLevel,
    groupLevels,
    setGroupLevel,
    getOutputBuffer,
    initEngine,
    triggerCanvasSync,
    markChannelsDirty,
    flushEngineOutput,
    currentProjectId,
    projectLoading,
    projectError,
    missingExtensions,
    loadProject,
    closeSession,
    projectOrigin,
    scheduleWorkingSnapshot: () => session?.writer.schedule(),
    applyProjectSnapshot,
    applyProjectDoc,
    /** Doc of the live project (save path capture; tests, benchmarks). */
    captureProjectDoc: buildSnapshot,
    /** Rebuilds stale fragments until `deadline` (see `LiveDoc.prewarm`). */
    prewarmProjectDoc: (deadline: number) => liveDoc.prewarm(deadline),
    /** The sync layer's live-state port (tests, benchmarks). */
    getStatePort,
    getReplayContext,
    commitPendingPersistence,
    saveSnapshotNow,
    currentSnapshot,
    markEngineDirty,
  };
});

/**
 * Incremental model → engine sync of the engine store (layout 0x14 / 0x1C,
 * channels 0x15 / 0x1B). Replaces the former full rebuild on every flush
 * (string fingerprint over all channels, full layout and channels packets)
 * with work in proportion to the edit:
 *
 * 1. Callers hint which fixtures they changed (`hint(fixtures)`; no hint =
 *    unknown = every fixture is compared, still without building packets).
 * 2. The `ModelShadow` tells, per hinted fixture, whether its layout moved
 *    (position delta 0x1C), changed structurally (full layout 0x14) and
 *    whether its chasers changed (channels delta 0x1B with all channels of
 *    the changed fixtures). A changed fixture list (add / delete / reorder)
 *    sends a full layout; the engine carries chaser configs per DMX slot
 *    across layout syncs, so only fixtures whose DMX or channels changed
 *    need channel entries.
 * 3. Full packets are sent instead of deltas when the engine needs a full
 *    state (start, after `invalidate()`), when a changed channel shares its
 *    DMX slot with another channel (the engine's "last entry wins" order
 *    would differ from a full packet), and when the deltas sent since the
 *    last full packet outgrow it (bounds the hosts' replay logs, which keep
 *    the last full packet plus the deltas after it).
 *
 * The same pipeline as the former rebuild runs on the changed fixtures:
 * global bases are baked into unprogrammed channels, the effects' common
 * cycles and step gradients are re-applied to effect members when their
 * timing, placement or values changed.
 */
import { toRaw } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Effect } from '~/utils/effects/types';
import {
  buildChannelsBin,
  buildLayoutBinCached,
  buildLayoutDeltaBin,
  ENGINE_FRAME_HEADER,
  TYPE_CHAN_BIN,
  TYPE_CHAN_DELTA,
  TYPE_LAYOUT_BIN,
  TYPE_LAYOUT_DELTA,
} from '~/utils/connectors/binary-encoder';
import { applyEffectCycles } from '~/utils/effects/effect-cycles';
import { applyEffectGradients } from '~/utils/effects/gradient-bake';
import { trace } from '~/utils/perf';
import { RECORD_TIMING } from './chaser-records';
import { LAYOUT_MOVED, LAYOUT_SAME, ModelShadow } from './model-shadow';

// ── Types ───────────────────────────────────────

export { touchedFixturesOf } from './touched';

/** One engine packet: type + payload (frame header stripped). */
export interface EnginePacket {
  type: number;
  payload: Uint8Array;
}

/** Live model access of the sync. */
export interface SyncDeps {
  /** Flat fixture list (layout order). */
  fixtures(): readonly Fixture[];
  /** Committed effects (their common cycles go into the chasers). */
  cycleEffects(): readonly Effect[];
  /** Effects the engine renders (drag preview included; their step gradients are baked). */
  gradientEffects(): readonly Effect[];
  /** Global base values by channel type. */
  globalBases(): Readonly<Record<string, number>>;
  /** Every fixture of the current list whose `String(id)` is `key` (store index). */
  withId(key: string): readonly Fixture[];
  /**
   * Fixtures whose model the sync itself rewrote (global bases baked into
   * unprogrammed channels, effect cycles, step gradients): the save path
   * re-serializes them.
   */
  onModelWrite?(fixtures: readonly Fixture[]): void;
}

/** Result of one sync. */
export interface SyncResult {
  /** The layout changed (former fingerprint semantics: `layoutRevision` bumps). */
  layoutChanged: boolean;
  /** The fixture list changed (added, removed, reordered). */
  structure: boolean;
  /** DMX patch or channel structure changed (list, addresses, channels): intensity / highlight slots follow. */
  patchChanged: boolean;
  /** A fixture of an effect changed (chasers or placement): the effects packet may change. */
  effectMembers: boolean;
  /** Any chaser was sent (delta or full). */
  channelsSent: boolean;
}

/** Packet types whose deltas a full packet supersedes. */
const DELTA_BASE: Record<number, number> = { [TYPE_CHAN_DELTA]: TYPE_CHAN_BIN, [TYPE_LAYOUT_DELTA]: TYPE_LAYOUT_BIN };

/** True when a chaser of `f` carries a common cycle. */
function hasCycle(f: Fixture): boolean {
  for (const ch of f.channels) if (ch.chaserConfig.cycle !== undefined) return true;
  return false;
}

// ── Sync ────────────────────────────────────────

/** See the file header. */
export class EngineSync {
  readonly shadow = new ModelShadow();
  /** Fixtures changed since the last full (`all`) sync / channel sync. */
  private layoutPending = new Set<Fixture>();
  private chaserPending = new Set<Fixture>();
  private layoutAll = true;
  private chaserAll = true;
  /**
   * Chaser changes found by channel syncs since the last full sync (record
   * bits by fixture): the full sync still re-applies effect cycles /
   * gradients to them, as the former full rebuild on every flush did.
   */
  private carried = new Map<Fixture, number>();
  /** Packets not yet dispatched, in order. */
  private queue: EnginePacket[] = [];
  private needFullLayout = true;
  private needFullChannels = true;
  /** Bytes of deltas sent since the last full packet, and the full packet's size. */
  private layoutDeltaBytes = 0;
  private layoutFullBytes = 0;
  private chanDeltaBytes = 0;
  private chanFullBytes = 0;
  /** The fixture list / patch changed since the last full channels packet. */
  private structureSinceFull = false;
  // Effect members (flat order), cached per list version and effect list.
  private membersKey: [number, readonly Effect[], readonly Effect[]] | null = null;
  private cycleMembers: Fixture[] = [];
  private cycleMemberSet = new Set<Fixture>();
  private gradientMembers: Fixture[] = [];
  private gradientMemberSet = new Set<Fixture>();

  constructor(private readonly deps: SyncDeps) {
    // Base values baked into the model are model writes (save path hint).
    if (deps.onModelWrite) this.shadow.onBake = f => deps.onModelWrite!([f]);
  }

  // ── Hints ─────────────────────────────────────

  /**
   * Notes changed fixtures; `undefined` = unknown (compare every fixture).
   * `layout` = false: only chaser values may have changed (`markChannelsDirty`).
   */
  hint(fixtures?: Iterable<Fixture> | null, layout = true): void {
    if (!fixtures) {
      this.chaserAll = true;
      if (layout) this.layoutAll = true;
      return;
    }
    if (this.chaserAll && (this.layoutAll || !layout)) return;
    for (const p of fixtures) {
      // Callers may hold reactive proxies of fixtures; the shadow keys raw objects.
      const f = toRaw(p);
      this.chaserPending.add(f);
      if (layout) this.layoutPending.add(f);
    }
  }

  /**
   * Notes fixtures whose position alone changed (drag frames): their layout
   * is compared, their chasers are not (a move leaves every value alone).
   */
  hintMoved(fixtures: Iterable<Fixture>): void {
    if (this.layoutAll) return;
    for (const p of fixtures) this.layoutPending.add(toRaw(p));
  }

  /** The engine lost its state (reset / new engine): the next sync sends full packets. */
  invalidate(): void {
    this.queue = [];
    this.needFullLayout = true;
    this.needFullChannels = true;
    this.hint();
  }

  /** Packets to dispatch, in order (and forgets them). */
  takePackets(): EnginePacket[] {
    const q = this.queue;
    this.queue = [];
    return q;
  }

  /** True when the fixture list changed since the last sync (a channel sync must be a full one). */
  listChanged(): boolean {
    const fixtures = this.deps.fixtures();
    return fixtures !== this.shadow.list && !this.sameList(fixtures);
  }

  /**
   * True when a chaser of one of `fixtures` differs from what was last
   * synced (read-only check; fixtures not in the list count as changed).
   */
  valuesChanged(fixtures: Iterable<Fixture>): boolean {
    for (const f of fixtures) if (this.shadow.chasersDiffer(f)) return true;
    return false;
  }

  /** True when packets wait for dispatch. */
  get hasPackets(): boolean {
    return this.queue.length > 0;
  }

  // ── Channel sync (markChannelsDirty) ──────────

  /**
   * Sends the chasers of the hinted fixtures (values only, like the former
   * `markChannelsDirty`: no effect cycles / gradients). A changed fixture
   * list escalates to `syncAll`.
   */
  syncChannels(): SyncResult {
    const fixtures = this.deps.fixtures();
    if (fixtures !== this.shadow.list && !this.sameList(fixtures)) return this.syncAll();
    const result: SyncResult = { layoutChanged: false, structure: false, patchChanged: false, effectMembers: false, channelsSent: false };
    const candidates = this.chaserAll ? fixtures : this.live(this.chaserPending);
    this.chaserAll = false;
    this.chaserPending.clear();
    const changed: Fixture[] = [];
    let overlap = false;
    for (const f of candidates) {
      // A structural change waits for the next full sync (layout first).
      if (!this.shadow.sameStructure(f)) {
        this.layoutPending.add(f);
        continue;
      }
      const bits = this.shadow.diffChasers(f, this.deps.globalBases());
      if (bits !== 0) {
        changed.push(f);
        this.carried.set(f, (this.carried.get(f) ?? 0) | bits);
        if (this.shadow.sharesSlot(f)) overlap = true;
      }
    }
    result.channelsSent = this.emitChannels(changed, overlap);
    result.effectMembers = changed.some(f => this.cycleMemberSet.has(f) || this.gradientMemberSet.has(f));
    this.shadow.maintain();
    return result;
  }

  // ── Full sync (flush) ─────────────────────────

  /** Layout + chasers of every hinted fixture (the former `rebuildLayoutAndChannels`). */
  syncAll(): SyncResult {
    const fixtures = this.deps.fixtures();
    const list = trace('sync.list', () => this.shadow.updateList(fixtures));
    const result: SyncResult = { layoutChanged: list.structure, structure: list.structure, patchChanged: list.structure, effectMembers: false, channelsSent: false };
    let overlap = list.overlap;
    const onOverlap = () => { overlap = true; };

    const all = this.layoutAll || this.chaserAll;
    const carried = this.carried;
    this.carried = new Map();
    const candidates = all ? fixtures : this.live(new Set([...this.layoutPending, ...this.chaserPending, ...carried.keys()]));
    // Fixtures only moved (`hintMoved`) are not compared for chaser changes.
    const chaserCandidates = all || this.layoutPending.size === 0 ? candidates
      : this.live(new Set([...this.chaserPending, ...carried.keys()]));
    this.layoutAll = this.chaserAll = false;
    this.layoutPending.clear();
    this.chaserPending.clear();
    const added = new Set(list.added);

    // Layout: moved (position delta) or structural (full layout).
    const moved: Fixture[] = [];
    const structural = new Set<Fixture>(added);
    trace('sync.layout', () => {
      for (const f of candidates) {
        if (added.has(f)) continue;
        const r = this.shadow.diffLayout(f, onOverlap);
        if (r === LAYOUT_MOVED) moved.push(f);
        else if (r !== LAYOUT_SAME) structural.add(f);
      }
    });
    if (moved.length > 0 || structural.size > 0) result.layoutChanged = true;
    if (structural.size > 0) result.patchChanged = true;
    this.updateMembers(fixtures);

    // Chasers: bases, diff, then effect cycles / gradients where they may change.
    const changed = new Set<Fixture>(structural);
    let timingMember = false;
    let valueMember = false;
    /** Non-members whose timing changed: a cycle written to them may be stale. */
    const timingOthers: Fixture[] = [];
    trace('sync.chasers', () => {
      const bases = this.deps.globalBases();
      for (const f of chaserCandidates) {
        // Changes a channel sync already sent count for the effect stages only.
        const own = this.shadow.diffChasers(f, bases);
        const bits = own | (carried.size > 0 ? carried.get(f) ?? 0 : 0);
        if (bits === 0) continue;
        if (own !== 0) changed.add(f);
        if (bits & RECORD_TIMING) {
          if (this.cycleMemberSet.has(f)) timingMember = true;
          else timingOthers.push(f);
        }
        if (this.gradientMemberSet.has(f)) valueMember = true;
      }
      for (const f of added) if (!all) this.shadow.diffChasers(f, bases);
    });
    const touched = new Set<Fixture>();
    trace('sync.effects', () => {
      // Common cycles: rerun on the members when their set or a member's
      // timing changed, or when a non-member may carry a cycle (its timing
      // changed, it is new, or its id / patch changed).
      const stale = [...timingOthers, ...structural].filter(f => !this.cycleMemberSet.has(f) && hasCycle(f));
      const membersChanged = list.structure || timingMember || structural.size > 0;
      if ((membersChanged && this.cycleMembers.length > 0) || stale.length > 0) {
        applyEffectCycles(this.deps.cycleEffects(), this.union(this.cycleMembers, stale, fixtures), touched);
      }
      // Step gradients follow placement and overwrite edited baked steps.
      const gradientMoved = moved.some(f => this.gradientMemberSet.has(f));
      if (this.gradientMembers.length > 0 && (list.structure || structural.size > 0 || gradientMoved || valueMember)) {
        const ids = new Set<string | number>();
        applyEffectGradients(this.deps.gradientEffects(), this.gradientMembers, ids);
        if (ids.size > 0) for (const f of this.gradientMembers) if (ids.has(f.id)) touched.add(f);
      }
      for (const f of touched) {
        if (this.shadow.get(f) && this.shadow.diffChasers(f, this.deps.globalBases()) !== 0) changed.add(f);
      }
    });
    // Model writes of this sync's effect stages (cycles, gradients; bases: `onBake`).
    if (this.deps.onModelWrite && touched.size > 0) this.deps.onModelWrite([...touched]);
    for (const f of changed) {
      if (!overlap && this.shadow.sharesSlot(f)) overlap = true;
    }
    const isMember = (f: Fixture) => this.cycleMemberSet.has(f) || this.gradientMemberSet.has(f);
    result.effectMembers = list.structure || timingMember || moved.some(isMember) || [...structural].some(isMember);

    // Packets: layout first (channels refer to its DMX slots).
    if (list.structure || structural.size > 0) this.structureSinceFull = true;
    if (list.structure || structural.size > 0 || this.needFullLayout) this.emitFullLayout(fixtures);
    else if (moved.length > 0) this.emitLayoutDelta(moved, fixtures);
    result.channelsSent = this.emitChannels(this.ordered(changed, fixtures), overlap);
    this.shadow.maintain();
    return result;
  }

  // ── Packets ───────────────────────────────────

  /** Queues a packet; a full packet drops queued packets it supersedes. */
  private push(type: number, payload: Uint8Array): void {
    if (type === TYPE_LAYOUT_BIN || type === TYPE_CHAN_BIN) {
      this.queue = this.queue.filter(p => p.type !== type && DELTA_BASE[p.type] !== type);
    }
    this.queue.push({ type, payload });
  }

  /** Full layout packet of `fixtures`. */
  private emitFullLayout(fixtures: readonly Fixture[]): void {
    const packet = trace('packet.layout', () => buildLayoutBinCached(fixtures, {
      get: i => this.shadow.atIndex(i)?.layout,
      set: (i, record) => {
        const rec = this.shadow.atIndex(i);
        if (rec) rec.layout = record;
      },
    }));
    this.push(TYPE_LAYOUT_BIN, packet.subarray(ENGINE_FRAME_HEADER));
    this.needFullLayout = false;
    this.layoutFullBytes = packet.length;
    this.layoutDeltaBytes = 0;
  }

  /** Position delta of `moved` (full layout when the deltas outgrew it). */
  private emitLayoutDelta(moved: Fixture[], fixtures: readonly Fixture[]): void {
    const ordered = this.ordered(moved, fixtures);
    const indices = ordered.map(f => this.shadow.get(f)!.index);
    const packet = trace('packet.layout-delta', () => buildLayoutDeltaBin(fixtures, indices));
    if (this.layoutDeltaBytes + packet.length > this.layoutFullBytes) {
      this.emitFullLayout(fixtures);
      return;
    }
    this.layoutDeltaBytes += packet.length;
    this.push(TYPE_LAYOUT_DELTA, packet.subarray(ENGINE_FRAME_HEADER));
  }

  /**
   * Channels of `changed` as a delta, or a full channels packet when the
   * engine needs one, a changed slot is shared, or the deltas outgrew the
   * last full packet. Returns true when a packet was queued.
   */
  private emitChannels(changed: readonly Fixture[], overlap: boolean): boolean {
    const fixtures = this.shadow.list;
    // With a patch conflict anywhere, which config wins a shared slot depends
    // on the order of the whole packet (configs grouped by first sight):
    // every change sends the full packet, exactly as before.
    if (this.needFullChannels || overlap || (this.shadow.overlapSlots > 0 && (changed.length > 0 || this.structureSinceFull))) {
      this.structureSinceFull = false;
      this.emitFullChannels(fixtures);
      return true;
    }
    if (changed.length === 0) return false;
    const packet = trace('packet.channels-delta', () => buildChannelsBin(changed as Fixture[], TYPE_CHAN_DELTA));
    if (this.chanDeltaBytes + packet.length > Math.max(this.chanFullBytes, 1 << 16)) {
      this.emitFullChannels(fixtures);
      return true;
    }
    this.chanDeltaBytes += packet.length;
    this.push(TYPE_CHAN_DELTA, packet.subarray(ENGINE_FRAME_HEADER));
    return true;
  }

  /** Full channels packet of `fixtures`. */
  private emitFullChannels(fixtures: readonly Fixture[]): void {
    this.structureSinceFull = false;
    const packet = trace('packet.channels', () => buildChannelsBin(fixtures as Fixture[]));
    this.push(TYPE_CHAN_BIN, packet.subarray(ENGINE_FRAME_HEADER));
    this.needFullChannels = false;
    this.chanFullBytes = packet.length;
    this.chanDeltaBytes = 0;
  }

  // ── Model helpers ─────────────────────────────

  /** Recomputes the effect member lists when the list or the effects changed. */
  private updateMembers(fixtures: readonly Fixture[]): void {
    const cycle = this.deps.cycleEffects();
    const gradient = this.deps.gradientEffects();
    const key = this.membersKey;
    if (key && key[0] === this.shadow.listVersion && key[1] === cycle && key[2] === gradient) return;
    this.membersKey = [this.shadow.listVersion, cycle, gradient];
    this.cycleMemberSet = this.membersOf(cycle, false);
    this.cycleMembers = this.ordered(this.cycleMemberSet, fixtures);
    this.gradientMemberSet = this.membersOf(gradient, true);
    this.gradientMembers = this.ordered(this.gradientMemberSet, fixtures);
  }

  /**
   * Fixtures of the effects (ids matched as strings: a superset of every
   * lookup the effect stages make); only effects with gradients with
   * `gradients`. O(effect members) through the store's id index.
   */
  membersOf(effects: readonly Effect[], gradients: boolean): Set<Fixture> {
    const out = new Set<Fixture>();
    for (const e of effects) {
      if (gradients && !e.gradients?.length) continue;
      for (const id of e.fixtureIds) for (const f of this.deps.withId(String(id))) out.add(f);
    }
    return out;
  }

  /**
   * Fixtures whose chasers may carry a cycle the next flush has not
   * re-derived yet (changes hinted or found by a channel sync since the
   * last full sync); null = unknown (every fixture).
   */
  unsettledFixtures(): Fixture[] | null {
    if (this.chaserAll || this.layoutAll) return null;
    return [...new Set([...this.chaserPending, ...this.layoutPending, ...this.carried.keys()])];
  }

  /** `set` in flat list order of the current fixture list. */
  inListOrder(set: Iterable<Fixture>): Fixture[] {
    const fixtures = this.deps.fixtures();
    if (fixtures !== this.shadow.list) this.listChanged();
    return this.ordered(set, this.deps.fixtures());
  }

  /** `set` in flat list order (by shadow index; unknown fixtures dropped). */
  private ordered(set: Iterable<Fixture>, fixtures: readonly Fixture[]): Fixture[] {
    const out: Fixture[] = [];
    for (const f of set) {
      const rec = this.shadow.get(f);
      if (rec && fixtures[rec.index] === f) out.push(f);
    }
    return out.sort((a, b) => this.shadow.get(a)!.index - this.shadow.get(b)!.index);
  }

  /** Fixtures of `set` that are in the current list. */
  private live(set: Set<Fixture>): Fixture[] {
    const out: Fixture[] = [];
    for (const f of set) if (this.shadow.get(f)) out.push(f);
    return out;
  }

  /** Members ∪ extra in flat order. */
  private union(members: readonly Fixture[], extra: readonly Fixture[], fixtures: readonly Fixture[]): Fixture[] {
    if (extra.length === 0) return members as Fixture[];
    return this.ordered(new Set([...members, ...extra]), fixtures);
  }


  /** True when `fixtures` has the shadow list's elements in order (adopts it). */
  private sameList(fixtures: readonly Fixture[]): boolean {
    const prev = this.shadow.list;
    if (prev.length !== fixtures.length) return false;
    for (let i = 0; i < fixtures.length; i++) if (prev[i] !== fixtures[i]) return false;
    this.shadow.updateList(fixtures);
    return true;
  }
}

import type { Command } from '../composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import { type SerializableCommand, registerCommand } from './serializable-command';
import { reactive } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { createIdLookup } from '~/utils/engine/id-index';
import { jsonRoundTrip } from '~/utils/json-clone';

export interface ChannelSnapshot {
  stepValues: number[];
  colorValue: string;
  chaserConfig?: import('~/utils/engine/types').ChannelChaserConfig;
  // Future: effects?: Effect[]
}

export interface ChannelRef {
  fixture: Fixture;
  channelIndex: number;
}

export type SnapshotMap = Map<ChannelRef, { before: ChannelSnapshot; after: ChannelSnapshot }>;

/**
 * Captures the exact state of specific fields to ensure deep copy
 */
export function createSnapshot(channel: Channel): ChannelSnapshot {
  return {
    stepValues: [...channel.chaserConfig.stepValues],
    colorValue: channel.colorValue,
    // Snapshot the full chaserConfig (includes stepValues, timing, etc.);
    // same copy as a JSON round trip, without the string (hot per channel).
    chaserConfig: jsonRoundTrip(channel.chaserConfig)
  };
}

/**
 * Generic undo/redo command for setting properties on any number of channels across any number of fixtures.
 * Because channel changes can be sweeping (multi-select, drag-to-set), this command takes deeply-cloned
 * snapshots of exactly what changed, and wholesale replaces the channel state on undo/redo.
 */
export class SetChannelValuesCommand implements SerializableCommand {
  readonly commandType = 'SetChannelValues';

  constructor(
    private snapshots: SnapshotMap,
    public description: string = 'Change Values'
  ) { }

  toPayload() {
    const changes: Array<{
      fixtureId: string | number;
      channelIndex: number;
      before: ChannelSnapshot;
      after: ChannelSnapshot;
    }> = [];
    for (const [ref, state] of this.snapshots.entries()) {
      changes.push({
        fixtureId: ref.fixture.id,
        channelIndex: ref.channelIndex,
        before: state.before,
        after: state.after,
      });
    }
    return { changes };
  }

  execute() {
    for (const [ref, state] of this.snapshots.entries()) {
      const channel = ref.fixture.channels[ref.channelIndex];
      if (!channel) continue;

      Object.assign(channel.chaserConfig, jsonRoundTrip(state.after.chaserConfig));
      channel.colorValue = state.after.colorValue;
    }
    // Rebuild + dispatch the channels packet so the render worker (and any DMX
    // connector, e.g. ArtNet) picks up the new base values. Without this, a
    // static-value edit only updates the canvas, never the DMX output.
    useEngineStore().markChannelsDirty(this.touchedFixtures());
  }

  /** Fixtures this command changes (engine store: sync only these; see `touchedFixturesOf`). */
  touchedFixtures(): Fixture[] {
    const out = new Set<Fixture>();
    for (const ref of this.snapshots.keys()) out.add(ref.fixture);
    return [...out];
  }

  undo() {
    for (const [ref, state] of this.snapshots.entries()) {
      const channel = ref.fixture.channels[ref.channelIndex];
      if (!channel) continue;

      Object.assign(channel.chaserConfig, jsonRoundTrip(state.before.chaserConfig));
      channel.colorValue = state.before.colorValue;
    }
    useEngineStore().markChannelsDirty(this.touchedFixtures());
  }
}

registerCommand('SetChannelValues', (payload, ctx) => {
  const snapshots: SnapshotMap = new Map();
  // One id index per replay instead of a fixture scan per changed channel.
  const byId = createIdLookup(ctx.flatFixtures, payload.changes.length);
  for (const change of payload.changes) {
    const fixture = byId(change.fixtureId);
    if (!fixture) continue;
    snapshots.set(
      { fixture, channelIndex: change.channelIndex },
      { before: change.before, after: change.after },
    );
  }
  return new SetChannelValuesCommand(snapshots);
});

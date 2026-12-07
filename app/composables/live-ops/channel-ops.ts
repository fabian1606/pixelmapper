import { registerLiveOp } from '~/stores/live-bus-store';
import { channelUpdateKey } from './coalesce-keys';
import { createLiveIdLookup } from '~/utils/engine/live-fixture-lookup';
import type { Fixture } from '~/utils/engine/core/fixture';

interface ChannelUpdateEntry {
  fixtureId: string | number;
  channelIndex: number;
  stepValues: number[];
  colorValue: string;
}

interface ChannelUpdatePayload {
  channels: ChannelUpdateEntry[];
}

registerLiveOp<ChannelUpdatePayload>('channel.update', {
  scope: 'shared',
  throttle: 'raf',
  merge: 'replace',
  persistent: true,
  // Per (fixture, channel) set — edits on different channels never collapse (ADR 0004 D8).
  coalesceKey: channelUpdateKey,
  apply: ({ channels }, _userId, ctx) => {
    // The store's fixture index (was a fixture scan per channel entry).
    const byId = createLiveIdLookup(ctx.engineStore.flatFixtures as Fixture[], ctx.engineStore, channels.length);
    // Updated fixtures: the store syncs only these (sync hint).
    const updated = new Set<Fixture>();
    for (const entry of channels) {
      const fixture = byId(entry.fixtureId);
      if (!fixture) continue;
      const channel = fixture.channels[entry.channelIndex];
      if (!channel) continue;
      channel.chaserConfig.stepValues = [...entry.stepValues];
      channel.colorValue = entry.colorValue;
      updated.add(fixture);
    }
    ctx.engineStore.triggerCanvasSync(updated);
  },
});

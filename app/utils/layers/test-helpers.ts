/**
 * Builders shared by the layer tests (plain objects shaped like the
 * engine's `Fixture` / `Preset`, no Vue reactivity).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, ChannelType } from '~/utils/engine/types';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerContent, LegacyLayerContent } from './types';
import { normalizeLayerContent } from './parts';

/** Chaser with the given step values (playing when there is more than one). */
export function chaser(values: number[], beatValue = 1): ChannelChaserConfig {
  return {
    stepValues: [...values],
    stepsCount: values.length,
    activeEditStep: 0,
    isPlaying: values.length > 1,
    stepDuration: { mode: 'beat', timeMs: 1000, beatValue, beatOffset: 0 },
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
  };
}

/** Channel spec: type plus optional step values and default. */
export interface ChannelSpec {
  type: ChannelType;
  values?: number[];
  defaultValue?: number;
  beatValue?: number;
}

/** Fixture at (x, y) with the given channels; no beams (the frame uses the origin). */
export function fixture(id: string | number, x: number, y: number, channels: (ChannelType | ChannelSpec)[]): Fixture {
  const chs = channels.map((c) => {
    const spec: ChannelSpec = typeof c === 'string' ? { type: c } : c;
    const def = spec.defaultValue ?? 0;
    return {
      type: spec.type,
      addressOffset: 0,
      role: 'NONE',
      colorValue: '#FFFFFF',
      defaultValue: def,
      chaserConfig: chaser(spec.values ?? [def], spec.beatValue),
    };
  });
  return {
    id,
    name: `F${id}`,
    channels: chs,
    fixturePosition: { x, y },
    fixtureSize: { x: 1, y: 1 },
    positionZ: 0,
    rotation: 0,
    tiltX: 0,
    rollZ: 0,
    beams: [],
  } as unknown as Fixture;
}

/**
 * Layer preset with the given content; single-category content in the old
 * shape is turned into one part (as the resolver does on read).
 */
export function layerPreset(id: string, content: LayerContent | LegacyLayerContent, name = id): Preset {
  return { id, name, createdAt: '', categories: [], layer: content.layer, content: normalizeLayerContent(content)! };
}

/** Ordinary preset over the given fixtures (one color row). */
export function plainPreset(id: string, fixtureIds: (string | number)[]): Preset {
  return { id, name: id, createdAt: '', categories: [{ type: 'color', label: '', fixtureIds, channels: [] }] };
}

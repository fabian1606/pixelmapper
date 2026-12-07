/**
 * Factories for the effect model (effect-editor plan §2.1, Phase 1 item 1).
 *
 * Every factory returns a fresh object (no shared nested arrays), so callers
 * may mutate the result before committing it through `SetEffect`.
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { SpeedConfig } from '~/utils/engine/types';
import { newUuid } from '~/utils/ids';
import type {
  Effect,
  EffectLayer,
  Envelope,
  LayerTiming,
  MotionKind,
  MotionSegment,
  Texture,
  TextureArea,
  TextureKind,
  Vec2,
} from './types';

// ── Timing ───────────────────────────────────────────────────────────────────

/** Default section length of a new layer in beats (two bars of 4/4). */
export const DEFAULT_LAYER_BEATS = 8;

/** Default section length in time mode (ms), used when a layer switches to time. */
export const DEFAULT_LAYER_TIME_MS = 4000;

/** Beat mode, 8 beats, no offset, looping (plan D5). */
export function createLayerTiming(overrides: Partial<SpeedConfig> = {}): LayerTiming {
  return {
    speed: {
      mode: 'beat',
      timeMs: DEFAULT_LAYER_TIME_MS,
      beatValue: DEFAULT_LAYER_BEATS,
      beatOffset: 0,
      ...overrides,
    },
    playback: 'loop',
  };
}

// ── Effect ───────────────────────────────────────────────────────────────────

/** Empty effect of one layer (no motion = mask 1, no texture) for a category on a fixture set. */
export function createEffect(
  category: ChannelCategoryKey,
  layer: EffectLayer,
  fixtureIds: readonly (string | number)[],
  id: string = newUuid(),
): Effect {
  return {
    id,
    category,
    layer,
    fixtureIds: [...fixtureIds],
    motion: { timing: createLayerTiming(), items: [] },
    texture: { timing: createLayerTiming(), items: [] },
  };
}

/**
 * True when the effect adds nothing on top of its steps (no segment, no
 * texture). Step gradients are baked into the step values, so a `steps`
 * effect counts as empty here too.
 */
export function isEffectEmpty(effect: Effect): boolean {
  return effect.motion.items.length === 0 && effect.texture.items.length === 0;
}

// ── Motion ───────────────────────────────────────────────────────────────────

/** One even pass: short attack, a hold, a matching release, no gap. */
export function createEnvelope(): Envelope {
  return { attack: 0.25, hold: 0.25, release: 0.5, gap: 0, repeat: 1 };
}

/** Envelope of a new pulse: a breathe (attack and release, no hold), four times per segment. */
export function createPulseEnvelope(): Envelope {
  return { attack: 0.5, hold: 0, release: 0.5, gap: 0, repeat: 4 };
}

/**
 * Motion segment of a kind, covering the whole section (rule 15). Spatial
 * defaults per kind: `travel` runs left → right through the middle,
 * `expand` grows from the center with a ring front, `rotate` sweeps
 * around the center, `pattern` alternates the fixtures by position
 * (drawn order, every 2nd: approved UX PT-A), `pulse` breathes everywhere
 * at once (no space).
 */
export function createMotionSegment(kind: MotionKind, overrides: Partial<MotionSegment> = {}): MotionSegment {
  const base: MotionSegment = {
    id: newUuid(),
    start: 0,
    end: 1,
    row: 0,
    kind,
    origin: { x: 0.5, y: 0.5 },
    front: 'band',
    envelope: createEnvelope(),
    easing: 'linear',
    strength: 1,
  };
  switch (kind) {
    case 'travel':
      base.origin = { x: 0, y: 0.5 };
      base.target = { x: 1, y: 0.5 };
      break;
    case 'expand':
      base.radius = 0.5;
      base.front = 'ring';
      break;
    case 'rotate':
      break;
    case 'pattern':
      base.pattern = { unit: 'fixture', order: 'drawn', fold: 2 };
      break;
    case 'pulse':
      base.envelope = createPulseEnvelope();
      break;
  }
  return { ...base, ...overrides };
}

// ── Texture ──────────────────────────────────────────────────────────────────

/**
 * Default params per texture kind. Noise mirrors the defaults of
 * `plugins/noise/manifest.json` (its "Candle" preset) for the five params
 * the native port shares with the plugin, plus `rate` (random steps per
 * beat, engine default 8). Order matches the engine: frequency, variation,
 * coherence, sync, hardness, rate.
 */
export const TEXTURE_DEFAULT_PARAMS: Record<TextureKind, Record<string, number>> = {
  noise: { frequency: 0.5, variation: 1, coherence: 0, sync: 0, hardness: 0.2, rate: 8 },
  // Probability per 1/8-beat slot; decay 0–1 → 0.05–2 beats.
  sparkle: { density: 0.3, decay: 0.3 },
  // `rate` absent = the default of the layer's unit (`strobeRateDefault`:
  // 1/4 beat, or 10 Hz in time mode); once set it is stored in that unit.
  strobe: { flash: 0.3, scatter: 0 },
};

/** Default strobe rate in a texture layer's unit: 1/4 beat, or 10 Hz in time mode. */
export function strobeRateDefault(mode: SpeedConfig['mode']): number {
  return mode === 'time' ? 10 : 0.25;
}

/** Default area of the `space` anchor: a quarter of the stage around its center. */
export function createTextureArea(center: Vec2 = { x: 0.5, y: 0.5 }): TextureArea {
  return { center: { ...center }, size: { x: 0.5, y: 0.5 } };
}

/** Texture of a kind covering the whole section (plan: rule 17 changed), constant strength. */
export function createTexture(kind: TextureKind, overrides: Partial<Texture> = {}): Texture {
  return {
    id: newUuid(),
    start: 0,
    end: 1,
    row: 0,
    kind,
    anchor: 'progress',
    strengthCurve: [],
    params: { ...TEXTURE_DEFAULT_PARAMS[kind] },
    ...overrides,
  };
}

// ── Cloning ──────────────────────────────────────────────────────────────────

/** Deep copy of an effect (plain JSON). */
export function cloneEffect(effect: Effect): Effect {
  return JSON.parse(JSON.stringify(effect)) as Effect;
}

/** Deep copy of an effect list. */
export function cloneEffects(effects: readonly Effect[]): Effect[] {
  return effects.map(cloneEffect);
}

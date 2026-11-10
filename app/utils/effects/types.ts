/**
 * Effect model of the Steps · Motion · Texture editor
 * (architecture/effect-editor-implementation-plan.md §2.1).
 *
 * Steps stay on the channels (`ChannelChaserConfig`); an `Effect` is ONE
 * layer (`steps` | `motion` | `texture`) of one channel category on a fixture
 * set, so a fixture's motion and texture are chosen independently. All
 * types are plain JSON: persisted in the project, snapshotted by presets,
 * synced through `SetEffect` commands.
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { SpeedConfig } from '~/utils/engine/types';

// ── Shared ────────────────────────────────────────────────────────────────────

/** Normalized world position (0–1), same space as the distribution handle. */
export interface Vec2 {
  x: number;
  y: number;
}

/** How a layer repeats after one section (plan D5). */
export type Playback = 'loop' | 'pingpong' | 'once-hold';

/** Timing of one layer: today's `SpeedConfig` plus the playback mode. */
export interface LayerTiming {
  /** Mode 'beat' | 'time'; `beatValue` / `timeMs` = section length, `beatOffset` = offset. */
  speed: SpeedConfig;
  playback: Playback;
}

/** The three layers of an effect; also the editor tabs, in signal order. */
export type EffectLayer = 'steps' | 'motion' | 'texture';

/**
 * How a motion segment or texture combines with the elements in the
 * timeline rows below it (element blend modes; the top row lies on top).
 * `add` below + v, `multiply` below × v (mask), `subtract` below × (1 − v)
 * (cut out), `max` / `min` the brighter / darker value, `override` v.
 * Defaults (absent): `add` for motion, `multiply` for textures — the
 * behaviour of rules 24 and 26. See `app/utils/effects/element-blend.ts`.
 */
export type ElementBlend = 'add' | 'multiply' | 'subtract' | 'max' | 'min' | 'override';

/** Easing applied to a motion segment's local progress. */
export type Easing = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out';

// ── Motion ────────────────────────────────────────────────────────────────────

/** Kind of movement; decides how the sample's spatial position is measured. */
export type MotionKind = 'travel' | 'expand' | 'rotate' | 'pattern';

/** Shape of the moving light. */
export type MotionFront = 'band' | 'ring' | 'spot';

/**
 * What one fixture experiences while the front passes. The four parts are
 * relative weights, normalized to one pass by the engine.
 */
export interface Envelope {
  attack: number;
  hold: number;
  release: number;
  gap: number;
  /** Passes inside the segment (≥ 1). */
  repeat: number;
}

/**
 * What shares one number in a `pattern` segment (approved UX U-A):
 * `group` = a sidebar `FixtureGroup`, `fixture` = a whole fixture, `head` =
 * one head (beam), `space` = a cell of `MotionPattern.shape` around the line.
 */
export type PatternUnit = 'group' | 'fixture' | 'head' | 'space';

/**
 * Where the order restarts (approved UX S-A): `rig` = one order over the
 * whole selection, `container` = the same order inside each container
 * (heads inside each fixture, fixtures inside each group). Unused for
 * `group` and `space`.
 */
export type PatternRepeat = 'rig' | 'container';

/** Cell shape of the `space` unit (approved UX SH-A). */
export type PatternShape = 'stripes' | 'checker' | 'rings' | 'diamonds' | 'sectors';

/**
 * Where the order of a `pattern` segment comes from (approved UX PT-A):
 * `drawn` = projection on the drawn line (symmetry detected when the line
 * starts inside the rig), `patch` = fixture list / sidebar order. Unused
 * for `space` (the shape is the order) and for the `random` fold.
 */
export type PatternOrder = 'drawn' | 'patch';

/**
 * Fold of the order (approved UX F-A): 1 = one by one, n = every n-th
 * (1-2-1-2 … for 2), `pairs` = 1-1-2-2, `halves` = first half / second half,
 * `random` = seeded random steps of `MotionPattern.lit` units each
 * (follow-up 2026-11-06: Random moved from the order source to the fold).
 */
export type PatternFold = 1 | 2 | 3 | 4 | 'pairs' | 'halves' | 'random';

/** Order of a `pattern` segment (see `app/utils/effects/pattern.ts`). */
export interface MotionPattern {
  unit: PatternUnit;
  /** Absent = `rig`. */
  repeat?: PatternRepeat;
  /** `space` only; absent = `checker`. */
  shape?: PatternShape;
  /** `space` only: cell size in normalized world units; absent = a quarter of the line. */
  cell?: number;
  /** `sectors` shape: number of sectors (absent = 8). */
  sectors?: number;
  order: PatternOrder;
  fold: PatternFold;
  /** Drawn order line (normalized world); absent = the selection's main axis. */
  line?: { from: Vec2; to: Vec2 };
  /**
   * Explicit ranks from a Reassign session by fixture id, or by head key
   * (`patternHeadKey`) for the `head` unit; they override the order source
   * (units without one are placed by it).
   */
  ranks?: Record<string, number>;
  /** `random` fold: units lit at once (absent = 1). */
  lit?: number;
  /** Seed of the `random` fold (choosing Random again draws a new one). */
  seed?: number;
}

/** One movement section on the motion layer. */
export interface MotionSegment {
  id: string;
  /** Progress 0–1 within the motion section. */
  start: number;
  end: number;
  /**
   * Timeline row; segments in different rows run at the same time and
   * blend bottom → top with `blend` (rule 24; row 0 lies on top).
   */
  row: number;
  /** Blend against the rows below; absent = `add`. */
  blend?: ElementBlend;
  /**
   * View face this element computes in (view faces plan, per element):
   * heads are projected onto the face, depth is ignored. Set from the
   * canvas face when the element is created and never changed. Missing = top.
   */
  view?: import('~/utils/views/view-faces').ViewFace;
  kind: MotionKind;
  origin: Vec2;
  /** `travel`: arrow tip. */
  target?: Vec2;
  /** `expand`: reach; `rotate` with a spot: orbit radius (normalized world units). */
  radius?: number;
  /**
   * `band` / `ring`; `spot` is derived from `width` (approved UX FR-C:
   * no Front control). The wire front is `spot` when `width` is set on a
   * travel or rotate segment (`effectiveFront`).
   */
  front: MotionFront;
  /**
   * Spot width in normalized world units (travel: across the arrow, rotate:
   * across the orbit ring). Undefined = band; the host clears it when the
   * width handle is dragged outside the rig.
   */
  width?: number;
  envelope: Envelope;
  easing: Easing;
  pattern?: MotionPattern;
  /** 0–1. */
  strength: number;
}

// ── Texture ───────────────────────────────────────────────────────────────────

export type TextureKind = 'noise' | 'sparkle' | 'strobe';

/**
 * What a texture hangs on (approved UX A-A): `progress` = everywhere,
 * `front` = strength follows the summed motion mask, `space` = inside
 * `Texture.area` with a soft edge.
 */
export type TextureAnchor = 'progress' | 'front' | 'space';

/** Rectangle of the `space` anchor (normalized world units). */
export interface TextureArea {
  center: Vec2;
  /** Full width and height. */
  size: Vec2;
}

/** A point of a texture's strength over its own duration. */
export interface CurvePoint {
  /** 0–1 within the texture. */
  pos: number;
  /** 0–1. */
  value: number;
}

/** One texture on the texture layer. */
export interface Texture {
  id: string;
  /** Progress 0–1 within the texture section. */
  start: number;
  end: number;
  /**
   * Timeline row; overlapping textures blend bottom → top with `blend`
   * (rule 26; row 0 lies on top).
   */
  row: number;
  /** Blend against the rows below; absent = `multiply`. */
  blend?: ElementBlend;
  /**
   * View face this element computes in (view faces plan, per element):
   * heads are projected onto the face, depth is ignored. Set from the
   * canvas face when the element is created and never changed. Missing = top.
   */
  view?: import('~/utils/views/view-faces').ViewFace;
  kind: TextureKind;
  anchor: TextureAnchor;
  /** Strength over the texture's duration; empty = constant 1. */
  strengthCurve: CurvePoint[];
  /**
   * Kind params (`TEXTURE_DEFAULT_PARAMS`): noise frequency, variation,
   * coherence, sync, hardness (0–1) and rate; sparkle density, decay (0–1);
   * strobe rate (period in beats, or Hz when the texture layer is in time
   * mode — stored in the layer's unit), flash (on fraction 0–1), scatter (0–1).
   */
  params: Record<string, number>;
  /** Area of the `space` anchor (kept when the anchor changes). */
  area?: TextureArea;
  presetId?: string;
}

// ── Step gradient ─────────────────────────────────────────────────────────────

/**
 * Values of a gradient stop by channel type (e.g. `{ RED: 255, GREEN: 0,
 * BLUE: 0, WHITE: 0 }`), 0–255. Types a stop lacks are not baked.
 */
export type StopValues = Record<string, number>;

/** One stop of a step gradient. */
export interface GradientStop {
  /** 0–1 along the line `from → to`. */
  pos: number;
  values: StopValues;
}

/**
 * A spatial gradient on one step (approved UX S-B / O-B+C): the step's
 * values of `fixtureIds` are baked from the stops by projecting every head
 * onto `from → to` (`app/utils/effects/gradient-bake.ts`).
 */
export interface StepGradient {
  stepIndex: number;
  from: Vec2;
  to: Vec2;
  /** Sorted by `pos`; at least two (one left = solid again). */
  stops: GradientStop[];
  /** Fixtures the gradient covers (the selection when it was drawn). */
  fixtureIds: (string | number)[];
  /**
   * View face this element computes in (view faces plan, per element):
   * heads are projected onto the face, depth is ignored. Set from the
   * canvas face when the element is created and never changed. Missing = top.
   */
  view?: import('~/utils/views/view-faces').ViewFace;
}

// ── Effect ────────────────────────────────────────────────────────────────────

export interface MotionLayerState {
  timing: LayerTiming;
  /** Empty = mask 1 everywhere. */
  items: MotionSegment[];
}

export interface TextureLayerState {
  timing: LayerTiming;
  items: Texture[];
}

/**
 * One layer of one channel category on a fixture set. A fixture belongs to at
 * most one effect per (category, layer) — e.g. it is in "Motion A" or
 * "Motion B", never both, and independently in one texture effect.
 *
 * Only the field of the effect's own `layer` carries content: a `motion`
 * effect has no textures, a `texture` effect no segments and a `steps`
 * effect only holds `gradients` (the steps themselves stay on the
 * channels). The other layer states stay empty so the engine format and the
 * layer helpers keep one shape.
 */
export interface Effect {
  id: string;
  category: ChannelCategoryKey;
  /** The layer this effect programs. */
  layer: EffectLayer;
  fixtureIds: (string | number)[];
  motion: MotionLayerState;
  texture: TextureLayerState;
  /** Step gradients (at most one per step); baked into the chasers' step values. */
  gradients?: StepGradient[];
}

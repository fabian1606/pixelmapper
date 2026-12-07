/**
 * Seeded random project generator and round-trip helpers (persistence proof
 * harness for the million-channels rewrite).
 *
 * `randomProjectState(seed)` builds a project state the app could have — the
 * exact arguments of `serializeProject` — exercising every field of
 * `ProjectSnapshot`, `SerializedFixture`, `SerializedChannel`,
 * `SerializedBeam` and `SerializedGroup`. The PRNG is our own (mulberry32),
 * so a failing seed reproduces on every machine.
 *
 * Plugging in a persistence pipeline:
 *
 * ```ts
 * const report = await roundTripReport(randomProjectState(seed), {
 *   save: state => mySave(snapshotOfState(state)),
 *   load: saved => loadProjectState(myLoad(saved)),
 * });
 * expect(report.firstTrip).toBeNull();   // load(save(x)) == normalize(x)
 * expect(report.fixedPoint).toBeNull();  // the second trip changes nothing
 * ```
 *
 * Not part of the snapshot (so not generated): universes / connector
 * mappings (stored per device, ADR D18), OFL definitions and capabilities
 * (`Fixture.definition`, `Channel.oflCapabilities` / `oflWheels`) and
 * kind beam pixel offsets (`Beam.offsetPx`, rebuilt from the kind).
 */
import { defineFixtureKind, type Json, type KindBuildResult, type ParamValue } from '@pixelmapper/extension-api';
import { Fixture } from './core/fixture';
import { FixtureGroup, type SceneNode } from './core/group';
import { Beam } from './core/beam';
import type { Channel, ChannelRenderInfo, ChannelRole, RenderRange } from './core/channel';
import type { ChannelChaserConfig, ChannelType, ModifierInstance, SpeedConfig } from './types';
import type { OverwriteTarget, Preset, PresetCategory, PresetCategoryType, PresetType } from './preset-types';
import { deserializeProject, serializeProject, type ProjectSnapshot } from './serialize';
import { collectFixtures, nonMembers } from './scene-tree';
import { createKindFixture, getKind } from '~/utils/kinds/kind-host';
import { registerExtension } from '~/utils/extensions/registry';
import { createDistribution } from '~/utils/engine/distribution/create';
import { createEffect, createEnvelope, createLayerTiming, TEXTURE_DEFAULT_PARAMS } from '~/utils/effects/defaults';
import type {
  Effect,
  EffectLayer,
  ElementBlend,
  MotionKind,
  MotionPattern,
  MotionSegment,
  Playback,
  StepGradient,
  Texture,
  TextureKind,
  Vec2,
} from '~/utils/effects/types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { ViewFace } from '~/utils/views/view-faces';
import {
  normalizePageWidgetTypes,
  type ButtonAction,
  type CoreLiveWidgetType,
  type LiveControllerInstance,
  type LiveMapping,
  type LiveMappingType,
  type LivePage,
  type LiveSection,
  type LiveWidget,
  type MovingHeadPosition,
} from '~/utils/live/types';
import type { ProjectRequirement } from '~/utils/extensions/requires';

// ── Project state ────────────────────────────────────────────────────────────

/** Everything `serializeProject` takes, by name (the in-memory project). */
export interface ProjectState {
  sceneNodes: SceneNode[];
  savedPresets: Preset[];
  globalBases: Record<string, number>;
  modifiers: ModifierInstance[];
  livePages: LivePage[];
  liveControllers: LiveControllerInstance[];
  selectedPresetId: string | null;
  globalBpm: number;
  clockEpoch: number;
  activeSectionMembers: Record<string, string[]>;
  savedPositions: MovingHeadPosition[];
  requires: ProjectRequirement[];
  extensionData: Record<string, Record<string, unknown>> | undefined;
  effects: Effect[];
}

/** Size knobs of `randomProjectState`. */
export interface RandomProjectOptions {
  /** Number of fixtures (kind fixtures included). Default: 3–24. */
  fixtures?: number;
  /** Maximum group nesting depth. Default 3. */
  maxDepth?: number;
}

// ── PRNG ─────────────────────────────────────────────────────────────────────

/** Small seeded PRNG (mulberry32) with the helpers the generator needs. */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6D2B79F5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [min, max] (inclusive). */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** Float in [min, max); never -0. */
  float(min: number, max: number): number {
    return noNegZero(min + this.next() * (max - min));
  }

  /** True with probability `p`. */
  chance(p = 0.5): boolean {
    return this.next() < p;
  }

  /** One element of a non-empty list. */
  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.next() * list.length)]!;
  }

  /** A shuffled copy (Fisher–Yates). */
  shuffle<T>(list: readonly T[]): T[] {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  /** A random subset (random order), `min`..`max` elements. */
  subset<T>(list: readonly T[], min = 0, max = list.length): T[] {
    return this.shuffle(list).slice(0, this.int(Math.min(min, list.length), Math.min(max, list.length)));
  }

  /** Deterministic UUID-shaped id. */
  uuid(): string {
    const hex = () => this.int(0, 0xFFFF).toString(16).padStart(4, '0');
    return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`;
  }
}

/** JSON writes -0 as 0; the generator never produces -0. */
function noNegZero(n: number): number {
  return n === 0 ? 0 : n;
}

/** Object from entries in random insertion order (key order must not matter). */
function shuffledObject<T>(rng: Rng, entries: Array<[string, T]>): Record<string, T> {
  return Object.fromEntries(rng.shuffle(entries));
}

// ── Random JSON (extension data) ─────────────────────────────────────────────

/** Strings that stress encoders: unicode, escapes, whitespace, empty. */
const TRICKY_STRINGS = [
  '', ' ', 'plain', 'Ünïcödé ßtraße', '日本語のテキスト', 'emoji 🎛️💡🌈', 'family 👨‍👩‍👧‍👦', 'é combining',
  'quote " and \\ backslash', 'new\nline\ttab\r', '{"looks":"like json"}', 'null', '0', 'RTL مرحبا', '\u0000 nul',
];

/** Numbers that stress encoders: negative, fractional, tiny, huge, integers. */
function trickyNumber(rng: Rng): number {
  switch (rng.int(0, 6)) {
    case 0: return rng.int(-1000, 1000);
    case 1: return rng.float(-1, 1);
    case 2: return noNegZero(rng.float(-1e6, 1e6) * 1e-12);
    case 3: return rng.pick([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1e300, -1e-300, 0.1 + 0.2]);
    case 4: return rng.int(0, 255);
    default: return rng.float(-1e4, 1e4);
  }
}

/** A random JSON value of bounded depth (no undefined, NaN or -0: not JSON). */
function randomJson(rng: Rng, depth: number): unknown {
  const leafOnly = depth <= 0;
  switch (rng.int(0, leafOnly ? 3 : 5)) {
    case 0: return rng.pick(TRICKY_STRINGS) + (rng.chance(0.3) ? String(rng.int(0, 99)) : '');
    case 1: return trickyNumber(rng);
    case 2: return rng.chance();
    case 3: return null;
    case 4: return Array.from({ length: rng.int(0, 4) }, () => randomJson(rng, depth - 1));
    default: return randomJsonObject(rng, depth - 1);
  }
}

/** A random JSON object; keys include unicode and integer-like keys, random order. */
function randomJsonObject(rng: Rng, depth: number): Record<string, unknown> {
  const keys = new Set<string>();
  const n = rng.int(0, 5);
  while (keys.size < n) keys.add(rng.pick(['a', 'zeta', 'Ä-key', '键', '🔑', '10', '2', 'with space', 'camelCase', 'x.y']) + (rng.chance(0.4) ? rng.int(0, 9) : ''));
  return shuffledObject(rng, [...keys].map(k => [k, randomJson(rng, depth)]));
}

/** Namespaced extension data `{ [extensionId]: { [key]: json } }`. */
function randomExtensionData(rng: Rng): Record<string, Record<string, unknown>> {
  const ids = rng.subset(['acme.meter', 'pm-notes', 'ext-ünï', 'neopixel-strip'], 1, 3);
  return shuffledObject(rng, ids.map(id => [id, randomJsonObject(rng, 3)]));
}

// ── Test fixture kind ────────────────────────────────────────────────────────

/** Config of the generator's fixture kind: a curved row of RGB(W) pixels. */
interface PixelArcConfig {
  count: number;
  spacing: number;
  bend: number;
  white: boolean;
}

/** Id of the kind whose extension is never installed (loads from the compiled cache). */
export const MISSING_KIND_ID = 'rp-uninstalled-kind';

/**
 * Fixture kind used by the generator (registered by
 * `registerRandomProjectKinds`): pixels on an arc, one beam per pixel with
 * two emitters, a polyline body and vertex handles. Pure and deterministic.
 */
export const RANDOM_PROJECT_KIND = defineFixtureKind<PixelArcConfig>({
  id: 'rp-pixel-arc',
  version: '1.2.0',
  label: 'Pixel arc',
  icon: 'spline',
  description: 'Generator kind: an arc of RGB(W) pixels.',
  configSchema: [{ key: 'count', type: 'int', min: 1, max: 64, default: 4, label: 'Pixels' }],
  defaults: () => ({ count: 4, spacing: 12, bend: 0, white: false }),
  build(config): KindBuildResult {
    const per = config.white ? 4 : 3;
    const types = (['RED', 'GREEN', 'BLUE', 'WHITE'] as const).slice(0, per);
    const colors = ['#FF0000', '#00FF00', '#0000FF', '#FFFFFF'];
    const pos = (p: number) => {
      const x = (p - (config.count - 1) / 2) * config.spacing;
      return { x, y: config.bend * x * x / 100 };
    };
    const points = Array.from({ length: config.count }, (_, p) => pos(p));
    const xs = points.map(p => p.x);
    const ys = points.map(p => p.y);
    const minX = Math.min(...xs) - 6;
    const minY = Math.min(...ys) - 6;
    return {
      channels: Array.from({ length: config.count * per }, (_, i) => ({
        type: types[i % per]!,
        role: 'COLOR' as const,
        addressOffset: i,
        colorValue: colors[i % per]!,
        defaultValue: 0,
        name: `${types[i % per]} ${Math.floor(i / per) + 1}`,
        beamId: `px${Math.floor(i / per)}`,
      })),
      beams: points.map((p, i) => ({
        id: `px${i}`,
        pos: p,
        emitters: [{ x: p.x - 2, y: p.y }, { x: p.x + 2, y: p.y }],
        emitterRadius: 3,
      })),
      body: [{ type: 'polyline' as const, points, width: 4, style: { stroke: 'var(--border)', opacity: 0.8 } }],
      handles: points.map((p, i) => ({ id: `v${i}`, pos: p, role: i === 0 ? 'anchor' as const : 'vertex' as const })),
      bounds: { x: minX, y: minY, w: Math.max(...xs) + 6 - minX, h: Math.max(...ys) + 6 - minY },
    };
  },
  library: { category: 'Pixel Bar' },
  spansUniverses: true,
});

/**
 * Registers the generator's kind extension (idempotent). With it installed,
 * loading rebuilds `rp-pixel-arc` fixtures from their config; without it the
 * compiled cache is used. `MISSING_KIND_ID` is never registered.
 */
export function registerRandomProjectKinds(): void {
  if (getKind(RANDOM_PROJECT_KIND.id)) return;
  registerExtension({
    id: 'rp-kinds', version: '1.0.0', apiVersion: '^1.0.0', displayName: 'Random project kinds',
    description: 'Fixture kinds of the random project generator.',
    contributes: { fixtureKinds: [RANDOM_PROJECT_KIND as never] },
  });
}

// ── Channels ─────────────────────────────────────────────────────────────────

/** Color channel types and their peak hue. */
const COLOR_HUES: Partial<Record<ChannelType, string>> = {
  RED: '#FF0000', GREEN: '#00FF00', BLUE: '#0000FF', WHITE: '#FFFFFF', WARM_WHITE: '#FFD9A0',
  COOL_WHITE: '#D0E4FF', AMBER: '#FFBF00', UV: '#7F00FF', CYAN: '#00FFFF', MAGENTA: '#FF00FF',
  YELLOW: '#FFFF00', LIME: '#BFFF00', INDIGO: '#4B0082',
};

/** Every channel type (`ChannelType`). */
const ALL_TYPES: ChannelType[] = [
  'RED', 'GREEN', 'BLUE', 'WHITE', 'WARM_WHITE', 'COOL_WHITE', 'AMBER', 'UV', 'CYAN', 'MAGENTA', 'YELLOW', 'LIME', 'INDIGO',
  'COLOR_WHEEL', 'COLOR_PRESET', 'COLOR_TEMPERATURE', 'DIMMER', 'PAN', 'PAN_CONTINUOUS', 'TILT', 'TILT_CONTINUOUS',
  'PANTILT_SPEED', 'STROBE', 'STROBE_SPEED', 'STROBE_DURATION', 'ZOOM', 'FOCUS', 'IRIS', 'IRIS_EFFECT', 'FROST',
  'FROST_EFFECT', 'BEAM_ANGLE', 'BEAM_POSITION', 'GOBO_WHEEL', 'GOBO_SPIN', 'PRISM', 'PRISM_ROTATION', 'BLADE',
  'BLADE_ROTATION', 'BLADE_SYSTEM_ROTATION', 'EFFECT', 'EFFECT_SPEED', 'EFFECT_DURATION', 'EFFECT_PARAMETER',
  'SOUND_SENSITIVITY', 'ROTATION', 'SPEED', 'TIME', 'FOG', 'FOG_OUTPUT', 'FOG_TYPE', 'MAINTENANCE', 'GENERIC',
  'NO_FUNCTION', 'CUSTOM',
];

/** Every channel role. */
const ALL_ROLES: ChannelRole[] = ['COLOR', 'DIMMER', 'COLOR_WHEEL', 'SHUTTER', 'NONE'];

/** The usual role of a channel type (what the OFL import assigns). */
function usualRole(type: ChannelType): ChannelRole {
  if (COLOR_HUES[type]) return 'COLOR';
  if (type === 'DIMMER') return 'DIMMER';
  if (type === 'COLOR_WHEEL' || type === 'COLOR_PRESET' || type === 'COLOR_TEMPERATURE') return 'COLOR_WHEEL';
  if (type === 'STROBE') return 'SHUTTER';
  return 'NONE';
}

/**
 * True for the pre-photometric combinations `deserializeChannel` migrates
 * (color wheels with role COLOR, strobes with role NONE, both without
 * renderInfo). Current fixtures never have them, so the generator avoids them.
 */
function isLegacyCombination(type: ChannelType, role: ChannelRole, hasRenderInfo: boolean): boolean {
  if (hasRenderInfo) return false;
  if ((type === 'COLOR_WHEEL' || type === 'COLOR_PRESET' || type === 'COLOR_TEMPERATURE') && role === 'COLOR') return true;
  return type === 'STROBE' && role === 'NONE';
}

/** A random 8-bit RGB triple. */
function rgb(rng: Rng): [number, number, number] {
  return [rng.int(0, 255), rng.int(0, 255), rng.int(0, 255)];
}

/** Render ranges covering 0–255 with color and shutter kinds (with/without `rgbEnd`). */
function randomRenderInfo(rng: Rng, kind: 'color' | 'shutter' | 'mixed'): ChannelRenderInfo {
  const cuts = [...new Set(Array.from({ length: rng.int(0, 5) }, () => rng.int(1, 254)))].sort((a, b) => a - b);
  const bounds = [0, ...cuts, 256];
  const ranges: RenderRange[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const min = bounds[i]!;
    const max = bounds[i + 1]! - 1;
    const k = kind === 'mixed' ? rng.pick(['color', 'shutter'] as const) : kind;
    if (k === 'shutter') {
      ranges.push({ kind: 'shutter', min, max, freqStart: rng.pick([-1, 0, rng.float(0.5, 25)]), freqEnd: rng.pick([-1, 0, rng.float(0.5, 25)]) });
    }
    else {
      ranges.push({ kind: 'color', min, max, rgb: rgb(rng), ...(rng.chance(0.4) ? { rgbEnd: rgb(rng) } : {}) });
    }
  }
  return { ranges };
}

/** A random layer speed (`time` or `beat`). */
function randomSpeed(rng: Rng): SpeedConfig {
  return shuffledObject<unknown>(rng, [
    ['mode', rng.pick(['time', 'beat'] as const)],
    ['timeMs', rng.pick([0, 250, 1000, rng.int(1, 60000)])],
    ['beatValue', rng.pick([0, 0.125, 0.25, 0.5, 1, 2, 4, 8, 16])],
    ['beatOffset', rng.pick([0, 0.25, 0.5, -0.25, rng.float(-4, 4)])],
  ]) as unknown as SpeedConfig;
}

/** Every playback mode. */
const PLAYBACKS: Playback[] = ['loop', 'pingpong', 'once-hold'];

/**
 * A chaser config with every optional field present or absent at random,
 * keys in random insertion order. `max` = top DMX value of the channel.
 */
function randomChaser(rng: Rng, max: number): ChannelChaserConfig {
  const steps = rng.chance(0.5) ? 1 : rng.int(2, 16);
  const entries: Array<[string, unknown]> = [
    ['stepValues', Array.from({ length: steps }, () => rng.int(0, max))],
    ['stepsCount', steps],
    ['activeEditStep', rng.int(0, steps - 1)],
    ['isPlaying', steps > 1 && rng.chance()],
    ['stepDuration', randomSpeed(rng)],
    ['fadeDuration', randomSpeed(rng)],
  ];
  if (rng.chance(0.3)) entries.push(['stepLengths', Array.from({ length: steps }, () => rng.pick([0.25, 0.5, 1, 2, rng.float(0.1, 4)]))]);
  if (rng.chance(0.3)) entries.push(['playback', rng.pick(PLAYBACKS)]);
  if (rng.chance(0.3)) entries.push(['cycle', rng.pick([0, 4, 8, rng.float(1, 32)])]);
  return shuffledObject(rng, entries) as unknown as ChannelChaserConfig;
}

/** Allocates DMX offsets inside one fixture. */
class OffsetAllocator {
  next = 0;

  /** Reserves `n` consecutive offsets and returns the first. */
  take(n: number): number {
    const o = this.next;
    this.next += n;
    return o;
  }
}

/**
 * One logical channel (plus, for 16/24-bit, an optional `isFine` alias
 * channel per fine byte, like the OFL import emits). Every optional field is
 * present or absent at random; roles follow the type mostly but any
 * non-legacy role mix occurs.
 */
function randomChannels(rng: Rng, alloc: OffsetAllocator, type: ChannelType, beamId?: string): Channel[] {
  const resolution: 1 | 2 | 3 = rng.chance(0.75) ? 1 : rng.pick([2, 3] as const);
  const coarse = alloc.take(resolution);
  const fines = Array.from({ length: resolution - 1 }, (_, i) => coarse + 1 + i);
  let role = rng.chance(0.85) ? usualRole(type) : rng.pick(ALL_ROLES);
  const renderInfo = role === 'COLOR_WHEEL'
    ? (rng.chance(0.8) ? randomRenderInfo(rng, 'color') : undefined)
    : role === 'SHUTTER'
      ? (rng.chance(0.8) ? randomRenderInfo(rng, 'shutter') : undefined)
      : (rng.chance(0.05) ? randomRenderInfo(rng, 'mixed') : undefined);
  if (isLegacyCombination(type, role, !!renderInfo)) role = usualRole(type);
  const max = resolution === 1 ? 255 : rng.pick([255, 65535]);
  const ch: Channel = {
    type,
    addressOffset: coarse,
    role,
    colorValue: COLOR_HUES[type] ?? rng.pick(['#FFFFFF', '#000000', '#12ab9F']),
    defaultValue: rng.pick([0, 0, 255, 128, rng.int(0, 255)]),
    chaserConfig: randomChaser(rng, max),
  };
  // Optional fields: absent or present (some with explicit `undefined`, as
  // `applyKindBuild` / the OFL import write them).
  if (resolution > 1 || rng.chance(0.3)) ch.resolution = resolution;
  if (resolution > 1) ch.fineAddressOffsets = fines;
  else if (rng.chance(0.05)) ch.fineAddressOffsets = [];
  if (rng.chance(0.1)) ch.isFine = false;
  if (rng.chance(0.6)) ch.oflChannelName = rng.pick(['Dimmer', 'Red', 'Pan', 'Shutter / Strobe', 'Farbrad Ä', '色']);
  if (rng.chance(0.5)) {
    const lo = rng.int(0, 200);
    ch.rangeMin = lo;
    ch.rangeMax = rng.int(lo, 255);
  }
  else if (rng.chance(0.2)) {
    ch.rangeMax = rng.int(1, 255);
  }
  if (beamId !== undefined) ch.beamId = beamId;
  if (renderInfo) ch.renderInfo = renderInfo;
  const out = [ch];
  // Fine alias channels (`isFine`), not always present. Like the OFL
  // factory they are GENERIC / NONE (a STROBE alias with role NONE would be
  // a legacy combination and migrate on load).
  if (resolution > 1 && rng.chance(0.6)) {
    for (const off of fines) {
      out.push({
        type: 'GENERIC',
        addressOffset: off,
        isFine: true,
        role: 'NONE',
        colorValue: ch.colorValue,
        ...(rng.chance() ? { oflChannelName: `${ch.oflChannelName ?? type} fine` } : {}),
        defaultValue: 0,
        ...(beamId !== undefined ? { beamId } : {}),
        chaserConfig: randomChaser(rng, 255),
      });
    }
  }
  return out;
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Fixture templates the generator mixes. */
type FixtureTemplate = 'par' | 'pixel-bar' | 'moving-head' | 'generic' | 'random';

/** OFL keys the generator writes into `oflKey` / `source`. */
const OFL_KEYS = ['generic/drgb-fader', 'cameo/flat-pro-18', 'chauvet-dj/intimidator-spot-360', 'eurolite/led-bar-12'];

/** Builds the channels and beams of a template; returns the channels. */
function templateChannels(rng: Rng, template: FixtureTemplate, f: Fixture): Channel[] {
  const alloc = new OffsetAllocator();
  const channels: Channel[] = [];
  const add = (type: ChannelType, beamId?: string) => channels.push(...randomChannels(rng, alloc, type, beamId));
  switch (template) {
    case 'par':
      if (rng.chance()) add('DIMMER');
      for (const t of rng.subset(['RED', 'GREEN', 'BLUE', 'WHITE', 'AMBER', 'UV', 'LIME', 'INDIGO'] as ChannelType[], 3)) add(t);
      if (rng.chance()) add('STROBE');
      break;
    case 'pixel-bar': {
      // Multi-beam: one color set per head, master dimmer without beam.
      const heads = rng.int(2, 16);
      const colors = rng.pick([['RED', 'GREEN', 'BLUE'], ['RED', 'GREEN', 'BLUE', 'WHITE'], ['CYAN', 'MAGENTA', 'YELLOW']] as ChannelType[][]);
      f.beams = Array.from({ length: heads }, (_, h) => beamOf(rng, `beam-${h}`, h / Math.max(1, heads - 1) - 0.5, 0));
      if (rng.chance()) add('DIMMER');
      for (let h = 0; h < heads; h++) for (const c of colors) add(c, `beam-${h}`);
      break;
    }
    case 'moving-head':
      for (const t of ['PAN', 'TILT', 'PANTILT_SPEED', 'DIMMER', 'STROBE', 'COLOR_WHEEL', 'GOBO_WHEEL', 'GOBO_SPIN', 'PRISM', 'FOCUS', 'ZOOM'] as ChannelType[]) {
        if (t === 'PAN' || t === 'TILT' || rng.chance(0.7)) add(t);
      }
      break;
    case 'generic':
      add(rng.pick(['DIMMER', 'FOG', 'FOG_OUTPUT', 'GENERIC', 'NO_FUNCTION', 'CUSTOM'] as ChannelType[]));
      break;
    case 'random':
      for (let i = rng.int(1, 12); i > 0; i--) add(rng.pick(ALL_TYPES));
      break;
  }
  return channels;
}

/** A beam with a random offset; `localZ` occasionally absent (as in pre-3D snapshots). */
function beamOf(rng: Rng, id: string, x: number, y: number): Beam {
  const b = new Beam(id, noNegZero(x), noNegZero(y), rng.chance(0.3) ? rng.float(-0.2, 0.2) : 0);
  if (rng.chance(0.1)) (b as { localZ?: number }).localZ = undefined;
  return b;
}

/** Random placement + 3D fields; optional numbers sometimes absent. */
function placeFixture(rng: Rng, f: Fixture, kind: boolean): void {
  f.fixturePosition = { x: rng.float(0, 1), y: rng.float(0, 1) };
  if (!kind) f.fixtureSize = { x: rng.pick([1, 0.5, 2, rng.float(0.2, 4)]), y: rng.pick([1, 0.5, 2, rng.float(0.2, 4)]) };
  f.rotation = rng.pick([0, 90, 180, 270, rng.float(0, 360)]);
  // Absent 3D fields read as 0 on load (fixtures from older snapshots).
  const opt = (v: number) => (rng.chance(0.1) ? undefined : v) as number;
  f.positionZ = opt(rng.chance() ? 0 : rng.float(0, 0.5));
  f.tiltX = opt(rng.pick([0, 180, rng.float(-90, 90)]));
  f.rollZ = opt(rng.pick([0, rng.float(-180, 180)]));
}

/** Plain (OFL / custom / legacy) fixture with all optional fields at random. */
function randomPlainFixture(rng: Rng, id: string | number): Fixture {
  const template = rng.pick(['par', 'par', 'pixel-bar', 'moving-head', 'generic', 'random'] as FixtureTemplate[]);
  const f = new Fixture(id);
  f.channels = templateChannels(rng, template, f);
  if (template !== 'pixel-bar' && rng.chance(0.15)) {
    // Extra heads on non-bar fixtures (e.g. a two-head moving light).
    f.beams = [beamOf(rng, 'beam-0', 0, 0), beamOf(rng, 'beam-1', rng.float(-0.5, 0.5), rng.float(-0.5, 0.5))];
  }
  else if (template !== 'pixel-bar' && rng.chance(0.1)) {
    f.beams = [beamOf(rng, 'beam-0', 0, 0)];
  }
  placeFixture(rng, f, false);
  f.name = rng.pick(['Par', 'Bar', 'Spot', 'Wash', 'Fog', 'Fixture']) + ` ${rng.pick(['', 'ü', '#', '🎛️'])}${String(id)}`;
  const source = rng.pick(['ofl', 'custom', 'legacy'] as const);
  if (source === 'ofl') {
    const key = rng.pick(OFL_KEYS);
    f.oflKey = key;
    f.manufacturer = key.split('/')[0]!;
    f.fixtureType = key.split('/')[1]!;
    if (rng.chance(0.8)) f.source = { key, modeIndex: rng.int(0, 3) };
  }
  else if (source === 'custom') {
    f.manufacturer = 'Custom';
    f.fixtureType = rng.pick(['My Bar', 'Selbstbau Ä', 'Test']);
    f.source = { key: `custom/${rng.uuid()}`, modeIndex: rng.int(0, 2) };
  }
  else {
    f.manufacturer = rng.pick(['', 'Generic']);
    f.fixtureType = rng.pick(['', 'Dimmer']);
    if (rng.chance(0.3)) f.oflKey = rng.pick(OFL_KEYS);
  }
  if (template === 'moving-head' || rng.chance(0.1)) {
    if (rng.chance(0.7)) f.lensDegreesMinMax = [rng.int(2, 20), rng.int(20, 60)];
    if (rng.chance(0.7)) {
      f.motionRange = {
        ...(rng.chance(0.8) ? { pan: [0, rng.pick([540, 630, 360])] as [number, number] } : {}),
        ...(rng.chance(0.8) ? { tilt: [rng.pick([0, 270]), rng.pick([270, 0, -135])] as [number, number] } : {}),
        ...(rng.chance(0.2) ? { panContinuous: true } : {}),
        ...(rng.chance(0.2) ? { tiltContinuous: true } : {}),
      };
    }
    if (rng.chance(0.7)) f.dimensionsMm = [rng.int(100, 500), rng.int(100, 700), rng.int(100, 400)];
  }
  if (rng.chance(0.25)) f.extensionData = randomExtensionData(rng);
  return f;
}

/**
 * Kind fixture: built by `createKindFixture` (the app's path), then its
 * programmed state (chasers, ranges) and placement randomized. With
 * `installed` false the kind id is `MISSING_KIND_ID`, i.e. a project whose
 * kind extension is not installed (loads from the compiled cache).
 */
function randomKindFixture(rng: Rng, id: string | number, installed: boolean): Fixture {
  const config: PixelArcConfig = { count: rng.int(1, 12), spacing: rng.pick([8, 12, rng.float(4, 30)]), bend: rng.pick([0, rng.float(-2, 2)]), white: rng.chance() };
  const f = createKindFixture(RANDOM_PROJECT_KIND as never, { id, config: config as unknown as Json, position: { x: 0.5, y: 0.5 }, name: `Arc ${String(id)}` });
  if (!installed) f.kind!.id = MISSING_KIND_ID;
  placeFixture(rng, f, true);
  for (const ch of f.channels) {
    ch.chaserConfig = randomChaser(rng, 255);
    if (rng.chance(0.2)) {
      ch.rangeMin = rng.int(0, 100);
      ch.rangeMax = rng.int(100, 255);
    }
  }
  if (rng.chance(0.3)) f.extensionData = randomExtensionData(rng);
  return f;
}

// ── Scene tree ───────────────────────────────────────────────────────────────

/** Allocates ids unique by `String(id)` (links resolve by string), mixing numbers and strings. */
class IdAllocator {
  private n = 0;

  constructor(private rng: Rng) { }

  /** Next id: a number, a numeric-looking string never equal to a number id, or a uuid. */
  next(): string | number {
    this.n++;
    switch (this.rng.int(0, 2)) {
      case 0: return this.n;
      case 1: return `f-${this.n}`;
      default: return `${this.rng.uuid()}-${this.n}`;
    }
  }
}

/**
 * Builds the tree: fixtures are dealt into nested groups (random depth and
 * `expanded`), then links are added bottom-up with the loader's rule
 * (`nonMembers`: never a deep member of the group, incl. links of nested
 * groups, each once), so every generated link survives `deserializeSceneNodes`.
 */
function randomSceneTree(rng: Rng, ids: IdAllocator, fixtures: Fixture[], maxDepth: number): SceneNode[] {
  const roots: SceneNode[] = [];
  const groups: FixtureGroup[] = [];
  const makeGroup = (parent: FixtureGroup | null): FixtureGroup => {
    const g = new FixtureGroup(ids.next(), rng.pick(['Group', 'Front', 'Bühne links', '舞台', 'Bars 🎚️', '']));
    g.expanded = rng.chance();
    if (parent) parent.addChild(g);
    else roots.push(g);
    groups.push(g);
    return g;
  };
  const depthOf = (g: FixtureGroup) => {
    let d = 0;
    for (let n: FixtureGroup | null = g; n; n = n.parent) d++;
    return d;
  };
  for (const f of fixtures) {
    const r = rng.next();
    if (r < 0.25 || groups.length === 0) {
      if (rng.chance(0.4)) roots.push(f);
      else makeGroup(null).addChild(f);
      continue;
    }
    const target = rng.pick(groups);
    if (r < 0.4 && depthOf(target) < maxDepth) makeGroup(target).addChild(f);
    else target.addChild(f);
  }
  if (rng.chance(0.2)) makeGroup(rng.chance() ? null : groups[0] ?? null); // an empty group
  // Links, children before parents (the loader's order).
  const all = collectFixtures(roots);
  const postOrder = [...groups].sort((a, b) => depthOf(b) - depthOf(a));
  for (const g of postOrder) {
    if (!rng.chance(0.4)) continue;
    g.addLinks(nonMembers(g, rng.subset(all, 1, 4)));
  }
  return roots;
}

// ── Effects ──────────────────────────────────────────────────────────────────

/** Category keys (`ChannelCategoryKey`, without importing the icon module). */
const CATEGORIES: ChannelCategoryKey[] = ['intensity', 'color', 'position', 'beam', 'shaping', 'effects', 'control'];
/** Every view face. */
const FACES: ViewFace[] = ['top', 'bottom', 'front', 'back', 'left', 'right'];
/** Every element blend. */
const BLENDS: ElementBlend[] = ['add', 'multiply', 'subtract', 'max', 'min', 'override'];

/** A normalized point (occasionally off-stage). */
function vec(rng: Rng): Vec2 {
  return { x: rng.float(-0.2, 1.2), y: rng.float(-0.2, 1.2) };
}

/** A section range 0 ≤ start < end ≤ 1. */
function span(rng: Rng): { start: number; end: number } {
  if (rng.chance(0.4)) return { start: 0, end: 1 };
  const a = rng.float(0, 0.9);
  return { start: a, end: rng.float(a + 0.01, 1) };
}

/** A pattern order with every optional field at random. */
function randomPattern(rng: Rng, fixtureIds: (string | number)[]): MotionPattern {
  const unit = rng.pick(['group', 'fixture', 'head', 'space'] as const);
  const p: MotionPattern = {
    unit,
    order: rng.pick(['drawn', 'patch'] as const),
    fold: rng.pick([1, 2, 3, 4, 'pairs', 'halves', 'random'] as const),
  };
  if (rng.chance()) p.repeat = rng.pick(['rig', 'container'] as const);
  if (unit === 'space' || rng.chance(0.1)) {
    if (rng.chance(0.8)) p.shape = rng.pick(['stripes', 'checker', 'rings', 'diamonds', 'sectors'] as const);
    if (rng.chance()) p.cell = rng.float(0.01, 0.5);
    if (rng.chance()) p.sectors = rng.int(2, 16);
  }
  if (rng.chance()) p.line = { from: vec(rng), to: vec(rng) };
  if (rng.chance(0.4)) {
    p.ranks = shuffledObject(rng, fixtureIds.map((id, i) => [unit === 'head' ? `${id}#${rng.int(0, 3)}` : String(id), i]));
  }
  if (p.fold === 'random' || rng.chance(0.1)) {
    if (rng.chance(0.7)) p.lit = rng.int(1, 4);
    if (rng.chance(0.8)) p.seed = rng.int(0, 2 ** 31);
  }
  return p;
}

/** A motion segment of any kind with optional fields at random. */
function randomSegment(rng: Rng, id: string, fixtureIds: (string | number)[]): MotionSegment {
  const kind: MotionKind = rng.pick(['travel', 'expand', 'rotate', 'pattern']);
  const s: MotionSegment = {
    id,
    ...span(rng),
    row: rng.int(0, 3),
    kind,
    origin: vec(rng),
    front: rng.pick(['band', 'ring', 'spot'] as const),
    envelope: rng.chance(0.3) ? createEnvelope() : { attack: rng.float(0, 1), hold: rng.float(0, 1), release: rng.float(0, 1), gap: rng.float(0, 1), repeat: rng.int(1, 6) },
    easing: rng.pick(['linear', 'ease-in', 'ease-out', 'ease-in-out'] as const),
    strength: rng.pick([1, rng.float(0, 1)]),
  };
  if (rng.chance(0.4)) s.blend = rng.pick(BLENDS);
  if (rng.chance(0.3)) s.view = rng.pick(FACES);
  if (kind === 'travel' || rng.chance(0.1)) s.target = vec(rng);
  if (kind === 'expand' || kind === 'rotate' || rng.chance(0.1)) s.radius = rng.float(0, 1);
  if ((kind === 'travel' || kind === 'rotate') && rng.chance(0.4)) s.width = rng.float(0.01, 0.5);
  if (kind === 'pattern') s.pattern = randomPattern(rng, fixtureIds);
  return s;
}

/** A texture of any kind/anchor with optional fields at random. */
function randomTexture(rng: Rng, id: string): Texture {
  const kind: TextureKind = rng.pick(['noise', 'sparkle', 'strobe']);
  const params: Record<string, number> = { ...TEXTURE_DEFAULT_PARAMS[kind] };
  for (const k of Object.keys(params)) if (rng.chance(0.4)) params[k] = rng.float(0, 1);
  if (kind === 'strobe' && rng.chance()) params.rate = rng.pick([0.25, 10, rng.float(0.05, 30)]);
  const points = rng.chance(0.4) ? 0 : rng.int(1, 5);
  const t: Texture = {
    id,
    ...span(rng),
    row: rng.int(0, 3),
    kind,
    anchor: rng.pick(['progress', 'front', 'space'] as const),
    strengthCurve: Array.from({ length: points }, (_, i) => ({ pos: points === 1 ? 0 : i / (points - 1), value: rng.float(0, 1) })),
    params: shuffledObject(rng, Object.entries(params)),
  };
  if (rng.chance(0.4)) t.blend = rng.pick(BLENDS);
  if (rng.chance(0.3)) t.view = rng.pick(FACES);
  if (t.anchor === 'space' || rng.chance(0.2)) t.area = { center: vec(rng), size: { x: rng.float(0.01, 1), y: rng.float(0.01, 1) } };
  if (rng.chance(0.2)) t.presetId = rng.pick(['candle', 'fire', `p-${rng.int(0, 99)}`]);
  return t;
}

/** A step gradient (2–5 stops, sorted). */
function randomGradient(rng: Rng, stepIndex: number, fixtureIds: (string | number)[]): StepGradient {
  const n = rng.int(2, 5);
  const g: StepGradient = {
    stepIndex,
    from: vec(rng),
    to: vec(rng),
    stops: Array.from({ length: n }, (_, i) => ({
      pos: i / (n - 1),
      values: shuffledObject(rng, rng.subset(['RED', 'GREEN', 'BLUE', 'WHITE', 'DIMMER'], 1).map(t => [t, rng.int(0, 255)])),
    })),
    fixtureIds,
  };
  if (rng.chance(0.3)) g.view = rng.pick(FACES);
  return g;
}

/**
 * Effects: per (category, layer) the fixtures are dealt into disjoint sets
 * (a fixture is in at most one effect per category and layer). Only the own
 * layer carries content; timings of both layers random.
 */
function randomEffects(rng: Rng, fixtureIds: (string | number)[], count: number): Effect[] {
  const effects: Effect[] = [];
  const used = new Map<string, Set<string>>();
  for (let i = 0; i < count && fixtureIds.length > 0; i++) {
    const category = rng.pick(CATEGORIES);
    const layer: EffectLayer = rng.pick(['steps', 'motion', 'texture']);
    const key = `${category}/${layer}`;
    const taken = used.get(key) ?? new Set<string>();
    used.set(key, taken);
    const free = fixtureIds.filter(id => !taken.has(String(id)));
    const ids = rng.subset(free, 0, 8);
    for (const id of ids) taken.add(String(id));
    const e = createEffect(category, layer, ids, `eff-${rng.uuid()}`);
    if (rng.chance()) e.motion.timing = { speed: randomSpeed(rng), playback: rng.pick(PLAYBACKS) };
    if (rng.chance()) e.texture.timing = { ...createLayerTiming({ mode: 'time', timeMs: rng.int(100, 20000) }), playback: rng.pick(PLAYBACKS) };
    if (layer === 'motion') e.motion.items = Array.from({ length: rng.int(0, 4) }, () => randomSegment(rng, `seg-${rng.uuid()}`, ids));
    if (layer === 'texture') e.texture.items = Array.from({ length: rng.int(0, 3) }, () => randomTexture(rng, `tex-${rng.uuid()}`));
    if (layer === 'steps' && rng.chance(0.7)) {
      const steps = rng.subset([0, 1, 2, 3, 4, 5, 6, 7], 1, 3).sort((a, b) => a - b);
      e.gradients = steps.map(s => randomGradient(rng, s, ids));
    }
    effects.push(e);
  }
  return effects;
}

// ── Presets ──────────────────────────────────────────────────────────────────

/** Deep copy of a JSON value. */
function copy<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/**
 * Presets of every type and category: channel rows (with and without the
 * chaser copy) and effect rows (`channels` empty, effect snapshot with
 * empty `fixtureIds`, including an empty "no effect" snapshot). Variants
 * point at an earlier preset.
 */
function randomPresets(rng: Rng, fixtures: Fixture[], effects: Effect[], count: number): Preset[] {
  const presets: Preset[] = [];
  for (let i = 0; i < count; i++) {
    const categories: PresetCategory[] = [];
    for (let c = rng.int(0, 4); c > 0 && fixtures.length > 0; c--) {
      const fs = rng.subset(fixtures, 1, 3);
      const f0 = fs[0]!;
      categories.push({
        type: rng.pick(['color', 'movement', 'beam', 'dimmer', 'other'] as PresetCategoryType[]),
        label: `${f0.name}${fs.length > 1 ? ` +${fs.length - 1}` : ''}`,
        fixtureIds: fs.map(f => f.id),
        channels: rng.subset(f0.channels.map((ch, idx) => ({ ch, idx })), 0, 6).map(({ ch, idx }) => ({
          channelIndex: idx,
          channelType: ch.type,
          stepValues: [...ch.chaserConfig.stepValues],
          ...(rng.chance(0.6) ? { chaserConfig: copy(ch.chaserConfig) } : {}),
        })),
      });
    }
    for (let c = rng.int(0, 2); c > 0 && effects.length > 0; c--) {
      const e = rng.pick(effects);
      const snapshot = copy(e);
      snapshot.fixtureIds = [];
      if (rng.chance(0.2)) {
        snapshot.motion.items = [];
        snapshot.texture.items = [];
      }
      categories.push({ type: rng.pick(['color', 'movement', 'beam', 'dimmer', 'other'] as PresetCategoryType[]), label: 'Effect', fixtureIds: [...e.fixtureIds], channels: [], effect: snapshot });
    }
    const type: PresetType | undefined = rng.chance(0.3) ? undefined : rng.pick(['normal', 'flash', 'overwrite'] as PresetType[]);
    const p: Preset = {
      id: `preset-${rng.uuid()}`,
      name: rng.pick(['Look', 'Röt', 'Blue wash 💙', 'Chase']) + ` ${i + 1}`,
      createdAt: new Date(Date.UTC(2026, rng.int(0, 11), rng.int(1, 28), rng.int(0, 23), rng.int(0, 59), rng.int(0, 59), rng.int(0, 999))).toISOString(),
      categories,
    };
    if (type) p.type = type;
    if (type === 'overwrite') p.overwriteTarget = rng.pick(['strobe', 'blind', 'blackout'] as OverwriteTarget[]);
    if (presets.length > 0 && rng.chance(0.3)) p.basePresetId = rng.pick(presets).id;
    if (rng.chance(0.3)) p.color = rng.pick(['#ff0000', '#00ffAA', '#123456']);
    presets.push(p);
  }
  return presets;
}

// ── Legacy modifiers ─────────────────────────────────────────────────────────

/** One value of every `ParamValue` shape. */
function randomParams(rng: Rng): Record<string, ParamValue> {
  return shuffledObject<ParamValue>(rng, [
    ['speed', rng.float(0, 4)],
    ['count', rng.int(1, 16)],
    ['enabled', rng.chance()],
    ['mode', rng.pick(['sine', 'saw'])],
    ['color', { r: rng.int(0, 255), g: rng.int(0, 255), b: rng.int(0, 255) }],
    ['angle', rng.float(-Math.PI, Math.PI)],
    ['point', vec(rng)],
    ['curveShape', { shape: 'sine', args: { phase: rng.float(0, 1) } }],
    ['curveFree', { points: [{ x: 0, y: 0, kind: 'linear' }, { x: 1, y: 1, in: { dx: -0.2, dy: 0 }, out: { dx: 0.1, dy: 0.1 } }] }],
    ['curveLegacy', [{ x: 0, y: 1 }, { x: 1, y: 0 }]],
    ['gradient', { stops: [{ pos: 0, color: { r: 255, g: 0, b: 0 } }, { pos: 1, color: { r: 0, g: 0, b: 255 } }] }],
    ['steps', { groups: 2, steps: 2, cells: [[true, false], [false, true]] }],
    ['trigger', { pressed: false, ...(rng.chance() ? { pressedAt: rng.int(0, 1e6), releasedAt: rng.int(0, 1e6), clicks: rng.int(0, 3) } : {}) }],
  ]);
}

/** Legacy modifier instances (still written by `serializeProject`, dropped on load). */
function randomModifiers(rng: Rng, fixtureIds: (string | number)[]): ModifierInstance[] {
  return Array.from({ length: rng.chance(0.7) ? 0 : rng.int(1, 3) }, () => ({
    id: `mod-${rng.uuid()}`,
    plugin: `sha256:${rng.uuid()}`,
    signature: rng.pick(['scalar', 'rgb', 'panTilt'] as const),
    targetChannels: rng.subset(['RED', 'GREEN', 'BLUE', 'DIMMER', 'PAN'] as ChannelType[], 1),
    ...(rng.chance() ? { targetFixtureIds: rng.subset(fixtureIds) } : {}),
    blendMode: rng.pick(['add', 'override', 'multiply', 'max', 'min'] as const),
    strength: rng.float(0, 1),
    speed: randomSpeed(rng),
    distribution: createDistribution({ mode: rng.pick(['none', 'linear', 'radial', 'conical', 'order'] as const), origin: vec(rng), end: vec(rng) }),
    params: randomParams(rng),
    ...(rng.chance(0.3) ? { view: rng.pick(FACES) } : {}),
  }));
}

// ── Live pages ───────────────────────────────────────────────────────────────

/** Every live mapping type. */
const MAPPING_TYPES: LiveMappingType[] = ['preset', 'channel', 'effect-param', 'page-switch', 'global-function', 'dimmer-group', 'position-recall', 'speed', 'master-dimmer', 'none'];

/** Ids the live layer references (presets, fixtures, groups, positions, pages). */
interface LiveRefs {
  presetIds: string[];
  fixtureIds: (string | number)[];
  groupIds: (string | number)[];
  positionIds: string[];
  pageIds: string[];
  effectIds: string[];
}

/** A mapping of a random type with the fields that type uses. */
function randomMapping(rng: Rng, refs: LiveRefs): LiveMapping {
  const type = rng.pick(MAPPING_TYPES);
  const m: LiveMapping = { type };
  switch (type) {
    case 'preset': if (refs.presetIds.length) m.presetId = rng.pick(refs.presetIds); break;
    case 'channel':
      if (rng.chance() && refs.fixtureIds.length) m.fixtureId = rng.pick(refs.fixtureIds);
      else m.channelType = rng.pick(['RED', 'DIMMER', 'PAN']);
      m.channelOffset = rng.int(0, 7);
      break;
    case 'effect-param':
      m.effectId = refs.effectIds.length ? rng.pick(refs.effectIds) : 'eff-x';
      m.paramKey = rng.pick(['strength', 'speed', 'trigger']);
      if (rng.chance()) m.behavior = rng.pick(['hold', 'latch'] as const);
      break;
    case 'page-switch': if (refs.pageIds.length) m.targetPageId = rng.pick(refs.pageIds); break;
    case 'global-function': {
      const fn = rng.pick(['strobe', 'blind', 'blackout', 'speed', 'stop-all', 'step-back', 'tap-tempo', 'speed-double', 'speed-half', 'speed-reset'] as const);
      m.globalFunction = fn;
      if (fn === 'strobe') m.globalFunctionConfig = { frequency: rng.int(1, 25), beatSync: rng.chance(), beatDivision: rng.pick([1, 2, 4, 8, 16]) };
      else if (fn === 'blind') m.globalFunctionConfig = { color: '#ffeedd', dimmerCurve: rng.chance() };
      else if (fn === 'speed') m.globalFunctionConfig = { multiplier: rng.pick([0.5, 2, 4]), behavior: rng.pick(['hold', 'latch'] as const) };
      else if (rng.chance()) m.globalFunctionConfig = {};
      break;
    }
    case 'dimmer-group':
      if (rng.chance() && refs.groupIds.length) m.groupId = rng.pick(refs.groupIds);
      else m.fixtureIds = rng.subset(refs.fixtureIds, 1, 4);
      break;
    case 'position-recall': if (refs.positionIds.length) m.positionId = rng.pick(refs.positionIds); break;
    case 'speed': if (rng.chance()) m.speedMode = rng.pick(['continuous', 'steps'] as const); break;
    default: break;
  }
  return m;
}

/** A button action with every trigger / duration / hold shape. */
function randomAction(rng: Rng, refs: LiveRefs): ButtonAction {
  const a: ButtonAction = { id: `act-${rng.uuid()}`, trigger: rng.pick(['press', 'double', 'long', 'hold', 'release', 'toggle'] as const), action: randomMapping(rng, refs) };
  if (rng.chance(0.6)) {
    a.duration = rng.pick([
      { mode: 'forever' as const },
      { mode: 'beats' as const, beats: rng.pick([1, 4, 0.5]) },
      { mode: 'time' as const, ms: rng.int(50, 10000) },
      { mode: 'once' as const },
    ]);
  }
  if (a.trigger === 'long' || rng.chance(0.1)) a.hold = rng.pick([{ mode: 'beats' as const, beats: 2 }, { mode: 'time' as const, ms: rng.int(200, 3000) }]);
  if (rng.chance(0.3)) a.triggerTouched = true;
  return a;
}

/** Optional button fields: actions, appearance, inputs. */
function buttonExtras(rng: Rng, refs: LiveRefs): Pick<LiveWidget, 'actions' | 'appearance' | 'inputs'> {
  const out: Pick<LiveWidget, 'actions' | 'appearance' | 'inputs'> = { actions: Array.from({ length: rng.int(1, 3) }, () => randomAction(rng, refs)) };
  if (rng.chance(0.4)) out.appearance = { ...(rng.chance() ? { active: rng.pick(['full', 'blink', 'pulse'] as const) } : {}), ...(rng.chance() ? { inactive: rng.pick(['dim', 'off', 'full'] as const) } : {}) };
  if (rng.chance(0.4)) {
    out.inputs = [
      { source: 'keyboard', address: rng.pick(['KeyB', 'Digit1', 'Space']) },
      { source: 'midi', address: { type: rng.pick(['note', 'cc'] as const), channel: rng.int(1, 16), number: rng.int(0, 127) } },
    ].slice(0, rng.int(1, 2));
  }
  return out;
}

/** Live pages with widgets of every core type (+ an extension type) and sections of every source. */
function randomLivePages(rng: Rng, refs: LiveRefs, controllers: LiveControllerInstance[], members: Record<string, string[]>): LivePage[] {
  const pageIds = Array.from({ length: rng.int(0, 3) }, () => `page-${rng.uuid()}`);
  refs.pageIds = pageIds;
  const types: (CoreLiveWidgetType | `${string}/${string}`)[] = ['button', 'slider', 'xy', 'color', 'label', 'beat', 'fixture-preview', 'controller-twin', 'acme.meter/vu'];
  return pageIds.map((id, p) => {
    const widgets: LiveWidget[] = Array.from({ length: rng.int(0, 10) }, () => {
      const type = rng.pick(types);
      const w: LiveWidget = { id: `w-${rng.uuid()}`, type, gridX: rng.int(0, 50), gridY: rng.int(0, 30), gridW: rng.int(1, 12), gridH: rng.int(1, 8), mapping: type === 'button' ? { type: 'none' } : randomMapping(rng, refs) };
      if (rng.chance(0.6)) w.label = rng.pick(['GO', 'Blackout', 'Fader ä', '🔥']);
      if (rng.chance(0.4)) w.color = rng.pick(['#ff0000', '#22cc88']);
      if (type === 'button') Object.assign(w, buttonExtras(rng, refs));
      if (type === 'controller-twin') {
        w.controllerKey = rng.pick(['akai/apc-mini', 'novation/launchpad-x']);
        if (controllers.length && rng.chance(0.8)) w.controllerInstanceId = rng.pick(controllers).id;
        w.controllerChildren = Array.from({ length: rng.int(0, 4) }, (_, i) => ({
          controlId: `pad-${i}`,
          ...(rng.chance() ? { label: `Pad ${i}` } : {}),
          ...(rng.chance(0.3) ? { color: '#00ff00' } : {}),
          mapping: randomMapping(rng, refs),
          ...(rng.chance() ? buttonExtras(rng, refs) : {}),
        }));
      }
      if (rng.chance(0.2)) w.groupId = `wg-${rng.int(0, 2)}`;
      if (rng.chance(0.15)) w.extensionData = randomExtensionData(rng);
      return w;
    });
    const page: LivePage = {
      id,
      name: `Page ${p + 1}${rng.pick(['', ' ü', ' 🎚️'])}`,
      columns: rng.pick([60, 48, 32]),
      aspectRatioW: rng.pick([16, 4, 21]),
      aspectRatioH: rng.pick([9, 3]),
      gridSize: rng.pick([32, 24]),
      backgroundColor: rng.pick(['#0a0a0a', '#101820']),
      widgets,
    };
    const buttons = widgets.filter(w => w.type === 'button' || w.type === 'controller-twin');
    if (buttons.length && rng.chance(0.6)) {
      page.sections = Array.from({ length: rng.int(1, 2) }, () => {
        const source = rng.pick(['all-presets', 'selected-presets', 'preset-variants', 'color-variants'] as const);
        const sectionMembers = rng.subset(buttons, 1, 4).map(w => (w.type === 'controller-twin' && w.controllerChildren?.length
          ? { widgetId: w.id, controlId: w.controllerChildren[0]!.controlId }
          : { widgetId: w.id }));
        const s: LiveSection = { id: `sec-${rng.uuid()}`, source, members: sectionMembers };
        if (rng.chance()) s.name = rng.pick(['Looks', 'Farben']);
        if (rng.chance()) s.trigger = rng.pick(['press', 'hold', 'toggle'] as const);
        if (rng.chance(0.3)) s.color = '#abcdef';
        if (rng.chance(0.3)) s.appearance = { active: 'pulse' };
        if (source === 'selected-presets') s.selectedPresetIds = rng.subset(refs.presetIds);
        if (source === 'color-variants') s.colorVariants = sectionMembers.map((_, i) => (i === 0 ? null : { r: rng.int(0, 255), g: rng.int(0, 255), b: rng.int(0, 255) }));
        // Latched members of single/multi-select sections.
        if (rng.chance(0.5)) members[s.id] = rng.subset(sectionMembers, 0, 2).map(m => (m.controlId ? `${m.widgetId}::${m.controlId}` : m.widgetId));
        return s;
      });
    }
    return page;
  });
}

// ── Generator ────────────────────────────────────────────────────────────────

/**
 * A random, valid project state for `seed` (same seed → same state). Kind
 * fixtures use `RANDOM_PROJECT_KIND` (call `registerRandomProjectKinds()` to
 * load them through a rebuild) and `MISSING_KIND_ID` (never installed).
 */
export function randomProjectState(seed: number, opts: RandomProjectOptions = {}): ProjectState {
  const rng = new Rng(seed);
  const ids = new IdAllocator(rng);
  const count = opts.fixtures ?? rng.int(3, 24);
  const fixtures: Fixture[] = [];
  let address = 1;
  for (let i = 0; i < count; i++) {
    const r = rng.next();
    const f = r < 0.08 ? randomKindFixture(rng, ids.next(), true) : r < 0.12 ? randomKindFixture(rng, ids.next(), false) : randomPlainFixture(rng, ids.next());
    const footprint = Math.max(1, ...f.channels.map(c => c.addressOffset + 1));
    // Mostly packed, sometimes a gap or a jump to the next universe.
    if (rng.chance(0.1)) address += rng.int(1, 40);
    if (rng.chance(0.05)) address = (Math.floor((address - 1) / 512) + 1) * 512 + 1;
    f.startAddress = address;
    address += footprint;
    fixtures.push(f);
  }
  const sceneNodes = randomSceneTree(rng, ids, fixtures, opts.maxDepth ?? 3);
  const fixtureIds = fixtures.map(f => f.id);
  const groupIds: (string | number)[] = [];
  const walk = (nodes: SceneNode[]) => nodes.forEach((n) => {
    if (n instanceof FixtureGroup) {
      groupIds.push(n.id);
      walk(n.children);
    }
  });
  walk(sceneNodes);

  const effects = randomEffects(rng, fixtureIds, rng.int(0, Math.max(2, Math.ceil(count / 4))));
  const savedPresets = randomPresets(rng, fixtures, effects, rng.int(0, 6));
  const savedPositions: MovingHeadPosition[] = Array.from({ length: rng.int(0, 3) }, () => ({
    id: `pos-${rng.uuid()}`,
    name: rng.pick(['Audience', 'Floor', 'Décor']),
    snapshot: rng.subset(fixtures, 0, 4).flatMap(f => f.channels.filter(c => !c.isFine).slice(0, 3).map(c => ({
      fixtureId: f.id, channelOffset: c.addressOffset, channelType: c.type, value: rng.int(0, 255),
    }))),
  }));
  const liveControllers: LiveControllerInstance[] = Array.from({ length: rng.int(0, 2) }, () => ({ id: `ctl-${rng.uuid()}`, definitionKey: rng.pick(['akai/apc-mini', 'novation/launchpad-x']) }));
  const activeSectionMembers: Record<string, string[]> = {};
  const refs: LiveRefs = { presetIds: savedPresets.map(p => p.id), fixtureIds, groupIds, positionIds: savedPositions.map(p => p.id), pageIds: [], effectIds: effects.map(e => e.id) };
  const livePages = randomLivePages(rng, refs, liveControllers, activeSectionMembers);

  const globalBases: Record<string, number> = shuffledObject(rng, rng.subset(['DIMMER', 'RED', 'PAN', 'STROBE', 'ZOOM'], 0).map(k => [k, rng.int(0, 255)]));
  return {
    sceneNodes,
    savedPresets,
    globalBases,
    modifiers: randomModifiers(rng, fixtureIds),
    livePages,
    liveControllers,
    selectedPresetId: savedPresets.length && rng.chance(0.6) ? rng.pick(savedPresets).id : null,
    globalBpm: rng.pick([120, 128, rng.float(40, 240)]),
    clockEpoch: 1_700_000_000_000 + rng.int(0, 1e9),
    activeSectionMembers,
    savedPositions,
    requires: rng.subset([{ id: 'acme.meter', version: '^1.2' }, { id: 'neopixel-strip', version: '^0.3' }, { id: 'rp-kinds', version: '^1.0' }]),
    extensionData: rng.chance(0.5) ? randomExtensionData(rng) : undefined,
    effects,
  };
}

// ── Save / load building blocks ──────────────────────────────────────────────

/** `serializeProject` over a state (the current save format). */
export function snapshotOfState(s: ProjectState): ProjectSnapshot {
  return serializeProject(
    s.sceneNodes, s.savedPresets, s.globalBases, s.modifiers, s.livePages, s.liveControllers,
    s.selectedPresetId, s.globalBpm, s.clockEpoch, s.activeSectionMembers, s.savedPositions,
    s.requires, s.extensionData, s.effects,
  );
}

/**
 * Loads a snapshot the way the engine store does (`applyProjectSnapshot`):
 * `deserializeProject`, plus the two fields the live store reads itself —
 * controllers straight from the snapshot (`loadLiveControllers` filter) and
 * pages through `normalizePageWidgetTypes` (`loadPages`).
 */
export function loadProjectState(snapshot: ProjectSnapshot): ProjectState {
  const r = deserializeProject(snapshot);
  return {
    ...r,
    livePages: r.livePages.map(normalizePageWidgetTypes),
    liveControllers: (snapshot.liveControllers ?? []).filter(c => c && typeof c === 'object' && typeof c.id === 'string').map(c => ({ ...c })),
  };
}

/** Plain JSON form (drops `undefined`, the form every save path persists). */
export function toJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/**
 * What loading is documented to change in a JSON snapshot; applied to the
 * snapshot of the original state before comparing it with the snapshot of
 * the loaded state. Nothing else may differ.
 */
export function normalizeForLoad(snapshot: ProjectSnapshot): ProjectSnapshot {
  const s = toJson(snapshot);
  // Rule 1: legacy live modifiers are dropped on load (effect-editor plan D10).
  s.modifiers = [];
  // Rule 2: dimmers always start off — the DIMMER base is forced to 0.
  s.globalBases = { ...s.globalBases, DIMMER: 0 };
  const visit = (nodes: ProjectSnapshot['sceneNodes']) => {
    for (const n of nodes) {
      if (n._type === 'group') {
        visit(n.children);
        continue;
      }
      // Rule 3: absent 3D placement reads as 0 (`?? 0` in deserializeFixture).
      n.positionZ ??= 0;
      n.tiltX ??= 0;
      n.rollZ ??= 0;
      // Rule 4: absent beam height reads as 0.
      for (const b of n.beams) b.localZ ??= 0;
      // Rule 5: absent channel range reads as the full range 0–255.
      for (const c of n.channels) {
        c.rangeMin ??= 0;
        c.rangeMax ??= 255;
      }
    }
  };
  visit(s.sceneNodes);
  // Not normalized because the generator never produces them (current
  // states): pre-photometric channel role migration, legacy widget type
  // names, duplicate effect ids, malformed controllers. Kind fixtures are
  // rebuilt on load, but a state built by `createKindFixture` rebuilds to
  // itself, so no rule is needed for them.
  return s;
}

/**
 * First difference between two JSON values as `path: a vs b`, or null when
 * deep-equal (object key order ignored).
 */
export function jsonDifference(a: unknown, b: unknown, path = '$'): string | null {
  if (Object.is(a, b)) return null;
  const show = (v: unknown) => {
    const t = JSON.stringify(v);
    return t === undefined ? 'undefined' : t.length > 120 ? `${t.slice(0, 120)}…` : t;
  };
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) {
    return `${path}: ${show(a)} vs ${show(b)}`;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path}.length: ${a.length} vs ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = jsonDifference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
    if (!(k in ao)) return `${path}.${k}: missing vs ${show(bo[k])}`;
    if (!(k in bo)) return `${path}.${k}: ${show(ao[k])} vs missing`;
    const d = jsonDifference(ao[k], bo[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

/** A save/load pair under test (sync or async). */
export interface PersistencePipeline<T> {
  save(state: ProjectState): T | Promise<T>;
  load(saved: T): ProjectState | Promise<ProjectState>;
}

/** The current pipeline: `serializeProject` → JSON text → `deserializeProject` (+ live store fields). */
export const JSON_SNAPSHOT_PIPELINE: PersistencePipeline<string> = {
  save: state => JSON.stringify(snapshotOfState(state)),
  load: text => loadProjectState(JSON.parse(text) as ProjectSnapshot),
};

/** Result of `roundTripReport`; null fields mean "lossless". */
export interface RoundTripReport {
  /** Difference between normalize(snapshot(state)) and snapshot(load(save(state))). */
  firstTrip: string | null;
  /** Difference (or key-order change) between the first and a second trip's snapshots. */
  fixedPoint: string | null;
}

/**
 * Runs `state` through `pipeline` twice and compares snapshots: the first
 * trip must equal the original up to `normalizeForLoad`, the second trip
 * must reproduce the first byte for byte (same JSON text, key order too).
 */
export async function roundTripReport<T>(state: ProjectState, pipeline: PersistencePipeline<T>): Promise<RoundTripReport> {
  const a = normalizeForLoad(snapshotOfState(state));
  const once = await pipeline.load(await pipeline.save(state));
  const b = toJson(snapshotOfState(once));
  const twice = await pipeline.load(await pipeline.save(once));
  const c = toJson(snapshotOfState(twice));
  const bText = JSON.stringify(b);
  const cText = JSON.stringify(c);
  return {
    firstTrip: jsonDifference(a, b),
    fixedPoint: bText === cText ? null : (jsonDifference(b, c) ?? 'same values, different key order'),
  };
}

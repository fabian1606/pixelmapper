/**
 * Readonly scope projections (ADR §5.2).
 *
 * Converts core model instances (classes with mutation methods, reactive
 * objects) into plain view objects of the extension API. Views are fresh
 * objects, so freezing them never affects core state.
 */
import { toRaw } from 'vue';
import { getActivePinia } from 'pinia';
import { FIXTURE_RADIUS, WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';
import type {
  BeamView,
  ChannelView,
  FixtureView,
  LivePageView,
  LiveWidgetView,
  ModifierInstanceView,
  PresetView,
  SelectionInfo,
  SignatureTarget,
  ViewportMode,
  ViewportInfo,
  ChannelRef,
  FixtureSummary,
  Json,
} from '@pixelmapper/extension-api';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import { collectFixtures, isCoveredBySelection } from '~/utils/engine/scene-tree';
import type { ModifierInstance, ChannelType } from '~/utils/engine/types';
import { modifierName } from '~/utils/engine/modifiers';
import type { Preset } from '~/utils/engine/preset-types';
import type { LivePage, LiveWidget } from '~/utils/live/types';
import { modelTick } from './model-tick';
import { useEngineStore } from '~/stores/engine-store';

// ── Freezing ────────────────────────────────────

/** True in dev builds and tests; production skips freezing for speed. */
const FREEZE = import.meta.env?.DEV ?? true;

/** Recursively freezes plain objects/arrays. Typed arrays are left alone. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value) || ArrayBuffer.isView(value)) {
    return value;
  }
  Object.freeze(value);
  for (const key of Object.keys(value as object)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

/**
 * Freezes a view in dev so any mutation attempt by an extension throws a
 * `TypeError` (ES modules run in strict mode). No-op in production.
 *
 * Operates on the raw object (a reactive proxy cannot be frozen through), so
 * the source MUST yield fresh view objects owned by the provider — never core
 * model state. Vue leaves frozen objects un-proxied afterwards.
 */
export function freezeView<T>(value: T): T {
  const raw = toRaw(value);
  return FREEZE ? deepFreeze(raw) : raw;
}

/**
 * Deep copy of JSON data. Unlike `structuredClone` it works on Vue reactive
 * proxies (mappings, extension data, params live in reactive state).
 */
function jsonClone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

// ── Global scopes ───────────────────────────────

/** Expands selected node ids into fixture ids (groups → their fixtures). */
export function selectionView(selectedIds: ReadonlySet<string | number>, sceneNodes: readonly SceneNode[]): SelectionInfo {
  // A fixture counts when it, an ancestor or a group it is linked into is selected.
  const fixtureIds = collectFixtures(sceneNodes)
    .filter(f => isCoveredBySelection(f, selectedIds))
    .map(f => f.id);
  return { fixtureIds, nodeIds: [...selectedIds] };
}

/** Viewport mode as used by the project page's mode switcher. */
export type PageViewportMode = 'raw' | '2d' | '3d';

/** Maps the page-level viewport (plus route context) to the API mode. */
export function viewportView(pageMode: PageViewportMode, routePath: string): ViewportInfo {
  let mode: ViewportMode;
  if (/\/live\/?$/.test(routePath)) mode = 'live';
  else if (pageMode === 'raw') mode = 'design';
  else mode = pageMode;
  return { mode };
}

// ── Fixture / channel ───────────────────────────

/**
 * Tracks the coarse channel-value signal of the engine store. Chaser configs
 * are plain objects, so a projection that exposes `value` must depend on it
 * to re-project when a value changes. No-op without an active Pinia (pure
 * unit tests of the projections).
 */
function trackChannelValues(): void {
  if (getActivePinia()) void useEngineStore().channelValuesTick;
}

/** Projects one channel of a fixture. */
export function channelView(fixture: Fixture, index: number): ChannelView {
  void modelTick.value; // re-project on non-reactive model changes
  trackChannelValues(); // ... and on channel value changes (plain chaser configs)
  const ch = fixture.channels[index]!;
  const cfg = ch.chaserConfig;
  const value = cfg?.stepValues?.[cfg.activeEditStep] ?? cfg?.stepValues?.[0] ?? ch.defaultValue;
  return {
    fixtureId: fixture.id,
    index,
    type: ch.type,
    role: ch.role,
    name: ch.oflChannelName,
    addressOffset: ch.addressOffset,
    dmxAddress: fixture.startAddress + ch.addressOffset,
    resolution: ch.resolution ?? 1,
    fineAddressOffsets: [...(ch.fineAddressOffsets ?? [])],
    isFine: ch.isFine ?? false,
    rangeMin: ch.rangeMin ?? 0,
    rangeMax: ch.rangeMax ?? 255,
    defaultValue: ch.defaultValue,
    colorValue: ch.colorValue,
    beamId: ch.beamId,
    value,
    capabilities: ch.oflCapabilities?.map(cap => ({
      dmxRange: [...(cap.dmxRange ?? [0, 255])] as [number, number],
      type: String(cap.type),
      comment: cap.comment,
    })),
  };
}

/** Light fixture list for the project scope. */
export function fixtureSummaries(fixtures: readonly Fixture[]): FixtureSummary[] {
  void modelTick.value;
  return fixtures.map((f) => {
    const summary: FixtureSummary = { id: f.id, name: f.name, startAddress: f.startAddress, channelCount: f.channels.length, kindId: f.kind?.id };
    // Copied (views are frozen in dev), only when present (API 1.4).
    if (f.extensionData) summary.extensionData = jsonClone(f.extensionData) as Record<string, Record<string, Json>>;
    return summary;
  });
}

/**
 * `fixtureSummaries(fixtures)`, but returns `previous` itself when it already
 * holds equal summaries (same fields, equal extension data), so the project
 * scope keeps its identity on model ticks that changed none of them (a drag
 * changes positions only): no new array, no deep freeze, no re-render.
 */
export function stableFixtureSummaries(fixtures: readonly Fixture[], previous: readonly FixtureSummary[] | undefined): FixtureSummary[] {
  void modelTick.value;
  if (previous && previous.length === fixtures.length) {
    let same = true;
    for (let i = 0; i < fixtures.length && same; i++) {
      const f = fixtures[i]!;
      const p = previous[i]!;
      same = p.id === f.id && p.name === f.name && p.startAddress === f.startAddress
        && p.channelCount === f.channels.length && p.kindId === f.kind?.id
        && (f.extensionData ? p.extensionData !== undefined && JSON.stringify(p.extensionData) === JSON.stringify(f.extensionData) : p.extensionData === undefined);
    }
    if (same) return previous as FixtureSummary[];
  }
  return fixtureSummaries(fixtures);
}

/**
 * True when `view` is exactly what `channelView(fixture, index)` would
 * return now (field by field, without building it).
 */
function channelViewMatches(view: ChannelView, fixture: Fixture, index: number): boolean {
  const ch = fixture.channels[index]!;
  const cfg = ch.chaserConfig;
  const value = cfg?.stepValues?.[cfg.activeEditStep] ?? cfg?.stepValues?.[0] ?? ch.defaultValue;
  if (view.fixtureId !== fixture.id || view.index !== index || view.type !== ch.type || view.role !== ch.role
    || view.name !== ch.oflChannelName || !Object.is(view.addressOffset, ch.addressOffset)
    || !Object.is(view.dmxAddress, fixture.startAddress + ch.addressOffset) || !Object.is(view.resolution, ch.resolution ?? 1)
    || view.isFine !== (ch.isFine ?? false) || !Object.is(view.rangeMin, ch.rangeMin ?? 0) || !Object.is(view.rangeMax, ch.rangeMax ?? 255)
    || !Object.is(view.defaultValue, ch.defaultValue) || view.colorValue !== ch.colorValue || view.beamId !== ch.beamId
    || !Object.is(view.value, value)) return false;
  const fine = ch.fineAddressOffsets ?? [];
  if (view.fineAddressOffsets.length !== fine.length || view.fineAddressOffsets.some((v, i) => !Object.is(v, fine[i]))) return false;
  const caps = ch.oflCapabilities;
  if (!caps || !view.capabilities) return !caps && !view.capabilities;
  if (caps.length !== view.capabilities.length) return false;
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i]!;
    const v = view.capabilities[i]!;
    const range = cap.dmxRange ?? [0, 255];
    if (v.dmxRange.length !== range.length || v.dmxRange.some((x, k) => !Object.is(x, range[k]))
      || v.type !== String(cap.type) || v.comment !== cap.comment) return false;
  }
  return true;
}

/** Channel and beam views of a fixture's last projection (reused while equal). */
interface FixturePartsCache {
  channels: ChannelView[];
  beams: BeamView[];
}

/**
 * Last channel / beam views per fixture. A fixture view is re-projected on
 * every model tick (a drag moves the fixture every frame), but its channels
 * rarely change: equal views are reused, so a strip of 500 channels costs
 * a comparison instead of 500 new (and, in dev, deep-frozen) objects.
 */
const partsCache = new WeakMap<Fixture, FixturePartsCache>();

/** Channel views of a fixture, the cached array when every view is unchanged. */
function fixtureChannelViews(fixture: Fixture, cached: FixturePartsCache | undefined): ChannelView[] {
  if (cached && cached.channels.length === fixture.channels.length) {
    // The views' `value` depends on the channel value signal (plain chaser configs).
    trackChannelValues();
    let same = true;
    for (let i = 0; i < fixture.channels.length && same; i++) same = channelViewMatches(cached.channels[i]!, fixture, i);
    if (same) return cached.channels;
  }
  return fixture.channels.map((_, i) => channelView(fixture, i));
}

/** Beam views of a fixture, the cached array when every view is unchanged. */
function fixtureBeamViews(fixture: Fixture, cached: FixturePartsCache | undefined): BeamView[] {
  const beams = fixture.beams;
  if (cached && cached.beams.length === beams.length
    && cached.beams.every((v, i) => v.id === beams[i]!.id && Object.is(v.x, beams[i]!.localX) && Object.is(v.y, beams[i]!.localY) && Object.is(v.z, beams[i]!.localZ))) {
    return cached.beams;
  }
  return beams.map(b => ({ id: b.id, x: b.localX, y: b.localY, z: b.localZ }));
}

/** Projects one fixture (channels, beams, kind/extension data). */
export function fixtureView(fixture: Fixture): FixtureView {
  void modelTick.value; // re-project on non-reactive model changes
  const raw = toRaw(fixture);
  const cached = partsCache.get(raw);
  const channels = fixtureChannelViews(fixture, cached);
  const beams = fixtureBeamViews(fixture, cached);
  partsCache.set(raw, { channels, beams });
  return {
    id: fixture.id,
    name: fixture.name,
    startAddress: fixture.startAddress,
    universe: fixture.universe,
    localAddress: fixture.localAddress,
    position: { x: fixture.fixturePosition.x, y: fixture.fixturePosition.y },
    // `fixtureSize` is in fixture units (1 = 2 × FIXTURE_RADIUS world px); the API promises normalized space like `position`.
    size: { x: (fixture.fixtureSize.x * 2 * FIXTURE_RADIUS) / WORLD_WIDTH, y: (fixture.fixtureSize.y * 2 * FIXTURE_RADIUS) / WORLD_HEIGHT },
    rotation: fixture.rotation,
    positionZ: fixture.positionZ,
    manufacturer: fixture.manufacturer,
    fixtureType: fixture.fixtureType,
    oflKey: fixture.oflKey,
    source: fixture.source ? { key: fixture.source.key, modeIndex: fixture.source.modeIndex } : undefined,
    channels,
    beams,
    kind: fixture.kind ? { id: fixture.kind.id, version: fixture.kind.version, config: jsonClone(fixture.kind.config) as Json } : undefined,
    extensionData: fixture.extensionData ? jsonClone(fixture.extensionData) as Record<string, Record<string, Json>> : undefined,
  };
}

// ── Signatures ──────────────────────────────────

/** Channel type order of RGB-family signature components. */
const RGB_TYPES: ChannelType[] = ['RED', 'GREEN', 'BLUE'];

/**
 * Resolves the signature target a set of channels forms. `beamId` restricts
 * the lookup to one head of a multi-head fixture.
 *
 * - `rgb` when RED, GREEN and BLUE exist,
 * - `panTilt` when PAN and TILT exist,
 * - otherwise `scalar` over the given channel.
 */
export function signatureTargetFor(fixture: Fixture, channelIndex: number): SignatureTarget {
  const ch = fixture.channels[channelIndex]!;
  const sameHead = (i: number) => fixture.channels[i]!.beamId === ch.beamId && !fixture.channels[i]!.isFine;
  const find = (type: ChannelType): ChannelRef | null => {
    const i = fixture.channels.findIndex((c, idx) => c.type === type && sameHead(idx));
    return i >= 0 ? { channelIndex: i, type } : null;
  };

  if (RGB_TYPES.includes(ch.type)) {
    const refs = RGB_TYPES.map(find);
    if (refs.every(Boolean)) return { signature: 'rgb', fixtureId: fixture.id, channelRefs: refs as ChannelRef[] };
  }
  if (ch.type === 'PAN' || ch.type === 'TILT') {
    const pan = find('PAN');
    const tilt = find('TILT');
    if (pan && tilt) return { signature: 'panTilt', fixtureId: fixture.id, channelRefs: [pan, tilt] };
  }
  return { signature: 'scalar', fixtureId: fixture.id, channelRefs: [{ channelIndex, type: ch.type }] };
}

// ── Modifiers ───────────────────────────────────

/** Deprecated v2 direction fields derived from the distribution (ADR A20). */
function legacyDirection(m: ModifierInstance): Pick<ModifierInstanceView, 'direction' | 'originX' | 'originY' | 'angle' | 'fanning' | 'reverse'> {
  const d = m.distribution;
  const dx = d.end.x - d.origin.x;
  const dy = d.end.y - d.origin.y;
  const byMode: Partial<Record<string, ModifierInstanceView['direction']>> = { linear: 'LINEAR', radial: 'RADIAL', conical: 'ANGULAR' };
  const direction = byMode[d.mode] ?? 'NONE';
  return {
    direction,
    originX: d.origin.x,
    originY: d.origin.y,
    angle: Math.atan2(dy, dx),
    fanning: direction === 'NONE' ? 0 : Math.hypot(dx, dy),
    reverse: d.reverse,
  };
}

/** Projects a modifier instance into its scope view. */
export function modifierView(m: ModifierInstance): ModifierInstanceView {
  return {
    id: m.id,
    plugin: m.plugin,
    name: modifierName(m),
    signature: m.signature,
    targetChannels: [...m.targetChannels],
    targetFixtureIds: m.targetFixtureIds ? [...m.targetFixtureIds] : undefined,
    blendMode: m.blendMode,
    strength: m.strength,
    speed: { ...m.speed },
    distribution: jsonClone(m.distribution) as ModifierInstanceView['distribution'],
    ...legacyDirection(m),
    params: jsonClone(m.params) as ModifierInstanceView['params'],
  };
}

// ── Presets / live ──────────────────────────────

/** Projects a preset. */
export function presetView(preset: Preset): PresetView {
  const fixtureIds = new Set<string | number>();
  for (const cat of preset.categories ?? []) for (const id of cat.fixtureIds) fixtureIds.add(id);
  return { id: preset.id, name: preset.name, type: preset.type ?? 'normal', fixtureIds: [...fixtureIds] };
}

/** Projects a live widget. */
export function liveWidgetView(widget: LiveWidget): LiveWidgetView {
  const extra = widget as LiveWidget & { extensionData?: Record<string, Record<string, Json>> };
  return {
    id: widget.id,
    type: widget.type,
    gridX: widget.gridX,
    gridY: widget.gridY,
    gridW: widget.gridW,
    gridH: widget.gridH,
    label: widget.label,
    color: widget.color,
    mapping: jsonClone(widget.mapping) as unknown as Record<string, Json>,
    actions: widget.actions ? (jsonClone(widget.actions) as unknown as Record<string, Json>[]) : undefined,
    extensionData: extra.extensionData ? jsonClone(extra.extensionData) : undefined,
  };
}

/** Projects a live page. */
export function livePageView(page: LivePage): LivePageView {
  return { id: page.id, name: page.name, columns: page.columns, widgetIds: page.widgets.map(w => w.id) };
}

import { Fixture, type FixtureKindInstance, type FixtureSource } from './core/fixture'
import { FixtureGroup, type SceneNode } from './core/group'
import { collectFixtures, nonMembers } from './scene-tree'
import type { Channel, ChannelRenderInfo } from './core/channel'
import type { MotionRange } from './core/motion-range'
import { Beam } from './core/beam'
import type { Preset } from './preset-types'
import type { ModifierInstance } from './types'
import type { LivePage, MovingHeadPosition } from '~/utils/live/types'
import type { Effect } from '~/utils/effects/types'
import type { LayerAssignment } from '~/utils/layers/types'
import { cloneEffects } from '~/utils/effects/defaults'
import { dedupeEffects } from '~/utils/effects/effect-list'
import { cloneJson, rebuildKindFixture } from '~/utils/kinds/kind-host'
import type { ProjectRequirement } from '~/utils/extensions/requires'
import { shareChaserTimings } from './timing-intern'

// ─── Schema version ───────────────────────────────────────────────────────────

/**
 * Persisted format version (ADR D24). Only this version opens; older
 * snapshots are not migrated (no users yet, no migrations).
 */
export const SCHEMA_VERSION = 3

/** Thrown when a snapshot has an incompatible schema version. */
export class IncompatibleProjectError extends Error {
  constructor(readonly found: unknown) {
    super('This project was created with an incompatible version of Pixelmapper and cannot be opened.')
    this.name = 'IncompatibleProjectError'
  }
}

// ─── Serialized types (plain JSON-safe objects) ───────────────────────────────

export interface SerializedChannel {
  type: Channel['type']
  addressOffset: number
  resolution?: 1 | 2 | 3
  fineAddressOffsets?: number[]
  isFine?: boolean
  role: Channel['role']
  colorValue: string
  oflChannelName?: string
  defaultValue: number
  rangeMin?: number
  rangeMax?: number
  beamId?: string
  renderInfo?: ChannelRenderInfo
  chaserConfig: any
}

export interface SerializedBeam {
  id: string
  localX: number
  localY: number
  localZ?: number
}

export interface SerializedFixture {
  _type: 'fixture'
  id: string | number
  name: string
  startAddress: number
  fixturePosition: { x: number; y: number }
  fixtureSize: { x: number; y: number }
  rotation: number
  /** Height above the floor, normalized like fixturePosition (3D viewport). */
  positionZ?: number
  /** Pitch/roll in degrees (Euler YXZ with `rotation` as yaw). */
  tiltX?: number
  rollZ?: number
  /** OFL lens beam angle range in degrees — drives 3D beam cones. */
  lensDegreesMinMax?: [number, number]
  /** Pan/tilt travel from OFL capabilities — drives the 3D motion range. */
  motionRange?: MotionRange
  /** OFL housing size [w, h, d] in mm — shapes the 3D moving-head model. */
  dimensionsMm?: [number, number, number]
  manufacturer: string
  fixtureType: string
  oflKey?: string
  /** Definition key + mode index (plan M4.3); absent for kinds and legacy fixtures. */
  source?: FixtureSource
  channels: SerializedChannel[]
  beams: SerializedBeam[]
  /** Fixture-kind state (config + compiled cache), ADR §5.6. */
  kind?: FixtureKindInstance
  /** Namespaced extension data, ADR §5.8. */
  extensionData?: Fixture['extensionData']
}

export interface SerializedGroup {
  _type: 'group'
  id: string | number
  name: string
  expanded: boolean
  children: SerializedNode[]
  /** Ids of linked (secondary) member fixtures, see `FixtureGroup.links`. */
  links?: (string | number)[]
}

export type SerializedNode = SerializedFixture | SerializedGroup

export interface ProjectSnapshot {
  /** Persisted format version; must equal `SCHEMA_VERSION`. */
  schemaVersion: number
  sceneNodes: SerializedNode[]
  savedPresets: Preset[]
  globalBases: Record<string, number>
  modifiers: ModifierInstance[]
  livePages?: LivePage[]
  /** Controller instances persisted with the project. Auto-connect on load. */
  liveControllers?: import('~/utils/live/types').LiveControllerInstance[]
  /** Which preset is active at snapshot time — restored so reload keeps it. */
  selectedPresetId?: string | null
  /** Active layer assignments at snapshot time (preset-layers plan §7); absent = none. */
  activeLayers?: LayerAssignment[]
  /** Global BPM at snapshot time — restored on reload. */
  globalBpm?: number
  /** Shared clock epoch — restored so effects render deterministically. */
  clockEpoch?: number
  /**
   * Latched active-member sets for single/multi-select sections (sectionId →
   * memberKey[]). Restored on reload so lit-up buttons survive a page refresh.
   */
  activeSectionMembers?: Record<string, string[]>
  /** Saved moving head positions for live performance recall. */
  savedPositions?: MovingHeadPosition[]
  /** Extensions the project cannot be opened without (ADR D20). */
  requires?: ProjectRequirement[]
  /** Project-level namespaced extension data (ADR §5.8). */
  extensionData?: Record<string, Record<string, unknown>>
  /**
   * Motion + texture per category and fixture set (effect-editor plan §2.1).
   * Absent in snapshots written before the effect editor.
   */
  effects?: Effect[]
}

// ─── Serialization ────────────────────────────────────────────────────────────

export function serializeChannel(ch: Channel): SerializedChannel {
  return {
    type: ch.type,
    addressOffset: ch.addressOffset,
    resolution: ch.resolution,
    fineAddressOffsets: ch.fineAddressOffsets,
    isFine: ch.isFine,
    role: ch.role,
    colorValue: ch.colorValue,
    oflChannelName: ch.oflChannelName,
    defaultValue: ch.defaultValue,
    rangeMin: ch.rangeMin,
    rangeMax: ch.rangeMax,
    beamId: ch.beamId,
    renderInfo: ch.renderInfo ? JSON.parse(JSON.stringify(ch.renderInfo)) : undefined,
    chaserConfig: JSON.parse(JSON.stringify(ch.chaserConfig)),
  }
}

export function serializeBeam(b: Beam): SerializedBeam {
  return { id: b.id, localX: b.localX, localY: b.localY, localZ: b.localZ }
}

export function serializeFixture(f: Fixture): SerializedFixture {
  return {
    _type: 'fixture',
    id: f.id,
    name: f.name,
    startAddress: f.startAddress,
    fixturePosition: { ...f.fixturePosition },
    fixtureSize: { ...f.fixtureSize },
    rotation: f.rotation,
    positionZ: f.positionZ,
    tiltX: f.tiltX,
    rollZ: f.rollZ,
    lensDegreesMinMax: f.lensDegreesMinMax ? [...f.lensDegreesMinMax] : undefined,
    motionRange: f.motionRange ? cloneJson(f.motionRange) : undefined,
    dimensionsMm: f.dimensionsMm ? [...f.dimensionsMm] : undefined,
    manufacturer: f.manufacturer,
    fixtureType: f.fixtureType,
    oflKey: f.oflKey,
    source: f.source ? { ...f.source } : undefined,
    channels: f.channels.map(serializeChannel),
    beams: f.beams.map(serializeBeam),
    kind: f.kind ? cloneJson(f.kind) : undefined,
    extensionData: f.extensionData ? cloneJson(f.extensionData) : undefined,
  }
}

export function serializeNode(node: SceneNode): SerializedNode {
  if (node instanceof FixtureGroup) {
    return {
      _type: 'group',
      id: node.id,
      name: node.name,
      expanded: node.expanded,
      children: node.children.map(serializeNode),
      ...(node.links.length ? { links: node.links.map(f => f.id) } : {}),
    }
  }
  return serializeFixture(node as Fixture)
}

/** Every top-level snapshot field except the scene tree. */
export type ProjectHead = Omit<ProjectSnapshot, 'sceneNodes'>

/**
 * Inputs of a snapshot (the live project state). `serializeProject` takes
 * them positionally; the save path builds the head and the scene separately.
 */
export interface ProjectParts {
  sceneNodes: SceneNode[]
  savedPresets: Preset[]
  globalBases: Record<string, number>
  modifiers: ModifierInstance[]
  livePages?: LivePage[]
  liveControllers?: import('~/utils/live/types').LiveControllerInstance[]
  selectedPresetId?: string | null
  globalBpm?: number
  clockEpoch?: number
  activeSectionMembers?: Record<string, string[]>
  savedPositions?: MovingHeadPosition[]
  requires?: ProjectRequirement[]
  extensionData?: Record<string, Record<string, unknown>>
  effects?: readonly Effect[]
  /** Active layer assignments (preset-layers plan §7). */
  activeLayers?: readonly LayerAssignment[]
}

/** The head of a snapshot (plain JSON-safe copies of every field but the scene). */
export function serializeHead(parts: ProjectParts): ProjectHead {
  return {
    schemaVersion: SCHEMA_VERSION,
    savedPresets: JSON.parse(JSON.stringify(parts.savedPresets)),
    globalBases: { ...parts.globalBases },
    modifiers: JSON.parse(JSON.stringify(parts.modifiers)),
    livePages: JSON.parse(JSON.stringify(parts.livePages ?? [])),
    liveControllers: JSON.parse(JSON.stringify(parts.liveControllers ?? [])),
    savedPositions: JSON.parse(JSON.stringify(parts.savedPositions ?? [])),
    selectedPresetId: parts.selectedPresetId ?? null,
    globalBpm: parts.globalBpm ?? 120,
    clockEpoch: parts.clockEpoch ?? Date.now(),
    activeSectionMembers: parts.activeSectionMembers ?? {},
    requires: (parts.requires ?? []).map(r => ({ ...r })),
    extensionData: parts.extensionData ? cloneJson(parts.extensionData) : undefined,
    effects: cloneEffects(parts.effects ?? []),
    // Omitted when empty, so snapshots without layers stay byte-identical.
    ...(parts.activeLayers && parts.activeLayers.length > 0 ? { activeLayers: cloneLayerAssignments(parts.activeLayers) } : {}),
  }
}

/** Full snapshot of `parts` (object graph; the save path uses `SnapshotDoc` instead). */
export function serializeProjectParts(parts: ProjectParts): ProjectSnapshot {
  const { schemaVersion, ...rest } = serializeHead(parts)
  return { schemaVersion, sceneNodes: parts.sceneNodes.map(serializeNode), ...rest }
}

export function serializeProject(
  sceneNodes: SceneNode[],
  savedPresets: Preset[],
  globalBases: Record<string, number>,
  modifiers: ModifierInstance[],
  livePages: LivePage[] = [],
  liveControllers: import('~/utils/live/types').LiveControllerInstance[] = [],
  selectedPresetId: string | null = null,
  globalBpm: number = 120,
  clockEpoch: number = Date.now(),
  activeSectionMembers: Record<string, string[]> = {},
  savedPositions: MovingHeadPosition[] = [],
  requires: ProjectRequirement[] = [],
  extensionData: Record<string, Record<string, unknown>> | undefined = undefined,
  effects: readonly Effect[] = [],
  activeLayers: readonly LayerAssignment[] = [],
): ProjectSnapshot {
  return serializeProjectParts({
    sceneNodes, savedPresets, globalBases, modifiers, livePages, liveControllers, selectedPresetId,
    globalBpm, clockEpoch, activeSectionMembers, savedPositions, requires, extensionData, effects, activeLayers,
  })
}

/** JSON copy of assignments; malformed entries (no preset id / no fixtures) are dropped. */
export function cloneLayerAssignments(value: unknown): LayerAssignment[] {
  if (!Array.isArray(value)) return []
  const out: LayerAssignment[] = []
  for (const a of value as Partial<LayerAssignment>[]) {
    if (!a || typeof a.presetId !== 'string' || !Array.isArray(a.fixtureIds)) continue
    const fixtureIds = a.fixtureIds.filter(id => typeof id === 'string' || typeof id === 'number')
    if (fixtureIds.length > 0) out.push({ presetId: a.presetId, fixtureIds })
  }
  return out
}

// ─── Deserialization ──────────────────────────────────────────────────────────

/**
 * Migrates channels from snapshots that predate the photometric render model:
 * color wheels used to be role 'COLOR' with a white colorValue (making brightness
 * scale with the wheel position) and strobe channels were role 'NONE' (ignored).
 */
function migrateLegacyChannel(data: SerializedChannel): { role: Channel['role']; renderInfo?: ChannelRenderInfo } {
  if (data.renderInfo) return { role: data.role, renderInfo: data.renderInfo }

  if ((data.type === 'COLOR_WHEEL' || data.type === 'COLOR_PRESET' || data.type === 'COLOR_TEMPERATURE') && data.role === 'COLOR') {
    return {
      role: 'COLOR_WHEEL',
      renderInfo: { ranges: [{ kind: 'color', min: 0, max: 255, rgb: [255, 255, 255] }] },
    }
  }
  if (data.type === 'STROBE' && data.role === 'NONE') {
    return {
      role: 'SHUTTER',
      renderInfo: { ranges: [{ kind: 'shutter', min: 0, max: 255, freqStart: 0, freqEnd: 0 }] },
    }
  }
  return { role: data.role }
}

/** Live channel of serialized data (the chaser config is copied). */
export function deserializeChannel(data: SerializedChannel): Channel {
  return channelOf(data, false)
}

/**
 * Live channel of serialized data. `owned` = `data` is a fresh parse that
 * nobody else holds (the chaser config is taken over instead of copied).
 */
function channelOf(data: SerializedChannel, owned: boolean): Channel {
  const migrated = migrateLegacyChannel(data)
  const chaserConfig = owned ? data.chaserConfig : JSON.parse(JSON.stringify(data.chaserConfig))
  // Equal step / fade timings share one frozen object (never mutated in place).
  shareChaserTimings(chaserConfig)
  return {
    type: data.type,
    addressOffset: data.addressOffset,
    resolution: data.resolution,
    fineAddressOffsets: data.fineAddressOffsets,
    isFine: data.isFine,
    role: migrated.role,
    renderInfo: migrated.renderInfo,
    colorValue: data.colorValue,
    oflChannelName: data.oflChannelName,
    defaultValue: data.defaultValue,
    rangeMin: data.rangeMin ?? 0,
    rangeMax: data.rangeMax ?? 255,
    beamId: data.beamId,
    chaserConfig,
  }
}

/** Live fixture of serialized data (nested data is copied). */
export function deserializeFixture(data: SerializedFixture): Fixture {
  return fixtureOf(data, false)
}

/**
 * Live fixture of a fresh parse that nobody else holds (fragment loads):
 * chaser configs are taken over instead of copied.
 */
export function deserializeFixtureOwned(data: SerializedFixture): Fixture {
  return fixtureOf(data, true)
}

/** Shared body of the fixture deserializers. */
function fixtureOf(data: SerializedFixture, owned: boolean): Fixture {
  const f = new Fixture(data.id, [], data.startAddress)
  f.name = data.name
  f.fixturePosition = { ...data.fixturePosition }
  f.fixtureSize = { ...data.fixtureSize }
  f.rotation = data.rotation
  f.positionZ = data.positionZ ?? 0
  f.tiltX = data.tiltX ?? 0
  f.rollZ = data.rollZ ?? 0
  f.lensDegreesMinMax = data.lensDegreesMinMax ? [...data.lensDegreesMinMax] : undefined
  f.motionRange = data.motionRange ? cloneJson(data.motionRange) : undefined
  f.dimensionsMm = data.dimensionsMm ? [...data.dimensionsMm] : undefined
  f.manufacturer = data.manufacturer
  f.fixtureType = data.fixtureType
  f.oflKey = data.oflKey
  if (data.source) f.source = { ...data.source }
  f.channels = data.channels.map(ch => channelOf(ch, owned))
  f.beams = data.beams.map(b => new Beam(b.id, b.localX, b.localY, b.localZ ?? 0))

  if (data.extensionData) f.extensionData = cloneJson(data.extensionData)
  if (data.kind) {
    // Rebuild from config (migrates older config versions); falls back to the
    // compiled cache when the kind's extension is not installed.
    f.kind = cloneJson(data.kind)
    rebuildKindFixture(f)
  }
  return f
}

function deserializeNode(
  data: SerializedNode,
  parent: FixtureGroup | null,
  pendingLinks: Array<[FixtureGroup, (string | number)[]]>,
): SceneNode {
  if (data._type === 'group') {
    const group = new FixtureGroup(data.id, data.name)
    group.expanded = data.expanded
    group.parent = parent
    group.children = data.children.map(child => deserializeNode(child, group, pendingLinks))
    if (data.links?.length) pendingLinks.push([group, data.links])
    return group
  }
  const fixture = deserializeFixture(data as SerializedFixture)
  fixture.parent = parent
  return fixture
}

/**
 * Rebuilds a scene tree and resolves group links by fixture id once all
 * fixtures exist. Links to missing fixtures, to the group's own (deep)
 * members and duplicates are dropped.
 */
export function deserializeSceneNodes(data: readonly SerializedNode[]): SceneNode[] {
  const pendingLinks: Array<[FixtureGroup, (string | number)[]]> = []
  const nodes = data.map(n => deserializeNode(n, null, pendingLinks))
  if (!pendingLinks.length) return nodes
  const byId = new Map(collectFixtures(nodes).map(f => [String(f.id), f]))
  for (const [group, ids] of pendingLinks) {
    // One member set per group (was a deep member walk per link); same links
    // as `if (!isMemberOf(f, group)) group.addLink(f)` per id.
    const fixtures = ids.map(id => byId.get(String(id))).filter((f): f is Fixture => !!f)
    group.addLinks(nonMembers(group, fixtures))
  }
  return nodes
}

/**
 * Checks the schema version (throws `IncompatibleProjectError` for any other
 * version; there are no migrations). Returns the snapshot unchanged.
 */
export function migrateSnapshot(snapshot: ProjectSnapshot): ProjectSnapshot {
  checkSchemaVersion(snapshot?.schemaVersion)
  return snapshot
}

/** Throws `IncompatibleProjectError` unless `version` is `SCHEMA_VERSION`. */
export function checkSchemaVersion(version: unknown): void {
  if (version !== SCHEMA_VERSION) throw new IncompatibleProjectError(version)
}

/** Live state of a snapshot (what `applyProjectSnapshot` installs). */
export interface RestoredProject {
  sceneNodes: SceneNode[]
  savedPresets: Preset[]
  globalBases: Record<string, number>
  modifiers: ModifierInstance[]
  livePages: LivePage[]
  selectedPresetId: string | null
  globalBpm: number
  clockEpoch: number
  activeSectionMembers: Record<string, string[]>
  savedPositions: MovingHeadPosition[]
  requires: ProjectRequirement[]
  extensionData: Record<string, Record<string, unknown>> | undefined
  effects: Effect[]
  activeLayers: LayerAssignment[]
}

/** Live state of a snapshot head (everything but the scene; checks the version). */
export function deserializeHead(head: ProjectHead): Omit<RestoredProject, 'sceneNodes'> {
  checkSchemaVersion(head?.schemaVersion)
  // Old live modifiers are dropped on load (effect-editor plan D10): the
  // effect editor replaces them, no migration. Duplicate effect ids (two
  // clients creating the same id is impossible, but a broken merge is not)
  // keep the first occurrence.
  const modifiers: ModifierInstance[] = []
  const effects = dedupeEffects(cloneEffects(head.effects ?? []))
  return {
    savedPresets: JSON.parse(JSON.stringify(head.savedPresets ?? [])),
    // Dimmers always start off; ignore any persisted DIMMER base from older projects.
    globalBases: { ...head.globalBases, DIMMER: 0 },
    modifiers,
    livePages: JSON.parse(JSON.stringify(head.livePages ?? [])),
    selectedPresetId: head.selectedPresetId ?? null,
    globalBpm: head.globalBpm ?? 120,
    clockEpoch: head.clockEpoch ?? Date.now(),
    activeSectionMembers: head.activeSectionMembers ?? {},
    savedPositions: JSON.parse(JSON.stringify(head.savedPositions ?? [])),
    requires: (head.requires ?? []).map(r => ({ ...r })),
    extensionData: head.extensionData ? cloneJson(head.extensionData) : undefined,
    effects,
    activeLayers: cloneLayerAssignments(head.activeLayers),
  }
}

export function deserializeProject(snapshot: ProjectSnapshot): RestoredProject {
  const { sceneNodes, ...head } = snapshot
  const restored = deserializeHead(head)
  return { sceneNodes: deserializeSceneNodes(sceneNodes), ...restored }
}

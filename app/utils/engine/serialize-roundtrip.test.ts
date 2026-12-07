/**
 * Lossless project persistence: load(save(project)) must reproduce every
 * feature (seeded random projects from `random-project.ts`).
 *
 * To check another save/load pipeline, add one `it` that runs
 * `roundTripReport(randomProjectState(seed), myPipeline)` over the seeds.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AddLinksCommand } from '~/components/engine/commands/link-commands';
import { unregisterExtension } from '~/utils/extensions/registry';
import { Fixture } from './core/fixture';
import { FixtureGroup } from './core/group';
import type { ProjectSnapshot, SerializedNode } from './serialize';
import {
  JSON_SNAPSHOT_PIPELINE,
  MISSING_KIND_ID,
  RANDOM_PROJECT_KIND,
  randomProjectState,
  registerRandomProjectKinds,
  roundTripReport,
  snapshotOfState,
  type ProjectState,
} from './random-project';

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Seeds of the small projects. */
const SMALL_SEEDS = Array.from({ length: 200 }, (_, i) => i + 1);

/** Runs the JSON pipeline over `seeds` and collects every failing seed with its difference. */
async function failures(seeds: number[], make: (seed: number) => ProjectState): Promise<string[]> {
  const out: string[] = [];
  for (const seed of seeds) {
    const report = await roundTripReport(make(seed), JSON_SNAPSHOT_PIPELINE);
    if (report.firstTrip) out.push(`seed ${seed} first trip: ${report.firstTrip}`);
    if (report.fixedPoint) out.push(`seed ${seed} second trip: ${report.fixedPoint}`);
  }
  return out;
}

/** All fixtures and groups of a serialized tree. */
function walk(nodes: SerializedNode[], visit: (n: SerializedNode, depth: number) => void, depth = 1): void {
  for (const n of nodes) {
    visit(n, depth);
    if (n._type === 'group') walk(n.children, visit, depth + 1);
  }
}

/** Feature tags present in a snapshot (to prove the generator covers the model). */
function featureTags(s: ProjectSnapshot): Set<string> {
  const tags = new Set<string>();
  const t = (tag: string) => tags.add(tag);
  walk(s.sceneNodes, (n, depth) => {
    if (n._type === 'group') {
      t(`group.expanded.${n.expanded}`);
      t(`group.depth.${Math.min(depth, 3)}`);
      if (n.links?.length) t('group.links');
      return;
    }
    for (const k of ['positionZ', 'tiltX', 'rollZ', 'lensDegreesMinMax', 'motionRange', 'dimensionsMm', 'oflKey', 'source', 'kind', 'extensionData'] as const) {
      t(`fixture.${k}.${n[k] === undefined ? 'absent' : 'present'}`);
    }
    if (n.kind) t(`kind.${n.kind.id}`);
    if (n.source?.key.startsWith('custom/')) t('fixture.custom');
    if (n.beams.length > 1) t('fixture.multiBeam');
    for (const b of n.beams) t(`beam.localZ.${b.localZ === undefined ? 'absent' : 'present'}`);
    for (const c of n.channels) {
      t(`channel.type.${c.type}`);
      t(`channel.role.${c.role}`);
      t(`channel.resolution.${c.resolution ?? 'absent'}`);
      for (const k of ['fineAddressOffsets', 'isFine', 'oflChannelName', 'rangeMin', 'rangeMax', 'beamId', 'renderInfo'] as const) {
        t(`channel.${k}.${c[k] === undefined ? 'absent' : 'present'}`);
      }
      if (c.isFine) t('channel.isFine.true');
      for (const r of c.renderInfo?.ranges ?? []) t(`renderRange.${r.kind}${'rgbEnd' in r && r.rgbEnd ? '.rgbEnd' : ''}`);
      const ch = c.chaserConfig as Record<string, unknown>;
      for (const k of ['stepLengths', 'playback', 'cycle']) t(`chaser.${k}.${k in ch ? 'present' : 'absent'}`);
      t(`chaser.stepDuration.${(ch.stepDuration as { mode: string }).mode}`);
      if ((ch.stepValues as number[]).length > 1) t('chaser.multiStep');
    }
  });
  for (const e of s.effects ?? []) {
    t(`effect.layer.${e.layer}`);
    t(`effect.category.${e.category}`);
    for (const m of e.motion.items) {
      t(`motion.kind.${m.kind}`);
      t(`motion.front.${m.front}`);
      if (m.pattern) t(`pattern.unit.${m.pattern.unit}`);
      if (m.blend) t(`blend.${m.blend}`);
    }
    for (const x of e.texture.items) t(`texture.${x.kind}.${x.anchor}`);
    if (e.gradients?.length) t('effect.gradients');
  }
  for (const p of s.savedPresets) {
    t(`preset.type.${p.type ?? 'absent'}`);
    if (p.basePresetId) t('preset.variant');
    for (const c of p.categories) {
      t(`preset.category.${c.type}`);
      if (c.effect) t('preset.effectRow');
      if (c.channels.some(ch => ch.chaserConfig)) t('preset.chaserCopy');
    }
  }
  for (const page of s.livePages ?? []) {
    for (const w of page.widgets) {
      t(`widget.${w.type}`);
      t(`mapping.${w.mapping.type}`);
      for (const a of w.actions ?? []) t(`action.duration.${a.duration?.mode ?? 'absent'}`);
      if (w.inputs?.length) t('widget.inputs');
      if (w.extensionData) t('widget.extensionData');
    }
    for (const sec of page.sections ?? []) t(`section.${sec.source}`);
  }
  if (s.modifiers.length) t('modifiers');
  if (s.liveControllers?.length) t('liveControllers');
  if (s.savedPositions?.length) t('savedPositions');
  if (Object.keys(s.activeSectionMembers ?? {}).length) t('activeSectionMembers');
  if (s.requires?.length) t('requires');
  if (s.extensionData) t('project.extensionData');
  if (s.selectedPresetId) t('selectedPresetId');
  if ('DIMMER' in s.globalBases) t('globalBases.DIMMER');
  return tags;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('project snapshot round trip (random projects)', () => {
  beforeAll(() => registerRandomProjectKinds());
  afterAll(() => unregisterExtension('rp-kinds'));

  it('the generator is deterministic per seed', () => {
    const a = JSON.stringify(snapshotOfState(randomProjectState(42)));
    const b = JSON.stringify(snapshotOfState(randomProjectState(42)));
    expect(a).toBe(b);
    expect(JSON.stringify(snapshotOfState(randomProjectState(43)))).not.toBe(a);
  });

  it('the small seeds cover every feature of the snapshot model', () => {
    const seen = new Set<string>();
    for (const seed of SMALL_SEEDS) for (const tag of featureTags(snapshotOfState(randomProjectState(seed)))) seen.add(tag);
    const expected = [
      'group.expanded.true', 'group.expanded.false', 'group.depth.3', 'group.links',
      ...['positionZ', 'tiltX', 'rollZ', 'lensDegreesMinMax', 'motionRange', 'dimensionsMm', 'oflKey', 'source', 'kind', 'extensionData']
        .flatMap(k => [`fixture.${k}.absent`, `fixture.${k}.present`]),
      `kind.${RANDOM_PROJECT_KIND.id}`, `kind.${MISSING_KIND_ID}`, 'fixture.custom', 'fixture.multiBeam',
      'beam.localZ.absent', 'beam.localZ.present',
      ...['COLOR', 'DIMMER', 'COLOR_WHEEL', 'SHUTTER', 'NONE'].map(r => `channel.role.${r}`),
      'channel.resolution.1', 'channel.resolution.2', 'channel.resolution.3', 'channel.resolution.absent',
      ...['fineAddressOffsets', 'isFine', 'oflChannelName', 'rangeMin', 'rangeMax', 'beamId', 'renderInfo']
        .flatMap(k => [`channel.${k}.absent`, `channel.${k}.present`]),
      'channel.isFine.true', 'renderRange.color', 'renderRange.color.rgbEnd', 'renderRange.shutter',
      ...['stepLengths', 'playback', 'cycle'].flatMap(k => [`chaser.${k}.absent`, `chaser.${k}.present`]),
      'chaser.stepDuration.time', 'chaser.stepDuration.beat', 'chaser.multiStep',
      'effect.layer.steps', 'effect.layer.motion', 'effect.layer.texture', 'effect.gradients',
      ...['travel', 'expand', 'rotate', 'pattern'].map(k => `motion.kind.${k}`),
      ...['group', 'fixture', 'head', 'space'].map(k => `pattern.unit.${k}`),
      ...['noise', 'sparkle', 'strobe'].flatMap(k => ['progress', 'front', 'space'].map(a => `texture.${k}.${a}`)),
      ...['absent', 'normal', 'flash', 'overwrite'].map(k => `preset.type.${k}`),
      'preset.variant', 'preset.effectRow', 'preset.chaserCopy',
      ...['button', 'slider', 'xy', 'color', 'label', 'beat', 'fixture-preview', 'controller-twin', 'acme.meter/vu'].map(k => `widget.${k}`),
      ...['preset', 'channel', 'effect-param', 'page-switch', 'global-function', 'dimmer-group', 'position-recall', 'speed', 'master-dimmer', 'none'].map(k => `mapping.${k}`),
      ...['absent', 'forever', 'beats', 'time', 'once'].map(k => `action.duration.${k}`),
      'widget.inputs', 'widget.extensionData',
      ...['all-presets', 'selected-presets', 'preset-variants', 'color-variants'].map(k => `section.${k}`),
      'modifiers', 'liveControllers', 'savedPositions', 'activeSectionMembers', 'requires',
      'project.extensionData', 'selectedPresetId', 'globalBases.DIMMER',
    ];
    expect(expected.filter(tag => !seen.has(tag))).toEqual([]);
    // Every channel type occurs somewhere.
    expect([...seen].filter(tag => tag.startsWith('channel.type.')).length).toBe(55);
  });

  it('200 small projects survive save → JSON → load losslessly, and a second trip is a fixed point', async () => {
    expect(await failures(SMALL_SEEDS, seed => randomProjectState(seed))).toEqual([]);
  }, 30_000);

  it('large projects survive the round trip', async () => {
    expect(await failures([9001, 9002], seed => randomProjectState(seed, { fixtures: 1000, maxDepth: 6 }))).toEqual([]);
  }, 30_000);

  it('kind fixtures load from the compiled cache when their extension is not installed', async () => {
    unregisterExtension('rp-kinds');
    try {
      expect(await failures(SMALL_SEEDS.slice(0, 40), seed => randomProjectState(seed))).toEqual([]);
    }
    finally {
      registerRandomProjectKinds();
    }
  });

  // ── Known loss ─────────────────────────────────────────────────────────────
  // KNOWN LOSSY ROUND TRIP (not fixed here; serialize.ts is owned elsewhere):
  // a fixture linked into a group AND into one of its nested groups. The app
  // reaches this state with two AddLinks (parent first: the child's member
  // check does not look at the parent's links). On load the nested group's
  // links are resolved first (post-order), so the parent's link is dropped
  // as "already a member" — `sceneNodes[0].links` goes from [x] to absent.
  // The random generator avoids this state (links follow the loader rule).
  it.fails('keeps a link that a nested group also holds (parent linked first)', async () => {
    const parent = new FixtureGroup('P', 'Parent');
    const child = new FixtureGroup('C', 'Child');
    parent.addChild(child);
    const member = new Fixture('m', [], 1);
    child.addChild(member);
    const x = new Fixture('x', [], 2);
    new AddLinksCommand(parent, [x]).execute();
    new AddLinksCommand(child, [x]).execute();
    expect(parent.links).toEqual([x]);
    expect(child.links).toEqual([x]);
    const state: ProjectState = {
      ...randomProjectState(1, { fixtures: 0 }),
      sceneNodes: [parent, x],
    };
    const report = await roundTripReport(state, JSON_SNAPSHOT_PIPELINE);
    expect(report.firstTrip).toBeNull();
  });
});

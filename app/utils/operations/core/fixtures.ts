/**
 * Fixture operations: `fixtures.find`, `fixtures.get`, `fixtures.move`,
 * `fixtures.rotate`, `fixtures.setKindConfig` (ADR 0002 §4.2, B3).
 *
 * Coordinates are normalized world space 0–1: `x` left→right, `y`
 * top→bottom on the 2D canvas (the same space as plugin `Sample.x/y`), `z`
 * = height above the floor normalized like x/y.
 */
import { z } from 'zod';
import type { Json } from '@pixelmapper/extension-api';
import type { Fixture } from '~/utils/engine/core/fixture';
import { MoveFixtureCommand, type FixturePositionSnapshot } from '~/components/engine/commands/move-fixture-command';
import { RotateFixtureCommand, type FixtureRotationSnapshot } from '~/components/engine/commands/rotate-fixture-command';
import { createCoreCommandFactory } from '~/utils/extensions/core-command-factory';
import { headSamples } from '~/utils/observability/targets';
import { defineCoreOperation } from '../define';
import type { CoreReadApi, FixtureInfo } from '../read-api';
import { FixtureIdSchema, FixtureInfoSchema, SignatureSchema, Unit, fixtureNotFound } from './shared';
import { OrientationSchema, ROTATION_CONVENTION, fixtureOrientation, orientationField, rotationToAlign } from './orientation';
import { createIdResolver, createLiveFixtureLookup } from './fixture-lookup';

// ── Filter ──────────────────────────────────────

/** Fixture filter shared by `fixtures.find` (all fields AND-combined). */
export const FixtureFilterSchema = z.object({
  ids: z.array(FixtureIdSchema).optional().describe('Only these fixture ids.'),
  kind: z.string().optional().describe('Fixture kind id (generated fixtures) or OFL key substring, e.g. "neopixel-strip" or "generic/drgb".'),
  signature: SignatureSchema.optional().describe('Fixtures offering this signature: "rgb" (color), "panTilt" (moving heads), "scalar" (any channel).'),
  channelType: z.string().optional().describe('Fixtures with a channel of this type, e.g. "DIMMER", "WHITE", "STROBE".'),
  groupId: FixtureIdSchema.optional().describe('Fixtures inside this group (deep).'),
  name: z.string().optional().describe('Case-insensitive substring of the fixture name.'),
  bbox: z.object({ minX: Unit, minY: Unit, maxX: Unit, maxY: Unit }).optional()
    .describe('Normalized world rectangle (0–1, inclusive) the fixture position must lie in.'),
});

/** Filter type. */
export type FixtureFilter = z.infer<typeof FixtureFilterSchema>;

/** Applies a filter to the fixtures of the read API. */
export function findFixtures(read: CoreReadApi, filter: FixtureFilter): FixtureInfo[] {
  const ids = filter.ids ? new Set(filter.ids.map(String)) : null;
  const name = filter.name?.toLowerCase();
  return read.fixtures().filter(f =>
    (!ids || ids.has(String(f.id)))
    && (!filter.kind || f.kind === filter.kind || (f.oflKey ?? '').includes(filter.kind))
    && (!filter.signature || f.signatures.includes(filter.signature))
    && (!filter.channelType || f.channelTypes.includes(filter.channelType as never))
    && (filter.groupId === undefined || f.groupIds.map(String).includes(String(filter.groupId)))
    && (!name || f.name.toLowerCase().includes(name))
    && (!filter.bbox || (f.x >= filter.bbox.minX && f.x <= filter.bbox.maxX && f.y >= filter.bbox.minY && f.y <= filter.bbox.maxY)));
}


// ── Queries ─────────────────────────────────────

/** `fixtures.find`. */
export const fixturesFind = defineCoreOperation({
  id: 'fixtures.find',
  kind: 'query',
  description: [
    'Find fixtures by ids, kind, signature, channel type, group, name or bounding box (all filters AND-combined; empty filter = all).',
    'Returns compact fixture views: id, name, kind, x/y/z (normalized world 0–1; x left→right, y top→bottom as on the 2D canvas, same space as plugin Sample.x/y; z = height), rotation (degrees), tiltX / rollZ (degrees, fixture frame), heads (pixel/beam count), signatures, channelTypes, groupIds, universe, address,',
    'and for multi-head fixtures orientation { runs: "left→right" | "top→bottom" | … | "bottom→top (vertical)" | "top→bottom (vertical)", axis: { dx, dy, dz } (unit vector head 0 → last head, dz = height), firstHead, lastHead (true 3D world x/y/z) }.',
    ROTATION_CONVENTION,
  ].join('\n'),
  input: FixtureFilterSchema,
  output: z.object({ fixtures: z.array(FixtureInfoSchema.extend({ orientation: OrientationSchema.optional() })) }),
  examples: [
    { input: { signature: 'rgb' }, note: 'All color-capable fixtures.' },
    { input: { bbox: { minX: 0, minY: 0, maxX: 0.5, maxY: 1 } }, note: 'Fixtures on the left half of the stage.' },
  ],
  run: (ctx, input) => {
    // One live-fixture index per call (was a `flatFixtures` scan per result).
    const live = createLiveFixtureLookup();
    return { kind: 'query', value: { fixtures: findFixtures(ctx.read, input).map(f => ({ ...f, ...orientationField(f.id, live) })) } };
  },
});

/** True 3D world position of one engine head (normalized, as plugin `Sample.x/y/z`). */
interface HeadPosition {
  head: number;
  /** Beam that owns the head's channels (absent for a fixture-level head). */
  beamId?: string;
  x: number;
  y: number;
  /** Height above the floor (tilt / roll applied). */
  z: number;
}

/**
 * Engine heads of a fixture with their world positions exactly as the
 * layout packet sends them (beam offset turned by yaw, tilt and roll,
 * fixture-level heads at the fixture position).
 */
function headPositions(f: Fixture): HeadPosition[] {
  // Beam ids that own channels, collected once (was a channel scan per head).
  const owning = new Set(f.channels.map(c => c.beamId));
  return headSamples([f], [f], () => []).map((h) => {
    const beam = f.beams[h.head];
    const owns = !!beam && owning.has(beam.id);
    return { head: h.head, ...(owns ? { beamId: beam.id } : {}), x: Number(h.x.toFixed(4)), y: Number(h.y.toFixed(4)), z: Number(h.z.toFixed(4)) };
  });
}

/** `fixtures.get`. */
export const fixturesGet = defineCoreOperation({
  id: 'fixtures.get',
  kind: 'query',
  description: [
    'Full detail of fixtures by id: compact view plus channels (index, type, DMX address, current programmed value 0–255, range), heads, beams, kind config and extension data.',
    'Positions are normalized world 0–1 (x left→right, y top→bottom, z = height). tiltX / rollZ: tilt and roll in degrees (fixture frame). orientation (multi-head fixtures): runs, axis { dx, dy, dz }, firstHead, lastHead — the measured 3D direction head 0 → last head.',
    ROTATION_CONVENTION,
    'detail.heads: one entry per engine head/pixel in head order (= patch order, the head index observe uses) with its true 3D world x/y/z (tilt / roll applied; x/y = top view) — the same space as plugin Sample.x/y/z; use these for room boxes and pixel order.',
    'detail.beams: local beam offsets {x, y, z} in fixture-local units (1 = one fixture footprint, 36 px × fixture size, along the fixture\'s own unrotated axes; +x = towards the fixture\'s right before rotation). World = fixture position + offset rotated clockwise by `rotation`. Tilt / roll then turn it in the fixture frame. Prefer detail.heads over computing this yourself.',
  ].join('\n'),
  input: z.object({ ids: z.array(FixtureIdSchema).min(1) }),
  output: z.object({ fixtures: z.array(z.unknown()), missing: z.array(FixtureIdSchema) }),
  examples: [{ input: { ids: ['fx-1'] } }],
  run(ctx, input) {
    const fixtures: unknown[] = [];
    const missing: Array<string | number> = [];
    // Per-call indexes instead of a fixture scan per requested id.
    const resolveId = createIdResolver(ctx.read);
    const liveFixture = createLiveFixtureLookup();
    for (const raw of input.ids) {
      const id = resolveId(raw);
      const detail = id === null ? null : ctx.read.fixtureDetail(id);
      const live = id === null ? undefined : liveFixture(id);
      if (detail && id !== null) fixtures.push({ ...ctx.read.fixture(id), ...orientationField(id, liveFixture), detail: { ...detail, heads: live ? headPositions(live) : [] } });
      else missing.push(raw);
    }
    return { kind: 'query', value: { fixtures, missing } };
  },
});

// ── Mutations ───────────────────────────────────

/** `fixtures.move`. */
export const fixturesMove = defineCoreOperation({
  id: 'fixtures.move',
  kind: 'mutation',
  description: [
    'Move fixtures to absolute positions (normalized world 0–1: x left→right, y top→bottom on the 2D canvas, same space as plugin Sample.x/y; optional z = height above the floor, normalized like x/y).',
    'Omitted coordinates keep their current value. One MoveFixture command for all moves.',
  ].join('\n'),
  input: z.object({
    moves: z.array(z.object({
      fixtureId: FixtureIdSchema,
      x: Unit.optional(),
      y: Unit.optional(),
      z: z.number().min(0).optional().describe('Height, normalized like x/y.'),
    })).min(1),
  }),
  output: z.object({ moved: z.array(FixtureIdSchema) }),
  produces: ['MoveFixture'],
  examples: [{ input: { moves: [{ fixtureId: 'fx-1', x: 0.25, y: 0.5 }] }, note: 'Move one fixture to the left-center.' }],
  run(_ctx, input) {
    const fixtures: Fixture[] = [];
    const before: FixturePositionSnapshot[] = [];
    const after: FixturePositionSnapshot[] = [];
    const liveFixture = createLiveFixtureLookup();
    for (const m of input.moves) {
      const f = liveFixture(m.fixtureId);
      if (!f) throw new Error(fixtureNotFound(m.fixtureId));
      fixtures.push(f);
      before.push({ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y, z: f.positionZ });
      after.push({ id: f.id, x: m.x ?? f.fixturePosition.x, y: m.y ?? f.fixturePosition.y, z: m.z ?? f.positionZ });
    }
    return { kind: 'mutation', commands: [new MoveFixtureCommand(fixtures, before, after)], value: { moved: fixtures.map(f => f.id) } };
  },
  verify(ctx, input) {
    const resolveId = createIdResolver(ctx.read);
    return input.moves.flatMap((m) => {
      const f = ctx.read.fixture(resolveId(m.fixtureId) ?? m.fixtureId);
      const ok = f && (m.x === undefined || Math.abs(f.x - m.x) < 1e-9) && (m.y === undefined || Math.abs(f.y - m.y) < 1e-9);
      return ok ? [] : [{ level: 'error' as const, code: 'move-not-applied', message: `fixture ${m.fixtureId} did not reach its target position`, entityIds: [`fixture:${m.fixtureId}`] }];
    });
  },
});

/** One entry of `fixtures.rotate`: an absolute rotation or an alignment target. */
const RotationEntrySchema = z.object({
  fixtureId: FixtureIdSchema,
  rotation: z.number().optional().describe('Degrees, clockwise on the 2D canvas; normalized into 0–360.'),
  alignTo: z.union([z.enum(['x', 'y']), z.object({ dx: z.number(), dy: z.number() })]).optional()
    .describe('Instead of rotation: turn the fixture so its heads (head 0 → last head) run along "x" (left→right), "y" (top→bottom) or a direction vector { dx, dy } (x right, y down). Uses the measured head positions, so it works for any pixel layout.'),
  direction: z.enum(['forward', 'reverse']).optional()
    .describe('With alignTo: "forward" (default) = head 0 at the start (left / top / vector tail), "reverse" = head 0 at the end.'),
  tiltX: z.number().optional().describe('Tilt in degrees about the fixture\'s own local x axis (fixture frame, after yaw). Omitted = keep.'),
  rollZ: z.number().optional().describe('Roll in degrees about the fixture\'s own local y axis (fixture frame, after tilt); 90 stands a bar with heads along x upright. Omitted = keep.'),
})
  .refine(r => r.rotation === undefined || r.alignTo === undefined, { message: 'pass rotation or alignTo, not both' })
  .refine(r => r.rotation !== undefined || r.alignTo !== undefined || r.tiltX !== undefined || r.rollZ !== undefined, { message: 'pass rotation, alignTo, tiltX or rollZ' });

/** `fixtures.rotate`. */
export const fixturesRotate = defineCoreOperation({
  id: 'fixtures.rotate',
  kind: 'mutation',
  description: [
    'Set the yaw rotation of fixtures, either as `rotation` in degrees (0–360, clockwise on the 2D canvas) or with `alignTo` so the heads run along an axis (top view). Optional `tiltX` / `rollZ` (degrees) tilt and roll the fixture in its own frame; omitted angles are kept. One RotateFixture command for all fixtures.',
    ROTATION_CONVENTION,
    'Aligning bars with the edges of a room/stage: along a horizontal edge (front/back, top/bottom of the canvas) the heads must run along x → alignTo "x"; along a vertical edge (left/right side) they must run along y → alignTo "y". Add direction "reverse" to flip the patch direction (e.g. to continue a chase around the perimeter clockwise: top edge "x", right edge "y", bottom edge "x" reverse, left edge "y" reverse).',
    'The result reports the applied rotation per fixture and an info finding with the new head direction ("heads run top→bottom"); check it (or call `screenshot`) instead of asking the user.',
  ].join('\n'),
  input: z.object({ rotations: z.array(RotationEntrySchema).min(1) }),
  output: z.object({
    rotated: z.array(FixtureIdSchema),
    results: z.array(z.object({ fixtureId: FixtureIdSchema, rotation: z.number() })).describe('Applied rotation per fixture (alignTo resolved to degrees).'),
  }),
  produces: ['RotateFixture'],
  examples: [
    { input: { rotations: [{ fixtureId: 'fx-1', rotation: 90 }] }, note: 'Absolute: 90° clockwise (a bar with heads along its x axis now runs top→bottom).' },
    { input: { rotations: [{ fixtureId: 'bar-front', alignTo: 'x' }, { fixtureId: 'bar-left', alignTo: 'y', direction: 'reverse' }] }, note: 'Front bar along the horizontal edge (left→right); left-side bar along the vertical edge, head 0 at the bottom (bottom→top).' },
  ],
  run(_ctx, input) {
    const fixtures: Fixture[] = [];
    const before: FixtureRotationSnapshot[] = [];
    const after: FixtureRotationSnapshot[] = [];
    const liveFixture = createLiveFixtureLookup();
    for (const r of input.rotations) {
      const f = liveFixture(r.fixtureId);
      if (!f) throw new Error(fixtureNotFound(r.fixtureId));
      const tiltX = r.tiltX ?? (f.tiltX || 0);
      const rollZ = r.rollZ ?? (f.rollZ || 0);
      let rotation = r.rotation ?? f.rotation;
      if (r.alignTo !== undefined) {
        // Align with the new tilt / roll already applied (read-only view of
        // the fixture with the target angles; the live fixture is untouched).
        const target = r.tiltX !== undefined || r.rollZ !== undefined
          ? Object.assign(Object.create(f) as Fixture, { tiltX, rollZ })
          : f;
        const aligned = rotationToAlign(target, r.alignTo, r.direction === 'reverse');
        if (aligned === null) throw new Error(`fixture ${String(r.fixtureId)} has a single head (or all heads at one point / stacked vertically); alignTo needs a horizontal head direction — pass rotation instead`);
        rotation = aligned;
      }
      fixtures.push(f);
      // Tilt / roll only enter the snapshots when the entry sets them.
      const angles = r.tiltX !== undefined || r.rollZ !== undefined;
      before.push({ id: f.id, rotation: f.rotation, ...(angles ? { tiltX: f.tiltX || 0, rollZ: f.rollZ || 0 } : {}) });
      after.push({ id: f.id, rotation: (((rotation ?? 0) % 360) + 360) % 360, ...(angles ? { tiltX, rollZ } : {}) });
    }
    const results = after.map(a => ({ fixtureId: a.id, rotation: a.rotation }));
    return { kind: 'mutation', commands: [new RotateFixtureCommand(fixtures, before, after)], value: { rotated: fixtures.map(f => f.id), results } };
  },
  verify(ctx, input) {
    // Report the measured direction after the change (informational).
    const liveFixture = createLiveFixtureLookup();
    return input.rotations.flatMap((r) => {
      const f = liveFixture(r.fixtureId);
      const o = f ? fixtureOrientation(f) : null;
      if (!f || !o) return [];
      const angles = f.tiltX || f.rollZ ? `, tiltX ${Number((f.tiltX || 0).toFixed(3))}°, rollZ ${Number((f.rollZ || 0).toFixed(3))}°` : '';
      return [{ level: 'info' as const, code: 'orientation', message: `fixture ${String(r.fixtureId)}: rotation ${Number(f.rotation.toFixed(3))}°${angles}, heads run ${o.runs}`, entityIds: [`fixture:${String(r.fixtureId)}`] }];
    });
  },
});

/** `fixtures.setKindConfig`. */
export const fixturesSetKindConfig = defineCoreOperation({
  id: 'fixtures.setKindConfig',
  kind: 'mutation',
  description: [
    'Replace the config of a generated (kind) fixture, e.g. a LED strip\'s pixel count or shape, and rebuild it. Only for fixtures with a `kind` (see fixtures.find).',
    'Read the current config with fixtures.get first; the config is the kind\'s JSON, replaced as a whole.',
  ].join('\n'),
  input: z.object({ fixtureId: FixtureIdSchema, config: z.unknown().describe('Complete kind config (JSON).') }),
  output: z.object({ fixtureId: FixtureIdSchema }),
  produces: ['SetFixtureKindConfig'],
  run(ctx, input) {
    const id = createIdResolver(ctx.read)(input.fixtureId);
    if (id === null) throw new Error(fixtureNotFound(input.fixtureId));
    const cmd = createCoreCommandFactory().setFixtureKindConfig({ fixtureId: id, config: input.config as Json });
    return { kind: 'mutation', commands: [cmd], value: { fixtureId: id } };
  },
});

/** All fixture operations. */
export const fixtureOperations = [fixturesFind, fixturesGet, fixturesMove, fixturesRotate, fixturesSetKindConfig];

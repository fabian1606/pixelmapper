/**
 * Bakes step gradients into the chasers' step values (effect-editor plan
 * §5 Phase 5): every category channel of a gradient's fixtures gets, at the
 * gradient's step, the stops interpolated at its head's projection onto
 * `from → to` (multi-head fixtures per head, like the layout packet's
 * channel positions). Run from one place in the engine store
 * (`applyEffectGradients`, next to `applyEffectCycles`) whenever effects
 * change or fixtures are rebuilt (moved, re-patched), so baked values
 * follow the rig.
 *
 * View faces (plan Phase 5): a gradient's line is drawn in its effect's
 * face, so head positions are projected onto that face (`top` = x/y).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { beamWorld3, fixtureOrigin3 } from '~/utils/geometry/fixture-world-3d';
import { project, viewFaceOrDefault, type ViewFace } from '~/utils/views/view-faces';
import { categoryTypes, interpolateStops, writeStep } from './gradient';
import type { Effect, StepGradient, Vec2 } from './types';

/** One channel a gradient writes. */
export interface GradientChannel {
  fixtureId: string | number;
  /** Channel type (`RED`, `DIMMER`, …). */
  type: string;
  /** Position of the channel's head on the gradient's face (fixture origin without a head; top = world x/y). */
  position: Vec2;
  chaser: ChannelChaserConfig;
}

/** A baked value for one channel. */
export interface BakedValue {
  channel: GradientChannel;
  value: number;
}

/** Category channels of `fixtureIds` with their head positions. */
export function gradientChannels(
  fixtures: readonly Fixture[],
  fixtureIds: readonly (string | number)[],
  category: Effect['category'],
  face: ViewFace = 'top',
): GradientChannel[] {
  const types = new Set(categoryTypes(category));
  const ids = new Set(fixtureIds.map(String));
  const out: GradientChannel[] = [];
  for (const f of fixtures) {
    if (!ids.has(String(f.id))) continue;
    const beams = new Map((f.beams ?? []).map(b => [b.id, b] as const));
    for (const ch of f.channels) {
      if (!types.has(ch.type)) continue;
      const beam = ch.beamId ? beams.get(ch.beamId) : undefined;
      // Top view of the head's true 3D position (tilt / roll applied), as
      // the layout packet sends it.
      const p3 = beam ? beamWorld3(f, beam) : null;
      let position: Vec2 = p3 ? { x: p3.x, y: p3.y } : { x: f.fixturePosition.x, y: f.fixturePosition.y };
      if (face !== 'top') {
        // Other faces: the true 3D head (or origin) projected onto the face.
        const p = project(face, p3 ?? fixtureOrigin3(f));
        position = { x: p.u, y: p.v };
      }
      out.push({ fixtureId: f.id, type: ch.type, position, chaser: ch.chaserConfig });
    }
  }
  return out;
}

/** Position 0–1 of `p` projected onto the gradient line (0 for a zero-length line). */
export function gradientT(gradient: Pick<StepGradient, 'from' | 'to'>, p: Vec2): number {
  const dx = gradient.to.x - gradient.from.x;
  const dy = gradient.to.y - gradient.from.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return 0;
  const t = ((p.x - gradient.from.x) * dx + (p.y - gradient.from.y) * dy) / len2;
  return Math.min(1, Math.max(0, t));
}

/**
 * Values of the gradient's step per channel (rounded 0–255). Channels whose
 * type no stop carries are left out.
 */
export function bakeGradient(gradient: StepGradient, channels: readonly GradientChannel[]): BakedValue[] {
  const ids = new Set(gradient.fixtureIds.map(String));
  const out: BakedValue[] = [];
  for (const channel of channels) {
    if (!ids.has(String(channel.fixtureId))) continue;
    const v = interpolateStops(gradient.stops, gradientT(gradient, channel.position))[channel.type];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    out.push({ channel, value: Math.round(Math.min(255, Math.max(0, v))) });
  }
  return out;
}

/**
 * Writes every effect's gradients into the step values of its fixtures
 * (only fixtures that are both in the gradient and in the effect; steps
 * beyond `stepsCount` are skipped). Returns true when a value changed, so
 * the caller rebuilds the channels packet. `fixtures` may be any subset in
 * flat order that holds every gradient's fixtures; `changedIds` collects the
 * ids of fixtures whose values changed.
 */
export function applyEffectGradients(effects: readonly Effect[], fixtures: readonly Fixture[], changedIds?: Set<string | number>): boolean {
  let changed = false;
  for (const effect of effects) {
    if (!effect.gradients?.length) continue;
    const members = new Set(effect.fixtureIds.map(String));
    for (const g of effect.gradients) {
      const ids = g.fixtureIds.filter(id => members.has(String(id)));
      if (ids.length === 0 || g.stops.length === 0) continue;
      const channels = gradientChannels(fixtures, ids, effect.category, viewFaceOrDefault(g.view));
      for (const { channel, value } of bakeGradient(g, channels)) {
        if (writeStep(channel.chaser, g.stepIndex, value)) {
          changed = true;
          changedIds?.add(channel.fixtureId);
        }
      }
    }
  }
  return changed;
}

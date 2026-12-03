/**
 * Pattern units on the canvas overlay (approved UX U-A, S-A, SH-A, plan
 * §4.7): numbers of the selected pattern per fixture or head (head digits
 * only on demand, so they never hide the live colors), its ghost
 * lines and space grid, the Reassign hit by unit, the "line inside one
 * fixture" auto repeat with its hint pill, and the cell drag.
 */
import { computed, onBeforeUnmount, ref } from 'vue';
import type { ComputedRef, Ref } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { updateSegment } from '~/utils/effects/effect-edits';
import { reassignNumbers } from '~/utils/effects/editor-state';
import type { EditorState } from '~/utils/effects/editor-state';
import {
  autoPatternRepeat, parseHeadKey, patternGhostLines, patternNumbers, patternOf, patternSpace, setPatternCell,
} from '~/utils/effects/pattern';
import { patternFixtures } from '~/utils/effects/pattern-fixtures';
import { boundFace } from '~/utils/views/bound-views';
import type { PatternGroup } from '~/utils/effects/pattern-units';
import type { Effect, MotionSegment, PatternRepeat, Vec2 } from '~/utils/effects/types';
import type { ScreenPoint } from './glyph-geometry';
import {
  cellDrag, nearestHead, PATTERN_REASSIGN_HINTS, patternBadges, REPEAT_HINTS, screenHeads, spaceGridView,
} from './pattern-canvas';
import type { PatternBadge } from './pattern-canvas';
import { nearestFixture, REASSIGN_HINT } from './pattern-overlay';
import type { ScreenFixture } from './pattern-overlay';

/** How long a repeat hint stays (ms). */
const HINT_MS = 2000;

/** Inputs from the overlay. */
export interface PatternCanvasContext {
  shown: ComputedRef<Effect | null>;
  selectedPattern: ComputedRef<MotionSegment | null>;
  fixtures: ComputedRef<Fixture[]>;
  groups: ComputedRef<PatternGroup[]>;
  state: Ref<EditorState>;
  project: (p: Vec2) => ScreenPoint;
  pxPerUnit: ComputedRef<number>;
  viewport: () => { width: number; height: number };
  /** Reads the camera so projected computeds follow pans and zooms. */
  trackCamera: () => void;
  /** Fixture id under a viewport point (canvas hit test), if available. */
  hitTestFixture?: (vx: number, vy: number) => string | number | null;
  /** True while a handle of the selected pattern is dragged (all head digits show). */
  editing: () => boolean;
}

/** Pattern canvas state and helpers of the overlay. */
export function usePatternCanvas(ctx: PatternCanvasContext) {
  /**
   * Effect fixtures with their heads (beam positions), as the selected
   * pattern segment's view face sees them (view per element; top without one).
   */
  const patternFx = computed(() => patternFixtures(ctx.fixtures.value, boundFace(ctx.selectedPattern.value)));

  /** Pattern fixtures in the face of `seg` (reuses `patternFx` when it is the selected one's face). */
  function fixturesFor(seg: MotionSegment) {
    const face = boundFace(seg);
    return face === boundFace(ctx.selectedPattern.value) ? patternFx.value : patternFixtures(ctx.fixtures.value, face);
  }

  /**
   * Effect fixtures in viewport px, at their origin as the pattern's face
   * sees it (same projection as the heads; `top` = `fixturePosition`).
   */
  function screenFixtures(): ScreenFixture[] {
    return patternFx.value.map(f => ({ id: f.id, ...ctx.project(f.fixturePosition) }));
  }

  /** The selected pattern's session, when a Reassign runs on it. */
  const session = computed(() => {
    const seg = ctx.selectedPattern.value;
    const r = ctx.state.value.reassign;
    return seg && r?.segmentId === seg.id ? r : null;
  });

  /** Fixture under the pointer (its heads show their digits). */
  const hovered = ref<string | null>(null);

  /** Pointer moved over the layer: remembers the fixture under it (head numbering only). */
  function hoverAt(p: ScreenPoint | null) {
    const seg = ctx.selectedPattern.value;
    const unit = seg ? patternOf(seg).unit : null;
    if (!p || (unit !== 'head' && unit !== 'space')) {
      hovered.value = null;
      return;
    }
    const hit = ctx.hitTestFixture?.(p.x, p.y);
    const id = hit ?? nearestFixture(screenFixtures(), p)?.id ?? null;
    hovered.value = id === null ? null : String(id);
  }

  /**
   * Head digits cover the head's live color, so they only show on demand:
   * during a Reassign session, while the pattern is edited, or for the
   * hovered fixture. Fixture and group badges sit beside the fixture and
   * always show.
   */
  function onDemand(items: PatternBadge[], all: boolean): PatternBadge[] {
    if (all) return items;
    return items.filter(b => !b.head || parseHeadKey(b.id)?.fixtureId === hovered.value);
  }

  /** Numbers: the selected pattern's, or the Reassign session's (yellow). */
  const badges = computed<{ items: PatternBadge[]; session: boolean }>(() => {
    ctx.trackCamera();
    const seg = ctx.selectedPattern.value;
    const effect = ctx.shown.value;
    if (!seg || !effect) return { items: [], session: false };
    const heads = screenHeads(patternFx.value, ctx.project);
    if (session.value) return { items: patternBadges(reassignNumbers(ctx.state.value), screenFixtures(), heads, null), session: true };
    const numbers = patternNumbers(effect, seg, patternFx.value, ctx.groups.value);
    const line = seg.pattern?.line ? { start: ctx.project(seg.pattern.line.from), end: ctx.project(seg.pattern.line.to) } : null;
    return { items: onDemand(patternBadges(numbers, screenFixtures(), heads, line), ctx.editing()), session: false };
  });

  /** Copies of the line in the other containers (px). */
  const ghosts = computed(() => {
    ctx.trackCamera();
    const seg = ctx.selectedPattern.value;
    const effect = ctx.shown.value;
    if (!seg || !effect || session.value) return [];
    return patternGhostLines(effect, seg, patternFx.value, ctx.groups.value)
      .map(l => ({ start: ctx.project(l.from), end: ctx.project(l.to) }));
  });

  /** Space grid and cell handle (px). */
  const grid = computed(() => {
    ctx.trackCamera();
    const seg = ctx.selectedPattern.value;
    const effect = ctx.shown.value;
    const space = seg && effect ? patternSpace(effect, seg, patternFx.value) : null;
    return space ? spaceGridView(space, ctx.project, ctx.pxPerUnit.value, ctx.viewport()) : null;
  });

  /** Hint of a running Reassign session by unit. */
  const reassignHint = computed(() => {
    const seg = ctx.selectedPattern.value;
    const unit = seg ? patternOf(seg).unit : 'fixture';
    return unit === 'space' ? REASSIGN_HINT : PATTERN_REASSIGN_HINTS[unit];
  });

  // ── Reassign hit ───────────────────────────────────────────────────────────

  /**
   * Rank key under a viewport point: a head key for the head unit (nearest
   * head, preferring the hit fixture's heads), else a fixture id.
   */
  function reassignKeyAt(p: ScreenPoint): string | number | null {
    const seg = ctx.selectedPattern.value;
    const ids = new Set(ctx.fixtures.value.map(f => String(f.id)));
    const hit = ctx.hitTestFixture?.(p.x, p.y);
    const hitId = hit !== undefined && hit !== null && ids.has(String(hit)) ? String(hit) : null;
    if (seg && patternOf(seg).unit === 'head') {
      const pool = hitId ? patternFx.value.filter(f => String(f.id) === hitId) : patternFx.value;
      return nearestHead(screenHeads(pool, ctx.project), p, hitId ? Infinity : undefined)?.key ?? null;
    }
    if (hitId) return ctx.fixtures.value.find(f => String(f.id) === hitId)!.id;
    return nearestFixture(screenFixtures(), p)?.id ?? null;
  }

  // ── Auto repeat (S-A) ──────────────────────────────────────────────────────

  const hint = ref<string | null>(null);
  let hintTimer: ReturnType<typeof setTimeout> | null = null;

  /** Shows a repeat hint for `HINT_MS`. */
  function flashRepeat(switched: PatternRepeat | null) {
    if (!switched) return;
    hint.value = REPEAT_HINTS[switched];
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => (hint.value = null), HINT_MS);
  }
  onBeforeUnmount(() => { if (hintTimer) clearTimeout(hintTimer); });

  /**
   * Applies the auto repeat to segment `id` of `effect` (a pattern line was
   * drawn or moved). Returns the new effect and the switched repeat.
   */
  function withAutoRepeat(effect: Effect, id: string): { effect: Effect; switched: PatternRepeat | null } {
    const seg = effect.motion.items.find(s => s.id === id);
    if (!seg || seg.kind !== 'pattern') return { effect, switched: null };
    const res = autoPatternRepeat(patternOf(seg), fixturesFor(seg));
    return res.switched ? { effect: updateSegment(effect, id, { pattern: res.pattern }), switched: res.switched } : { effect, switched: null };
  }

  /** Cell-size drag patch of segment `seg` with the pointer at `p` (normalized world). */
  function cellPatch(effect: Effect, seg: MotionSegment, p: Vec2): Partial<MotionSegment> {
    const space = patternSpace(effect, seg, fixturesFor(seg));
    return space ? { pattern: setPatternCell(seg, cellDrag(space, p)).pattern } : {};
  }

  return { badges, ghosts, grid, reassignHint, hint, hoverAt, reassignKeyAt, flashRepeat, withAutoRepeat, cellPatch };
}

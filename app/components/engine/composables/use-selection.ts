import { computed, ref, toRaw } from 'vue';
import type { SelectionGestures } from '../canvas-features';
import type { Json } from '@pixelmapper/extension-api';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Point } from './use-camera';
import type { FixturePositionSnapshot } from '../commands/move-fixture-command';
import type { SceneNode } from '~/utils/engine/core/group';
import type { FixtureRotationSnapshot } from '../commands/rotate-fixture-command';
import { collectRotationTargets } from '~/utils/engine/group-rotation';
import type { Vec3 } from '~/utils/geometry/fixture-world-3d';
import { project, projectUvInto, type ViewFace } from '~/utils/views/view-faces';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import {
  applyDragDelta,
  applyFaceRotation,
  dragWorldDelta,
  faceMovesHeight,
  fixtureCanvasPoint,
  toFaceRotationTargets,
  type FaceRotationTarget,
} from './view-face-edit';
import { createStackClickCycler } from '../canvas-tools/fixture-click';
import {
  emptyBox,
  frameScale,
  growBox,
  isBoxValid,
  rotatedHalfExtents,
  scaledFrame,
  scalePoint,
  translatedFrame,
  type FrameHandle,
  type FrameScale,
  type SelectionFrame,
} from '../selection-frame/selection-frame-geometry';
import { fixtureFootprint } from '~/utils/engine/swap-positions';
import { cloneJson, getKind, kindContext, rebuildKindFixture, worldToKind } from '~/utils/kinds/kind-host';
import { hasEditHandles } from '~/utils/kinds/kind-canvas';
import { resolveSnapSpacing, type ZoomTier } from '~/utils/engine/snap-policy';
import {
  NEAR_ZOOM_SCALE_THRESHOLD,
  FAR_ZOOM_SCALE_THRESHOLD,
  COARSE_SNAP_METERS,
  WORLD_WIDTH,
  STAGE_SIZE_METERS,
} from '~/utils/engine/constants';
import { useEngineStore } from '~/stores/engine-store';
import {
  isAdditiveModifier,
  buildAncestorPath,
  buildSelectionPath,
  resolveClickSelection,
  createDoubleClickTracker,
  distanceToSegment,
  LINE_SELECT_PICKUP_PX,
  CLICK_MOVE_THRESHOLD_PX,
} from '~/utils/engine/selection-logic';
import { isCoveredBySelection } from '~/utils/engine/scene-tree';
import { createFixtureListLookup, createLiveIdLookup } from '~/utils/engine/live-fixture-lookup';
import {
  resolveAlignmentContext,
  buildAlignmentSession,
  queryAlignment,
  bboxCenter,
  ALIGN_TOLERANCE_PX,
  type AlignmentSession,
  type AlignmentResult,
} from '~/utils/engine/alignment-guides';

export type Interaction =
  | { type: 'idle' }
  | { type: 'marquee'; start: Point; end: Point }
  /** Shift-drag: draws a virtual line; fixtures the line passes near get selected. */
  | { type: 'line'; start: Point; end: Point }
  | {
      type: 'drag';
      startWorld: Point;
      /** Pre-drag canvas position (projected, world-pixels) of every selected fixture. */
      startPositions: Map<string | number, Point>;
      /** Pre-drag 3D origin (normalized) of every selected fixture. */
      startOrigins: Map<string | number, Vec3>;
      /** Lowest start height of the moving fixtures (floor clamp keeps them rigid). */
      minStartZ: number;
      /** Face the drag started in (a face switch mid-drag must not change the mapping). */
      face: ViewFace;
    }
  | { type: 'rotate'; startWorld: Point; targets: FaceRotationTarget[]; centerWorld: Point; face: ViewFace }
  | {
      /** Drag a handle of the selection frame: spreads / squeezes the positions (sizes stay). */
      type: 'scale';
      handle: FrameHandle;
      /** Frame at drag start. */
      frame: SelectionFrame;
      /** Current scale of the centres (identity until the first move). */
      scale: FrameScale;
      /** Pre-drag canvas position (projected, world-pixels) of every selected fixture. */
      startPositions: Map<string | number, Point>;
      /** Pre-drag 3D origin (normalized) of every selected fixture. */
      startOrigins: Map<string | number, Vec3>;
      face: ViewFace;
    }
  | {
      /** Drag a fixture-kind handle; the kind's `onHandleMove` maps it to a config. */
      type: 'kind-handle';
      fixtureId: string | number;
      handleId: string;
      /** Config at drag start (onHandleMove is always applied to it). JSON; typed `unknown` to keep ref unwrapping shallow. */
      startConfig: unknown;
    };

export interface CanvasHitTester {
  hitTest: (x: number, y: number) => string | undefined;
  hitTestRotationZone: (x: number, y: number) => string | undefined;
  /** Every fixture under the point, nearest first (click-cycling); falls back to `hitTest`. */
  hitTestStack?: (x: number, y: number) => string[];
  /** Active fixture-kind handle under the point (anchors when selected, all in edit mode). */
  hitTestHandle?: (x: number, y: number) => { fixtureId: string; handleId: string } | undefined;
}

/** A focused kind handle (highlight ring, Delete target). */
export interface FocusedHandle {
  fixtureId: string | number;
  handleId: string;
}

const DOT_SPACING = 25;
/** 0.5m coarse snap, converted to world-pixels (world px per meter = WORLD_WIDTH / STAGE_SIZE_METERS). */
const COARSE_SPACING_WORLD_PX = COARSE_SNAP_METERS * (WORLD_WIDTH / STAGE_SIZE_METERS);

function zoomTierForScale(scale: number): ZoomTier {
  if (scale >= NEAR_ZOOM_SCALE_THRESHOLD) return 'near';
  if (scale <= FAR_ZOOM_SCALE_THRESHOLD) return 'far';
  return 'mid';
}

function snapWorld(px: number, spacing: number): number {
  return Math.round(px / spacing) * spacing;
}

/** Ctrl/Cmd trigger additive/toggle multi-select; Shift is reserved for the line-select tool. */
function isAdditiveClick(event: MouseEvent): boolean {
  return isAdditiveModifier(event);
}

/** Every gesture (the editor). */
const ALL_GESTURES: SelectionGestures = { select: true, multi: true, move: true, rotate: true, kindHandles: true };

export function useSelection(
  getFixtures: () => Fixture[],
  getWidth: () => number,
  getHeight: () => number,
  toWorld: (vx: number, vy: number) => Point,
  onDragComplete?: (before: FixturePositionSnapshot[], after: FixturePositionSnapshot[]) => void,
  onRotateComplete?: (before: FixtureRotationSnapshot[], after: FixtureRotationSnapshot[]) => void,
  externalSelectedIds?: import('vue').Ref<Set<string | number>>,
  getCanvas?: () => CanvasHitTester | null,
  /** Commits a kind config change (one undo step). */
  onKindConfigChange?: (fixture: Fixture, before: Json, after: Json, description: string) => void,
  getScale?: () => number,
  getSceneNodes?: () => SceneNode[],
  getViewportSize?: () => { width: number; height: number },
  /**
   * Which gestures the canvas offers (`canvas-features.ts`); default all.
   * Gestures that are off do nothing (no selection change, no drag).
   */
  getGestures?: () => SelectionGestures,
) {
  const gestures = (): SelectionGestures => getGestures?.() ?? ALL_GESTURES;
  const engineStore = useEngineStore();
  /**
   * Id lookups over `getFixtures()`: the store's fixture index when it is the
   * live flat list, the plain scans otherwise (same first-match answers).
   */
  const fixtureLookup = createFixtureListLookup(getFixtures, engineStore);
  const canvasView = useCanvasViewStore();
  /** Face the canvas currently shows (view faces); `top` is the classic 2D view. */
  const currentFace = (): ViewFace => canvasView.face;
  /** Canvas position (world pixels) of a fixture in the current face. */
  const canvasPoint = (f: Fixture): Point => fixtureCanvasPoint(currentFace(), f, getWidth(), getHeight());
  /**
   * `canvasPoint` for a loop over every fixture: face and world size read
   * once, the point written into one reused object (valid until the next
   * call; same arithmetic as `fixtureCanvasPoint`).
   */
  const canvasPointPass = (): ((f: Fixture) => Point) => {
    const face = currentFace();
    const w = getWidth();
    const h = getHeight();
    const uv = { u: 0, v: 0 };
    const out = { x: 0, y: 0 };
    return (f) => {
      projectUvInto(face, f.fixturePosition.x, f.fixturePosition.y, Number.isFinite(f.positionZ) ? f.positionZ : 0, uv);
      out.x = uv.u * w;
      out.y = uv.v * h;
      return out;
    };
  };
  /** Click-cycling through overlapping fixtures (same spot → next one behind). */
  const stackCycler = createStackClickCycler();
  const selectedIds = externalSelectedIds ?? ref<Set<string | number>>(new Set());
  const interaction = ref<Interaction>({ type: 'idle' });
  /**
   * Id of the kind fixture currently in edit mode — at most one at a time.
   * Entered by clicking an already-selected kind fixture that has non-anchor
   * handles; cleared when the selection moves elsewhere. Non-anchor handles
   * are only drawn and hit-tested for this fixture.
   */
  const editingId = ref<string | number | null>(null);
  /**
   * The focused handle — set when the user grabs a handle, consumed by
   * `deleteFocusedHandle()` (Delete / Backspace). Cleared when the user
   * clicks elsewhere.
   */
  const focusedHandle = ref<FocusedHandle | null>(null);

  const doubleClickTracker = createDoubleClickTracker();
  /**
   * Anchor fixture for Shift range-select — the last fixture clicked without
   * Shift. A Shift-click extends the selection from here to the clicked fixture
   * over the flat fixture order, exactly like a list. Set in `onDragStart`.
   */
  let rangeAnchorId: string | number | null = null;
  /** Fixture under the cursor when a Shift gesture began (range-select target if it's a click, not a drag). */
  let shiftDownFixtureId: string | number | null = null;
  let beforeSnapshot: FixturePositionSnapshot[] = [];
  let beforeRotationSnapshot: FixtureRotationSnapshot[] = [];
  /** Figma-style alignment guides: per-axis sorted candidate centers, built once per drag. */
  let alignSession: AlignmentSession | null = null;
  /** Inputs of the alignment session of the running drag, until its first pointer move builds it. */
  let pendingAlign: { selectedIds: Set<string | number>; startPositions: Map<string | number, Point> } | null = null;

  /**
   * Fixtures covered by `ids` in list order: the store's cover (from the
   * selected nodes) for the store's list, else a scan of the list.
   */
  function coveredFixtures(ids: Set<string | number>): readonly Fixture[] {
    const list = getFixtures();
    if (toRaw(list) === toRaw(engineStore.flatFixtures)) return engineStore.coveredBy(ids);
    return list.filter(f => isCoveredBySelection(f, ids));
  }
  /** Live guide/spacing data for the SVG overlay — null except while a drag has active matches. */
  const alignmentGuides = ref<AlignmentResult | null>(null);

  /**
   * Builds the alignment session for a starting drag: freezes the set of
   * fixtures visible in the viewport, resolves the Figma context rules, and
   * sorts the candidate centers per axis. All in world-pixels.
   */
  function beginAlignmentSession(
    effectiveSelectedIds: Set<string | number>,
    startPositions: Map<string | number, Point>,
  ): void {
    alignSession = null;
    const sceneNodes = getSceneNodes?.();
    const viewport = getViewportSize?.();
    if (!sceneNodes || !viewport) return;

    // Guides work on projected canvas positions, so they follow the face.
    const topLeft = toWorld(0, 0);
    const bottomRight = toWorld(viewport.width, viewport.height);
    const visible = new Set<string | number>();
    const pass = canvasPointPass();
    for (const f of getFixtures()) {
      const p = pass(f);
      if (p.x >= topLeft.x && p.x <= bottomRight.x && p.y >= topLeft.y && p.y <= bottomRight.y) visible.add(f.id);
    }

    const candidates = resolveAlignmentContext(sceneNodes, effectiveSelectedIds, visible)
      .map(c => {
        if (c.fixtures.length === 1) {
          // One fixture: its bounding-box center is the point itself ((v + v) / 2 = v).
          const p = canvasPoint(c.fixtures[0]!);
          return { id: c.id, center: [(p.x + p.x) / 2, (p.y + p.y) / 2], points: [[p.x, p.y]] };
        }
        const points = c.fixtures.map((f) => { const p = canvasPoint(f); return [p.x, p.y]; });
        return { id: c.id, center: bboxCenter(points), points };
      });
    if (candidates.length === 0) return;

    // Selection center = bbox center over every moving fixture center.
    const points: number[][] = [];
    for (const p of startPositions.values()) points.push([p.x, p.y]);
    if (points.length === 0) return;

    alignSession = buildAlignmentSession(candidates, bboxCenter(points), points);
  }

  /** Fixture ids under a viewport point, nearest first (single hit without stack support). */
  function hitStack(vx: number, vy: number): string[] {
    const canvas = getCanvas?.();
    if (!canvas) return [];
    if (canvas.hitTestStack) return canvas.hitTestStack(vx, vy);
    const hit = canvas.hitTest(vx, vy);
    return hit ? [hit] : [];
  }

  /** True when the fixture with this (string) id is covered by the selection. */
  function isIdCovered(id: string): boolean {
    const f = fixtureLookup.byStringId(id);
    return !!f && isCoveredBySelection(f, selectedIds.value);
  }

  function onViewportMouseDown(event: MouseEvent, rect: DOMRect) {
    const g = gestures();
    if (!g.select) return;
    if (event.button === 2) {
      const vx = event.clientX - rect.left;
      const vy = event.clientY - rect.top;
      // A right-click on a stack that holds a selected fixture (e.g. one
      // reached by click-cycling) keeps the selection; otherwise the
      // nearest fixture becomes the selection.
      const stack = hitStack(vx, vy);
      if (stack.some(id => isIdCovered(id))) return;
      const hitId = stack[0];
      if (hitId) {
        const fixture = fixtureLookup.byStringId(hitId);
        if (fixture && !selectedIds.value.has(fixture.id)) {
          selectedIds.value = new Set([fixture.id]);
        }
      }
      return;
    }

    const vx = event.clientX - rect.left;
    const vy = event.clientY - rect.top;

    // Shift → range/line select. Takes priority over fixture/handle hit-tests so
    // a shift gesture never grabs or drags a fixture. On mouse-up we decide:
    //   • barely moved → list-style range select (anchor → clicked fixture)
    //   • dragged      → line-select (fixtures the drawn line crosses)
    // The fixture under the cursor at press time is the range target.
    if (event.shiftKey && g.multi) {
      const world = toWorld(vx, vy);
      const hitId = getCanvas?.()?.hitTest(vx, vy);
      shiftDownFixtureId = hitId ? (fixtureLookup.byStringId(hitId)?.id ?? null) : null;
      interaction.value = { type: 'line', start: { ...world }, end: { ...world } };
      return;
    }

    // Kind handles take priority (gated in WASM: anchors when selected,
    // everything in edit mode).
    const handleHit = g.kindHandles ? getCanvas?.()?.hitTestHandle?.(vx, vy) : undefined;
    if (handleHit && event.button !== 2) {
      const fixture = fixtureLookup.byStringId(handleHit.fixtureId);
      if (fixture) {
        onKindHandleStart(fixture, handleHit.handleId);
        return;
      }
    }

    const rotationHitId = g.rotate ? getCanvas?.()?.hitTestRotationZone(vx, vy) : undefined;
    if (rotationHitId) {
      const fixture = fixtureLookup.byStringId(rotationHitId);
      if (fixture) { onRotateStart(event, fixture, rect); return; }
    }

    // Nearest fixture first; a repeated click at the same spot cycles to
    // the fixtures behind it (view faces: overlapping projections).
    const hitId = stackCycler.pick(hitStack(vx, vy), vx, vy, isIdCovered);
    if (hitId) {
      const fixture = fixtureLookup.byStringId(hitId);
      if (fixture) { onDragStart(event, fixture, rect); return; }
    }

    const world = toWorld(vx, vy);
    if (!(g.multi && isAdditiveClick(event))) {
      selectedIds.value = new Set();
      editingId.value = null;
      focusedHandle.value = null;
    }
    // Marquee only with multi-selection.
    if (g.multi) interaction.value = { type: 'marquee', start: { ...world }, end: { ...world } };
  }

  function onDragStart(event: MouseEvent, fixture: Fixture, rect: DOMRect) {
    const world = toWorld(event.clientX - rect.left, event.clientY - rect.top);

    // Remember this fixture as the anchor for the next Shift range-select.
    rangeAnchorId = fixture.id;

    const g = gestures();
    const isDoubleClick = doubleClickTracker.check(fixture.id, performance.now());
    const path = buildSelectionPath(fixture as unknown as SceneNode, selectedIds.value);
    const additive = g.multi && isAdditiveClick(event);
    const { nextSelected, wasAlreadySelected, drilled } =
      resolveClickSelection(path, selectedIds.value, isDoubleClick, additive);
    if (drilled) doubleClickTracker.reset();

    const effectiveSelectedIds = nextSelected;
    selectedIds.value = effectiveSelectedIds;

    // Two-click model for kind fixtures: 1st click selects, 2nd click enters
    // edit mode — only when the kind has non-anchor handles.
    if (g.kindHandles && hasEditHandles(fixture) && wasAlreadySelected && !additive) {
      editingId.value = fixture.id;
    } else if (editingId.value !== null && editingId.value !== fixture.id) {
      editingId.value = null;
    }
    // A body click (not a handle) clears the focused handle so Delete
    // doesn't remove one by accident.
    focusedHandle.value = null;

    if (event.button === 2 || !g.move) return;

    // Every fixture moves by its origin (kind geometry is origin-relative).
    // Canvas positions are projections of the current face; side faces also
    // record the height so undo restores it.
    const face = currentFace();
    const { startPositions, startOrigins, minStartZ } = beginPositionGesture(effectiveSelectedIds, face);
    // Built on the first pointer move of the drag (a click alone never needs it).
    alignSession = null;
    pendingAlign = { selectedIds: effectiveSelectedIds, startPositions };
    // The frame follows the drag by the translation of one moved fixture.
    dragStartFrame = idleFrame.value;
    const probe = startPositions.entries().next().value;
    dragProbe = probe ? { id: probe[0], start: { ...probe[1] } } : null;
    interaction.value = {
      type: 'drag', startWorld: world, startPositions, startOrigins,
      minStartZ: Number.isFinite(minStartZ) ? minStartZ : 0, face,
    };
  }

  /**
   * Start state of a gesture that moves the positions of the fixtures covered
   * by `ids` (move drag, frame scale): canvas points, 3D origins and the undo
   * snapshot (`beforeSnapshot`; height only in side faces).
   */
  function beginPositionGesture(ids: Set<string | number>, face: ViewFace) {
    const withZ = faceMovesHeight(face);
    const startPositions = new Map<string | number, Point>();
    const startOrigins = new Map<string | number, Vec3>();
    let minStartZ = Infinity;
    beforeSnapshot = [];
    for (const f of coveredFixtures(ids)) {
      const z = Number.isFinite(f.positionZ) ? f.positionZ : 0;
      startPositions.set(f.id, canvasPoint(f));
      startOrigins.set(f.id, { x: f.fixturePosition.x, y: f.fixturePosition.y, z });
      minStartZ = Math.min(minStartZ, z);
      beforeSnapshot.push(withZ
        ? { id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y, z }
        : { id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y });
    }
    return { startPositions, startOrigins, minStartZ };
  }

  // ── Selection frame ───────────────────────────────────────────────────────

  /**
   * Frame of the covered fixtures in the current face, from their canvas
   * points and footprints (null below two fixtures: a single fixture has no
   * positions to spread). Rebuilt when the selection, the face or the layout
   * changes; during a move or frame drag it follows the gesture
   * (`selectionFrame`) instead of rescanning the selection per pointer move.
   */
  const idleFrame = computed<SelectionFrame | null>(() => {
    const ids = selectedIds.value;
    void engineStore.layoutRevision;
    if (ids.size === 0) return null;
    const face = currentFace();
    const fixtures = coveredFixtures(ids);
    if (fixtures.length < 2) return null;
    const outer = emptyBox();
    const centres = emptyBox();
    for (const f of fixtures) {
      const p = canvasPoint(f);
      const fp = fixtureFootprint(f, face);
      const { hw, hh } = rotatedHalfExtents(fp.halfW, fp.halfH, fp.rotation);
      growBox(outer, p.x, p.y, hw, hh);
      growBox(centres, p.x, p.y);
    }
    return isBoxValid(outer) ? { outer, centres } : null;
  });

  /** Bumped per move-drag pointer move (positions are not reactive). */
  const dragTick = ref(0);
  /** Frame at the start of the running move drag (it is only translated while the drag runs). */
  let dragStartFrame: SelectionFrame | null = null;
  /** One fixture of the running move drag and its start point (the drag's translation). */
  let dragProbe: { id: string | number; start: Point } | null = null;

  /** The selection frame as drawn: follows a running move or frame drag. */
  const selectionFrame = computed<SelectionFrame | null>(() => {
    const iv = interaction.value;
    if (iv.type === 'scale') return scaledFrame(iv.frame, iv.scale);
    if (iv.type === 'drag' && dragStartFrame && dragProbe) {
      void engineStore.layoutRevision;
      void dragTick.value;
      const f = fixtureLookup.byId(dragProbe.id);
      if (!f) return dragStartFrame;
      const p = canvasPoint(f);
      return translatedFrame(dragStartFrame, p.x - dragProbe.start.x, p.y - dragProbe.start.y);
    }
    if (iv.type !== 'idle') return null;
    return idleFrame.value;
  });

  /** Starts dragging a frame handle (positions spread from / squeeze to the opposite side). */
  function onFrameHandleStart(handle: FrameHandle) {
    const frame = idleFrame.value;
    if (!frame || !gestures().move) return;
    const face = currentFace();
    const { startPositions, startOrigins } = beginPositionGesture(selectedIds.value, face);
    interaction.value = {
      type: 'scale', handle, frame, face, startPositions, startOrigins,
      scale: { anchor: { x: 0, y: 0 }, sx: 1, sy: 1 },
    };
  }

  function onRotateStart(event: MouseEvent, fixture: Fixture, rect: DOMRect) {
    if (event.button === 2) return;
    const world = toWorld(event.clientX - rect.left, event.clientY - rect.top);

    // Keep the selection when the grabbed fixture is covered by it — directly
    // or through a selected (ancestor) group; otherwise rotate it alone.
    const isCovered = isCoveredBySelection(fixture, selectedIds.value);
    if (!isCovered) selectedIds.value = new Set([fixture.id]);

    // Selected groups turn as a whole (members orbit the group center);
    // individually selected fixtures spin in place.
    // In a non-top face the targets also carry tilt/roll, the 3D origin and
    // the group pivot in the face plane (view faces, Phase 8).
    const face = currentFace();
    const fixtures = getFixtures();
    const targets = toFaceRotationTargets(collectRotationTargets(fixtures, selectedIds.value), fixtures, face);
    beforeRotationSnapshot = targets.map(t => rotationSnapshot(face, t.id, t.rotation, t.tiltX, t.rollZ, t.pivot ? t.origin : null));

    // The gesture angle is measured around the grabbed fixture's group
    // center, or around the selection's average position (both on canvas).
    const w = getWidth();
    const h = getHeight();
    const grabbed = targets.find(t => t.id === fixture.id);
    let centerWorld: Point;
    if (grabbed?.pivotUv) {
      centerWorld = { x: grabbed.pivotUv.u * w, y: grabbed.pivotUv.v * h };
    } else {
      const n = targets.length || 1;
      const sum = targets.reduce((acc, t) => {
        const p = project(face, t.origin);
        return { x: acc.x + p.u, y: acc.y + p.v };
      }, { x: 0, y: 0 });
      centerWorld = { x: sum.x / n * w, y: sum.y / n * h };
    }
    interaction.value = { type: 'rotate', startWorld: world, targets, centerWorld, face };
  }

  /**
   * Rotation snapshot of one fixture. Top keeps the classic shape (yaw, plus
   * x/y for group members); other faces add tilt/roll and, for orbiting
   * members, the height.
   */
  function rotationSnapshot(
    face: ViewFace,
    id: string | number,
    rotation: number,
    tiltX: number,
    rollZ: number,
    origin: Vec3 | null,
  ): FixtureRotationSnapshot {
    const snap: FixtureRotationSnapshot = { id, rotation };
    if (face !== 'top') { snap.tiltX = tiltX; snap.rollZ = rollZ; }
    if (origin) {
      snap.x = origin.x; snap.y = origin.y;
      if (face !== 'top') snap.z = origin.z;
    }
    return snap;
  }

  /** Begins dragging a kind handle; the fixture becomes the sole selection. */
  function onKindHandleStart(fixture: Fixture, handleId: string) {
    if (!fixture.kind) return;
    selectedIds.value = new Set([fixture.id]);
    focusedHandle.value = { fixtureId: fixture.id, handleId };
    interaction.value = { type: 'kind-handle', fixtureId: fixture.id, handleId, startConfig: cloneJson(fixture.kind.config) };
  }

  /** Fixtures a running drag moves, resolved once per fixture list (see `dragMembers`). */
  let dragMemberCache: { list: readonly Fixture[]; origins: ReadonlyMap<string | number, Vec3>; fixtures: Fixture[] } | null = null;

  /**
   * Every fixture of the current list whose id has a drag start origin, in
   * list order — what a scan of `getFixtures()` per pointer move found. The
   * fixture list is a new array after every tree change, so the result is
   * kept while the list array and the drag stay the same.
   */
  function dragMembers(origins: ReadonlyMap<string | number, Vec3>): Fixture[] {
    const list = getFixtures();
    if (dragMemberCache?.list !== list || dragMemberCache.origins !== origins) {
      const fixtures: Fixture[] = [];
      for (const f of list) if (origins.has(f.id)) fixtures.push(f);
      dragMemberCache = { list, origins, fixtures };
    }
    return dragMemberCache.fixtures;
  }

  /** Rotation targets resolved to fixtures, once per fixture list (see `rotateMembers`). */
  let rotateMemberCache: { list: readonly Fixture[]; targets: readonly { id: string | number }[]; fixtures: (Fixture | undefined)[] } | null = null;

  /**
   * The fixture per rotation target, as the `new Map(list.map(f => [f.id, f]))`
   * built per pointer move resolved it (LAST fixture per id). Kept while the
   * list array and the gesture stay the same.
   */
  function rotateMembers(targets: readonly { id: string | number }[]): (Fixture | undefined)[] {
    const list = getFixtures();
    if (rotateMemberCache?.list !== list || rotateMemberCache.targets !== targets) {
      const wanted = new Set(targets.map(t => t.id));
      const last = new Map<string | number, Fixture>();
      for (const f of list) if (wanted.has(f.id)) last.set(f.id, f);
      rotateMemberCache = { list, targets, fixtures: targets.map(t => last.get(t.id)) };
    }
    return rotateMemberCache.fixtures;
  }

  /**
   * Pointer move of the running interaction. Returns the fixtures a drag /
   * rotate / handle move changed (the canvas re-encodes only those), else
   * undefined.
   */
  function onMouseMove(event: MouseEvent, rect: DOMRect): Fixture[] | undefined {
    const iv = interaction.value;
    if (iv.type === 'idle') return undefined;
    const world = toWorld(event.clientX - rect.left, event.clientY - rect.top);

    if (iv.type === 'marquee') {
      interaction.value = { ...iv, end: world };
    } else if (iv.type === 'line') {
      interaction.value = { ...iv, end: world };
    } else if (iv.type === 'drag') {
      const dx = world.x - iv.startWorld.x;
      const dy = world.y - iv.startWorld.y;
      const w = getWidth(); const h = getHeight();
      const tier = zoomTierForScale(getScale?.() ?? 1);
      const spacing = resolveSnapSpacing(tier, event.shiftKey, DOT_SPACING, COARSE_SPACING_WORLD_PX);
      // Snap the drag delta itself (once), not each fixture's absolute end
      // position — otherwise every fixture in a multi-selection/group would
      // round to the grid independently and the group's relative layout
      // would fall apart. Snapping the shared delta keeps the whole
      // selection moving together, snapped as one.
      // Per axis, alignment guides win over the grid: queryAlignment snaps
      // matched axes to candidate centers / equal spacings and grid-snaps
      // the rest (gridSpacing param).
      let snappedDx: number, snappedDy: number;
      if (pendingAlign) {
        // Same inputs as at the drag start: nothing has moved yet.
        beginAlignmentSession(pendingAlign.selectedIds, pendingAlign.startPositions);
        pendingAlign = null;
      }
      if (alignSession) {
        const tolerance = ALIGN_TOLERANCE_PX / (getScale?.() ?? 1);
        const res = queryAlignment(alignSession, [dx, dy], [tolerance, tolerance], [spacing, spacing]);
        snappedDx = res.snappedDelta[0]!;
        snappedDy = res.snappedDelta[1]!;
        alignmentGuides.value = res.guides.length > 0 || res.spacing.length > 0 ? res : null;
      } else {
        snappedDx = spacing !== null ? snapWorld(dx, spacing) : dx;
        snappedDy = spacing !== null ? snapWorld(dy, spacing) : dy;
      }
      // The snapped canvas delta becomes a world delta of the drag's face
      // (front: x and height, y unchanged; top: x and y as before).
      const d = dragWorldDelta(iv.face, snappedDx, snappedDy, w, h, iv.minStartZ);
      // Moved fixtures: the store syncs only these (sync hint).
      const moved: Fixture[] = [];
      for (const f of dragMembers(iv.startOrigins)) {
        applyDragDelta(f, iv.face, iv.startOrigins.get(f.id)!, d);
        moved.push(f);
      }
      // Fixture position fields are plain (non-reactive), mutated directly above
      // for drag performance — bump layoutRevision so the position panel (and
      // any other layoutRevision-gated UI) stays live during the drag, exactly
      // like the 3D gizmo's handleDragMove does via the same call. Positions
      // only: the sync compares no values of the moved fixtures.
      engineStore.triggerCanvasSync(moved, true);
      dragTick.value++;
      return moved;
    } else if (iv.type === 'scale') {
      // Frame handle: every centre maps through one scale; each fixture moves
      // by its own canvas delta (its own height keeps it above the floor).
      const scale = frameScale(iv.frame, iv.handle, world, { fromCentre: event.altKey, uniform: event.shiftKey });
      const w = getWidth(); const h = getHeight();
      const moved: Fixture[] = [];
      for (const f of dragMembers(iv.startOrigins)) {
        const start = iv.startPositions.get(f.id)!;
        const origin = iv.startOrigins.get(f.id)!;
        const to = scalePoint(start, scale);
        const d = dragWorldDelta(iv.face, to.x - start.x, to.y - start.y, w, h, origin.z);
        applyDragDelta(f, iv.face, origin, d);
        moved.push(f);
      }
      interaction.value = { ...iv, scale };
      engineStore.triggerCanvasSync(moved, true);
      return moved;
    } else if (iv.type === 'rotate') {
      const startAngle = Math.atan2(iv.startWorld.y - iv.centerWorld.y, iv.startWorld.x - iv.centerWorld.x);
      const currAngle  = Math.atan2(world.y - iv.centerWorld.y, world.x - iv.centerWorld.x);
      const deltaDeg = (currAngle - startAngle) * (180 / Math.PI);
      const resolved = rotateMembers(iv.targets);
      // Always from the drag-start angles (no drift); in a non-top face the
      // screen rotation turns about the axis pointing at the camera.
      // Rotated fixtures: the store syncs only these (sync hint).
      const rotated: Fixture[] = [];
      iv.targets.forEach((t, i) => {
        const f = resolved[i];
        if (f) {
          applyFaceRotation(f, t, iv.face, deltaDeg, event.shiftKey);
          rotated.push(f);
        }
      });
      engineStore.triggerCanvasSync(rotated);
      return rotated;
    } else if (iv.type === 'kind-handle') {
      const f = fixtureLookup.byId(iv.fixtureId);
      const kind = f?.kind ? getKind(f.kind.id) : undefined;
      if (!f?.kind || !kind?.def.onHandleMove) return undefined;
      const pos = event.shiftKey ? { x: snapWorld(world.x, DOT_SPACING), y: snapWorld(world.y, DOT_SPACING) } : world;
      try {
        // Pure: always from the drag-start config.
        f.kind.config = kind.def.onHandleMove(cloneJson(iv.startConfig) as Json, iv.handleId, worldToKind(f, pos), kindContext(f.id));
        rebuildKindFixture(f);
      }
      catch (err) {
        console.error(`[kinds] ${f.kind.id} onHandleMove failed:`, err);
      }
      // Only the handle's fixture was rebuilt (sync hint).
      engineStore.triggerCanvasSync([f]);
      return [f];
    }
    return undefined;
  }

  function onMouseUp() {
    const iv = interaction.value;

    if (iv.type === 'marquee') {
      const minX = Math.min(iv.start.x, iv.end.x), maxX = Math.max(iv.start.x, iv.end.x);
      const minY = Math.min(iv.start.y, iv.end.y), maxY = Math.max(iv.start.y, iv.end.y);
      const hit = new Set<string | number>();
      // Projected positions: the marquee selects everything inside, occluded fixtures included.
      const pass = canvasPointPass();
      for (const f of getFixtures()) {
        const { x: wx, y: wy } = pass(f);
        if (wx >= minX && wx <= maxX && wy >= minY && wy <= maxY) {
          const path = buildAncestorPath(f as unknown as SceneNode);
          hit.add(path[0]!.id);
        }
      }
      selectedIds.value = hit;
    } else if (iv.type === 'line') {
      // Two shapes of the same "select fixtures along a segment" gesture:
      //   • Shift-CLICK on a fixture → ray from the currently-selected anchor
      //     fixture to the clicked fixture (endpoints are the two fixtures).
      //   • Shift-DRAG → the freely drawn line (endpoints are the cursor path).
      // Both then select every fixture whose center lies within the pickup
      // radius of that segment — individual fixtures, groups ignored.
      const scale = getScale?.() ?? 1;
      const movedScreen = Math.hypot(iv.end.x - iv.start.x, iv.end.y - iv.start.y) * scale;
      const isClick = movedScreen <= CLICK_MOVE_THRESHOLD_PX && shiftDownFixtureId !== null;

      let ax = iv.start.x, ay = iv.start.y, bx = iv.end.x, by = iv.end.y;
      let anchorless = false;
      if (isClick) {
        // Id lookups (store index for the live list) instead of list scans.
        let anchor = rangeAnchorId;
        if (anchor === null || !fixtureLookup.byId(anchor)) {
          anchor = fixtureLookup.firstIn(selectedIds.value)?.id ?? null;
        }
        const anchorFix = anchor !== null ? fixtureLookup.byId(anchor) : undefined;
        const targetFix = shiftDownFixtureId !== null ? fixtureLookup.byId(shiftDownFixtureId) : undefined;
        if (anchorFix && targetFix && anchorFix.id !== targetFix.id) {
          const a = canvasPoint(anchorFix), b = canvasPoint(targetFix);
          ax = a.x; ay = a.y;
          bx = b.x; by = b.y;
        } else {
          anchorless = true; // nothing to draw a ray from → just select the clicked fixture
        }
      }

      if (anchorless) {
        selectedIds.value = new Set([shiftDownFixtureId!]);
      } else {
        const threshold = LINE_SELECT_PICKUP_PX / (scale || 1);
        const hit = new Set<string | number>();
        const pass = canvasPointPass();
        for (const f of getFixtures()) {
          const { x: fx, y: fy } = pass(f);
          if (distanceToSegment(fx, fy, ax, ay, bx, by) <= threshold) hit.add(f.id);
        }
        selectedIds.value = hit;
      }
      shiftDownFixtureId = null;
    } else if (iv.type === 'drag' || iv.type === 'scale') {
      // Moves and frame drags → MoveFixtureCommand.
      if (beforeSnapshot.length > 0 && onDragComplete) {
        // Height is part of the snapshot only for side-face drags.
        // One id index per gesture end (was a fixture scan per snapshot).
        const byId = createLiveIdLookup(getFixtures(), engineStore, beforeSnapshot.length);
        const afterSnapshot: FixturePositionSnapshot[] = beforeSnapshot.map((snap) => {
          const f = byId(snap.id);
          const after: FixturePositionSnapshot = { id: snap.id, x: f ? f.fixturePosition.x : snap.x, y: f ? f.fixturePosition.y : snap.y };
          if (snap.z !== undefined) after.z = f ? f.positionZ : snap.z;
          return after;
        });
        const didMove = beforeSnapshot.some((b, i) => {
          const a = afterSnapshot[i];
          return a && (b.x !== a.x || b.y !== a.y || b.z !== a.z);
        });
        if (didMove) onDragComplete(beforeSnapshot, afterSnapshot);
      }
      beforeSnapshot = [];
    } else if (iv.type === 'rotate' && beforeRotationSnapshot.length > 0 && onRotateComplete) {
      // Same snapshot shape as the before state (tilt/roll/height only in non-top faces).
      const byId = createLiveIdLookup(getFixtures(), engineStore, beforeRotationSnapshot.length);
      const afterSnapshot = beforeRotationSnapshot.map((snap) => {
        const f = byId(snap.id);
        if (!f) return snap;
        const after: FixtureRotationSnapshot = { id: snap.id, rotation: f.rotation || 0 };
        if (snap.tiltX !== undefined) after.tiltX = f.tiltX || 0;
        if (snap.rollZ !== undefined) after.rollZ = f.rollZ || 0;
        if (snap.x !== undefined) after.x = f.fixturePosition.x;
        if (snap.y !== undefined) after.y = f.fixturePosition.y;
        if (snap.z !== undefined) after.z = f.positionZ;
        return after;
      });
      const didRotate = beforeRotationSnapshot.some((b, i) => {
        const a = afterSnapshot[i];
        return a && (b.rotation !== a.rotation || b.tiltX !== a.tiltX || b.rollZ !== a.rollZ);
      });
      if (didRotate) onRotateComplete(beforeRotationSnapshot, afterSnapshot);
      beforeRotationSnapshot = [];
    } else if (iv.type === 'kind-handle') {
      const f = fixtureLookup.byId(iv.fixtureId);
      if (f?.kind && JSON.stringify(f.kind.config) !== JSON.stringify(iv.startConfig)) {
        onKindConfigChange?.(f, iv.startConfig as Json, cloneJson(f.kind.config) as Json, `Edit ${f.name}`);
      }
    }

    interaction.value = { type: 'idle' };
    alignSession = null;
    pendingAlign = null;
    alignmentGuides.value = null;
    // The gesture's member caches end with it.
    dragMemberCache = null;
    dragStartFrame = null;
    dragProbe = null;
    rotateMemberCache = null;
  }

  /** Applies the kind's `onHandleDelete`; returns true when the config changed. */
  function deleteHandle(fixture: Fixture, handleId: string): boolean {
    const kind = fixture.kind ? getKind(fixture.kind.id) : undefined;
    if (!fixture.kind || !kind?.def.onHandleDelete) return false;
    const before = cloneJson(fixture.kind.config) as Json;
    let after: Json;
    try {
      after = kind.def.onHandleDelete(cloneJson(before), handleId, kindContext(fixture.id));
    }
    catch (err) {
      console.error(`[kinds] ${fixture.kind.id} onHandleDelete failed:`, err);
      return false;
    }
    if (JSON.stringify(after) === JSON.stringify(before)) return false;
    fixture.kind.config = after;
    rebuildKindFixture(fixture);
    onKindConfigChange?.(fixture, before, cloneJson(after), `Edit ${fixture.name}`);
    return true;
  }

  /**
   * Right-click on a handle deletes it when the kind allows it. Returns true
   * if something was deleted, so the caller can suppress the context menu.
   */
  function tryDeleteHandleAt(vx: number, vy: number): boolean {
    const hit = getCanvas?.()?.hitTestHandle?.(vx, vy);
    if (!hit) return false;
    const fixture = fixtureLookup.byStringId(hit.fixtureId);
    return fixture ? deleteHandle(fixture, hit.handleId) : false;
  }

  /** Deletes the focused handle (Delete / Backspace). */
  function deleteFocusedHandle(): boolean {
    const fh = focusedHandle.value;
    if (!fh) return false;
    const fixture = fixtureLookup.byId(fh.fixtureId);
    if (!fixture || !deleteHandle(fixture, fh.handleId)) return false;
    focusedHandle.value = null;
    return true;
  }

  return {
    selectedIds,
    editingId,
    focusedHandle,
    interaction,
    alignmentGuides,
    selectionFrame,
    onFrameHandleStart,
    onViewportMouseDown,
    onDragStart,
    onRotateStart,
    onMouseMove,
    onMouseUp,
    tryDeleteHandleAt,
    deleteFocusedHandle,
  };
}

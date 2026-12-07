<script setup lang="ts">
/**
 * Effect layer over the 2D canvas (plan §4.3, approved G1 + handles H;
 * Phase 5 additions §4.6).
 *
 * - Pointer gating (rule 13): in the Motion and Texture tabs this layer
 *   covers the canvas and takes every press, so no fixture is hovered or
 *   dragged. With the Select tool a click still moves the fixture selection
 *   (`fixtureClick`): another fixture → the panel jumps to it, empty canvas
 *   → the selection clears and the panel closes. In the Steps tab it
 *   only takes presses on the gradient and while the Gradient tool is armed.
 * - Motion glyphs (Motion tab only, rule 5): every segment of every motion
 *   group of the selection ("Motion A", "Motion B"; a click focuses its
 *   group);
 *   effect; the selected one strong with handles, the others at 35 %
 *   without handles but clickable. Travel/Rotate get the spot width handle
 *   (FR-C), a selected Pattern its numbers (N-A).
 * - Steps gradient (Steps tab, while the selected step is a gradient):
 *   ribbon + stop handles; drag ends / stops, double-click adds a stop,
 *   Backspace deletes the selected stop. The Gradient tool drags the line.
 * - Texture areas (Texture tab): the rectangles of "In an area" textures.
 * - Texture handles (Texture tab, selected texture, `use-texture-gizmos.ts`):
 *   the drift / wave arrow and the cells grid; each drag is one undo step.
 * - Assign mode (timeline header button): a click on a fixture adds it to
 *   the assigned effect or removes it (`memberToggle`); the pointer gets a
 *   "+ Motion · Front" / "− Motion · Front" badge over fixtures
 *   (`memberHint`). Esc ends the mode.
 * - Pattern Reassign session: clicks number the fixtures, a drawn line
 *   orders by projection; Enter / Esc end it (one undo step).
 * - Handle drags preview live and commit one undo step on release (rule 10);
 *   Esc during a drag restores the drag-start state (rule 7).
 * - Gestures (rules 14–16): Arrow / Pattern drag, Point / Rotate click; the
 *   new segment is selected and the tool falls back to Select.
 * - Expand origins (`use-expand-origins.ts`, handles mode only): Alt-click
 *   on the canvas adds an origin to the selected Expand (before any tool
 *   gesture or fixture click); Alt-click on an origin handle (the main one
 *   too) removes it; a plain click selects an origin and Backspace / Delete
 *   removes it; dragging an extra origin moves it (one undo step).
 *
 * - View faces (view per element): glyphs, handles, areas, the gradient and
 *   the pattern extras show only for elements bound to the current canvas
 *   face; elements of other faces are not drawn. The creation tools work in
 *   every face and the new element takes the current face.
 *
 * Mounted inside the 2D editor only, so Raw/3D show neither tools nor glyphs.
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { storeToRefs } from 'pinia';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { useBakedEffectEdit } from '~/composables/effects/use-baked-effect-edit';
import { updateSegment, updateTexture } from '~/utils/effects/effect-edits';
import {
  addGradientStop,
  deleteGradientStop,
  dragStepGradient,
  getStepGradient,
  moveGradientLine,
  moveGradientStop,
  setStepGradient,
} from '~/utils/effects/gradient';
import { patternOf, setPatternLine } from '~/utils/effects/pattern';
import type { Effect, MotionSegment, Vec2 } from '~/utils/effects/types';
import { TIMELINE_RIGHT_PX } from '~/components/engine/effect-timeline/timeline-geometry';
import { overlayCapturesPointer, showsGradientOverlay, showsMotionGlyphs, showsTextureAreas } from './canvas-gating';
import {
  applyMotionGesture,
  clampToWorld,
  worldBoundsAround,
  MIN_ARROW_PX,
  MIN_EXPAND_RADIUS,
  maxVisibleRadiusPx,
  segmentFromGesture,
  type MotionGestureTool,
} from './motion-gestures';
import { glyphFor, handleDragLabel, handleDragPatch, handlesFor, type Glyph, type HandleRole, type HandleView } from './glyph-geometry';
import { isEditableTarget, isMotionGestureTool } from './overlay-input';
import { isAdditiveModifier } from '~/utils/engine/selection-logic';
import { rigBounds, widthDragPatch, widthHandleFor, WIDTH_HANDLE_TOOLTIP, type WidthHandleView } from './spot-width';
import { gradientOverlayView, gradientStepIndex, lineParam } from './gradient-overlay';
import { areaDragLabel, areaDragPatch, areaView, textureArea, type AreaRole, type AreaView } from './area-overlay';
import { useEffectPanelActions } from '~/components/engine/effect-panel/use-effect-panel-actions';
import { usePatternGroups } from './use-pattern-groups';
import { usePatternCanvas } from './use-pattern-canvas';
import PatternCanvasExtras from './PatternCanvasExtras.vue';
import { moveLinePatch } from './pattern-canvas';
import GradientGlyph from './GradientGlyph.vue';
import ExpandOriginHandles from './ExpandOriginHandles.vue';
import { extraOriginHandles } from './expand-origins';
import { useExpandOrigins } from './use-expand-origins';
import AreaGlyph from './AreaGlyph.vue';
import TextureArrowGlyph from './TextureArrowGlyph.vue';
import { useTextureGizmos } from './use-texture-gizmos';
import { CELLS_MOVE_TITLE, CELLS_SIZE_TITLE, textureGizmoLabel, textureGizmoPatch, type TextureGizmoDrag, type TextureGizmoRole } from './texture-gizmos';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { fixtureFacePoint } from '~/utils/views/view-faces';
import { isShownInFace } from '~/utils/views/bound-views';

const props = defineProps<{
  editorWidth: number;
  editorHeight: number;
  camera: { x: number; y: number; scale: number };
  worldWidth: number;
  worldHeight: number;
  /** World px → viewport px. */
  worldToViewport: (wx: number, wy: number) => { x: number; y: number };
  /** Fixture id under a viewport point (Reassign clicks); nearest fixture when absent. */
  hitTestFixture?: (vx: number, vy: number) => string | number | null;
  /**
   * Member mode of the effect timeline: toggles the clicked fixture in the
   * focused effect; true = handled (the element selection and the fixture
   * selection stay). Asked before the click clears the element selection.
   */
  memberToggle?: (fixtureId: string | number) => boolean;
  /** Assign mode: what a click on the fixture would do (cursor badge), null = nothing. */
  memberHint?: (fixtureId: string | number) => { join: boolean; label: string } | null;
}>();

const emit = defineEmits<{
  /**
   * Select-tool click on the layer itself (no glyph, handle or area): the
   * fixture under the pointer (null = empty canvas). The host turns it into
   * a fixture selection (`overlayClickSelection`).
   */
  (e: 'fixtureClick', fixtureId: string | number | null, additive: boolean): void;
}>();

const editor = useEffectEditorStore();
const { state, selection, activeTool, selectedGradientStop, reassign, assigning } = storeToRefs(editor);
const active = useActiveEffect();
const baked = useBakedEffectEdit();
const patternGroups = usePatternGroups();
/** Shared panel actions: ending a Reassign session commits like the panel's Done. */
const panelActions = useEffectPanelActions();

/** Glyph stroke (blue) and ring stroke (light blue) of the approved mockups. */
const FX = '#6f9fd8';
const FX_LIGHT = '#9cc3f2';
/** Handle fill. */
const HANDLE_FILL = '#fafafa';
/** Primary yellow (Reassign numbers). */
const AMBER = '#fac724';
/** Opacity of not-selected glyphs (G1). */
const FADED_OPACITY = 0.35;
/** Top of the Reassign hint: below the canvas toolbar (top-4 + 38 px + gap). */
const HINT_TOP_PX = 62;

const rootEl = ref<HTMLElement | null>(null);

// ── Gating ───────────────────────────────────────────────────────────────────

/** Current canvas face (gesture bounds, fixture positions, which elements are drawn). */
const canvasView = useCanvasViewStore();
/** Whether an element is drawn: only elements bound to the current face (view per element). */
function inFace(item: { view?: MotionSegment['view'] }): boolean {
  return isShownInFace(item, canvasView.face);
}
/** This layer takes every press (Motion / Texture tab, armed Gradient tool). */
const ownsPointer = computed(() => overlayCapturesPointer(state.value));
/** Glyphs show in the Motion tab only (rule 5). */
const glyphsVisible = computed(() => showsMotionGlyphs(state.value));
/** A motion creation tool is armed: glyphs and handles let the press through to the gesture. */
const toolArmed = computed(() => isMotionGestureTool(activeTool.value));
/** The Gradient tool is armed in the Steps tab. */
const gradientArmed = computed(() => showsGradientOverlay(state.value) && activeTool.value === 'gradient');
/** Crosshair cursor while a drawing gesture is armed. */
const crosshair = computed(() => (toolArmed.value && glyphsVisible.value) || gradientArmed.value || (glyphsVisible.value && !!reassign.value));

// ── Assign mode cursor ───────────────────────────────────────────────────────

/** Badge at the pointer while assign mode hovers a fixture, else null. */
const assignBadge = shallowRef<{ x: number; y: number; join: boolean; label: string } | null>(null);

/** Pointer move: pattern hover, and the assign badge over a fixture. */
function onLayerMove(e: MouseEvent) {
  const p = viewportPoint(e);
  pattern.hoverAt(p);
  if (!assigning.value || !ownsPointer.value) {
    assignBadge.value = null;
    return;
  }
  const hit = props.hitTestFixture?.(p.x, p.y) ?? null;
  const hint = hit === null ? null : props.memberHint?.(hit) ?? null;
  assignBadge.value = hint ? { x: p.x, y: p.y, ...hint } : null;
}

/** Pointer left the canvas. */
function onLayerLeave() {
  pattern.hoverAt(null);
  assignBadge.value = null;
}

// ── Projection ───────────────────────────────────────────────────────────────

/** Normalized world → viewport px. */
function project(p: Vec2) {
  return props.worldToViewport(p.x * props.worldWidth, p.y * props.worldHeight);
}

/** Viewport px → normalized world. */
function unproject(vx: number, vy: number): Vec2 {
  return {
    x: (vx - props.camera.x) / props.camera.scale / props.worldWidth,
    y: (vy - props.camera.y) / props.camera.scale / props.worldHeight,
  };
}

/** Viewport px per normalized world unit. */
const pxPerUnit = computed(() => props.worldWidth * props.camera.scale);

/** Pointer event → viewport px of this layer. */
function viewportPoint(e: MouseEvent): { x: number; y: number } {
  const r = rootEl.value?.getBoundingClientRect();
  return r ? { x: e.clientX - r.left, y: e.clientY - r.top } : { x: 0, y: 0 };
}

/** Reads the camera so projected computeds follow pans and zooms. */
function trackCamera() {
  void props.camera.x; void props.camera.y; void props.camera.scale;
}

// ── Shown effect (with the local drag preview) ───────────────────────────────

/**
 * Effect as drawn: the drag preview while a handle is dragged (the engine
 * only swaps it into the packet), else the model's effect.
 */
const previewed = shallowRef<Effect | null>(null);
const shown = computed(() => previewed.value ?? active.effect.value);

/** All groups of a layer as drawn (the dragged one swapped for its preview). */
function shownGroups(layer: 'motion' | 'texture'): Effect[] {
  const p = previewed.value;
  return active.groups.value[layer].map(e => (p && p.id === e.id ? p : e));
}

/** Live drag frame: preview in the engine and on the overlay. */
function preview(mutator: (e: Effect) => Effect) {
  active.preview((e) => {
    const out = mutator(e);
    previewed.value = out;
    return out;
  });
}

/** Release: one undo step (rule 10). */
function commitPreview(label: string) {
  previewed.value = null;
  active.commitPreview(label);
}

/** Esc: back to the drag-start state (rule 7). */
function cancelPreview() {
  previewed.value = null;
  active.cancelPreview();
}

/** Normalized positions of the effect's fixtures. */
function fixturePoints(): Vec2[] {
  // Positions in the current face (only elements of this face are drawn and edited).
  return active.fixtures.value.map(f => fixtureFacePoint(f, canvasView.face));
}

/** Padded bounding box of the effect's fixtures ("the rig", FR-C). */
const rig = computed(() => rigBounds(fixturePoints()));

/** World that drawn and dragged points are clamped into: the room plus the effect's fixtures (also those outside the 0–1 room). */
const worldBounds = computed(() => worldBoundsAround(fixturePoints()));

/** `clampToWorld` in the current face and world bounds. */
function clampPoint(p: Vec2): Vec2 {
  return clampToWorld(p, canvasView.face, worldBounds.value);
}

// ── Motion glyphs ────────────────────────────────────────────────────────────

/** Id of the selected motion segment, if any. */
const selectedId = computed(() => (selection.value?.layer === 'motion' ? selection.value.id : null));

/** One drawn segment. */
interface GlyphItem {
  id: string;
  glyph: Glyph;
  selected: boolean;
  handles: HandleView[];
  width: WidthHandleView | null;
}

/** Render model: one glyph per drawable segment, the selected one last (on top). */
const glyphs = computed<GlyphItem[]>(() => {
  trackCamera();
  if (!glyphsVisible.value) return [];
  const session = reassign.value;
  const out: GlyphItem[] = [];
  for (const seg of shownGroups('motion').flatMap(e => e.motion.items)) {
    // Segments of other view faces are not drawn.
    if (!inFace(seg)) continue;
    // The selected pattern's line is hidden during its Reassign session.
    if (session && seg.id === session.segmentId) continue;
    const glyph = glyphFor(seg, project, pxPerUnit.value);
    if (!glyph) continue;
    const selected = seg.id === selectedId.value;
    out.push({
      id: seg.id,
      glyph,
      selected,
      handles: selected ? handlesFor(glyph) : [],
      width: selected ? widthHandleFor(seg, project, pxPerUnit.value, rig.value) : null,
    });
  }
  return out.sort((a, b) => Number(a.selected) - Number(b.selected));
});

/** The selected segment when it is a pattern drawn in the current face. */
const selectedPattern = computed<MotionSegment | null>(() => {
  const seg = shown.value?.motion.items.find(s => s.id === selectedId.value);
  return glyphsVisible.value && seg?.kind === 'pattern' && inFace(seg) ? seg : null;
});

/** Pattern units on the canvas: numbers, ghost lines, space grid, Reassign hits, auto repeat. */
const pattern = usePatternCanvas({
  shown,
  selectedPattern,
  fixtures: active.fixtures,
  groups: patternGroups,
  state,
  project,
  pxPerUnit,
  viewport: () => ({ width: props.editorWidth, height: props.editorHeight }),
  trackCamera,
  hitTestFixture: props.hitTestFixture,
  // Dragging the selected pattern's line, cell or move handle shows every head digit.
  editing: () => drag.value?.type === 'handle' && drag.value.id === selectedPattern.value?.id,
});
const { badges, ghosts: patternGhosts, grid: patternGrid, reassignHint, hint: repeatHint } = pattern;

/** Several Expand origins: Alt-click add / remove, selection + Backspace, drag patches. */
const origins = useExpandOrigins({
  selectedSegment: computed(() => {
    const seg = shown.value?.motion.items.find(s => s.id === selectedId.value);
    return glyphsVisible.value && !reassign.value && seg && inFace(seg) ? seg : null;
  }),
  update: (mutator, label) => active.update(mutator, label),
  face: () => canvasView.face,
  bounds: () => worldBounds.value,
  worldAt: (e) => {
    const p = viewportPoint(e);
    return unproject(p.x, p.y);
  },
  root: rootEl,
  isOnScreen: () => isOnScreen(),
});

/** Rule 5: a click on a glyph selects its segment (Alt adds an Expand origin instead). */
function onGlyphDown(e: MouseEvent, id: string) {
  if (e.button !== 0 || origins.addAt(e)) return;
  e.stopPropagation();
  e.preventDefault();
  editor.select('motion', id);
}

// ── Steps gradient ───────────────────────────────────────────────────────────

/** Step the Gradient tool and overlay work on. */
const stepIndex = computed(() => gradientStepIndex(selection.value, active.stepsChaser.value?.activeEditStep));

/** Gradient of the selected step (Steps tab only), when it is bound to the current face. */
const gradient = computed(() => {
  const effect = shown.value;
  if (!showsGradientOverlay(state.value) || !effect || stepIndex.value === null) return undefined;
  const g = getStepGradient(effect, stepIndex.value);
  return g && inFace(g) ? g : undefined;
});

/** Render model of the gradient. */
const gradientView = computed(() => {
  trackCamera();
  return gradient.value ? gradientOverlayView(gradient.value, project) : null;
});

/** Double-click on the line: adds a stop there and selects it. */
function onGradientDblClick(e: MouseEvent) {
  e.stopPropagation();
  e.preventDefault();
  const g = gradient.value;
  const view = gradientView.value;
  if (!g || !view) return;
  const res = addGradientStop(g, lineParam(view.from, view.to, viewportPoint(e)));
  active.update(effect => setStepGradient(effect, res.gradient), 'Add Gradient Stop');
  editor.setGradientStop(res.index);
}

/** Press on the line itself: kept away from the fixtures below. */
function onGradientLineDown(e: MouseEvent) {
  e.stopPropagation();
  e.preventDefault();
}

/** Backspace / Delete: removes the selected stop (one stop left = solid again). */
function deleteSelectedStop(): boolean {
  const g = gradient.value;
  const index = selectedGradientStop.value;
  const step = stepIndex.value;
  if (!g || index === null || step === null || !g.stops[index]) return false;
  if (g.stops.length <= 2) {
    // The step turns solid: SetEffect + the written step values in one undo step.
    baked.commit((effect) => {
      const res = deleteGradientStop(effect, step, index);
      return { effect: res.effect, solid: res.solid ? { stepIndex: step, values: res.solid, fixtureIds: g.fixtureIds } : null };
    }, 'Delete Gradient Stop');
  }
  else {
    active.update(effect => deleteGradientStop(effect, step, index).effect, 'Delete Gradient Stop');
  }
  editor.setGradientStop(null);
  return true;
}

// ── Texture areas ────────────────────────────────────────────────────────────

/** Id of the selected texture, if any. */
const selectedTextureId = computed(() => (selection.value?.layer === 'texture' ? selection.value.id : null));

/** Areas of the "In an area" textures, the selected one last (on top). */
const areas = computed<{ id: string; view: AreaView; selected: boolean }[]>(() => {
  trackCamera();
  if (!showsTextureAreas(state.value)) return [];
  return shownGroups('texture').flatMap(e => e.texture.items)
    .filter(t => t.anchor === 'space' && inFace(t))
    .map(t => ({ id: t.id, view: areaView(textureArea(t), project), selected: t.id === selectedTextureId.value }))
    .sort((a, b) => Number(a.selected) - Number(b.selected));
});

/** Press on an area: selects its texture (faded ones become selected). */
function onAreaBodyDown(e: MouseEvent, id: string) {
  if (e.button !== 0) return;
  e.stopPropagation();
  e.preventDefault();
  if (id !== selectedTextureId.value) editor.select('texture', id);
}

/** Arrow and cells grid of the selected texture (texture package), drawn from the preview while dragged. */
const textureGizmos = useTextureGizmos({
  visible: () => showsTextureAreas(state.value),
  textures: () => shownGroups('texture').flatMap(e => e.texture.items),
  selectedId: () => selectedTextureId.value,
  inFace,
  points: fixturePoints,
  project,
  pxPerUnit: () => pxPerUnit.value,
  viewport: () => ({ width: props.editorWidth, height: props.editorHeight }),
  trackCamera,
});
const { arrow: textureArrow, grid: cellsGrid } = textureGizmos;

// ── Drags (handles and gestures share one window-level capture) ──────────────

/** A running motion handle drag. */
interface HandleDrag {
  type: 'handle';
  id: string;
  /** `width` = spot width (FR-C), `cell` = space cell size, `move` = shift the space line (SH-A), `expandOrigin` = a further Expand origin. */
  role: HandleRole | 'width' | 'cell' | 'move' | 'expandOrigin';
  /** `expandOrigin`: origin index (≥ 1). */
  index?: number;
  /** `move`: pointer and line at drag start (normalized world). */
  grab?: Vec2;
  line?: { from: Vec2; to: Vec2 };
}

/** A running gradient line-end or stop drag. */
interface GradientDrag {
  type: 'gradient-end' | 'gradient-stop';
  step: number;
  /** Line end, or the dragged stop's index at drag start. */
  end?: 'from' | 'to';
  index?: number;
  moved: boolean;
}

/** A running texture area drag. */
interface AreaDrag {
  type: 'area';
  id: string;
  role: AreaRole;
}

/** Tools of a drawing gesture: motion tools, the Gradient tool, a Reassign line. */
type GestureTool = MotionGestureTool | 'gradient' | 'reassign';

/** A running creation gesture. */
interface GestureDrag {
  type: 'gesture';
  tool: GestureTool;
  /** Press position in viewport px and normalized world. */
  startPx: { x: number; y: number };
  start: Vec2;
  end: Vec2;
  dragPx: number;
  shift: boolean;
}

type Drag = HandleDrag | GradientDrag | AreaDrag | TextureGizmoDrag | GestureDrag;

const drag = shallowRef<Drag | null>(null);

/** Adds the window listeners for a drag. */
function listen() {
  window.addEventListener('mousemove', onWindowMove);
  window.addEventListener('mouseup', onWindowUp);
}

/** Removes the window listeners and forgets the drag. */
function endDrag() {
  drag.value = null;
  window.removeEventListener('mousemove', onWindowMove);
  window.removeEventListener('mouseup', onWindowUp);
}

/** Starts a drag from a press (left button only); the press stays here. */
function startDrag(e: MouseEvent, d: Drag): void {
  if (e.button !== 0) return;
  e.stopPropagation();
  e.preventDefault();
  drag.value = d;
  listen();
}

/** Starts dragging a handle of the selected segment (an Expand's main origin may be Alt-removed instead). */
function onHandleDown(e: MouseEvent, id: string, role: HandleRole | 'width' | 'cell') {
  if (role === 'origin' && origins.onOriginDown(e, id, 0) === 'done') return;
  startDrag(e, { type: 'handle', id, role });
}

/** Press on a further Expand origin: Alt removes it, else select + drag. */
function onExpandOriginDown(e: MouseEvent, id: string, index: number) {
  if (origins.onOriginDown(e, id, index) === 'drag') startDrag(e, { type: 'handle', id, role: 'expandOrigin', index });
}

/** Starts moving the selected space pattern's line and grid (keeps direction and cell). */
function onPatternMoveDown(e: MouseEvent) {
  const seg = selectedPattern.value;
  if (!seg) return;
  const p = viewportPoint(e);
  const line = seg.pattern?.line ?? { from: seg.origin, to: seg.target ?? seg.origin };
  startDrag(e, { type: 'handle', id: seg.id, role: 'move', grab: unproject(p.x, p.y), line });
}

/** Starts dragging a gradient line end (and selects its stop). */
function onGradientEndDown(e: MouseEvent, end: 'from' | 'to', stopIndex: number | null) {
  if (stepIndex.value === null) return;
  if (stopIndex !== null) editor.setGradientStop(stopIndex);
  startDrag(e, { type: 'gradient-end', step: stepIndex.value, end, moved: false });
}

/** Starts dragging a middle stop along the line (and selects it). */
function onGradientStopDown(e: MouseEvent, index: number) {
  if (stepIndex.value === null) return;
  editor.setGradientStop(index);
  startDrag(e, { type: 'gradient-stop', step: stepIndex.value, index, moved: false });
}

/** Starts dragging an area handle. */
function onAreaHandleDown(e: MouseEvent, id: string, role: AreaRole) {
  startDrag(e, { type: 'area', id, role });
}

/** Starts dragging an arrow or cells handle of the selected texture (from its drag-start value). */
function onTextureGizmoDown(e: MouseEvent, role: TextureGizmoRole) {
  const p = viewportPoint(e);
  const d = textureGizmos.dragStart(role, unproject(p.x, p.y));
  if (d) startDrag(e, d);
}

/**
 * Press on the layer itself: start a gesture of the armed tool; with the
 * Select tool, clear the element selection (rule 6) and hand the click to
 * the fixture selection — another fixture keeps the panel open on it, empty
 * canvas closes the panel.
 */
function onLayerDown(e: MouseEvent) {
  // Every press stays here: no fixture hover, selection or drag (rule 13).
  e.stopPropagation();
  e.preventDefault();
  if (e.button !== 0) return;
  // Alt-click adds an origin to the selected Expand, before any tool or fixture click.
  if (origins.addAt(e)) return;
  const p = viewportPoint(e);
  const start = unproject(p.x, p.y);
  const gesture = (tool: GestureTool): GestureDrag => ({ type: 'gesture', tool, startPx: p, start, end: start, dragPx: 0, shift: e.shiftKey });
  let tool: GestureTool | null = null;
  if (gradientArmed.value) tool = 'gradient';
  else if (glyphsVisible.value && reassign.value) tool = 'reassign';
  else if (glyphsVisible.value && isMotionGestureTool(activeTool.value)) tool = activeTool.value;
  if (tool) {
    drag.value = gesture(tool);
    listen();
    return;
  }
  const hit = props.hitTestFixture?.(p.x, p.y) ?? null;
  // Member mode needs the focused element, so it decides before the clear.
  if (hit !== null && props.memberToggle?.(hit)) {
    // The badge flips (+ ↔ −) right away, not only on the next move.
    const hint = props.memberHint?.(hit) ?? null;
    assignBadge.value = hint ? { x: p.x, y: p.y, ...hint } : null;
    return;
  }
  editor.clearSelection();
  emit('fixtureClick', hit, isAdditiveModifier(e));
}

/** Live update of the running drag. */
function onWindowMove(e: MouseEvent) {
  const d = drag.value;
  if (!d) return;
  const p = viewportPoint(e);
  const world = unproject(p.x, p.y);
  switch (d.type) {
    case 'gesture':
      drag.value = { ...d, end: world, dragPx: Math.hypot(p.x - d.startPx.x, p.y - d.startPx.y) };
      return;
    case 'handle': {
      // Rule 10: the dragged value is shown live, one undo step on release.
      const seg = active.effect.value?.motion.items.find(s => s.id === d.id);
      if (!seg) return;
      const effect0 = active.effect.value!;
      const patch = d.role === 'width'
        ? widthDragPatch(seg, world, rig.value)
        : d.role === 'cell' ? pattern.cellPatch(effect0, seg, world)
          : d.role === 'move' ? moveLinePatch(seg, d.line!, d.grab!, world)
            : d.role === 'expandOrigin' ? origins.dragPatch(seg, d.index!, world) : handleDragPatch(seg, d.role, world, canvasView.face, worldBounds.value);
      // A moved pattern line end re-detects "inside one fixture" live (S-A).
      const lineEnd = d.role === 'lineFrom' || d.role === 'lineTo';
      preview((effect) => {
        const next = updateSegment(effect, d.id, patch);
        return lineEnd ? pattern.withAutoRepeat(next, d.id).effect : next;
      });
      return;
    }
    case 'area': {
      const t = active.effect.value?.texture.items.find(x => x.id === d.id);
      if (!t) return;
      const area = areaDragPatch(textureArea(t), d.role, world, canvasView.face, worldBounds.value);
      preview(effect => updateTexture(effect, d.id, { area }));
      return;
    }
    case 'texture-gizmo': {
      // Always from the drag-start arrow / grid (one undo step on release).
      const patch = textureGizmoPatch(d, world);
      preview(effect => updateTexture(effect, d.id, patch));
      return;
    }
    default:
      dragGradient(d, p, world);
  }
}

/** Live gradient end / stop drag (always from the drag-start gradient). */
function dragGradient(d: GradientDrag, p: { x: number; y: number }, world: Vec2) {
  const g = active.effect.value ? getStepGradient(active.effect.value, d.step) : undefined;
  if (!g) return;
  d.moved = true;
  if (d.type === 'gradient-end') {
    const point = clampPoint(world);
    const moved = d.end === 'from' ? moveGradientLine(g, point, g.to) : moveGradientLine(g, g.from, point);
    preview(effect => setStepGradient(effect, moved));
    return;
  }
  const res = moveGradientStop(g, d.index!, lineParam(project(g.from), project(g.to), p));
  preview(effect => setStepGradient(effect, res.gradient));
  editor.setGradientStop(res.index);
}

/** Release: commit the drag, or finish the gesture. */
function onWindowUp() {
  const d = drag.value;
  endDrag();
  if (!d) return;
  switch (d.type) {
    case 'handle': {
      if (d.role === 'lineFrom' || d.role === 'lineTo') flashRepeatChange(d.id);
      const label = d.role === 'width' ? 'Change Spot Width'
        : d.role === 'cell' ? 'Change Cell Size'
          : d.role === 'move' ? 'Move Pattern'
            : d.role === 'expandOrigin' ? origins.label : handleDragLabel(d.role);
      commitPreview(label);
      return;
    }
    case 'area':
      commitPreview(areaDragLabel(d.role));
      return;
    case 'texture-gizmo':
      commitPreview(textureGizmoLabel(d.role));
      return;
    case 'gradient-end':
    case 'gradient-stop':
      if (d.moved) commitPreview(d.type === 'gradient-end' ? 'Move Gradient Line' : 'Move Gradient Stop');
      return;
    case 'gesture':
      finishGesture(d);
  }
}

/** Hint when a line drag switched the repeat (model before vs. drag preview). */
function flashRepeatChange(id: string) {
  const before = active.effect.value?.motion.items.find(s => s.id === id);
  const after = previewed.value?.motion.items.find(s => s.id === id);
  if (!before || !after || before.kind !== 'pattern') return;
  const a = patternOf(before);
  const b = patternOf(after);
  if (a.unit === b.unit && (a.repeat ?? 'rig') === (b.repeat ?? 'rig')) return;
  pattern.flashRepeat(b.repeat ?? 'rig');
}

/** Finishes a drawing gesture by its tool. */
function finishGesture(d: GestureDrag) {
  if (d.tool === 'gradient') createGradient(d);
  else if (d.tool === 'reassign') finishReassignGesture(d);
  else createFromGesture(d);
}

/** Largest expand radius that keeps the ring and its handle visible (not under the panel). */
function maxExpandRadius(centerPx: { x: number; y: number }): number {
  const visible = { left: 0, top: 0, right: props.editorWidth - TIMELINE_RIGHT_PX, bottom: props.editorHeight };
  const px = maxVisibleRadiusPx(centerPx, visible);
  return Math.max(MIN_EXPAND_RADIUS, px / pxPerUnit.value);
}

/** Rules 14–16: adds the gesture's segment, selects it, tool back to Select. */
function createFromGesture(d: GestureDrag) {
  const tool = d.tool as MotionGestureTool;
  const gesture = { tool, face: canvasView.face, start: d.start, end: d.end, dragPx: d.dragPx, maxRadius: tool === 'point' ? maxExpandRadius(d.startPx) : undefined, bounds: worldBounds.value };
  // A click with the Arrow / Pattern creates nothing; the tool stays armed.
  if (!segmentFromGesture(gesture)) return;
  const points = fixturePoints();
  let createdId: string | null = null;
  let switched: 'rig' | 'container' | null = null;
  active.update((effect) => {
    const res = applyMotionGesture(effect, gesture, points);
    if (!res) return effect;
    createdId = res.id;
    // A pattern line inside one fixture orders the heads of each fixture (S-A).
    const auto = pattern.withAutoRepeat(res.effect, res.id);
    switched = auto.switched;
    return auto.effect;
  }, LABELS[tool]);
  if (createdId) editor.elementCreated('motion', createdId);
  pattern.flashRepeat(switched);
}

/** Undo labels of the creation gestures. */
const LABELS: Record<MotionGestureTool, string> = {
  arrow: 'Add Travel',
  point: 'Add Expand',
  rotate: 'Add Rotate',
  pattern: 'Add Pattern',
};

/**
 * Gradient tool: a solid step becomes a gradient over the selected fixtures
 * (SetEffect + baked values as one undo step); on a gradient step only the
 * line moves. A click creates nothing (the tool stays armed).
 */
function createGradient(d: GestureDrag) {
  const step = stepIndex.value;
  if (step === null || d.dragPx < MIN_ARROW_PX) return;
  const fixtures = active.fixtures.value;
  const face = canvasView.face;
  // The gradient takes the current face (a line redrawn in another face moves it there).
  const dragArgs = { stepIndex: step, from: clampPoint(d.start), to: clampPoint(d.end), fixtureIds: fixtures.map(f => f.id), fixtures, face };
  const existing = active.effect.value ? getStepGradient(active.effect.value, step) : undefined;
  if (existing) active.update(effect => dragStepGradient(effect, dragArgs), 'Move Gradient Line');
  else baked.commit(effect => ({ effect: dragStepGradient(effect, dragArgs) }), 'Add Gradient');
  editor.setTool('steps', 'select');
}

/** Reassign: a click numbers the fixture under it, a drawn line orders by projection and ends the session. */
function finishReassignGesture(d: GestureDrag) {
  const session = reassign.value;
  if (!session) return;
  if (d.dragPx >= MIN_ARROW_PX) {
    const from = clampPoint(d.start);
    const to = clampPoint(d.end);
    editor.cancelReassign();
    let switched: 'rig' | 'container' | null = null;
    active.update((effect) => {
      const seg = effect.motion.items.find(s => s.id === session.segmentId);
      if (!seg) return effect;
      const next = updateSegment(effect, seg.id, { pattern: setPatternLine(seg, from, to).pattern, origin: from, target: to });
      const auto = pattern.withAutoRepeat(next, seg.id);
      switched = auto.switched;
      return auto.effect;
    }, 'Reassign Order');
    pattern.flashRepeat(switched);
    return;
  }
  // The unit decides what a click numbers: a head (head unit) or a fixture.
  const key = pattern.reassignKeyAt(d.startPx);
  if (key !== null) editor.assignRank(key, d.shift);
}

/** Provisional arrow (Arrow tool) or line (Pattern, Gradient, Reassign) while a gesture is dragged. */
const draft = computed<{ glyph: Glyph; dashed: boolean } | null>(() => {
  trackCamera();
  const d = drag.value;
  if (!d || d.type !== 'gesture' || d.tool === 'point' || d.tool === 'rotate' || d.dragPx < MIN_ARROW_PX) return null;
  const seg = segmentFromGesture({ tool: 'arrow', face: canvasView.face, start: d.start, end: d.end, dragPx: d.dragPx, bounds: worldBounds.value });
  const glyph = seg ? glyphFor(seg as MotionSegment, project, pxPerUnit.value) : null;
  return glyph ? { glyph, dashed: d.tool !== 'arrow' } : null;
});

/** Draft as a line with round ends (the Gradient tool draws no arrow). */
const draftIsGradient = computed(() => drag.value?.type === 'gesture' && drag.value.tool === 'gradient');

// ── Keyboard ─────────────────────────────────────────────────────────────────

/** Whether this layer is on screen (the 2D view is hidden via v-show in Raw/3D). */
function isOnScreen(): boolean {
  return !!rootEl.value && rootEl.value.getClientRects().length > 0;
}

/** Ends the Reassign session and commits its ranks (one undo step, same path as the panel's Done). */
function endReassign() {
  panelActions.finishReassign();
}

/**
 * Esc: cancel a drag and restore; end a Reassign session; otherwise clear
 * the element selection. Enter ends a Reassign session. Never closes panel
 * or timeline.
 */
function onKeyDown(e: KeyboardEvent) {
  if ((e.key !== 'Escape' && e.key !== 'Enter') || state.value.effectId === null || !isOnScreen()) return;
  if (isEditableTarget(e.target)) return;
  const d = drag.value;
  if (e.key === 'Escape' && d) {
    endDrag();
    if (d.type === 'handle' || d.type === 'area' || d.type === 'texture-gizmo' || d.type === 'gradient-end' || d.type === 'gradient-stop') cancelPreview();
    return;
  }
  if (reassign.value) {
    e.preventDefault();
    endReassign();
    return;
  }
  if (e.key !== 'Escape') return;
  if (activeTool.value !== 'select') editor.setTool(state.value.activeTab, 'select' as never);
  editor.setAssigning(false);
  editor.clearSelection();
}

/**
 * Backspace / Delete on a selected gradient stop (Steps tab): deletes the
 * stop and keeps the key from the page's fixture delete. Runs on `document`
 * (bubble) like the Motion/Texture delete gate, so focused widgets that use
 * the key themselves handle it first.
 */
function onDeleteKey(e: KeyboardEvent) {
  if ((e.key !== 'Backspace' && e.key !== 'Delete') || isEditableTarget(e.target) || !isOnScreen()) return;
  if (!gradient.value || selectedGradientStop.value === null) return;
  if (!deleteSelectedStop()) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}

onMounted(() => {
  window.addEventListener('keydown', onKeyDown);
  document.addEventListener('keydown', onDeleteKey);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown);
  document.removeEventListener('keydown', onDeleteKey);
  // An unmount mid-drag must not leave a preview behind.
  const d = drag.value;
  if (d && d.type !== 'gesture') cancelPreview();
  endDrag();
});
</script>

<template>
  <div
    ref="rootEl"
    data-effect-canvas-overlay
    class="absolute inset-0"
    :class="[ownsPointer ? 'pointer-events-auto' : 'pointer-events-none', crosshair ? 'cursor-crosshair' : '', assignBadge ? 'cursor-pointer' : '']"
    @mousedown="onLayerDown"
    @mousemove="onLayerMove"
    @mouseleave="onLayerLeave"
  >
    <svg
      v-if="glyphs.length > 0 || draft || gradientView || areas.length > 0 || textureArrow || cellsGrid || badges.items.length > 0 || patternGrid || patternGhosts.length > 0"
      class="absolute inset-0 pointer-events-none"
      :width="editorWidth"
      :height="editorHeight"
    >
      <defs>
        <!-- Soft edge of texture areas -->
        <filter id="effect-area-soft" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="4" />
        </filter>
      </defs>

      <!-- Texture tab: areas of "In an area" textures (AR-A) -->
      <AreaGlyph
        v-for="a in areas"
        :key="a.id"
        :view="a.view"
        :selected="a.selected"
        :texture-id="a.id"
        @body-down="onAreaBodyDown($event, a.id)"
        @handle-down="(ev: MouseEvent, role: AreaRole) => onAreaHandleDown(ev, a.id, role)"
      />

      <!-- Texture tab: cells grid of the selected texture (round = move, square = size + rotation) -->
      <PatternCanvasExtras
        v-if="cellsGrid"
        data-texture-cells
        :grid="cellsGrid"
        :ghosts="[]"
        :move-title="CELLS_MOVE_TITLE"
        :cell-title="CELLS_SIZE_TITLE"
        @move-down="ev => onTextureGizmoDown(ev, 'cellsMove')"
        @cell-down="ev => onTextureGizmoDown(ev, 'cellsSize')"
      />

      <!-- Texture tab: drift / wave arrow of the selected texture -->
      <TextureArrowGlyph
        v-if="textureArrow"
        :view="textureArrow"
        @handle-down="(ev: MouseEvent, role: 'move' | 'tip') => onTextureGizmoDown(ev, role === 'move' ? 'arrowMove' : 'arrowTip')"
      />

      <!-- Steps tab: gradient of the selected step (O-B + O-C) -->
      <GradientGlyph
        v-if="gradientView"
        :view="gradientView"
        :selected-stop="selectedGradientStop"
        paint-id="effect-gradient-ribbon"
        @end-down="onGradientEndDown"
        @stop-down="onGradientStopDown"
        @line-down="onGradientLineDown"
        @line-dblclick="onGradientDblClick"
      />

      <g
        v-for="g in glyphs"
        :key="g.id"
        :data-segment="g.id"
        :data-selected="g.selected || undefined"
        :opacity="g.selected ? 1 : FADED_OPACITY"
        :class="toolArmed || reassign ? '' : 'glyph-hit'"
        @mousedown="onGlyphDown($event, g.id)"
      >
        <!-- Travel / Pattern: start dot, line (pattern dashed), easing marks, head -->
        <template v-if="g.glyph.kind === 'travel' || g.glyph.kind === 'pattern'">
          <line :x1="g.glyph.start.x" :y1="g.glyph.start.y" :x2="g.glyph.lineEnd.x" :y2="g.glyph.lineEnd.y" stroke="transparent" stroke-width="14" />
          <line
            :x1="g.glyph.start.x" :y1="g.glyph.start.y" :x2="g.glyph.lineEnd.x" :y2="g.glyph.lineEnd.y"
            :stroke="g.selected ? FX_LIGHT : FX" stroke-width="2"
            :stroke-dasharray="g.glyph.kind === 'pattern' ? '7 5' : undefined"
          />
          <template v-if="g.glyph.kind === 'travel'">
            <line v-for="(m, i) in g.glyph.marks" :key="i" :x1="m.x1" :y1="m.y1" :x2="m.x2" :y2="m.y2" :stroke="FX_LIGHT" stroke-width="1.5" opacity="0.7" />
          </template>
          <circle v-if="!g.selected" :cx="g.glyph.start.x" :cy="g.glyph.start.y" r="4" :fill="FX" />
          <polygon v-if="!g.selected" :points="g.glyph.head" :fill="FX" />
        </template>
        <!-- Expand: center + dashed ring -->
        <template v-else-if="g.glyph.kind === 'expand'">
          <circle :cx="g.glyph.center.x" :cy="g.glyph.center.y" :r="g.glyph.r" fill="none" stroke="transparent" stroke-width="14" />
          <circle :cx="g.glyph.center.x" :cy="g.glyph.center.y" :r="g.glyph.r" fill="none" :stroke="g.selected ? FX_LIGHT : FX" stroke-width="2" stroke-dasharray="6 5" />
          <circle v-if="!g.selected" :cx="g.glyph.center.x" :cy="g.glyph.center.y" r="4" :fill="FX" />
          <ExpandOriginHandles
            :origins="extraOriginHandles(g.glyph)" :r="g.glyph.r" :selected="g.selected"
            :selected-index="origins.selected.value?.segId === g.id ? origins.selected.value.index : null"
            @origin-down="(ev: MouseEvent, i: number) => onExpandOriginDown(ev, g.id, i)"
          />
        </template>
        <!-- Rotate: arc with head around the center -->
        <template v-else>
          <path :d="g.glyph.arc" fill="none" stroke="transparent" stroke-width="14" />
          <path :d="g.glyph.arc" fill="none" :stroke="g.selected ? FX_LIGHT : FX" stroke-width="2" />
          <path :d="g.glyph.head" fill="none" :stroke="g.selected ? FX_LIGHT : FX" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
          <circle v-if="!g.selected" :cx="g.glyph.center.x" :cy="g.glyph.center.y" r="3.5" :fill="FX" />
        </template>

        <!-- Spot width (FR-C): dashed edges, dotted connector, square handle -->
        <g v-if="g.width" data-width-handle-group>
          <line v-for="(ed, i) in g.width.edges" :key="`e${i}`" :x1="ed.x1" :y1="ed.y1" :x2="ed.x2" :y2="ed.y2" :stroke="FX_LIGHT" stroke-opacity="0.6" stroke-dasharray="5 5" pointer-events="none" data-spot-edge />
          <circle v-for="(r, i) in g.width.rings" :key="`r${i}`" :cx="r.cx" :cy="r.cy" :r="r.r" fill="none" :stroke="FX_LIGHT" stroke-opacity="0.6" stroke-dasharray="5 5" pointer-events="none" data-spot-edge />
          <line :x1="g.width.anchor.x" :y1="g.width.anchor.y" :x2="g.width.x" :y2="g.width.y" :stroke="FX_LIGHT" stroke-opacity="0.5" stroke-dasharray="2 3" pointer-events="none" />
          <rect
            :x="g.width.x - 6" :y="g.width.y - 6" width="12" height="12" rx="2"
            :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5"
            class="handle" data-handle="width" :data-spot="g.width.spot || undefined"
            @mousedown="onHandleDown($event, g.id, 'width')"
          >
            <title>{{ WIDTH_HANDLE_TOOLTIP }}</title>
          </rect>
        </g>

        <!-- Handles of the selected segment: white, blue border; round = move, square = size -->
        <template v-for="h in g.handles" :key="h.role">
          <polygon
            v-if="h.shape === 'tip' && (g.glyph.kind === 'travel' || g.glyph.kind === 'pattern')"
            :points="g.glyph.head"
            :fill="HANDLE_FILL" :stroke="FX" stroke-width="2" stroke-linejoin="round"
            class="handle" :data-handle="h.role"
            @mousedown="onHandleDown($event, g.id, h.role)"
          />
          <rect
            v-else-if="h.shape === 'square'"
            :x="h.x - 6" :y="h.y - 6" width="12" height="12" rx="2"
            :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5"
            class="handle" :data-handle="h.role"
            @mousedown="onHandleDown($event, g.id, h.role)"
          />
          <circle
            v-else
            :cx="h.x" :cy="h.y" r="6.5"
            :fill="h.role === 'origin' && origins.isSelected(g.id, 0) ? FX : HANDLE_FILL" :stroke="FX" stroke-width="2.5"
            class="handle" :data-handle="h.role" :data-selected-origin="(h.role === 'origin' && origins.isSelected(g.id, 0)) || undefined"
            @mousedown="onHandleDown($event, g.id, h.role)"
          />
        </template>
      </g>

      <!-- Selected pattern: space grid, line copies per container, cell handle (S-A, SH-A) -->
      <PatternCanvasExtras
        v-if="patternGrid || patternGhosts.length > 0"
        :grid="patternGrid"
        :ghosts="patternGhosts"
        @cell-down="ev => selectedPattern && onHandleDown(ev, selectedPattern.id, 'cell')"
        @move-down="onPatternMoveDown"
      />

      <!-- Pattern numbers (N-A): badges per fixture, digits on heads; Reassign numbers (yellow) -->
      <g v-for="b in badges.items" :key="b.id" :data-pattern-number="b.id" :data-reassign="badges.session || undefined" pointer-events="none">
        <template v-if="b.head">
          <circle :cx="b.x" :cy="b.y" r="5.5" :fill="badges.session ? '#2a2412' : '#202024'" fill-opacity="0.85" />
          <text :x="b.x" :y="b.y + 2.5" text-anchor="middle" font-size="7.5" font-family="ui-sans-serif, system-ui" :fill="badges.session ? AMBER : '#d4d4d8'">{{ b.n }}</text>
        </template>
        <template v-else>
          <circle :cx="b.x" :cy="b.y" r="9" :fill="badges.session ? '#2a2412' : '#202024'" :stroke="badges.session ? AMBER : '#3a3a42'" />
          <text :x="b.x" :y="b.y + 3.5" text-anchor="middle" font-size="10" font-family="ui-sans-serif, system-ui" :fill="badges.session ? AMBER : '#a1a1aa'">{{ b.n }}</text>
        </template>
      </g>

      <!-- Line being drawn: Arrow (solid arrow), Pattern / Reassign (dashed arrow), Gradient (line with round ends) -->
      <g v-if="draft && draft.glyph.kind === 'travel'" data-draft-arrow>
        <line
          :x1="draft.glyph.start.x" :y1="draft.glyph.start.y"
          :x2="draftIsGradient ? draft.glyph.tip.x : draft.glyph.lineEnd.x" :y2="draftIsGradient ? draft.glyph.tip.y : draft.glyph.lineEnd.y"
          :stroke="FX_LIGHT" stroke-width="2" :stroke-dasharray="draft.dashed && !draftIsGradient ? '7 5' : undefined"
        />
        <circle :cx="draft.glyph.start.x" :cy="draft.glyph.start.y" r="6.5" :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5" />
        <circle v-if="draftIsGradient" :cx="draft.glyph.tip.x" :cy="draft.glyph.tip.y" r="6.5" :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5" />
        <polygon v-else :points="draft.glyph.head" :fill="HANDLE_FILL" :stroke="FX" stroke-width="2" stroke-linejoin="round" />
      </g>
    </svg>

    <!-- Assign mode: what a click does, next to the pointer -->
    <div
      v-if="assignBadge"
      data-assign-badge
      class="pointer-events-none absolute z-10 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium shadow-sm"
      :class="assignBadge.join ? 'border-primary/60 bg-primary text-primary-foreground' : 'border-border bg-background text-foreground'"
      :style="{ left: `${assignBadge.x + 14}px`, top: `${assignBadge.y + 14}px` }"
    >
      {{ assignBadge.join ? '+' : '−' }} {{ assignBadge.label }}
    </div>

    <!-- Reassign session hint (R1) or a repeat switch (S-A), centered under the toolbar -->
    <div
      v-if="(reassign || repeatHint) && glyphsVisible"
      data-reassign-hint
      class="absolute left-1/2 -translate-x-1/2 pointer-events-none whitespace-nowrap rounded-full border border-border bg-background/90 px-3 py-1 text-xs text-foreground shadow-sm"
      :style="{ top: `${HINT_TOP_PX}px` }"
    >
      {{ reassign ? reassignHint : repeatHint }}
    </div>
  </div>
</template>

<style scoped>
/* Glyphs are clickable on their (wide, transparent) strokes and shapes only. */
.glyph-hit {
  pointer-events: visiblePainted;
  cursor: pointer;
}

.glyph-hit .handle {
  cursor: grab;
}
</style>

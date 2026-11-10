<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, toRaw, watch } from 'vue';
import type { LiveWidget } from '~/utils/live/types';
import { useLiveModeStore } from '~/stores/live-mode-store';
import { useLiveBusStore } from '~/stores/live-bus-store';
import { useEngineStore } from '~/stores/engine-store';
import { useControllerStore } from '~/stores/controller-store';
import { getControllerDefinition } from '~/utils/controllers/catalog';
import { onWidgetTrigger, onWidgetSlide } from '~/composables/live-ops/live-widget-ops';
import { registerTwinState } from '~/composables/live-ops/twin-state-hub';
import { SetSectionMembersCommand } from '~/components/engine/commands/live-widget-commands';
import { useHistory } from '~/components/engine/composables/use-history';
import { sectionPress, sectionRelease } from '~/composables/live-ops/use-section-binding';
import { useTwinPadState } from '~/composables/live-ops/use-twin-pad-state';
import { applyMapping } from '~/composables/live-ops/apply-mapping';
import { hasPendingLongPress, isButtonActive, longPressProgress, pressButton, releaseButton } from '~/composables/live-ops/button-runtime';
import { isAnimatedLook } from '~/utils/live/button-actions';
import { createCoalescedFlush, createLedFeedbackCache, ledFeedbackState } from '~/utils/live/led-feedback';
import { formatSpeed, speedToFader } from '~/utils/live/speed-fader';
import type { ControlInputEvent, ControllerControl } from '~/utils/controllers/types';

const props = defineProps<{
  widget: LiveWidget;
  pageId: string;
  editMode: boolean;
}>();

const store = useLiveModeStore();
const liveBus = useLiveBusStore();
const engineStore = useEngineStore();
const history = useHistory();
const controllerStore = useControllerStore();

const definition = computed(() =>
  props.widget.controllerKey ? getControllerDefinition(props.widget.controllerKey) : null,
);
const isSelectedTwin = computed(() => store.selectedWidgetIds.has(props.widget.id));

const host = ref<HTMLDivElement | null>(null);

// ── Reactive state ─────────────────────────────────────────────────────────
const pressedControls = ref<Set<string>>(new Set());
const faderValues     = ref<Map<string, number>>(new Map());

function setPressed(id: string, active: boolean) {
  // No-op when unchanged (the bus echoes our own triggers back): avoids a needless repaint.
  if (pressedControls.value.has(id) === active) return;
  const next = new Set(pressedControls.value);
  if (active) next.add(id); else next.delete(id);
  pressedControls.value = next;
}
function setFaderValue(id: string, v: number) {
  const next = new Map(faderValues.value);
  next.set(id, Math.max(0, Math.min(1, v)));
  faderValues.value = next;
}

// Pad look helpers: section slots come from the shared page-wide bindings map
// (each section resolved once per change), children / controls from id maps.
const pad = useTwinPadState({
  widget: () => props.widget,
  definition: () => definition.value,
  pressed: () => pressedControls.value,
});
const { getChild, getControl, padKey, isPadActive, padAppearance, padLevel, isFlashControl, boundColorFor } = pad;

/** Build the shared mapping context for a control. */
function mappingCtx(controlId: string, value?: number) {
  return { key: `${props.widget.id}::${controlId}`, value };
}

/** Pad press / release: section membership wins, otherwise the pad's actions run. */
function padPress(controlId: string) {
  if (sectionPress({ widgetId: props.widget.id, controlId })) return;
  pressButton(getChild(controlId)?.actions, { key: padKey(controlId) });
}
function padRelease(controlId: string) {
  if (sectionRelease({ widgetId: props.widget.id, controlId })) return;
  releaseButton(getChild(controlId)?.actions, { key: padKey(controlId) });
}

// ── SVG element registry (populated after v-html mounts) ───────────────────
type ButtonRig = {
  kind: 'button';
  el: SVGGraphicsElement;
  origFill: string;
  labelEl?: SVGTextElement;
  labelPosition: 'inside' | 'below';
  flashIconEl?: SVGPathElement;
  /** Long-press progress bar along the pad's bottom edge. */
  progressEl?: SVGRectElement;
  /** Whether the progress bar currently has a non-zero width (so it gets reset once). */
  progressShown?: boolean;
  /** Last painted fill signature; identical repaints skip the DOM writes. */
  fillSig?: string;
  /** Last laid-out label text; re-wrapping (text measuring) only runs when it changes. */
  labelText?: string;
};
type SliderRig = {
  kind: 'slider';
  group: SVGGElement;
  knob: SVGGraphicsElement;
  /** Fader track; its screen rect maps pointer positions onto the track. */
  range: SVGGraphicsElement;
  rangeTopY: number;        // svg coords
  rangeBottomY: number;
  knobOriginY: number;
  knobHeight: number;
  /** Readout above the track (speed faders only). */
  readout: SVGTextElement;
};
type Rig = ButtonRig | SliderRig;

const rigs = new Map<string, Rig>();
const cleanupFns: Array<() => void> = [];

function readFill(el: SVGGraphicsElement): string {
  return el.style.fill || el.getAttribute('fill') || '';
}

/** Section of a control (independent of whether a preset is bound), for selection / isolation. */
function sectionFor(controlId: string): { sectionId: string } | null {
  const sectionId = pad.sectionIdFor(controlId);
  return sectionId ? { sectionId } : null;
}

/** Paints fill, opacity and glow; skips the DOM writes when nothing changed since the last paint. */
function paintFill(rig: ButtonRig, fill: string, opacity: string, filter: string) {
  const sig = `${fill}|${opacity}|${filter}`;
  if (rig.fillSig === sig) return;
  rig.fillSig = sig;
  rig.el.style.fill = fill;
  rig.el.style.opacity = opacity;
  rig.el.style.filter = filter;
}

function applyButtonFill(id: string) {
  const rig = rigs.get(id);
  if (!rig || rig.kind !== 'button') return;

  // Mapping mode override: paint section members solid yellow regardless of binding.
  if (props.editMode && store.sectionMappingMode) {
    const page = store.activePage;
    const sec = page?.sections?.find(s => s.id === store.sectionMappingMode);
    const isMember = sec?.members.some(m => m.widgetId === props.widget.id && m.controlId === id) ?? false;
    if (isMember) {
      paintFill(rig, '#facc15', '1', '');
      return;
    }
  }

  const active = isPadActive(id);
  const color = boundColorFor(id);
  if (color) {
    // Always show the bound color; brightness follows the Appearance (dimmed / off / blink / pulse).
    const level = padLevel(id);
    paintFill(rig, color, String(Math.max(0.08, level)), active ? `drop-shadow(0 0 3px ${color})` : '');
  } else {
    // No section / no child color → restore the SVG's intrinsic look.
    paintFill(rig, rig.origFill, '', '');
  }
}

/**
 * Where a fader's knob is drawn. Speed faders show the current multiplier
 * (snapped to its step / the 1× dead zone, following speed changes made
 * elsewhere) instead of the raw position — the hardware has no motor faders,
 * so the twin is where the snapped value is visible.
 */
function knobValue(id: string): number {
  const mapping = getChild(id)?.mapping;
  if (mapping?.type === 'speed') return speedToFader(engineStore.speedMultiplier, mapping.speedMode ?? 'continuous');
  if (mapping?.type === 'master-dimmer') return engineStore.masterLevel;
  return faderValues.value.get(id) ?? 0;
}

function applyKnob(id: string) {
  const rig = rigs.get(id);
  if (!rig || rig.kind !== 'slider') return;
  const v = knobValue(id);
  const isSpeed = getChild(id)?.mapping.type === 'speed';
  rig.readout.textContent = isSpeed ? formatSpeed(engineStore.speedMultiplier) : '';
  const targetTop = rig.rangeTopY + (1 - v) * (rig.rangeBottomY - rig.rangeTopY - rig.knobHeight);
  const dy = targetTop - rig.knobOriginY;
  rig.knob.setAttribute('transform', `translate(0 ${dy.toFixed(2)})`);
}

const SELECTED_OUTLINE_ID = 'pm-selected-control-outline';

/**
 * Outline around the selected pad / fader (edit mode): a solid primary
 * stroke like the canvas selection ring, so it reads differently from the
 * dashed section box. Drawn as its own rect because the pad's inline
 * glow filter would hide a CSS filter on the element itself.
 */
function applySelectionHighlight() {
  const svg = host.value?.querySelector('svg') as SVGSVGElement | null;
  if (!svg) return;
  let rect = svg.getElementById(SELECTED_OUTLINE_ID) as SVGRectElement | null;

  const id = props.editMode && isSelectedTwin.value ? store.selectedControlId : null;
  const rig = id ? rigs.get(id) : undefined;
  const bb = rig ? (rig.kind === 'button' ? rig.el : rig.group).getBBox() : null;
  if (!bb || (bb.width === 0 && bb.height === 0)) { rect?.remove(); return; }

  if (!rect) {
    rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.id = SELECTED_OUTLINE_ID;
    rect.setAttribute('fill', 'none');
    rect.setAttribute('pointer-events', 'none');
    rect.style.stroke = 'var(--primary)';
  }
  // Always on top of labels, flash icons and the section box.
  svg.appendChild(rect);

  // Constant on-screen thickness regardless of the twin's zoom.
  const vbW = svg.viewBox?.baseVal?.width || svg.clientWidth;
  const scale = svg.clientWidth > 0 ? vbW / svg.clientWidth : 1;
  const pad = 2 * scale;
  rect.setAttribute('x', (bb.x - pad).toString());
  rect.setAttribute('y', (bb.y - pad).toString());
  rect.setAttribute('width', (bb.width + pad * 2).toString());
  rect.setAttribute('height', (bb.height + pad * 2).toString());
  rect.setAttribute('rx', (1.5 * scale).toString());
  rect.setAttribute('stroke-width', (2 * scale).toString());
}

// The section to draw a bounding box around. Highlights in two cases:
//  (a) mapping mode → the section being mapped
//  (b) section is "selected" in the sidebar (selectedSectionId set)
function activeHighlightSectionId(): string | null {
  if (!props.editMode) return null;
  if (store.sectionMappingMode) return store.sectionMappingMode;
  if (store.selectedSectionId) return store.selectedSectionId;
  return null;
}

const SECTION_BBOX_ID = 'section-hl-bbox';

function applySectionBoundingBox() {
  const svg = host.value?.querySelector('svg') as SVGSVGElement | null;
  if (!svg) return;
  let rect = svg.getElementById(SECTION_BBOX_ID) as SVGRectElement | null;

  const sectionId = activeHighlightSectionId();
  const page = store.activePage;
  const sec = sectionId ? page?.sections?.find(s => s.id === sectionId) : null;
  if (!sec) { rect?.remove(); return; }

  // Collect bboxes of section-member rigs that live in this twin.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let count = 0;
  for (const m of sec.members) {
    if (m.widgetId !== props.widget.id || !m.controlId) continue;
    const rig = rigs.get(m.controlId);
    if (!rig) continue;
    const el = rig.kind === 'button' ? rig.el : rig.group;
    const bb = el.getBBox();
    if (bb.width === 0 && bb.height === 0) continue;
    minX = Math.min(minX, bb.x);
    minY = Math.min(minY, bb.y);
    maxX = Math.max(maxX, bb.x + bb.width);
    maxY = Math.max(maxY, bb.y + bb.height);
    count++;
  }

  if (count === 0) { rect?.remove(); return; }

  if (!rect) {
    rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.id = SECTION_BBOX_ID;
    rect.setAttribute('fill', 'none');
    rect.setAttribute('stroke', '#facc15');
    rect.setAttribute('pointer-events', 'none');
    rect.setAttribute('rx', '2');
    rect.setAttribute('ry', '2');
    svg.appendChild(rect);
  }

  const vbW = svg.viewBox?.baseVal?.width || svg.clientWidth;
  const scale = svg.clientWidth > 0 ? vbW / svg.clientWidth : 1;
  const pad = 2.5 * scale;
  rect.setAttribute('x', (minX - pad).toString());
  rect.setAttribute('y', (minY - pad).toString());
  rect.setAttribute('width', (maxX - minX + pad * 2).toString());
  rect.setAttribute('height', (maxY - minY + pad * 2).toString());
  rect.setAttribute('stroke-width', (1.5 * scale).toString());
  rect.setAttribute('stroke-dasharray', `${3 * scale} ${2 * scale}`);
  rect.setAttribute('stroke-opacity', '0.9');
}

function applyAllSectionHighlights() {
  applySectionBoundingBox();
}

// ── Pointer → SVG-space coordinate ─────────────────────────────────────────
/**
 * Maps a pointer's clientY onto the fader track in SVG coords. Measured via the
 * track's bounding rect rather than `getScreenCTM()`: WebKit (Safari / Tauri)
 * ignores the live canvas' CSS `translate + scale` in the CTM, which put every
 * mouse position above the track and pinned the knob to the top.
 */
function clientYToSvg(rig: SliderRig, clientY: number): number {
  const rect = rig.range.getBoundingClientRect();
  if (rect.height <= 0) return rig.rangeTopY;
  const svgPerPx = (rig.rangeBottomY - rig.rangeTopY) / rect.height;
  return rig.rangeTopY + (clientY - rect.top) * svgPerPx;
}

function valueFromSvgY(rig: SliderRig, svgY: number): number {
  const usableTop = rig.rangeTopY;
  const usableBottom = rig.rangeBottomY - rig.knobHeight;
  return 1 - Math.max(0, Math.min(1, (svgY - usableTop) / (usableBottom - usableTop)));
}

// ── Setup / teardown ────────────────────────────────────────────────────────
function teardown() {
  for (const fn of cleanupFns) fn();
  cleanupFns.length = 0;
  rigs.clear();
}

async function setup() {
  teardown();
  await nextTick();
  const def = definition.value;
  const svg = host.value?.querySelector('svg') as SVGSVGElement | null;
  if (!def || !svg) return;
  // Make the SVG capture pointer events (parent class sets pointer-events: auto).
  svg.style.pointerEvents = 'auto';

  for (const ctrl of def.controls) {
    if (!ctrl.svgId) continue;
    const el = svg.querySelector(`[id="${cssEscape(ctrl.svgId)}"]`) as SVGGraphicsElement | null;
    if (!el) continue;

    if (ctrl.type === 'button') wireButton(ctrl, el, svg);
    else if (ctrl.type === 'slider') wireSlider(ctrl, el as SVGGElement);
  }

  applySelectionHighlight();
  applyAllSectionHighlights();
}

function cssEscape(s: string): string {
  // Minimal escape for IDs starting with digits (we'd already prefixed with _)
  // Keep CSS.escape if available, fall back to identity.
  // Wrapped in template since we use [id="..."] selector with quotes.
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Where the label sits relative to the control:
 * - Pads / scene-row buttons are large enough to fit text inside.
 * - Tiny utility buttons (track / scene side / shift) get the label below.
 */
function pickLabelPosition(ctrl: ControllerControl): 'inside' | 'below' {
  return ctrl.rect.w >= 25 && ctrl.rect.h >= 14 ? 'inside' : 'below';
}

/**
 * Label content for a control. Only surfaces a label when something is
 * actually bound — the definition's default ("Pad 0,0") is not shown so
 * unbound buttons stay clean. Manual child-label override is honored.
 */

function resolveLabelText(controlId: string, _ctrl: ControllerControl): string {
  return pad.labelFor(controlId);
}

interface LabelMetrics {
  fontSize: number;
  lineHeight: number;
  maxLines: number;
  maxWidth: number;
}

function labelMetrics(ctrl: ControllerControl, position: 'inside' | 'below'): LabelMetrics {
  if (position === 'inside') {
    const fontSize = Math.min(ctrl.rect.h * 0.45, 7);
    const lineHeight = fontSize * 1.05;
    // How many full lines fit within the pad (with 2 SVG units of padding).
    const maxLines = Math.max(1, Math.floor((ctrl.rect.h - 2) / lineHeight));
    return { fontSize, lineHeight, maxLines, maxWidth: ctrl.rect.w - 2 };
  }
  // Below: small single line, allowed to spill slightly beyond the pad width.
  return { fontSize: 3.5, lineHeight: 4, maxLines: 1, maxWidth: ctrl.rect.w + 6 };
}

/**
 * Greedy word-wrap. Returns at most `maxLines` lines; the last line gets an
 * ellipsis if more text was dropped or a single line is still wider than
 * maxWidth (long unbreakable word).
 */
function wrapLines(text: SVGTextElement, raw: string, maxWidth: number, maxLines: number): string[] {
  const words = raw.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    const candidate = current ? current + ' ' + w : w;
    text.textContent = candidate;
    let len = 0;
    try { len = text.getComputedTextLength(); } catch { return [raw]; }
    if (len <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);

  const truncated = lines.length > maxLines;
  if (truncated) lines.length = maxLines;

  // Ellipsize any line that's wider than maxWidth, plus the last line when
  // text was dropped due to maxLines.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const needsEllipsis = truncated && i === lines.length - 1;
    text.textContent = line;
    let w = 0;
    try { w = text.getComputedTextLength(); } catch { continue; }
    if (w <= maxWidth && !needsEllipsis) continue;
    let lo = 0, hi = line.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      text.textContent = line.slice(0, mid) + '…';
      let mw = 0;
      try { mw = text.getComputedTextLength(); } catch { break; }
      if (mw <= maxWidth) lo = mid;
      else hi = mid - 1;
    }
    lines[i] = lo === 0 ? '…' : line.slice(0, lo) + '…';
  }
  return lines;
}

function layoutLabel(
  text: SVGTextElement,
  raw: string,
  metrics: LabelMetrics,
  cx: number,
  cy: number,
  centerVertically: boolean,
) {
  while (text.firstChild) text.removeChild(text.firstChild);
  text.textContent = '';
  if (!raw) return;

  const lines = wrapLines(text, raw, metrics.maxWidth, metrics.maxLines);
  text.textContent = '';
  text.setAttribute('dominant-baseline', centerVertically ? 'central' : 'hanging');

  // First-line y so that the block of lines is centered around cy (inside)
  // or starts at cy (below). lineHeight is between baselines.
  const firstY = centerVertically
    ? cy - ((lines.length - 1) * metrics.lineHeight) / 2
    : cy;

  const NS = 'http://www.w3.org/2000/svg';
  for (let i = 0; i < lines.length; i++) {
    const tspan = document.createElementNS(NS, 'tspan');
    tspan.setAttribute('x', cx.toString());
    tspan.setAttribute('y', (firstY + i * metrics.lineHeight).toString());
    tspan.textContent = lines[i]!;
    text.appendChild(tspan);
  }
}

function applyButtonLabel(id: string) {
  const rig = rigs.get(id);
  if (!rig || rig.kind !== 'button' || !rig.labelEl) return;
  const ctrl = getControl(id);
  if (!ctrl) return;
  const raw = resolveLabelText(id, ctrl);
  // Wrapping measures text in the DOM: only redo it when the text changed.
  if (rig.labelText === raw) return;
  rig.labelText = raw;
  const metrics = labelMetrics(ctrl, rig.labelPosition);
  const cx = ctrl.rect.x + ctrl.rect.w / 2;
  if (rig.labelPosition === 'inside') {
    layoutLabel(rig.labelEl, raw, metrics, cx, ctrl.rect.y + ctrl.rect.h / 2, true);
  } else {
    layoutLabel(rig.labelEl, raw, metrics, cx, ctrl.rect.y + ctrl.rect.h + 4, false);
  }
  // Not rendered yet (hidden twin → zero text width): the wrap is a guess, so lay it out again next time.
  if (raw && measuredWidth(rig.labelEl) === 0) rig.labelText = undefined;
}

/** Rendered text width, 0 when the text is not laid out (or measuring is unsupported). */
function measuredWidth(text: SVGTextElement): number {
  try { return text.getComputedTextLength(); } catch { return 0; }
}

// Lucide Zap icon path (24×24 viewbox)
const ZAP_PATH = 'M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z';

function createFlashIcon(ctrl: ControllerControl, svg: SVGSVGElement): SVGPathElement {
  const NS = 'http://www.w3.org/2000/svg';
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', ZAP_PATH);
  // Scale Lucide 24×24 path to fit ~35% of the smaller button dimension, placed bottom-right
  const iconSize = Math.min(ctrl.rect.w, ctrl.rect.h) * 0.38;
  const scale = iconSize / 24;
  // Position so icon sits in bottom-right corner with small margin
  const margin = iconSize * 0.1;
  const x = ctrl.rect.x + ctrl.rect.w - iconSize - margin;
  const y = ctrl.rect.y + ctrl.rect.h - iconSize - margin;
  path.setAttribute('transform', `translate(${x} ${y}) scale(${scale})`);
  path.setAttribute('fill', '#facc15');
  path.setAttribute('opacity', '0.9');
  path.setAttribute('pointer-events', 'none');
  svg.appendChild(path);
  return path;
}

/** Long-press bar: a thin rect along the pad's bottom edge, width = progress. */
function createProgressBar(ctrl: ControllerControl, svg: SVGSVGElement): SVGRectElement {
  const NS = 'http://www.w3.org/2000/svg';
  const rect = document.createElementNS(NS, 'rect');
  const h = Math.max(0.8, ctrl.rect.h * 0.08);
  rect.setAttribute('x', ctrl.rect.x.toString());
  rect.setAttribute('y', (ctrl.rect.y + ctrl.rect.h - h).toString());
  rect.setAttribute('height', h.toString());
  rect.setAttribute('width', '0');
  rect.setAttribute('fill', 'rgba(255,255,255,0.85)');
  rect.setAttribute('pointer-events', 'none');
  svg.appendChild(rect);
  return rect;
}

function applyProgressBar(id: string, nowMs: number) {
  const rig = rigs.get(id);
  if (!rig || rig.kind !== 'button' || !rig.progressEl) return;
  const progress = longPressProgress(padKey(id), nowMs);
  // Idle bars stay untouched; a bar that was showing is reset to 0 once.
  if (progress === null && !rig.progressShown) return;
  const ctrl = getControl(id);
  rig.progressShown = !!ctrl && progress !== null;
  rig.progressEl.setAttribute('width', ctrl && progress !== null ? (ctrl.rect.w * progress).toString() : '0');
}

// ── Animation: blink / pulse looks and long-press bars ─────────────────────
let raf = 0;
/** Pads whose look moves right now (animated active look, or a pending long press). */
function animatedPads(): string[] {
  const ids: string[] = [];
  for (const [id, rig] of rigs) {
    if (rig.kind !== 'button') continue;
    if (hasPendingLongPress(padKey(id)) || (isPadActive(id) && isAnimatedLook(padAppearance(id)))) ids.push(id);
  }
  return ids;
}
function animate() {
  raf = 0;
  // Only animated pads are repainted; their slot is a map lookup, LED writes are deduped (quantized level).
  const ids = animatedPads();
  const now = performance.now();
  for (const id of rigs.keys()) applyProgressBar(id, now);
  for (const id of ids) { applyButtonFill(id); sendLedFeedback(id); }
  if (ids.length > 0) raf = requestAnimationFrame(animate);
}
/** Starts the loop if anything animates (idempotent). */
function kickAnimation() {
  if (!raf) raf = requestAnimationFrame(animate);
}
onUnmounted(() => cancelAnimationFrame(raf));

function applyFlashIcon(id: string) {
  const rig = rigs.get(id);
  if (!rig || rig.kind !== 'button') return;
  const flash = isFlashControl(id);
  if (flash && !rig.flashIconEl) {
    const svg = host.value?.querySelector('svg') as SVGSVGElement | null;
    const ctrl = getControl(id);
    if (svg && ctrl) {
      rig.flashIconEl = createFlashIcon(ctrl, svg);
    }
  } else if (!flash && rig.flashIconEl) {
    rig.flashIconEl.remove();
    rig.flashIconEl = undefined;
  }
}

function createButtonLabel(ctrl: ControllerControl, svg: SVGSVGElement, position: 'inside' | 'below'): SVGTextElement {
  const NS = 'http://www.w3.org/2000/svg';
  const text = document.createElementNS(NS, 'text');
  const cx = ctrl.rect.x + ctrl.rect.w / 2;
  text.setAttribute('x', cx.toString());
  text.setAttribute('text-anchor', 'middle');
  text.setAttribute('pointer-events', 'none');
  text.style.fontFamily = 'system-ui, -apple-system, sans-serif';
  text.style.fontWeight = '500';
  text.style.fill = 'rgba(255,255,255,0.85)';
  text.style.userSelect = 'none';
  if (position === 'inside') {
    const cy = ctrl.rect.y + ctrl.rect.h / 2;
    text.setAttribute('y', cy.toString());
    text.setAttribute('dominant-baseline', 'central');
    text.style.fontSize = `${Math.min(ctrl.rect.h * 0.45, 7).toFixed(2)}px`;
  } else {
    const cy = ctrl.rect.y + ctrl.rect.h + 4;
    text.setAttribute('y', cy.toString());
    text.setAttribute('dominant-baseline', 'hanging');
    text.style.fontSize = '3.5px';
  }
  svg.appendChild(text);
  return text;
}

function wireButton(ctrl: ControllerControl, el: SVGGraphicsElement, svg: SVGSVGElement) {
  el.style.cursor = 'pointer';
  const origFill = readFill(el);
  const labelPosition = pickLabelPosition(ctrl);
  const labelEl = createButtonLabel(ctrl, svg, labelPosition);
  const progressEl = createProgressBar(ctrl, svg);
  rigs.set(ctrl.id, { kind: 'button', el, origFill, labelEl, labelPosition, progressEl });
  applyButtonLabel(ctrl.id);
  applyButtonFill(ctrl.id);
  applyFlashIcon(ctrl.id);

  const onDown = (e: PointerEvent) => {
    if (props.editMode) return;
    e.stopPropagation();
    try { el.setPointerCapture(e.pointerId); } catch { /* noop */ }
    setPressed(ctrl.id, true);
    padPress(ctrl.id);
    liveBus.dispatch('widget.trigger', {
      pageId: props.pageId, widgetId: props.widget.id, active: true, controlId: ctrl.id,
    });
    repaint.schedule('fill');
  };
  const onUp = (e: PointerEvent) => {
    if (props.editMode) return;
    e.stopPropagation();
    if (!pressedControls.value.has(ctrl.id)) return;
    setPressed(ctrl.id, false);
    padRelease(ctrl.id);
    liveBus.dispatch('widget.trigger', {
      pageId: props.pageId, widgetId: props.widget.id, active: false, controlId: ctrl.id,
    });
    repaint.schedule('fill');
  };
  const onClick = (e: MouseEvent) => {
    if (!props.editMode) return;
    e.stopPropagation();

    // Mapping mode: toggle section membership for this control.
    if (store.sectionMappingMode) {
      const page = store.activePage;
      const sec = page?.sections?.find(s => s.id === store.sectionMappingMode);
      if (sec && store.activePageId) {
        const isMember = sec.members.some(m => m.widgetId === props.widget.id && m.controlId === ctrl.id);
        const next = isMember
          ? sec.members.filter(m => !(m.widgetId === props.widget.id && m.controlId === ctrl.id))
          : [...sec.members, { widgetId: props.widget.id, controlId: ctrl.id }];
        history.execute(new SetSectionMembersCommand(store.activePageId, sec.id, next));
      }
      return;
    }

    store.selectedWidgetIds = new Set([props.widget.id]);
    const inSec = sectionFor(ctrl.id);
    const alreadyIsolated = !!inSec && store.isolatedSectionId === inSec.sectionId;

    if (inSec && !alreadyIsolated) {
      store.selectedControlId = null;
      store.selectedSectionId = inSec.sectionId;
    } else {
      store.selectedControlId = ctrl.id;
      store.selectedSectionId = null;
      store.isolatedSectionId = null;
    }
  };

  const onDblClick = (e: MouseEvent) => {
    if (!props.editMode) return;
    e.stopPropagation();
    const inSec = sectionFor(ctrl.id);
    if (inSec) store.isolatedSectionId = inSec.sectionId;
    store.selectedWidgetIds = new Set([props.widget.id]);
    store.selectedControlId = ctrl.id;
    store.selectedSectionId = null;
  };

  el.addEventListener('pointerdown',  onDown);
  el.addEventListener('pointerup',    onUp);
  el.addEventListener('pointerleave', onUp);
  el.addEventListener('click',        onClick);
  el.addEventListener('dblclick',     onDblClick);
  cleanupFns.push(() => {
    el.removeEventListener('pointerdown',  onDown);
    el.removeEventListener('pointerup',    onUp);
    el.removeEventListener('pointerleave', onUp);
    el.removeEventListener('click',        onClick);
    el.removeEventListener('dblclick',     onDblClick);
    el.style.fill = origFill;
    el.style.opacity = '';
    el.style.filter = '';
    el.style.cursor = '';
    labelEl.remove();
    progressEl.remove();
    const rig2 = rigs.get(ctrl.id);
    if (rig2?.kind === 'button') rig2.flashIconEl?.remove();
  });
}

/** Small text centered just above a fader's track; empty unless the fader shows a value. */
function createFaderReadout(group: SVGGElement, rangeBox: DOMRect): SVGTextElement {
  const NS = 'http://www.w3.org/2000/svg';
  const text = document.createElementNS(NS, 'text');
  text.setAttribute('x', (rangeBox.x + rangeBox.width / 2).toString());
  text.setAttribute('y', (rangeBox.y - 2.5).toString());
  text.setAttribute('text-anchor', 'middle');
  text.setAttribute('font-size', '7');
  text.setAttribute('font-family', 'ui-monospace, monospace');
  text.setAttribute('fill', '#ffffff');
  text.setAttribute('pointer-events', 'none');
  group.appendChild(text);
  cleanupFns.push(() => text.remove());
  return text;
}

function wireSlider(ctrl: ControllerControl, group: SVGGElement) {
  const knob  = group.querySelector('g[id^="knob"], g[id*="knob"]') as SVGGraphicsElement | null;
  const range = group.querySelector('rect[id^="range"], rect[id*="range"]') as SVGGraphicsElement | null;
  if (!knob || !range) return;

  // Measure once. getBBox returns local bounds; for top-level fader groups
  // with no group transform, those equal SVG-viewBox coords.
  const knobBox  = knob.getBBox();
  const rangeBox = range.getBBox();
  const rig: SliderRig = {
    kind: 'slider',
    group,
    knob,
    range,
    rangeTopY:    rangeBox.y,
    rangeBottomY: rangeBox.y + rangeBox.height,
    knobOriginY:  knobBox.y,
    knobHeight:   knobBox.height,
    readout:      createFaderReadout(group, rangeBox),
  };
  rigs.set(ctrl.id, rig);
  group.style.cursor = 'ns-resize';
  // Make sure the housing path receives pointer events even on transparent areas of the group
  // (children paths already do; nothing extra needed).

  // Initial position from current state
  applyKnob(ctrl.id);

  let activePointerId: number | null = null;
  const dispatchSlide = (v: number) => {
    liveBus.dispatch('widget.slide', {
      pageId: props.pageId, widgetId: props.widget.id, controlId: ctrl.id, value: v,
    });
  };
  const onMoveDoc = (e: PointerEvent) => {
    if (e.pointerId !== activePointerId) return;
    const v = valueFromSvgY(rig, clientYToSvg(rig, e.clientY));
    setFaderValue(ctrl.id, v);
    applyKnob(ctrl.id);
    const child = getChild(ctrl.id);
    if (child) applyMapping(child.mapping, true, mappingCtx(ctrl.id, v));
    dispatchSlide(v);
  };
  const onUpDoc = (e: PointerEvent) => {
    if (e.pointerId !== activePointerId) return;
    activePointerId = null;
    document.removeEventListener('pointermove', onMoveDoc);
    document.removeEventListener('pointerup',   onUpDoc);
    document.removeEventListener('pointercancel', onUpDoc);
  };

  const onDown = (e: PointerEvent) => {
    if (props.editMode) return;
    e.stopPropagation();
    activePointerId = e.pointerId;
    const v = valueFromSvgY(rig, clientYToSvg(rig, e.clientY));
    setFaderValue(ctrl.id, v);
    applyKnob(ctrl.id);
    const child = getChild(ctrl.id);
    if (child) applyMapping(child.mapping, true, mappingCtx(ctrl.id, v));
    dispatchSlide(v);
    document.addEventListener('pointermove',   onMoveDoc);
    document.addEventListener('pointerup',     onUpDoc);
    document.addEventListener('pointercancel', onUpDoc);
  };
  const onClick = (e: MouseEvent) => {
    if (!props.editMode) return;
    e.stopPropagation();

    if (store.sectionMappingMode) {
      const page = store.activePage;
      const sec = page?.sections?.find(s => s.id === store.sectionMappingMode);
      if (sec && store.activePageId) {
        const isMember = sec.members.some(m => m.widgetId === props.widget.id && m.controlId === ctrl.id);
        const next = isMember
          ? sec.members.filter(m => !(m.widgetId === props.widget.id && m.controlId === ctrl.id))
          : [...sec.members, { widgetId: props.widget.id, controlId: ctrl.id }];
        history.execute(new SetSectionMembersCommand(store.activePageId, sec.id, next));
      }
      return;
    }

    store.selectedWidgetIds = new Set([props.widget.id]);
    const inSec = sectionFor(ctrl.id);
    const alreadyIsolated = !!inSec && store.isolatedSectionId === inSec.sectionId;
    if (inSec && !alreadyIsolated) {
      store.selectedControlId = null;
      store.selectedSectionId = inSec.sectionId;
    } else {
      store.selectedControlId = ctrl.id;
      store.selectedSectionId = null;
    }
  };

  group.addEventListener('pointerdown', onDown);
  group.addEventListener('click',       onClick);
  cleanupFns.push(() => {
    group.removeEventListener('pointerdown', onDown);
    group.removeEventListener('click',       onClick);
    document.removeEventListener('pointermove',   onMoveDoc);
    document.removeEventListener('pointerup',     onUpDoc);
    document.removeEventListener('pointercancel', onUpDoc);
    knob.removeAttribute('transform');
    group.style.cursor = '';
  });
}

// ── Reactive sync into the SVG ─────────────────────────────────────────────
/**
 * One coalesced repaint per tick (ADR 0005 P0). A press changes the pressed
 * set, the section's active members, the selected preset and the button
 * runtime at once; each of those watchers only requests a part here, and a
 * single microtask pass repaints the buttons (fills + LEDs, labels / flash
 * icons only when requested). LED writes are diffed in `ledCache`.
 */
type RepaintPart = 'fill' | 'label';
const repaint = createCoalescedFlush<RepaintPart>((parts) => {
  const t0 = performance.now(); // [DEBUG-midi] dev perf probe
  const labels = parts.has('label');
  for (const [id, rig] of rigs) {
    if (rig.kind !== 'button') continue;
    applyButtonFill(id);
    if (labels) {
      applyButtonLabel(id);
      applyFlashIcon(id);
    }
    sendLedFeedback(id);
  }
  kickAnimation();
  dbgAdd('w:repaint', performance.now() - t0); // [DEBUG-midi]
});
onUnmounted(() => repaint.cancel());

// Held pads (pointer, hardware, remote) → fills + LEDs.
watch(pressedControls, () => repaint.schedule('fill'));

// Fader positions, the speed multiplier (speed faders) and fader mappings all move knobs / readouts.
watch([faderValues, () => engineStore.speedMultiplier, () => engineStore.masterLevel, () => props.widget.controllerChildren], () => {
  for (const id of rigs.keys()) {
    const rig = rigs.get(id);
    if (rig?.kind === 'slider') applyKnob(id);
  }
}, { deep: true });

// Color / label / actions of a child override changed → full repaint incl. labels.
watch(() => props.widget.controllerChildren, () => repaint.schedule('fill', 'label'), { deep: true });

// Section state changed (latching, membership / source, presets, mapping mode)
// → fills, labels and LEDs, so latched state shows even without a press event.
watch(
  [
    () => store.activeSectionMembers,
    () => store.activePage?.sections,
    () => engineStore.savedPresets,
    () => engineStore.selectedPresetId,
    () => store.sectionMappingMode,
    () => props.editMode,
  ],
  () => repaint.schedule('fill', 'label'),
  { deep: true },
);

// Button runtime changed (actions started / stopped, long press armed) → repaint.
watch(
  () => (definition.value?.controls ?? [])
    .filter(c => c.type === 'button')
    .map(c => `${isButtonActive(padKey(c.id), getChild(c.id)?.actions)}:${hasPendingLongPress(padKey(c.id))}`)
    .join(','),
  () => repaint.schedule('fill'),
);

watch(
  [() => props.editMode, () => store.selectedControlId, isSelectedTwin],
  () => applySelectionHighlight(),
);

watch(
  [
    () => store.sectionMappingMode,
    () => store.selectedSectionId,
    () => store.activePage?.sections,
    () => props.editMode,
  ],
  () => applyAllSectionHighlights(),
  { deep: true },
);

// ── Remote / physical input ────────────────────────────────────────────────
const offTrigger = onWidgetTrigger((pageId, widgetId, active, controlId) => {
  if (pageId !== props.pageId || widgetId !== props.widget.id || !controlId) return;
  setPressed(controlId, active);
});
onUnmounted(offTrigger);

const offSlide = onWidgetSlide((pageId, widgetId, value, _v2, controlId) => {
  if (pageId !== props.pageId || widgetId !== props.widget.id || !controlId) return;
  const rig = rigs.get(controlId);
  if (!rig || rig.kind !== 'slider') return;
  setFaderValue(controlId, value);
});
onUnmounted(offSlide);

/**
 * Driver of the bound controller instance, unwrapped from the store's
 * reactive Map so `status` stays a ref and MIDI handles are not proxied.
 */
const driver = computed(() => {
  const instanceId = props.widget.controllerInstanceId;
  const d = instanceId ? controllerStore.getBindingFor(instanceId) : null;
  return d ? toRaw(d) : null;
});

let offDriverInput: (() => void) | null = null;
function attachDriver() {
  detachDriver();
  // A new device starts dark: forget what was sent and resend every LED state.
  ledCache.reset();
  repaint.schedule('fill');
  const d = driver.value;
  if (!d) return;
  offDriverInput = d.onInput((ev: ControlInputEvent) => {
    // [DEBUG-midi] dev perf probe: time until the next macrotask (sync + Vue flush + repaint).
    if (ev.type === 'press') {
      const dbg = (globalThis as any).__pmMidi;
      const t0 = performance.now();
      if (dbg) { dbg.w = {}; setTimeout(() => { dbg.flushMs = Math.round(performance.now() - t0); }, 0); }
    }
    if (ev.type === 'press') {
      setPressed(ev.controlId, true);
      padPress(ev.controlId);
      liveBus.dispatch('widget.trigger', { pageId: props.pageId, widgetId: props.widget.id, active: true, controlId: ev.controlId });
      repaint.schedule('fill');
    } else if (ev.type === 'release') {
      setPressed(ev.controlId, false);
      padRelease(ev.controlId);
      liveBus.dispatch('widget.trigger', { pageId: props.pageId, widgetId: props.widget.id, active: false, controlId: ev.controlId });
      repaint.schedule('fill');
    } else if (ev.type === 'value' && ev.value !== undefined) {
      setFaderValue(ev.controlId, ev.value);
      const child = getChild(ev.controlId);
      if (child) applyMapping(child.mapping, true, mappingCtx(ev.controlId, ev.value));
      liveBus.dispatch('widget.slide', {
        pageId: props.pageId, widgetId: props.widget.id, controlId: ev.controlId, value: ev.value,
      });
    }
  });
}
function detachDriver() {
  if (offDriverInput) { offDriverInput(); offDriverInput = null; }
}

/** LED writes already on the device (only recorded once really sent to a connected driver). */
const ledCache = createLedFeedbackCache();

/** Sends a pad's current LED state to the hardware (deduped; no-op unless connected). */
function sendLedFeedback(controlId: string) {
  const t0 = performance.now(); // [DEBUG-midi] dev perf probe
  try {
    const state = ledFeedbackState(pad.ledColorFor(controlId), padLevel(controlId), isPadActive(controlId));
    ledCache.send(driver.value, controlId, state);
  } finally {
    dbgAdd('led', performance.now() - t0); // [DEBUG-midi]
  }
}
/** [DEBUG-midi] dev perf probe: accumulates ms per label into `__pmMidi.w` while a press is measured. */
function dbgAdd(label: string, ms: number) {
  const w = (globalThis as any).__pmMidi?.w;
  if (!w) return;
  const e = (w[label] ??= { n: 0, ms: 0 });
  e.n++; e.ms += ms;
}

// ── Lifecycle ──────────────────────────────────────────────────────────────
let offTwinState: (() => void) | null = null;
onMounted(async () => {
  attachDriver();
  offTwinState = registerTwinState({
    pageId: props.pageId,
    widgetId: props.widget.id,
    getPressed: () => Array.from(pressedControls.value),
    getFaderValues: () => Array.from(faderValues.value.entries()),
  });
  // Rigs exist only after setup: then send every LED once (an already connected driver fires no status change).
  await setup();
  repaint.schedule('fill');
});
onUnmounted(() => {
  teardown();
  detachDriver();
  offTwinState?.();
});
// New SVG → rewire, then repaint everything (fresh rigs have no label / fill cache).
watch(() => definition.value?.svg, async () => {
  await setup();
  repaint.schedule('fill', 'label');
});
// Re-attach when the bound instance or its driver object changes.
watch(driver, attachDriver);
// Connected (first connect, reconnect, replug): the device's LEDs are unknown → resend all.
watch(() => driver.value?.status.value, (status) => {
  if (status !== 'connected') return;
  ledCache.reset();
  repaint.schedule('fill');
});
</script>

<template>
  <div ref="host" class="w-full h-full relative overflow-hidden rounded" :class="editMode ? 'bg-neutral-900 border border-white/10' : ''">
    <div
      v-if="definition && definition.svg"
      class="absolute inset-0 svg-host"
      v-html="definition.svg"
    />
    <div
      v-else
      class="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground border border-dashed border-white/20"
    >
      <span v-if="widget.controllerKey">Missing: {{ widget.controllerKey }}</span>
      <span v-else>No controller selected</span>
    </div>
  </div>
</template>

<style scoped>
.svg-host :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
</style>

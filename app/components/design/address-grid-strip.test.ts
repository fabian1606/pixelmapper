/**
 * Address grid strip renderer: the DOM it builds and patches must equal what
 * the former per-cell Vue template rendered (kept here verbatim as the
 * reference, compiled at test time) for representative patches — packed
 * fixtures, gaps, overlaps, labels wrapping rows, selection, drag dimming
 * and the drag ghost incl. conflicts — also after incremental updates.
 */
import { describe, expect, it } from 'vitest';
import * as Vue from 'vue';
import { compile } from '@vue/compiler-dom';
import { CELL_H, CELL_W, buildUniverseCells, hasPatchConflict, type CellData, type GridFixture } from './address-grid-cells';
import { AddressGridStrip, type StripState } from './address-grid-strip';

/** The former strip markup of `AddressGrid.vue` (before the strip renderer), unchanged. */
const REFERENCE_TEMPLATE = `
<div data-strip>
            <div
              v-for="cell in cells"
              :key="cell.localAddr"
              class="relative shrink-0 overflow-visible"
              :class="cell.fixture ? 'cursor-grab' : ''"
              :style="{ width: CELL_W + 'px', height: CELL_H + 'px' }"
              :title="cell.fixture ? \`\${cell.fixture.name} — Ch \${cell.localAddr}\` : \`Ch \${cell.localAddr}\`"
            >
              <!-- Original Fixture Content (dimmed when dragging) -->
              <div
                class="absolute inset-0 z-0 transition-opacity"
                :class="dragFixture?.id === cell.fixture?.id && didDrag ? 'opacity-30' : 'opacity-100'"
              >
                <!-- Fixture background -->
                <div
                  v-if="cell.fixture"
                  class="absolute z-0"
                  :class="[
                    cell.isFirstInFixture ? 'left-px rounded-l-sm' : 'left-0',
                    cell.isLastInFixture ? 'right-px rounded-r-sm' : 'right-0',
                  ]"
                  :style="{
                    top: '1px',
                    bottom: '1px',
                    background: selection.has(cell.fixture.id)
                      ? 'rgba(251, 191, 36, 0.25)'
                      : '#2a2a2a',
                  }"
                />

                <!-- Selection border -->
                <div
                  v-if="cell.fixture && selection.has(cell.fixture.id)"
                  class="absolute z-10 pointer-events-none"
                  :class="[
                    cell.isFirstInFixture ? 'rounded-l-sm' : '',
                    cell.isLastInFixture ? 'rounded-r-sm' : '',
                  ]"
                  :style="{
                    top: '1px',
                    bottom: '1px',
                    left: '0',
                    right: '0',
                    borderTop: '1px solid rgb(251 191 36)',
                    borderBottom: '1px solid rgb(251 191 36)',
                    borderLeft: cell.isFirstInFixture ? '1px solid rgb(251 191 36)' : 'none',
                    borderRight: cell.isLastInFixture ? '1px solid rgb(251 191 36)' : 'none',
                  }"
                />

                <!-- Empty cell markers -->
                <template v-if="!cell.fixture">
                  <div class="absolute inset-0 border border-border/10" />
                  <span class="absolute top-0 left-0 px-1 pt-[3px] text-[7px] text-muted-foreground/30 leading-tight pointer-events-none select-none tabular-nums">
                    {{ cell.localAddr }}
                  </span>
                  <span
                    class="absolute left-0 right-0 text-center text-[7px] text-muted-foreground/20 leading-none pointer-events-none z-10 tabular-nums"
                    style="bottom: 4px"
                    :data-buf-idx="cell.bufIdx"
                  />
                </template>

                <!-- Fixture Name Label -->
                <div
                  v-if="cell.isLabelCell && cell.fixture"
                  class="absolute top-0 left-0 flex flex-col justify-start px-1 pointer-events-none z-10"
                  :style="{ width: cell.labelSpan * CELL_W + 'px', paddingTop: '3px' }"
                >
                  <span class="text-[8px] font-semibold text-white/90 leading-tight truncate">
                    {{ cell.fixture.name }}
                    <span v-if="cell.isFirstInFixture" class="font-normal text-white/50">
                      · {{ cell.fixture.fixtureType || cell.fixture.channels.length + 'ch' }} · {{ cell.fixture.localAddress }}
                    </span>
                  </span>
                </div>

                <!-- DMX Value Label -->
                <span
                  v-if="cell.fixture"
                  class="absolute left-0 right-0 text-center text-[7px] text-white/40 leading-none pointer-events-none z-10 tabular-nums"
                  style="bottom: 4px"
                  :data-buf-idx="cell.bufIdx"
                />
              </div>

              <!-- Overlapping channels -->
              <div
                v-if="cell.overlap"
                class="absolute inset-x-0 z-20 pointer-events-none border-y border-destructive bg-destructive/40"
                style="top: 1px; bottom: 1px"
                data-grid-overlap
              />
              <!-- Drag Ghost Overlay (NOT dimmed) -->
              <div
                v-if="isGhostCell(cell, universe)"
                class="absolute inset-0 z-30 rounded-sm"
                :class="ghostIsConflict ? 'bg-red-500/60' : 'bg-primary/60'"
              >
                <!-- Address Label (fully opaque, shadow) -->
                <div
                  v-if="cell.localAddr === dragPreviewLocal"
                  class="absolute -top-5 left-0 px-1 py-0.5 rounded shadow-[0_2px_8px_rgba(0,0,0,0.5)] text-[10px] font-bold z-50 whitespace-nowrap pointer-events-none border border-black/20"
                  :class="ghostIsConflict ? 'bg-red-600 text-white' : 'bg-primary text-primary-foreground'"
                >
                  {{ cell.localAddr }}
                </div>
              </div>
            </div>
</div>`;

/** Render function of the reference template (as the SFC compiler would produce it). */
const referenceRender = new Function('Vue', compile(REFERENCE_TEMPLATE, { mode: 'function' }).code)(Vue) as Vue.RenderFunction;

/** Inputs of the former template (the component state it read). */
interface ReferenceInput {
  cells: CellData<GridFixture>[];
  universe: number;
  selection: ReadonlySet<string | number>;
  dragFixture: GridFixture | null;
  didDrag: boolean;
  dragUniverse: number;
  dragPreviewLocal: number;
  ghostIsConflict: boolean;
}

/** The reference markup for `input`, rendered by Vue (normalized, see `normalize`). */
function renderReference(input: ReferenceInput): unknown {
  const host = document.createElement('div');
  const app = Vue.createApp({
    setup() {
      // Former `AddressGrid.isGhostCell`.
      const isGhostCell = (cell: CellData<GridFixture>, universe: number) => {
        if (!input.dragFixture || !input.didDrag || input.dragUniverse !== universe) return false;
        return cell.localAddr >= input.dragPreviewLocal && cell.localAddr < input.dragPreviewLocal + input.dragFixture.channels.length;
      };
      return { ...input, CELL_W, CELL_H, isGhostCell };
    },
    render: referenceRender,
  });
  // The `with (_ctx)` render of a runtime-compiled template probes symbols; not a template error.
  app.config.warnHandler = () => {};
  app.mount(host);
  const markup = normalize(host.firstElementChild!);
  app.unmount();
  return markup;
}

/** The strip renderer's live state for the same inputs (as `AddressGrid.vue` derives it). */
function stripState(input: ReferenceInput): StripState {
  const f = input.dragFixture;
  return {
    selection: input.selection,
    didDrag: input.didDrag,
    dragId: f?.id,
    ghost: f && input.didDrag
      ? { universe: input.dragUniverse, start: input.dragPreviewLocal, count: f.channels.length, conflict: input.ghostIsConflict }
      : null,
  };
}

/** Comparable form of a DOM subtree: tags, attributes (style parsed), text; comments and empty text dropped. */
function normalize(node: Node): unknown {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  const el = node as HTMLElement;
  const attrs: Record<string, unknown> = {};
  for (const a of Array.from(el.attributes)) attrs[a.name] = a.value;
  if (el.hasAttribute('style')) {
    const style: Record<string, string> = {};
    for (let i = 0; i < el.style.length; i++) {
      const prop = el.style.item(i);
      style[prop] = el.style.getPropertyValue(prop);
    }
    attrs.style = style;
  }
  const children = Array.from(el.childNodes)
    .filter(c => c.nodeType === Node.ELEMENT_NODE || (c.nodeType === Node.TEXT_NODE && c.textContent !== ''))
    .map(normalize);
  return { tag: el.tagName, attrs, children };
}

/** Minimal fixture with the derived universe / local address of the real class. */
class TestFixture implements GridFixture {
  name: string;
  fixtureType = '';
  constructor(public id: string | number, public channels: GridFixture['channels'], public startAddress: number) {
    this.name = `F${id}`;
  }
  get universe() { return Math.floor((this.startAddress - 1) / 512) + 1; }
  get localAddress() { return ((this.startAddress - 1) % 512) + 1; }
}

/** Fixture of `count` channels at global `start`. */
const fx = (id: string | number, count: number, start: number) =>
  new TestFixture(id, Array.from({ length: count }, () => ({})) as unknown as GridFixture['channels'], start);

/** Universe 2: packed RGB pixels, a typed 12-channel fixture wrapping a row, an overlap, a gap and a last-channel fixture. */
function scene() {
  const u = 512;
  const list = [fx(1, 3, u + 1), fx(2, 3, u + 4), fx(3, 12, u + 25), fx(4, 4, u + 40), fx(5, 4, u + 42), fx(6, 1, u + 512)];
  list[2]!.fixtureType = 'Wash 12ch';
  return list;
}

/** Base input: universe 2 of `scene()` at `perRow` cells per row, nothing selected or dragged. */
function input(fixtures: TestFixture[], perRow: number, extra: Partial<ReferenceInput> = {}): ReferenceInput {
  return {
    cells: buildUniverseCells(fixtures, 2, perRow),
    universe: 2,
    selection: new Set(),
    dragFixture: null,
    didDrag: false,
    dragUniverse: 0,
    dragPreviewLocal: 0,
    ghostIsConflict: false,
    ...extra,
  };
}

/** Expects the renderer's strip to equal the reference markup for `inp`. */
function expectSame(strip: AddressGridStrip, inp: ReferenceInput) {
  strip.update(inp.cells, inp.universe, stripState(inp));
  expect(normalize(strip.el)).toEqual(renderReference(inp));
}

/** A strip renderer on a fresh element with the same tag/attributes as the reference root. */
function newStrip() {
  const el = document.createElement('div');
  el.setAttribute('data-strip', '');
  return new AddressGridStrip(el);
}

describe('AddressGridStrip', () => {
  const fixtures = scene();
  const dragged = fixtures[0]!;
  const conflictAt = (local: number) => hasPatchConflict(fixtures, local, dragged.channels.length, dragged.id);
  /** Representative states (selection, drag before / past the threshold, ghost free / conflicting, after a drop). */
  const states: [string, Partial<ReferenceInput>][] = [
    ['idle', {}],
    ['selected', { selection: new Set([1, 3, 5]) }],
    ['pressed, not dragged', { dragFixture: dragged, dragUniverse: 2, dragPreviewLocal: 1 }],
    ['ghost free', { dragFixture: dragged, didDrag: true, dragUniverse: 2, dragPreviewLocal: 100, ghostIsConflict: conflictAt(100), selection: new Set([1]) }],
    ['ghost conflict', { dragFixture: dragged, didDrag: true, dragUniverse: 2, dragPreviewLocal: 26, ghostIsConflict: conflictAt(26) }],
    ['ghost in another universe', { dragFixture: dragged, didDrag: true, dragUniverse: 3, dragPreviewLocal: 26 }],
    ['after a drop (empty cells dimmed, as before)', { didDrag: true, selection: new Set([2]) }],
  ];

  for (const perRow of [30, 7]) {
    it(`renders like the former template from scratch (${perRow} per row)`, () => {
      for (const [, extra] of states) expectSame(newStrip(), input(fixtures, perRow, extra));
    }, 60_000);

    it(`patches incrementally to the same markup (${perRow} per row)`, () => {
      const strip = newStrip();
      for (const [, extra] of [...states, ...[...states].reverse()]) expectSame(strip, input(fixtures, perRow, extra));
    }, 60_000);
  }

  it('follows fixture moves, renames and a new row width', () => {
    const list = scene();
    const strip = newStrip();
    expectSame(strip, input(list, 30, { selection: new Set([3]) }));
    // Move fixture 1 onto the overlap, rename fixture 3 (in place), new width.
    list[0]!.startAddress = 512 + 41;
    list[2]!.name = 'Renamed';
    expectSame(strip, input(list, 30, { selection: new Set([3]) }));
    expectSame(strip, input(list, 13, { selection: new Set([3, 1]) }));
    list[2]!.fixtureType = '';
    expectSame(strip, input(list, 13, { selection: new Set([3, 1]) }));
    expectSame(strip, input([], 13));
  }, 60_000);

  it('maps event targets to cells and lists value labels in DOM order', () => {
    const strip = newStrip();
    const inp = input(scene(), 30, { dragFixture: dragged, didDrag: true, dragUniverse: 2, dragPreviewLocal: 100 });
    expect(strip.update(inp.cells, 2, stripState(inp))).toBe(true);
    const ghostLabel = strip.el.querySelector('.z-50')!;
    expect(strip.cellIndexOf(ghostLabel)).toBe(99);
    expect(strip.cellIndexOf(strip.el)).toBe(-1);
    expect(strip.cellAt(0)!.fixture?.id).toBe(1);
    expect(strip.labels.map(l => l.el)).toEqual(Array.from(strip.el.querySelectorAll('[data-buf-idx]')));
    expect(strip.labels.map(l => l.idx)).toEqual(inp.cells.map(c => c.bufIdx));
    // Same cells and state again: nothing to do, labels unchanged.
    expect(strip.update(inp.cells, 2, stripState(inp))).toBe(false);
  });
});

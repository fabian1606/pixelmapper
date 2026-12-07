/**
 * DOM renderer of one universe strip of the address grid (`AddressGrid.vue`).
 *
 * The strip's 512 channel cells are not Vue vnodes: Vue renders the strip
 * element without children and this class builds and patches the cells
 * directly (the "bypass reactivity" pattern of `architecture.md`). A cell is
 * cloned from prebuilt prototype nodes, and an update touches only the cells
 * whose static data (fixture, label, overlap) or live state (selection,
 * drag dimming, drag ghost) changed. The markup is exactly what the former
 * per-cell template produced (minus Vue's `<!--v-if-->` placeholders), see
 * `address-grid-strip.test.ts`.
 *
 * Cost per mounted row: one object per cell and its DOM nodes; no vnodes, no
 * per-cell reactive bindings, watchers or closures (events are delegated to
 * the strip by the component, see `cellIndexOf`).
 */
import { isReactive } from 'vue';
import { CELL_H, CELL_W, type CellData, type GridFixture } from './address-grid-cells';

// ── Live state ────────────────────────────────────────────────────────────

/** Ghost of a running drag (shown while the pointer moved past the threshold). */
export interface StripGhost {
  /** Universe of the dragged fixture. */
  universe: number;
  /** Local start address under the pointer. */
  start: number;
  /** Channel count of the dragged fixture. */
  count: number;
  /** The drop would conflict (red ghost). */
  conflict: boolean;
}

/** Live (non-structural) state of the grid, the same for every strip. */
export interface StripState {
  /** Ids shown as selected. */
  selection: ReadonlySet<string | number>;
  /** The pointer moved past the drag threshold since the last pointerdown. */
  didDrag: boolean;
  /** Id of the dragged fixture (`undefined` when none). */
  dragId: string | number | undefined;
  /** Drag ghost, or null when no drag is shown. */
  ghost: StripGhost | null;
}

/** One output value label: its element and its index into the DMX buffer. */
export interface ValueLabel {
  el: HTMLElement;
  idx: number;
}

// ── Markup constants (classes / colours of the former template) ──────────

const ROOT_CLASS = 'relative shrink-0 overflow-visible';
const INNER_CLASS = 'absolute inset-0 z-0 transition-opacity';
const SELECTED_BG = 'rgba(251, 191, 36, 0.25)';
const UNSELECTED_BG = '#2a2a2a';
const SELECTION_BORDER = '1px solid rgb(251 191 36)';
const GHOST_CLASS = 'absolute inset-0 z-30 rounded-sm';
const GHOST_LABEL_CLASS = 'absolute -top-5 left-0 px-1 py-0.5 rounded shadow-[0_2px_8px_rgba(0,0,0,0.5)] text-[10px] font-bold z-50 whitespace-nowrap pointer-events-none border border-black/20';
const VALUE_CLASS_EMPTY = 'absolute left-0 right-0 text-center text-[7px] text-muted-foreground/20 leading-none pointer-events-none z-10 tabular-nums';
const VALUE_CLASS_FIXTURE = 'absolute left-0 right-0 text-center text-[7px] text-white/40 leading-none pointer-events-none z-10 tabular-nums';

/** Live-state bits of one cell. */
const SELECTED = 1;
const DIMMED = 2;
const GHOST = 4;
const GHOST_LABEL = 8;
const CONFLICT = 16;

// ── Prototypes (cloned per cell) ─────────────────────────────────────────

/** Prebuilt nodes of one document, cloned instead of created per cell. */
interface Prototypes {
  root: HTMLDivElement;
  borderMarker: HTMLDivElement;
  addrMarker: HTMLSpanElement;
  emptyValue: HTMLSpanElement;
  fixtureValue: HTMLSpanElement;
  overlap: HTMLDivElement;
}

const prototypesByDocument = new WeakMap<Document, Prototypes>();

/** Element with a class (and optional inline style) created in `doc`. */
function element<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className: string, style?: Partial<CSSStyleDeclaration>): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  el.className = className;
  // Keys assigned in template order, as Vue's style patch does.
  if (style) for (const key in style) (el.style as unknown as Record<string, string>)[key] = style[key] as string;
  return el;
}

/** The prototypes of `doc`, built on first use. */
function prototypes(doc: Document): Prototypes {
  let p = prototypesByDocument.get(doc);
  if (p) return p;
  const root = element(doc, 'div', ROOT_CLASS, { width: `${CELL_W}px`, height: `${CELL_H}px` });
  root.appendChild(element(doc, 'div', `${INNER_CLASS} opacity-100`));
  const overlap = element(doc, 'div', 'absolute inset-x-0 z-20 pointer-events-none border-y border-destructive bg-destructive/40', { top: '1px', bottom: '1px' });
  overlap.setAttribute('data-grid-overlap', '');
  p = {
    root,
    borderMarker: element(doc, 'div', 'absolute inset-0 border border-border/10'),
    addrMarker: element(doc, 'span', 'absolute top-0 left-0 px-1 pt-[3px] text-[7px] text-muted-foreground/30 leading-tight pointer-events-none select-none tabular-nums'),
    emptyValue: element(doc, 'span', VALUE_CLASS_EMPTY, { bottom: '4px' }),
    fixtureValue: element(doc, 'span', VALUE_CLASS_FIXTURE, { bottom: '4px' }),
    overlap,
  };
  prototypesByDocument.set(doc, p);
  return p;
}

// ── Cell texts ───────────────────────────────────────────────────────────

/** Tooltip of a cell. */
function titleOf(cell: CellData<GridFixture>): string {
  return cell.fixture ? `${cell.fixture.name} — Ch ${cell.localAddr}` : `Ch ${cell.localAddr}`;
}

/** Detail text after the name on a fixture's first cell (' · RGB · 1'). */
function detailOf(fixture: GridFixture): string {
  return ` · ${fixture.fixtureType || fixture.channels.length + 'ch'} · ${fixture.localAddress}`;
}

// ── Cell entry ───────────────────────────────────────────────────────────

/** DOM nodes and last applied data of one cell. */
interface CellEntry {
  root: HTMLDivElement;
  inner: HTMLDivElement;
  /** Fixture background (fixture cells). */
  bg: HTMLDivElement | null;
  /** Selection border (selected fixture cells). */
  sel: HTMLDivElement | null;
  /** Value label (every cell). */
  value: HTMLSpanElement;
  /** Drag ghost overlay and its address label. */
  ghost: HTMLDivElement | null;
  ghostLabel: HTMLDivElement | null;
  /** Data the static markup was built from. */
  cell: CellData<GridFixture>;
  title: string;
  /** Name / detail texts of the label (fixtures are mutable in place). */
  name: string;
  detail: string;
  /** Live-state bits applied. */
  mask: number;
}

/** True when `cell` needs other static markup than `entry` shows. */
function staticChanged(entry: CellEntry, cell: CellData<GridFixture>): boolean {
  const prev = entry.cell;
  if (prev === cell) return false;
  if (prev.fixture !== cell.fixture || prev.isFirstInFixture !== cell.isFirstInFixture || prev.isLastInFixture !== cell.isLastInFixture
    || prev.isLabelCell !== cell.isLabelCell || prev.labelSpan !== cell.labelSpan || prev.overlap !== cell.overlap
    || prev.bufIdx !== cell.bufIdx || prev.localAddr !== cell.localAddr) return true;
  const f = cell.fixture;
  if (!f) return false;
  return entry.name !== f.name || (cell.isLabelCell && cell.isFirstInFixture && entry.detail !== detailOf(f));
}

// ── Strip renderer ───────────────────────────────────────────────────────

/**
 * Cells of one strip element. `update` brings the DOM to the given cells and
 * live state; `labels` lists the value labels in DOM order.
 */
export class AddressGridStrip {
  /** Value labels in DOM order (a new array whenever they changed). */
  labels: ValueLabel[] = [];
  private entries: CellEntry[] = [];
  private readonly cellIndex = new WeakMap<Node, number>();
  private readonly doc: Document;
  private readonly proto: Prototypes;
  /** Inputs of the last update (unchanged inputs skip the cell pass). */
  private lastCells: readonly CellData<GridFixture>[] | null = null;
  private lastSelection: ReadonlySet<string | number> | null = null;
  private lastDidDrag = false;
  private lastDragId: string | number | undefined = undefined;
  private lastGhost: StripGhost | null = null;

  constructor(readonly el: HTMLElement) {
    this.doc = el.ownerDocument;
    this.proto = prototypes(this.doc);
  }

  /** Cell data currently shown at `index`. */
  cellAt(index: number): CellData<GridFixture> | undefined {
    return this.entries[index]?.cell;
  }

  /** Index of the cell containing `target` (an event target inside the strip), or -1. */
  cellIndexOf(target: EventTarget | null): number {
    let node = target as Node | null;
    while (node && node.parentNode !== this.el) node = node.parentNode;
    return node ? (this.cellIndex.get(node) ?? -1) : -1;
  }

  /** Root element of the cell at `index`. */
  cellElement(index: number): HTMLElement | undefined {
    return this.entries[index]?.root;
  }

  /**
   * Brings the strip to `cells` (of `universe`) and the live `state`.
   * Returns true when the value labels changed (new `labels` array).
   */
  update(cells: readonly CellData<GridFixture>[], universe: number, state: StripState): boolean {
    const ghost = state.ghost && state.ghost.universe === universe ? state.ghost : null;
    const reactiveSelection = isReactive(state.selection);
    if (cells === this.lastCells && state.selection === this.lastSelection && !reactiveSelection
      && state.didDrag === this.lastDidDrag && state.dragId === this.lastDragId && sameGhost(ghost, this.lastGhost)) return false;
    const labelsChanged = this.syncStatic(cells);
    for (let i = 0; i < cells.length; i++) this.applyLive(this.entries[i]!, state, ghost);
    this.lastCells = cells;
    this.lastSelection = state.selection;
    this.lastDidDrag = state.didDrag;
    this.lastDragId = state.dragId;
    this.lastGhost = ghost;
    return labelsChanged;
  }

  // ── Static markup ──────────────────────────────────────────────────────

  /** Creates / rebuilds cells whose static data changed; true when labels changed. */
  private syncStatic(cells: readonly CellData<GridFixture>[]): boolean {
    if (cells === this.lastCells) return false;
    let changed = false;
    const entries = this.entries;
    // Cell count is fixed (512); handle a different length defensively.
    while (entries.length > cells.length) {
      entries.pop()!.root.remove();
      changed = true;
    }
    let fragment: DocumentFragment | null = null;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i]!;
      const entry = entries[i];
      if (!entry) {
        const created = this.createEntry(cell);
        this.cellIndex.set(created.root, i);
        entries.push(created);
        (fragment ??= this.doc.createDocumentFragment()).appendChild(created.root);
        changed = true;
      } else if (staticChanged(entry, cell)) {
        this.rebuildStatic(entry, cell);
        changed = true;
      } else {
        entry.cell = cell;
      }
    }
    if (fragment) this.el.appendChild(fragment);
    if (changed) this.labels = entries.map(e => ({ el: e.value, idx: e.cell.bufIdx }));
    return changed;
  }

  /** A new cell (root + dimming wrapper) with the static markup of `cell`. */
  private createEntry(cell: CellData<GridFixture>): CellEntry {
    const root = this.proto.root.cloneNode(true) as HTMLDivElement;
    const entry: CellEntry = {
      root,
      inner: root.firstChild as HTMLDivElement,
      bg: null,
      sel: null,
      value: null as unknown as HTMLSpanElement,
      ghost: null,
      ghostLabel: null,
      cell,
      title: '',
      name: '',
      detail: '',
      mask: 0,
    };
    this.fillStatic(entry, cell);
    return entry;
  }

  /** Replaces the static markup of an existing cell (root and wrapper stay, so class transitions run as before). */
  private rebuildStatic(entry: CellEntry, cell: CellData<GridFixture>) {
    entry.inner.replaceChildren();
    const overlap = entry.root.querySelector(':scope > [data-grid-overlap]');
    if (overlap) overlap.remove();
    entry.bg = null;
    entry.sel = null;
    entry.mask &= ~SELECTED;
    entry.cell = cell;
    this.fillStatic(entry, cell);
  }

  /** Writes the static markup of `cell` into an entry whose wrapper is empty. */
  private fillStatic(entry: CellEntry, cell: CellData<GridFixture>) {
    const { root, inner } = entry;
    const f = cell.fixture;
    root.className = f ? `${ROOT_CLASS} cursor-grab` : ROOT_CLASS;
    entry.title = titleOf(cell);
    root.title = entry.title;
    entry.name = f ? f.name : '';
    entry.detail = f && cell.isLabelCell && cell.isFirstInFixture ? detailOf(f) : '';
    const bufIdx = String(cell.bufIdx);
    if (f) {
      const bg = element(this.doc, 'div', `absolute z-0 ${cell.isFirstInFixture ? 'left-px rounded-l-sm' : 'left-0'} ${cell.isLastInFixture ? 'right-px rounded-r-sm' : 'right-0'}`,
        { top: '1px', bottom: '1px', background: UNSELECTED_BG });
      inner.appendChild(bg);
      entry.bg = bg;
      if (cell.isLabelCell) inner.appendChild(this.label(cell, f, entry.detail));
      entry.value = this.proto.fixtureValue.cloneNode() as HTMLSpanElement;
    } else {
      inner.appendChild(this.proto.borderMarker.cloneNode());
      const addr = this.proto.addrMarker.cloneNode() as HTMLSpanElement;
      addr.textContent = String(cell.localAddr);
      inner.appendChild(addr);
      entry.value = this.proto.emptyValue.cloneNode() as HTMLSpanElement;
    }
    entry.value.setAttribute('data-buf-idx', bufIdx);
    inner.appendChild(entry.value);
    if (cell.overlap) inner.after(this.proto.overlap.cloneNode());
  }

  /** Fixture name label of a label cell (name, plus type and address on the first cell). */
  private label(cell: CellData<GridFixture>, f: GridFixture, detail: string): HTMLDivElement {
    const box = element(this.doc, 'div', 'absolute top-0 left-0 flex flex-col justify-start px-1 pointer-events-none z-10',
      { width: `${cell.labelSpan * CELL_W}px`, paddingTop: '3px' });
    const text = element(this.doc, 'span', 'text-[8px] font-semibold text-white/90 leading-tight truncate');
    text.textContent = `${f.name} `;
    if (cell.isFirstInFixture) {
      const sub = element(this.doc, 'span', 'font-normal text-white/50');
      sub.textContent = detail;
      text.appendChild(sub);
    }
    box.appendChild(text);
    return box;
  }

  // ── Live state ─────────────────────────────────────────────────────────

  /** Applies selection, drag dimming and the drag ghost to one cell. */
  private applyLive(entry: CellEntry, state: StripState, ghost: StripGhost | null) {
    const cell = entry.cell;
    const f = cell.fixture;
    let mask = 0;
    if (f && state.selection.has(f.id)) mask |= SELECTED;
    // As the former template: `dragFixture?.id === cell.fixture?.id && didDrag`.
    if (state.didDrag && state.dragId === f?.id) mask |= DIMMED;
    if (ghost && cell.localAddr >= ghost.start && cell.localAddr < ghost.start + ghost.count) {
      mask |= GHOST;
      if (cell.localAddr === ghost.start) mask |= GHOST_LABEL;
      if (ghost.conflict) mask |= CONFLICT;
    }
    const diff = mask ^ entry.mask;
    if (diff === 0) return;
    entry.mask = mask;
    if (diff & SELECTED) this.applySelected(entry, (mask & SELECTED) !== 0);
    if (diff & DIMMED) entry.inner.className = `${INNER_CLASS} ${mask & DIMMED ? 'opacity-30' : 'opacity-100'}`;
    if (diff & (GHOST | GHOST_LABEL | CONFLICT)) this.applyGhost(entry, mask);
  }

  /** Fixture background colour and selection border of a fixture cell. */
  private applySelected(entry: CellEntry, selected: boolean) {
    if (!entry.bg) return;
    entry.bg.style.background = selected ? SELECTED_BG : UNSELECTED_BG;
    if (!selected) {
      entry.sel?.remove();
      entry.sel = null;
      return;
    }
    const { isFirstInFixture: first, isLastInFixture: last } = entry.cell;
    const sel = element(this.doc, 'div', ['absolute z-10 pointer-events-none', first ? 'rounded-l-sm' : '', last ? 'rounded-r-sm' : ''].filter(Boolean).join(' '), {
      top: '1px',
      bottom: '1px',
      left: '0',
      right: '0',
      borderTop: SELECTION_BORDER,
      borderBottom: SELECTION_BORDER,
      borderLeft: first ? SELECTION_BORDER : 'none',
      borderRight: last ? SELECTION_BORDER : 'none',
    });
    entry.bg.after(sel);
    entry.sel = sel;
  }

  /** Drag ghost overlay (blue / red) and its address label. */
  private applyGhost(entry: CellEntry, mask: number) {
    if (!(mask & GHOST)) {
      entry.ghost?.remove();
      entry.ghost = null;
      entry.ghostLabel = null;
      return;
    }
    const conflict = (mask & CONFLICT) !== 0;
    if (!entry.ghost) {
      entry.ghost = this.doc.createElement('div');
      entry.root.appendChild(entry.ghost);
    }
    entry.ghost.className = `${GHOST_CLASS} ${conflict ? 'bg-red-500/60' : 'bg-primary/60'}`;
    if (!(mask & GHOST_LABEL)) {
      entry.ghostLabel?.remove();
      entry.ghostLabel = null;
      return;
    }
    if (!entry.ghostLabel) {
      entry.ghostLabel = this.doc.createElement('div');
      entry.ghostLabel.textContent = String(entry.cell.localAddr);
      entry.ghost.appendChild(entry.ghostLabel);
    }
    entry.ghostLabel.className = `${GHOST_LABEL_CLASS} ${conflict ? 'bg-red-600 text-white' : 'bg-primary text-primary-foreground'}`;
  }
}

/** Equal drag ghosts (both null or same fields). */
function sameGhost(a: StripGhost | null, b: StripGhost | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.universe === b.universe && a.start === b.start && a.count === b.count && a.conflict === b.conflict;
}

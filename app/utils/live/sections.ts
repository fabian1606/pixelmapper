import type { LivePage, LiveSection, LiveWidget, SectionColorEntry, SectionMember, SectionSource } from './types';
import type { Preset } from '~/utils/engine/preset-types';
import { getControllerDefinition } from '~/utils/controllers/catalog';
import type { RecolorFixture } from '~/utils/live/preset-recolor';
import { colorNameFor, getPresetNaturalRGB, growColorVariants, type RGB } from '~/utils/live/color-utils';

export interface SectionResolveContext {
  savedPresets: Preset[];
  selectedPresetId: string | null;
  /** Live fixtures, so the natural preset color follows the fixture layout. */
  fixtures?: readonly RecolorFixture[];
  /** Number of section slots. Only used by 'color-variants'. */
  slotCount?: number;
  /** For 'color-variants' sections, the section's stored static color list. */
  storedColorVariants?: SectionColorEntry[];
  /** For 'selected-presets' sections, the section's ordered preset-ID list. */
  selectedPresetIds?: string[];
}

/** One resolved slot: which preset it binds to, plus an optional color override + label. */
export interface ResolvedSlot {
  preset: Preset;
  colorOverride?: RGB;
  /** When set, overrides the preset name as the button's displayed label. */
  label?: string;
}

/**
 * Resolve the dynamic list of slots a section is currently pointing at.
 * Returned order is the order section members will be assigned to.
 */
export function resolveSectionSource(source: SectionSource | string, ctx: SectionResolveContext): ResolvedSlot[] {
  // Backwards-compat: old projects may still carry the previous source name.
  const normalized: SectionSource = source === 'auto-color-variants' ? 'color-variants' : (source as SectionSource);
  switch (normalized) {
    case 'all-presets':
      // Top-level presets only — variants are surfaced via 'preset-variants'.
      // Overwrite presets are excluded; they replace a global function button.
      return ctx.savedPresets.filter(p => !p.basePresetId && p.type !== 'overwrite').map(preset => ({ preset }));
    case 'selected-presets': {
      // User-curated ordered list. Resolve each ID to a preset, dropping any
      // that no longer exist. Order is preserved as the user arranged it.
      const byId = new Map(ctx.savedPresets.map(p => [p.id, p]));
      const slots: ResolvedSlot[] = [];
      for (const id of ctx.selectedPresetIds ?? []) {
        const preset = byId.get(id);
        if (preset) slots.push({ preset });
      }
      return slots;
    }
    case 'preset-variants': {
      if (!ctx.selectedPresetId) return [];
      // Walk up to the root preset of the currently selected one so a variant
      // selector stays stable when the user picks one of its own variants.
      const byId = new Map(ctx.savedPresets.map(p => [p.id, p]));
      let rootId = ctx.selectedPresetId;
      let safety = 16;
      while (safety-- > 0) {
        const cur = byId.get(rootId);
        if (!cur?.basePresetId) break;
        rootId = cur.basePresetId;
      }
      const variants = ctx.savedPresets.filter(p => p.basePresetId === rootId && p.type !== 'overwrite');
      const root = byId.get(rootId);
      const list = root ? [root, ...variants] : variants;
      return list.map(preset => ({ preset }));
    }
    case 'color-variants': {
      // Static palette stored on the section. Slot 0 always mirrors the active
      // preset's natural RGB; other slots use their stored fixed RGB.
      const activeId = ctx.selectedPresetId;
      if (!activeId) return [];
      const active = ctx.savedPresets.find(p => p.id === activeId);
      if (!active) return [];
      const n = Math.max(0, ctx.slotCount ?? 0);
      if (n === 0) return [];
      const base = getPresetNaturalRGB(activeId, ctx.savedPresets, ctx.fixtures);
      // If no stored list yet, fall back to a freshly-generated palette so the
      // section is usable until the user (or a follow-up command) persists it.
      const entries = ctx.storedColorVariants && ctx.storedColorVariants.length > 0
        ? growColorVariants(ctx.storedColorVariants, n, base)
        : growColorVariants(undefined, n, base);
      return entries.map((entry, i) => {
        const rgb = entry ?? base;
        return {
          preset: active,
          colorOverride: rgb ?? undefined,
          label: i === 0 ? 'Preset' : (rgb ? colorNameFor(rgb) : `Slot ${i + 1}`),
        };
      });
    }
  }
  return [];
}

interface PositionedMember {
  member: SectionMember;
  y: number;
  x: number;
}

/** Controller definitions looked up during one ordering pass, keyed by controller key. */
type DefinitionCache = Map<string, ReturnType<typeof getControllerDefinition>>;

function memberPosition(member: SectionMember, page: LivePage, defs: DefinitionCache): PositionedMember | null {
  const widget = page.widgets.find(w => w.id === member.widgetId);
  if (!widget) return null;

  if (!member.controlId) {
    return { member, y: widget.gridY, x: widget.gridX };
  }

  // Twin sub-control: compute its in-grid offset from the controller SVG rect
  // so multiple members within the same twin order by their visual position.
  // The catalog lookup rebuilds the definition list, so it runs once per twin, not per member.
  let def: ReturnType<typeof getControllerDefinition> = null;
  if (widget.controllerKey) {
    if (!defs.has(widget.controllerKey)) defs.set(widget.controllerKey, getControllerDefinition(widget.controllerKey));
    def = defs.get(widget.controllerKey) ?? null;
  }
  const control = def?.controls.find(c => c.id === member.controlId);
  if (!def || !control) {
    return { member, y: widget.gridY, x: widget.gridX };
  }
  const dxCells = (control.rect.x / def.viewBox.w) * widget.gridW;
  const dyCells = (control.rect.y / def.viewBox.h) * widget.gridH;
  return { member, y: widget.gridY + dyCells, x: widget.gridX + dxCells };
}

/**
 * Return section members sorted by their effective canvas position
 * (row-major: top first, then left). Members whose widget no longer exists
 * are dropped silently — the source assignment skips them.
 *
 * Members within the same visual row (within ~0.5 grid cell vertical span)
 * are treated as one row so a slight Y-misalignment doesn't flip the order.
 */
export function orderedSectionMembers(section: LiveSection, page: LivePage): SectionMember[] {
  const positioned: PositionedMember[] = [];
  const defs: DefinitionCache = new Map();
  for (const m of section.members) {
    const p = memberPosition(m, page, defs);
    if (p) positioned.push(p);
  }
  const ROW_TOLERANCE = 0.5;
  positioned.sort((a, b) => {
    if (Math.abs(a.y - b.y) > ROW_TOLERANCE) return a.y - b.y;
    return a.x - b.x;
  });
  return positioned.map(p => p.member);
}

export interface SectionMembership {
  section: LiveSection;
  index: number;
  total: number;
}

/**
 * Find which section a given widget (or twin sub-control) belongs to, plus its
 * index in the ordered member list. Returns null if not part of any section.
 */
export function findSectionFor(
  page: LivePage,
  widgetId: string,
  controlId?: string,
): SectionMembership | null {
  if (!page.sections) return null;
  for (const section of page.sections) {
    const ordered = orderedSectionMembers(section, page);
    const index = ordered.findIndex(m => m.widgetId === widgetId && m.controlId === controlId);
    if (index !== -1) {
      return { section, index, total: ordered.length };
    }
  }
  return null;
}

/**
 * Convenience: same as findSectionFor but matches a widget's index inside its
 * section. Returns null if no membership.
 */
export function memberKey(m: SectionMember): string {
  return m.controlId ? `${m.widgetId}::${m.controlId}` : m.widgetId;
}

/** Human-readable label per section source (used when a section has no name). */
export const SECTION_SOURCE_LABELS: Record<SectionSource, string> = {
  'all-presets': 'Presets',
  'selected-presets': 'Presets',
  'preset-variants': 'Variants of Active Preset',
  'color-variants': 'Color Variants',
};

/** Display name of a section: its user-given name, else its source label. */
export function sectionDisplayName(section: LiveSection): string {
  return section.name || SECTION_SOURCE_LABELS[section.source] || 'Section';
}

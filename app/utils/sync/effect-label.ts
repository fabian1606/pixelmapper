/**
 * Display name of an `Effect` for sync UI texts (conflict toast, version
 * history). Effects have no user-given name; they are identified by their
 * channel category and fixture set, e.g. "Intensity · 3 fixtures".
 *
 * Pure and defensive: works on raw snapshot JSON of any age.
 */

/** Category key → English label (mirrors `CHANNEL_CATEGORIES` without its icon imports). */
const CATEGORY_LABELS: Record<string, string> = {
  intensity: 'Intensity',
  color: 'Color',
  position: 'Position',
  beam: 'Beam',
  shaping: 'Shaping',
  effects: 'Effects',
  control: 'Control',
};

/** "Intensity · 3 fixtures"; unknown categories are capitalized, missing parts omitted. */
export function effectDisplayName(effect: Record<string, unknown> | null | undefined): string | undefined {
  if (!effect || typeof effect !== 'object') return undefined;
  const category = typeof effect.category === 'string' && effect.category
    ? CATEGORY_LABELS[effect.category] ?? effect.category.charAt(0).toUpperCase() + effect.category.slice(1)
    : undefined;
  const count = Array.isArray(effect.fixtureIds) ? effect.fixtureIds.length : undefined;
  const fixtures = count === undefined ? undefined : `${count} ${count === 1 ? 'fixture' : 'fixtures'}`;
  const parts = [category, fixtures].filter((p): p is string => !!p);
  return parts.length ? parts.join(' · ') : undefined;
}

/** True when the effect JSON contains a motion segment or texture with this id. */
export function effectContainsItem(effect: Record<string, unknown>, itemId: string): boolean {
  for (const layer of ['motion', 'texture'] as const) {
    const items = (effect[layer] as { items?: unknown } | undefined)?.items;
    if (!Array.isArray(items)) continue;
    if (items.some(i => i && typeof i === 'object' && String((i as { id?: unknown }).id) === itemId)) return true;
  }
  return false;
}

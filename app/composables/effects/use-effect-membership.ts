/**
 * Assign mode of the effect timeline: with the header's assign button on, a
 * canvas click adds fixtures to the assigned effect or removes them, instead
 * of changing the selection.
 *
 * - The assigned effect: the focused group (its element is selected), or the
 *   only group of the active layer. Without one the mode cannot start and
 *   switches itself off.
 * - Clicks follow the canvas selection rules (`resolveClickSelection`): a
 *   click works on the outermost sidebar group of the fixture, a
 *   double-click goes one level deeper (a fixture inside it). The first
 *   click applies right away; when a double-click follows, its step is
 *   undone and the deeper node is applied instead, so a double-click leaves
 *   one undo step.
 * - Joining: the fixtures leave their old effect of the same (category,
 *   layer); that effect is remembered per fixture. Leaving puts each fixture
 *   back there (re-created if it emptied meanwhile), see `assignMembers`.
 *   Only the edited layer changes; the fixtures' other layers and steps stay.
 * - Joining fixtures outside the fixture selection are added to it (the
 *   clicked group or fixture), so the next edit of the effect (which applies
 *   to its selected members) keeps them. The timeline selection survives
 *   that switch (the editor reducer carries a still-shown element over).
 * - The cursor badge (`hint`) tells before the click what joins or leaves;
 *   the canvas outlines members in the selection yellow and selected
 *   non-members nearly black (`outlines`).
 */
import { computed, watch } from 'vue';
import type { ComputedRef } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { liveFixtureByStringId } from '~/utils/engine/live-fixture-lookup';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useHistory } from '~/components/engine/composables/use-history';
import { assignMembers } from '~/utils/effects/effect-identity';
import type { Effect } from '~/utils/effects/types';
import { FixtureGroup } from '~/utils/engine/core/group';
import type { SceneNode } from '~/utils/engine/core/group';
import { effectMembersLabel } from '~/utils/engine/fixture-set-label';
import { buildSelectionPath, createDoubleClickTracker, resolveClickSelection } from '~/utils/engine/selection-logic';
import { useActiveEffect } from './use-active-effect';

type FixtureId = string | number;

/** Layer names (undo labels, cursor hint). */
const LAYER_NAMES = { motion: 'Motion', texture: 'Texture' } as const;

/** What a click on a fixture would do in assign mode. */
export interface MemberHint {
  /** True = the clicked group / fixture joins the effect, false = it leaves. */
  join: boolean;
  /** "Front → Motion · Back": what is clicked, and the effect. */
  label: string;
}

/** Public API. */
export interface EffectMembership {
  /** Effect assign mode would work on (focused group, else the layer's only group), or null. */
  candidate: ComputedRef<Effect | null>;
  /** Effect whose members canvas clicks change, or null (mode off). */
  target: ComputedRef<Effect | null>;
  /**
   * Canvas outlines of the mode: the target's members and the selected
   * fixtures outside it (ids as strings); empty lists while the mode is off.
   */
  outlines: ComputedRef<{ members: string[]; dimmed: string[] }>;
  /** What a click on `fixtureId` would do, or null (mode off). */
  hint(fixtureId: FixtureId): MemberHint | null;
  /** A click on `fixtureId` (one undo step); false when the mode is off. */
  toggle(fixtureId: FixtureId): boolean;
}

// ── Session state (module-wide: one canvas, one assign mode) ─────────────────

/** Drill context of the clicks (like a selection: the last clicked node). */
let context = new Set<FixtureId>();
/** Double-click detection per clicked fixture. */
const tracker = createDoubleClickTracker();
/** The last click's step, undone when a double-click replaces it. */
let lastClick: { version: number; selectedBefore: Set<FixtureId> } | null = null;

/** Forgets the click state (mode switched on or off). Origins stay (editor store). */
function resetClicks() {
  context = new Set();
  tracker.reset();
  lastClick = null;
}

/** Fixtures of a clicked node (a group: all its members). */
function nodeFixtures(node: SceneNode): FixtureId[] {
  return node instanceof FixtureGroup ? node.getAllFixtures().map(f => f.id) : [node.id];
}

export function useEffectMembership(): EffectMembership {
  const engineStore = useEngineStore();
  const editor = useEffectEditorStore();
  const active = useActiveEffect();
  const history = useHistory();

  const candidate = computed<Effect | null>(() => {
    const layer = editor.activeTab;
    if (layer === 'steps') return null;
    const f = active.focused.value;
    if (f && f.layer === layer) return f;
    const groups = active.groups.value[layer];
    return groups.length === 1 ? groups[0]! : null;
  });

  /** Mode on (header button) with the Select tool and no Reassign session running. */
  const target = computed<Effect | null>(() => {
    if (!editor.assigning || editor.activeTool !== 'select' || editor.reassign) return null;
    return candidate.value;
  });

  // Every start of the mode begins at the outermost groups again.
  watch(() => editor.assigning, () => resetClicks());

  const outlines = computed(() => {
    const effect = target.value;
    if (!effect) return { members: [], dimmed: [] };
    const members = effect.fixtureIds.map(String);
    const set = new Set(members);
    return { members, dimmed: active.fixtures.value.map(f => String(f.id)).filter(id => !set.has(id)) };
  });

  /** "Motion · Back" (or just "Motion" when the effect has exactly the selection). */
  const targetLabel = computed(() => {
    const effect = target.value;
    if (!effect || effect.layer === 'steps') return '';
    // The label names at most one fixture: look it up on demand (LAST fixture
    // with the id, as the id → name map built here before) instead of
    // mapping every fixture on each run. Reading the list keeps the tracking.
    const fixtures = engineStore.flatFixtures;
    const selected = new Set(active.fixtures.value.map(f => f.id));
    const nameOf = (id: FixtureId): string | undefined => {
      for (let i = fixtures.length - 1; i >= 0; i--) if (fixtures[i]!.id === id) return fixtures[i]!.name;
      return undefined;
    };
    const members = effectMembersLabel(effect.fixtureIds, selected, nameOf, engineStore.sceneNodes);
    return members ? `${LAYER_NAMES[effect.layer]} · ${members}` : LAYER_NAMES[effect.layer];
  });

  /** The model's fixture for a canvas id (the hit test may answer with strings). */
  function fixtureOf(fixtureId: FixtureId) {
    // The store's fixture index (same first match as the `String(id)` scan).
    return liveFixtureByStringId(engineStore, fixtureId) ?? null;
  }

  /** Node a click on `fixtureId` works on (group first, deeper on a double-click). */
  function clickedNode(fixtureId: FixtureId, isDouble: boolean): SceneNode | null {
    const fixture = fixtureOf(fixtureId);
    if (!fixture) return null;
    const path = buildSelectionPath(fixture as unknown as SceneNode, context);
    return resolveClickSelection(path, context, isDouble, false).targetNode;
  }

  /** True when every fixture of `ids` is a member of `effect`. */
  function allMembers(effect: Effect, ids: readonly FixtureId[]): boolean {
    return ids.every(id => effect.fixtureIds.includes(id));
  }

  function hint(fixtureId: FixtureId): MemberHint | null {
    const effect = target.value;
    if (!effect) return null;
    const node = clickedNode(fixtureId, false);
    if (!node) return null;
    return { join: !allMembers(effect, nodeFixtures(node)), label: `${node.name} → ${targetLabel.value}` };
  }

  function toggle(fixtureId: FixtureId): boolean {
    const effect = target.value;
    if (!effect || effect.layer === 'steps') return false;
    const fixture = fixtureOf(fixtureId);
    if (!fixture) return false;
    const isDouble = tracker.check(fixture.id, Date.now());

    // A double-click replaces the step of its first click (still the newest one).
    let selectedBefore = new Set(engineStore.selectedIds);
    if (isDouble && lastClick && history.version.value === lastClick.version) {
      history.undo();
      selectedBefore = lastClick.selectedBefore;
      engineStore.selectedIds = new Set(selectedBefore);
    }
    lastClick = null;

    const node = clickedNode(fixture.id, isDouble);
    if (!node) return false;
    context = new Set([node.id]);
    // The target may have changed with the undo above: read it again.
    const current = engineStore.effects.find(e => e.id === effect.id);
    if (!current) return false;
    const ids = nodeFixtures(node);
    const join = !allMembers(current, ids);
    const origins = editor.assignOrigins;
    const known = origins.get(current.id) ?? new Map<FixtureId, Effect>();
    const res = assignMembers(engineStore.effects, current.id, ids, join, known);
    if (!res || res.changes.length === 0) return true;

    const name = LAYER_NAMES[current.layer as 'motion' | 'texture'];
    engineStore.commitEffectChanges(res.changes, join ? `Add to ${name}` : `Remove from ${name}`);
    // Remember where joining fixtures came from; leaving ones are back home.
    for (const [f, from] of res.left) known.set(f, from);
    if (!join) for (const f of ids) known.delete(f);
    origins.set(current.id, known);

    // Joining fixtures outside the selection: the clicked node joins the selection.
    const selected = new Set(active.fixtures.value.map(f => String(f.id)));
    if (join && ids.some(id => !selected.has(String(id)))) {
      engineStore.selectedIds = new Set([...engineStore.selectedIds, node.id]);
    }
    lastClick = { version: history.version.value, selectedBefore };
    return true;
  }

  return { candidate, target, outlines, hint, toggle };
}

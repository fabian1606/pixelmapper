/**
 * Rows of a preset variant from the running state (overwrite of a variant,
 * "Create Variant"): the difference to the resolved base, as before, with
 * every layer slot that runs unchanged from an active assignment stored as
 * a `source` row (the variant links the layer instead of copying it).
 *
 * The diff alone cannot be linked: it only names the channels that differ
 * from the base, while `linkUnchangedLayerSlots` compares the whole slot.
 * So the link is decided on the full capture, and the linked slots replace
 * whatever the diff holds for them on those fixtures. A layer edited after
 * it was applied fails that comparison and stays inline (in the diff).
 *
 * Pure; runs on click only.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import type { Effect } from '~/utils/effects/types';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { extractCategories } from '~/components/engine/composables/use-presets';
import { linkUnchangedLayerSlots } from '~/components/engine/composables/preset-layer-links';
import { removeSlotFixtures, rowLayer } from '~/components/engine/composables/preset-slots';

/** Inputs of `variantCategories`. */
export interface VariantCaptureArgs {
  fixtures: Fixture[];
  effects: readonly Effect[];
  nodes: SceneNode[] | undefined;
  /** The variant's base, resolved. */
  resolvedBase: Preset;
  /** Active assignments (link candidates). */
  activeLayers: readonly LayerAssignment[];
  allPresets: readonly Preset[];
}

/** Variant rows: diff against the base, unchanged assignment slots as `source` rows. */
export function variantCategories(args: VariantCaptureArgs): PresetCategory[] {
  const diff = extractCategories(args.fixtures, args.effects, args.resolvedBase, args.nodes);
  if (args.activeLayers.length === 0) return diff;
  const full = extractCategories(args.fixtures, args.effects, null, args.nodes);
  const links = linkUnchangedLayerSlots(full, args.activeLayers, args.allPresets, args.fixtures).filter(r => r.source);
  let rows = diff;
  for (const link of links) {
    rows = removeSlotFixtures(rows, { layer: rowLayer(link), category: link.type }, new Set(link.fixtureIds.map(String)));
  }
  return [...rows, ...links];
}

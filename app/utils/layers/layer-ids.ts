/**
 * Stable ids of materialized layer effects (preset-layers plan §3.2).
 *
 * Re-applying the same layer on the same fixtures must give the same effect
 * id, so the effect list does not churn (`applyPresetEffects` keeps a
 * snapshot's id when it is free). Ids are opaque strings (ADR 0004 D6), so
 * a readable derived form is allowed: the layer preset id, the slot and a
 * hash of the (order-independent) target set. Element ids (segments,
 * textures) are prefixed with the effect id, so they stay unique across
 * effects when one layer is materialized on several targets.
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { EffectLayer } from '~/utils/effects/types';
import { idKey } from './category-channels';
import type { LayerFixtureId } from './types';

/** 32-bit FNV-1a hash of a string, as 8 hex digits. */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Hash of a fixture set (order and number/string form ignored). */
export function fixtureSetHash(fixtureIds: readonly LayerFixtureId[]): string {
  const keys = fixtureIds.map(idKey).sort();
  // Length-prefixed parts, so ids containing the separator cannot collide.
  let s = '';
  for (const k of keys) s += `${k.length}:${k};`;
  return fnv1a(s);
}

/** Effect id of a layer materialized on a target set. */
export function materializedEffectId(
  presetId: string,
  layer: EffectLayer,
  category: ChannelCategoryKey,
  fixtureIds: readonly LayerFixtureId[],
): string {
  return `layer:${presetId}:${layer}:${category}:${fixtureSetHash(fixtureIds)}`;
}

/** Element id inside a materialized effect. */
export function materializedElementId(effectId: string, elementId: string): string {
  return `${effectId}/${elementId}`;
}

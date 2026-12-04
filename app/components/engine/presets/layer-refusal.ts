/**
 * Why a layer could not be saved / overwritten, and reporting it the way
 * the app reports such things (a toast via `notify`). Shared by the save
 * icon of a Layers section, the overwrite / "Create Variant" of a layer
 * entry and the slot menu / change bar tooltips.
 */
import type { PresetCategoryType } from '~/utils/engine/preset-types';
import type { AbstractLayerError } from '~/utils/layers/types';
import { notify } from '~/composables/use-notifications';
import { CATEGORY_TYPE_LABELS } from './preset-rows';

/** Reason shown while the source fixtures' values differ (plan L7). */
export const VALUES_DIFFER_REASON = 'Values differ between fixtures — save a preset or use a gradient';

/** Reason shown when there is nothing to save. */
export const NOTHING_TO_SAVE_REASON = 'Nothing in this slot to save';

/** Reports a refusal with `title`, naming the category whose values differ. */
export function reportLayerRefusal(reason: AbstractLayerError | 'inactive', title: string, category?: PresetCategoryType): void {
  if (reason === 'values-differ') {
    const where = category ? `${CATEGORY_TYPE_LABELS[category]}: ` : '';
    notify({ variant: 'warning', title, description: `${where}${VALUES_DIFFER_REASON}` });
  } else if (reason === 'empty') {
    notify({ variant: 'warning', title, description: NOTHING_TO_SAVE_REASON });
  }
}

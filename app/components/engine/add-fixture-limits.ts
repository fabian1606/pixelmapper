/**
 * Limits of the add-fixture dialog, shared by its form (input range) and its
 * add handler (clamp).
 */

/** Most fixtures one "Add" creates. Engine packets have no size limit (ABI 11), so this only guards against typos. */
export const MAX_ADD_AMOUNT = 1000;

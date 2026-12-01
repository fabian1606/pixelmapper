import { shallowRef } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';

/**
 * "Reveal the original" for link rows in the fixture sidebar: clicking a link
 * row's link icon expands the fixture's primary group chain, scrolls the real
 * row into view and flashes it.
 *
 * Module-level state (one sidebar per page): `FixtureSidebar` watches it
 * (`useRevealOriginal`), expands the groups and scrolls + flashes the row. `nonce` makes
 * repeated reveals of the same fixture fire again.
 */
const revealTarget = shallowRef<{ fixture: Fixture; nonce: number } | null>(null);
let nonce = 0;

export function useSidebarReveal() {
  /** Requests a reveal of the fixture's real (primary) row. */
  function reveal(fixture: Fixture) {
    revealTarget.value = { fixture, nonce: ++nonce };
  }
  return { revealTarget, reveal };
}

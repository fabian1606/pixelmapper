import { createFixtureFromOfl } from '~/utils/ofl/fixture-factory';
import { serializeProject, type ProjectSnapshot } from '~/utils/engine/serialize';
import type { LocalProjectMeta } from '~/utils/persistence/project-store';
import type { OflFixture } from '~/utils/ofl/types';

/**
 * Seed of the dev-only effect editor preview (`/dev/effect-editor`): a local
 * project with two rows of RGB + dimmer pars, so the effect editor can be
 * tried and QA'd without a Supabase login. Dev tooling only.
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** Fixed id of the preview project in the local project store. */
export const DEV_EFFECT_EDITOR_PROJECT_ID = '00000000-0000-4000-8000-00000000effe';

/** Fixtures per row; two rows. */
const FIXTURES_PER_ROW = 6;

/** Normalized y of the two rows (front row first). */
const ROW_Y = [0.38, 0.62] as const;

/** A 4-channel RGB par with a master dimmer (inline OFL, no library lookup). */
const DEV_RGBD_PAR: OflFixture = {
  $schema: 'https://example.invalid/fixture.json',
  name: 'Dev RGBD Par',
  categories: ['Color Changer'],
  meta: { authors: ['Pixelmapper'], createDate: '2026-10-31', lastModifyDate: '2026-10-31' },
  availableChannels: {
    Dimmer: { capability: { type: 'Intensity' } },
    Red: { capability: { type: 'ColorIntensity', color: 'Red' } },
    Green: { capability: { type: 'ColorIntensity', color: 'Green' } },
    Blue: { capability: { type: 'ColorIntensity', color: 'Blue' } },
  },
  modes: [{ name: '4ch', channels: ['Dimmer', 'Red', 'Green', 'Blue'] }],
} as OflFixture;

// ── Builders ─────────────────────────────────────────────────────────────────

/** Meta of the preview project (local-only, never synced). */
export function devEffectEditorMeta(now = Date.now()): LocalProjectMeta {
  return {
    id: DEV_EFFECT_EDITOR_PROJECT_ID,
    name: 'Dev · Effect editor preview',
    origin: 'local',
    ownerUserId: null,
    serverCursor: 0,
    createdAt: now,
    updatedAt: now,
    lastSyncedAt: null,
  };
}

/** Snapshot with 12 RGBD pars in two rows of six, front row first, left to right. */
export function devEffectEditorSnapshot(): ProjectSnapshot {
  const fixtures = ROW_Y.flatMap((y, row) =>
    Array.from({ length: FIXTURES_PER_ROW }, (_, col) => {
      const index = row * FIXTURES_PER_ROW + col;
      const fixture = createFixtureFromOfl(DEV_RGBD_PAR, 0, `dev-par-${index + 1}`, 'Pixelmapper');
      fixture.name = `Par ${index + 1}`;
      fixture.startAddress = 1 + index * 4;
      fixture.fixturePosition = { x: 0.15 + (col / (FIXTURES_PER_ROW - 1)) * 0.5, y };
      // Dimmers open at full, so a color step is visible right away.
      for (const ch of fixture.channels) {
        if (ch.type === 'DIMMER') ch.chaserConfig.stepValues = [255];
      }
      return fixture;
    }),
  );
  return serializeProject(fixtures, [], {}, []);
}

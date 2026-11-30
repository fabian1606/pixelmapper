/**
 * Golden scenarios: app model state + a time line of engine calls.
 *
 * A scenario never stores packet bytes. `replay.ts` builds the packets from
 * the model with the real builders at run time, so the scenarios survive
 * packet format changes; only the rendered frames are recorded.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { GroupLevel } from '~/utils/engine/intensity';
import type { ModifierInstance } from '~/utils/engine/types';
import type { Effect } from '~/utils/effects/types';
import type { PatternGroup } from '~/utils/effects/pattern';

// ── Model ───────────────────────────────────────

/** Everything the app sends to the engine, as model objects. */
export interface ModelState {
  /** Fixtures in layout (flat list) order. */
  fixtures: Fixture[];
  /** Motion / texture effects (packet built by `buildEffectsBin`). */
  effects: Effect[];
  /** Sidebar pattern groups (`sidebarPatternGroups`) for the effects packet. */
  patternGroups: PatternGroup[];
  /** Modifier instances (packet built by `buildModifiersBin`). */
  modifiers: ModifierInstance[];
  /** Master dimmer 0–1. */
  master: number;
  /** Group dimmers. */
  groupLevels: GroupLevel[];
  /** Fader overrides: [0-based buffer index, value]. */
  overrides: [number, number][];
  /** Highlighted fixture ids. */
  highlightIds: (string | number)[];
}

/** Parts of the model a mid-scenario change replaces. */
export type ModelPatch = Partial<ModelState>;

// ── Time line ───────────────────────────────────

/** An engine call at time `at` (ms since the clock epoch), before the render at or after it. */
export type ScenarioAction =
  /** Model change: the affected packets are rebuilt and dispatched. */
  | { at: number; op: 'state'; patch: ModelPatch }
  /** `set_bpm_at(bpm, at)`. */
  | { at: number; op: 'bpm'; bpm: number }
  /** `request_speed(speed, at)`. */
  | { at: number; op: 'speed'; speed: number }
  /** `align_beat(tapMs, at)`. */
  | { at: number; op: 'align'; tapMs: number };

/** One golden scenario. */
export interface Scenario {
  name: string;
  description: string;
  /** Tempo of `reset_clock`. */
  bpm: number;
  /** Initial model (missing parts empty / neutral). */
  state: Partial<ModelState> & { fixtures: Fixture[] };
  actions?: ScenarioAction[];
  /** Times rendered and recorded (boundaries, just before / after). */
  record: number[];
  /** Extra frames every `step` ms up to `to`, rendered for the digest only (default 16 ms up to the last record). */
  sweep?: { step: number; to: number };
  /** Write-mode sanity: the output may stay constant over time. */
  constant?: boolean;
}

/** Scenarios of one golden file (`ts/<group>.json`). */
export interface ScenarioGroup {
  group: string;
  scenarios: Scenario[];
}

/** The full model with neutral defaults. */
export function fullState(s: Scenario['state']): ModelState {
  return {
    effects: [],
    patternGroups: [],
    modifiers: [],
    master: 1,
    groupLevels: [],
    overrides: [],
    highlightIds: [],
    ...s,
  };
}

/** Wall clock epoch of the highlight blink (`set_wall_clock(WALL_EPOCH_MS + t)`). */
export const WALL_EPOCH_MS = 1_767_225_600_000;

/** Sorted, de-duplicated render times of a scenario and which of them are recorded. */
export function renderTimes(s: Scenario): { times: number[]; recorded: Set<number> } {
  const last = Math.max(...s.record);
  const sweep = s.sweep ?? { step: 16, to: last };
  const all = new Set(s.record);
  for (let t = sweep.step; t <= sweep.to; t += sweep.step) all.add(t);
  return { times: [...all].sort((a, b) => a - b), recorded: new Set(s.record) };
}

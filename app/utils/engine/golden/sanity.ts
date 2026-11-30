/**
 * Write-mode sanity checks of a golden scenario: the recording must be able
 * to catch a change. The output has to move over time (unless the scenario
 * is declared constant), plugins must run without errors, and every model
 * part the scenario uses (each modifier instance, each effect, intensity,
 * overrides, highlight) must visibly change the output: a control run
 * without it has to produce a different digest.
 */
import type { ModelPatch, ModelState, Scenario } from './scenario';
import { fullState } from './scenario';
import { runScenario, type loadCore, type RunResult } from './replay';
import type { WasmSource } from './plugins';

type Core = Awaited<ReturnType<typeof loadCore>>;

/** Every model state the scenario passes through (initial + patches). */
function patches(s: Scenario): ModelPatch[] {
  return [fullState(s.state), ...(s.actions ?? []).flatMap(a => (a.op === 'state' ? [a.patch] : []))];
}

/** A control run: `transform` applied to every state; its digest. */
function control(core: Core, s: Scenario, wasm: WasmSource, transform: (p: ModelPatch) => ModelPatch): string {
  return runScenario(core, s, wasm, { transform }).digest;
}

/** Replaces `key` in a patch that sets it. */
function replaceKey<K extends keyof ModelState>(key: K, fn: (v: ModelState[K]) => ModelState[K]) {
  return (p: ModelPatch): ModelPatch => (key in p ? { ...p, [key]: fn(p[key] as ModelState[K]) } : p);
}

/** Problems found in `run` (the full run of `s`); empty = fine. */
export function sanityProblems(core: Core, s: Scenario, wasm: WasmSource, run: RunResult): string[] {
  const problems: string[] = [];
  const errors = run.events.filter(e => e.type === 'plugin-error');
  if (errors.length) problems.push(`plugin errors: ${JSON.stringify(errors)}`);
  if (!s.constant && new Set(run.all).size < 2) problems.push('output never changes');
  if (s.constant && new Set(run.all).size !== 1) problems.push('declared constant but the output changes');

  const states = patches(s);
  const differs = (what: string, transform: (p: ModelPatch) => ModelPatch) => {
    if (control(core, s, wasm, transform) === run.digest) problems.push(`${what} has no visible effect`);
  };

  // Every modifier instance and every effect on its own.
  const modifierIds = new Set(states.flatMap(p => p.modifiers ?? []).map(m => m.id));
  for (const id of modifierIds) differs(`modifier ${id}`, replaceKey('modifiers', l => l.filter(m => m.id !== id)));
  const effectIds = new Set(states.flatMap(p => p.effects ?? []).map(e => e.id));
  for (const id of effectIds) differs(`effect ${id}`, replaceKey('effects', l => l.filter(e => e.id !== id)));

  // Output-side layers.
  if (states.some(p => (p.master ?? 1) < 1 || (p.groupLevels ?? []).length > 0)) {
    differs('intensity', p => ({ ...p, ...('master' in p ? { master: 1 } : {}), ...('groupLevels' in p ? { groupLevels: [] } : {}) }));
  }
  if (states.some(p => (p.overrides ?? []).length > 0)) differs('overrides', replaceKey('overrides', () => []));
  if (states.some(p => (p.highlightIds ?? []).length > 0)) differs('highlight', replaceKey('highlightIds', () => []));
  return problems;
}

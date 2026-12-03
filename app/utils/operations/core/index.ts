/**
 * Core operation catalog (ADR 0002 §4.2, amended by B3; plan A1.4).
 */
import { operations, type CoreOperation, type OperationRegistry } from '../registry';
import { channelOperations } from './channels';
import { fixtureOperations } from './fixtures';
import { fixturesArrange } from './fixtures-arrange';
import { liveOperations } from './live';
import { modifierOperations } from './modifiers';
import { pluginOperations } from './plugins';
import { projectOperations } from './project';
import { sceneOperations } from './scene';

/**
 * `modifiers.*` mutation operations parked by the effect editor (plan D3):
 * agents must not create invisible legacy modifiers until they are redone on
 * the three effect layers. The modules stay; they are just not registered.
 */
export const PARKED_OPERATION_IDS: ReadonlySet<string> = new Set([
  'modifiers.add',
  'modifiers.update',
  'modifiers.remove',
  'modifiers.reorder',
  'modifiers.applyRecipe',
]);

/** Modifier operations still registered (queries and the trigger action). */
const activeModifierOperations = modifierOperations.filter((def) => !PARKED_OPERATION_IDS.has(def.id));

/** Every core operation. */
export const CORE_OPERATIONS: readonly CoreOperation[] = [
  ...projectOperations,
  ...fixtureOperations,
  fixturesArrange,
  ...sceneOperations,
  ...channelOperations,
  ...activeModifierOperations,
  ...pluginOperations,
  ...liveOperations,
];

/** Registers the core catalog (idempotent: already registered ids are skipped). */
export function registerCoreOperations(registry: OperationRegistry = operations): OperationRegistry {
  for (const def of CORE_OPERATIONS) {
    if (!registry.has(def.id)) registry.register(def);
  }
  return registry;
}

/**
 * Duplicate modifier ids (two instances sharing one id): `dedupeModifierIds`,
 * old modifiers dropped by `deserializeProject` (effect-editor plan D10), and
 * the `modifiers.*` ops (list warns, ops addressing the id fail as ambiguous).
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ApplyRequest } from '@pixelmapper/agent-kit';
import { useEngineStore } from '~/stores/engine-store';
import { BUILTIN_ALIASES, builtinHash, createModifier, dedupeModifierIds } from '~/utils/engine/modifiers';
import { deserializeProject, SCHEMA_VERSION, type ProjectSnapshot } from '~/utils/engine/serialize';
import type { ModifierInstance } from '~/utils/engine/types';
import { applyOperations } from '../apply';
import { registryWith, resetOperationState, seedScene, stubOperationGlobals } from '../test-utils';
import { modifierOperations } from './modifiers';

const NOISE = builtinHash(BUILTIN_ALIASES.noise);

/** A noise instance with id `id` on `fixtureIds` (dimmer targets). */
function twinkle(id: string, fixtureIds: string[]): ModifierInstance {
  return { ...createModifier(NOISE, { targetChannels: ['DIMMER'], targetFixtureIds: fixtureIds }), id };
}

/** `n` fixture ids `fx-<start>`…. */
function ids(start: number, n: number): string[] {
  return Array.from({ length: n }, (_, i) => `fx-${start + i}`);
}


beforeAll(stubOperationGlobals);
beforeEach(() => {
  resetOperationState();
  seedScene([{ id: 'fx-a', x: 0.1, y: 0.5 }, { id: 'fx-b', x: 0.9, y: 0.5 }]);
});

// ── Load-time repair ────────────────────────────

describe('deserializeProject', () => {
  it('drops old live modifiers on load (effect-editor plan D10)', () => {
    const snapshot: ProjectSnapshot = {
      schemaVersion: SCHEMA_VERSION,
      sceneNodes: [],
      savedPresets: [],
      globalBases: {},
      modifiers: [twinkle('twinkle', ids(1, 12)), twinkle('twinkle', ids(13, 10))],
    };
    expect(deserializeProject(snapshot).modifiers).toEqual([]);
  });

  it('dedupeModifierIds reports the number of renamed instances', () => {
    expect(dedupeModifierIds([twinkle('a', []), twinkle('a', []), twinkle('a', []), twinkle('b', [])])).toBe(2);
  });
});

// ── Operations ──────────────────────────────────

/** Runs a batch against a registry with the modifier operations. */
function apply(request: ApplyRequest) {
  return applyOperations(request, { registry: registryWith(...modifierOperations), actor: 'agent:test' });
}

describe('modifiers.* with a duplicated id', () => {
  beforeEach(() => {
    useEngineStore().engine.setModifiers([twinkle('twinkle', ['fx-a']), twinkle('twinkle', ['fx-b']), twinkle('solo', ['fx-a'])]);
  });

  it('modifiers.list flags the duplicate ids with a warning', async () => {
    const res = await apply({ label: 'list', ops: [{ op: 'modifiers.list', input: {} }] });
    const value = res.results[0]!.value as { warnings?: string[]; duplicateIds?: { id: string; count: number }[]; modifiers: unknown[] };
    expect(value.modifiers).toHaveLength(3);
    expect(value.duplicateIds).toEqual([{ id: 'twinkle', count: 2 }]);
    expect(value.warnings).toHaveLength(1);
    expect(value.warnings![0]).toMatch(/modifier id "twinkle" is shared by 2 instances/);
  });

  it('modifiers.list has no warnings for a consistent stack', async () => {
    useEngineStore().engine.setModifiers([twinkle('solo', ['fx-a'])]);
    const res = await apply({ label: 'list', ops: [{ op: 'modifiers.list', input: {} }] });
    expect(res.results[0]!.value).not.toHaveProperty('warnings');
    expect(res.results[0]!.value).not.toHaveProperty('duplicateIds');
  });

  it.each([
    ['modifiers.update', { modifierId: 'twinkle', strength: 0.5 }],
    ['modifiers.remove', { modifierIds: ['twinkle'] }],
    ['modifiers.applyRecipe', { modifierId: 'twinkle', recipe: 'candle' }],
    ['modifiers.reorder', { order: ['solo', 'twinkle'] }],
  ])('%s fails clearly on the ambiguous id', async (op, input) => {
    const res = await apply({ label: op, ops: [{ op, input }] });
    expect(res.committed).toBe(false);
    expect(res.findings[0]!.message).toMatch(/modifier id "twinkle" is ambiguous: 2 instances share it/);
    expect(useEngineStore().modifiers).toHaveLength(3);
  });

  it('ops on a unique id still work', async () => {
    const res = await apply({ label: 'u', ops: [{ op: 'modifiers.update', input: { modifierId: 'solo', strength: 0.5 } }] });
    expect(res.committed).toBe(true);
  });
});

/**
 * Effects in the project snapshot (effect-editor plan §4.1, D10).
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createTexture } from '~/utils/effects/defaults';
import { deserializeProject, serializeProject, SCHEMA_VERSION } from './serialize';

describe('project snapshot effects', () => {
  it('round-trips the effect list and writes no live modifiers', () => {
    const effect = createEffect('color', 'motion', ['f1'], 'e1');
    effect.texture.items.push(createTexture('noise'));
    const snapshot = serializeProject([], [], {}, [], [], [], null, 120, 0, {}, [], [], undefined, [effect]);
    expect(snapshot.modifiers).toEqual([]);
    // The snapshot holds a copy.
    effect.fixtureIds.push('f2');
    expect(snapshot.effects![0]!.fixtureIds).toEqual(['f1']);
    const restored = deserializeProject(JSON.parse(JSON.stringify(snapshot)));
    expect(restored.effects).toEqual(snapshot.effects);
  });

  it('reads snapshots without effects and drops duplicate ids', () => {
    const base = { schemaVersion: SCHEMA_VERSION, sceneNodes: [], savedPresets: [], pinnedModifiers: [], globalBases: {}, modifiers: [] };
    expect(deserializeProject(base).effects).toEqual([]);
    const a = createEffect('color', 'motion', [1], 'dup');
    const b = createEffect('color', 'motion', [2], 'dup');
    expect(deserializeProject({ ...base, effects: [a, b] }).effects.map(e => e.fixtureIds)).toEqual([[1]]);
  });
});

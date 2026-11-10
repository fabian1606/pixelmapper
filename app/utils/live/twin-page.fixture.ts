/**
 * Test fixture (ADR 0005 P0): a live page with an APC-like 8×8 controller
 * twin and four sections covering every section source, overlapping
 * membership, hold triggers, shared colors and recolor variants. Used by the
 * section-binding / twin pad-state tests and the repaint benchmark.
 * Must not import the controller catalog (tests mock it with `FAKE_APC`).
 */
import type { LivePage, LiveSection, LiveWidget } from './types';
import type { Preset } from '~/utils/engine/preset-types';
import type { ControllerDefinition } from '~/utils/controllers/types';

/** Controller key of the fake definition. */
export const FAKE_APC_KEY = 'fake-apc';

/** Pad ids `pad-<row>-<col>`, row 0 = bottom (as on the APC Mini mk2). */
export function padId(row: number, col: number): string {
  return `pad-${row}-${col}`;
}

/** 64 RGB pads + 8 scene buttons + 9 faders (81 controls, like the APC Mini mk2). */
export const FAKE_APC: ControllerDefinition = {
  key: FAKE_APC_KEY,
  label: 'Fake APC',
  vendor: 'Test',
  model: 'Fake',
  svg: '',
  viewBox: { w: 100, h: 120 },
  defaultGridSize: { w: 8, h: 8 },
  controls: [
    ...Array.from({ length: 64 }, (_, i) => {
      const row = Math.floor(i / 8), col = i % 8;
      return { id: padId(row, col), type: 'button' as const, rect: { x: col * 10, y: (7 - row) * 10, w: 8, h: 8 } };
    }),
    ...Array.from({ length: 8 }, (_, i) => ({ id: `scene-${i}`, type: 'button' as const, rect: { x: 85, y: i * 10, w: 5, h: 5 } })),
    ...Array.from({ length: 9 }, (_, i) => ({ id: `fader-${i}`, type: 'slider' as const, rect: { x: i * 10, y: 90, w: 5, h: 25 } })),
  ],
  driverFactory: () => { throw new Error('not used in tests'); },
};

/** Minimal preset. */
function preset(id: string, extra: Partial<Preset> = {}): Preset {
  return { id, name: id.toUpperCase(), createdAt: '', categories: [], ...extra } as Preset;
}

/** Presets: two roots with variants, a flash preset and an overwrite preset. */
export function fixturePresets(): Preset[] {
  return [
    preset('p-red', { color: '#ff0000' }),
    preset('p-red-v1', { color: '#cc0000', basePresetId: 'p-red' }),
    preset('p-red-v2', { basePresetId: 'p-red' }),
    preset('p-blue', { color: '#0000ff' }),
    preset('p-flash', { color: '#ffffff', type: 'flash' } as Partial<Preset>),
    preset('p-ov', { type: 'overwrite' } as Partial<Preset>),
  ];
}

/** Members of a whole pad row of the twin. */
function row(r: number, cols = [0, 1, 2, 3, 4, 5, 6, 7]) {
  return cols.map(c => ({ widgetId: 'twin', controlId: padId(r, c) }));
}

/** The page: twin + a canvas button, four sections. */
export function fixturePage(): LivePage {
  const twin: LiveWidget = {
    id: 'twin',
    type: 'controller-twin',
    gridX: 0, gridY: 0, gridW: 8, gridH: 8,
    controllerKey: FAKE_APC_KEY,
    controllerInstanceId: 'inst-1',
    controllerChildren: [
      { controlId: padId(0, 0), color: '#00ff00', label: 'Mine', mapping: { type: 'none' } },
      {
        controlId: padId(0, 1), mapping: { type: 'none' },
        actions: [{ id: 'a1', trigger: 'hold', action: { type: 'preset', presetId: 'p-blue' } }],
        appearance: { active: 'blink', inactive: 'off' },
      },
      { controlId: padId(0, 2), mapping: { type: 'none' }, actions: [{ id: 'a2', trigger: 'press', action: { type: 'preset', presetId: 'p-red' } }] },
      // Child of a section member: the section wins.
      { controlId: padId(7, 0), color: '#abcdef', label: 'Ignored', mapping: { type: 'none' } },
    ],
  } as LiveWidget;
  const button: LiveWidget = { id: 'btn1', type: 'button', gridX: 10, gridY: 0, gridW: 1, gridH: 1 } as LiveWidget;
  const sections: LiveSection[] = [
    // More members than presets → trailing members have no slot. Includes a canvas button.
    { id: 's-all', source: 'all-presets', trigger: 'toggle', members: [...row(7), ...row(6), { widgetId: 'btn1' }], appearance: { active: 'pulse', inactive: 'dim' } },
    // Recolor variants of the active preset (slot 0 = "Preset").
    { id: 's-color', source: 'color-variants', members: row(5), colorVariants: [null, { r: 255, g: 0, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 0, g: 0, b: 255 }] },
    // Hold section; pad 7-0 is already in s-all (first section wins) but still takes slot 0 (top-most).
    { id: 's-hold', source: 'selected-presets', trigger: 'hold', members: [...row(4, [0, 1, 2, 3]), { widgetId: 'twin', controlId: padId(7, 0) }], selectedPresetIds: ['p-blue', 'p-flash', 'p-red', 'missing'] },
    // Variants of the selected preset with a shared section color.
    { id: 's-var', source: 'preset-variants', members: row(3), color: '#123456' },
  ];
  return {
    id: 'page-1', name: 'Page', columns: 24, aspectRatioW: 16, aspectRatioH: 9, gridSize: 40, backgroundColor: '#000',
    widgets: [twin, button],
    sections,
  };
}

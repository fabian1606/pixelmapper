/**
 * View switch rules against the real stores (view faces plan, Phases 2, 5,
 * 6): visibility from fixtures and bound effects, fallback to top when the
 * switch disappears, reset on another project, F1 (focusing an effect of
 * another face switches the canvas), overlay face gating, shortcuts, and
 * the per-face camera.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope, nextTick, reactive } from 'vue';
import { Fixture } from '~/utils/engine/core/fixture';
import { createEffect, createTexture } from '~/utils/effects/defaults';
import type { ViewFace } from '~/utils/views/view-faces';
import { fallbackFace, faceToFollow } from './use-view-switch';
import { switchFaceCamera } from './use-face-camera';

beforeAll(() => {
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  vi.stubGlobal('useRoute', () => ({ params: { id: 'p1' }, path: '/project/p1' }));
  vi.stubGlobal('useSupabaseClient', () => ({}));
  vi.stubGlobal('useSupabaseUser', () => ({ value: null }));
});

beforeEach(() => setActivePinia(createPinia()));

/** A texture effect on fixtures a + b, optionally bound to a face. */
function textureEffect(id: string, view?: ViewFace) {
  const e = createEffect('color', 'texture', ['a', 'b'], id);
  e.texture.items.push(createTexture('noise', { id: `t-${id}` }));
  if (view) e.view = view;
  return e;
}

/** Real stores, panel on Color/Texture for a + b, face sync installed. */
async function setup() {
  const { useEffectEditorStore } = await import('~/stores/effect-editor-store');
  const { useEngineStore } = await import('~/stores/engine-store');
  const { useCanvasViewStore } = await import('~/stores/canvas-view-store');
  const { useActiveEffectSync } = await import('~/composables/effects/use-active-effect');
  const { useViewFaceSync, useEffectFaceMatch, viewFaceShortcuts } = await import('./use-view-switch');
  const editor = useEffectEditorStore();
  const engine = useEngineStore();
  const view = useCanvasViewStore();
  const fixtures = [Fixture.createRGBFixture('a'), Fixture.createRGBFixture('b')];
  engine.sceneNodes = fixtures;
  const scope = effectScope();
  const api = scope.run(() => {
    useActiveEffectSync();
    return { ...useViewFaceSync(), faceMatch: useEffectFaceMatch(), shortcuts: viewFaceShortcuts(() => true) };
  })!;
  await nextTick();
  return { editor, engine, view, fixtures, scope, ...api };
}

describe('pure rules', () => {
  it('falls back to top only when hidden and not on top', () => {
    expect(fallbackFace(false, 'front')).toBe('top');
    expect(fallbackFace(false, 'top')).toBeNull();
    expect(fallbackFace(true, 'front')).toBeNull();
  });

  it('F1: follows a focused item of another face (missing view = top)', () => {
    expect(faceToFollow({ view: 'left' }, 'top')).toBe('left');
    expect(faceToFollow({ view: 'left' }, 'left')).toBeNull();
    expect(faceToFollow({}, 'front')).toBe('top');
    expect(faceToFollow(null, 'front')).toBeNull();
  });
});

describe('useViewFaceSync', () => {
  it('is hidden for a flat rig and shows for a tilted fixture', async () => {
    const { engine, fixtures, visible } = await setup();
    expect(visible.value).toBe(false);
    fixtures[0]!.tiltX = 90;
    engine.layoutRevision++;
    expect(visible.value).toBe(true);
  });

  it('shows for a non-top effect and falls back to top once it is gone', async () => {
    const { engine, view, visible } = await setup();
    engine.setEffects([textureEffect('e1', 'front')]);
    await nextTick();
    expect(visible.value).toBe(true);
    view.setFace('left');
    await nextTick();
    expect(view.face).toBe('left');
    engine.setEffects([]);
    await nextTick();
    expect(visible.value).toBe(false);
    expect(view.face).toBe('top');
  });

  it('F1: focusing an effect of another face switches the canvas to it', async () => {
    const { editor, engine, view, fixtures, faceMatch } = await setup();
    engine.setEffects([textureEffect('e1', 'front')]);
    editor.setPanelContext('color', fixtures);
    editor.selectTab('texture');
    await nextTick();
    // The selection alone does not switch: in top it finds no top effect.
    expect(view.face).toBe('top');
    // Focusing the effect in the timeline does.
    editor.select('texture', 't-e1');
    await nextTick();
    await nextTick();
    expect(view.face).toBe('front');
    expect(faceMatch.value).toBe(true);
    // Looking at another face keeps the focus; the overlays hide there.
    view.setFace('top');
    await nextTick();
    expect(view.face).toBe('top');
    expect(faceMatch.value).toBe(false);
  });

  it('resets the face when another project opens', async () => {
    const { engine, view, fixtures } = await setup();
    fixtures[0]!.tiltX = 90;
    engine.layoutRevision++;
    view.setFace('back');
    engine.currentProjectId = 'other';
    await nextTick();
    expect(view.face).toBe('top');
  });

  it('view.* shortcuts set the face', async () => {
    const { view, fixtures, engine, shortcuts } = await setup();
    fixtures[0]!.tiltX = 90;
    engine.layoutRevision++;
    shortcuts.find(s => s.id === 'view.right')!.handler();
    expect(view.face).toBe('right');
  });

  it('view.* shortcuts carry the gate, so disabled keys pass through', async () => {
    await setup();
    const { viewFaceShortcuts } = await import('./use-view-switch');
    const gated = viewFaceShortcuts(() => false);
    expect(gated.every(s => s.enabled() === false)).toBe(true);
  });
});

describe('switchFaceCamera', () => {
  it('saves the old face, restores a visited face, asks for a fit otherwise', async () => {
    const { useCanvasViewStore } = await import('~/stores/canvas-view-store');
    const view = useCanvasViewStore();
    const camera = reactive({ x: 10, y: 20, scale: 2 });
    expect(switchFaceCamera(camera, 'top', 'front', view)).toBe(false);
    expect(view.cameraOf('top')).toEqual({ x: 10, y: 20, scale: 2 });
    Object.assign(camera, { x: -5, y: 7, scale: 0.5 });
    expect(switchFaceCamera(camera, 'front', 'top', view)).toBe(true);
    expect({ ...camera }).toEqual({ x: 10, y: 20, scale: 2 });
    expect(view.cameraOf('front')).toEqual({ x: -5, y: 7, scale: 0.5 });
  });
});

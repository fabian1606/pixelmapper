/**
 * Host ↔ engine handshake.
 *
 * The engine worker checks the loaded WASM modules before rendering: a
 * missing, stale or foreign build (e.g. resolved from another checkout)
 * used to load fine and render black, because it parsed newer packets as
 * empty. A mismatch is now an `EngineFailure` the app shows to the user.
 */

/**
 * Interface version the host expects; must equal `ENGINE_ABI_VERSION` in
 * `rs-engine/core/src/lib.rs` (checked by `engine-abi.test.ts`). Bump both
 * on every incompatible change to the `WasmEngine` API or a packet format.
 */
export const ENGINE_ABI_VERSION = 14;
// 2: chaser packet 0x15 v2, effects packet 0x17 (TYPE_EFFECTS_BIN), `WasmEngine.beat_time`.
// 3: effects packet 0x17 v2 (spot width, pattern rank count, texture area).
// 4: intensity packet 0x18 (TYPE_INTENSITY_BIN), tempo layers (align_beat, base_beat_time, speed_time, request_speed, speed).
// 5: merge of 3 (effect editor) and 4 (tempo / intensity).
// 6: effects packet 0x17 v3 (pattern ranks per head).
// 7: view faces: effects packet 0x17 v4 and modifiers packet 0x16 v3 carry a view face byte.
// 8: per-element view faces: effects packet 0x17 v5 (view byte per motion segment and texture).
// 9: element blend modes: effects packet 0x17 v6 (blend byte + timeline row per motion segment and texture).
// 10: final output in the engine (ADR 0005 D1): overrides packet 0x19, highlight packet 0x1A, `WasmEngine.set_wall_clock`.
// 11 (effect editor): motion features: effects packet 0x17 v7 (pulse kind, pass, rotate arms/twist, expand origins, easing curve LUT).
// 12 (effect editor): texture features: effects packet 0x17 v8 (texture units, sparkle mode, wave shape / offset, arrow).
// 11 (perf): no project size limit: u32 counts and indices in layout 0x14 v4, channels 0x15 v3, modifiers 0x16 v4, effects 0x17 v7.
// 12 (perf): edit deltas: channels delta 0x1B, layout delta 0x1C, intensity map 0x18 (replaces the factor list) + factors 0x1D.
// 13 (perf): effects packet 0x17 v8 (chaser cycles per effect; the engine derives the member chasers' common cycle).
// 14: both lines merged: effects packet 0x17 v9 (u32 counts, chaser cycles, motion + texture features, u32 texture unit table).

/** `WasmEngine` methods the worker and previews call. */
export const REQUIRED_ENGINE_METHODS = [
  'set_bpm_at', 'reset_clock', 'align_beat', 'beat_time', 'base_beat_time', 'speed_time',
  'request_speed', 'speed', 'render', 'dispatch', 'retry_disabled', 'set_wall_clock',
  'read_signatures', 'read_head_signatures', 'get_dmx_view',
] as const;

/** `WasmCanvas` methods the worker (and the hit-test mirror in FixtureCanvas.vue) calls. */
export const REQUIRED_CANVAS_METHODS = [
  'init_gl', 'sync_scene', 'patch_scene', 'prepare_frame', 'dmx_input', 'render_prepared',
  'set_camera', 'set_viewport', 'set_world',
  'move_scene', 'set_marquee', 'set_selected_keys', 'set_remote_selections', 'set_effect_focus',
  'set_face', 'hit_test_stack', 'set_hit_test_only',
] as const;

/** How to fix a broken engine build (shown with every failure). */
export const ENGINE_REBUILD_HINT = 'Rebuild the engine with `bun run build:wasm` and restart the dev server.';

/** Why the engine cannot render. */
export interface EngineFailure {
  /** `load`: worker/WASM failed to load; `abi`: wrong build; `render`/`dispatch`: runtime error. */
  kind: 'load' | 'abi' | 'render' | 'dispatch';
  message: string;
  /** Fatal failures stop the engine (no frames are produced). */
  fatal: boolean;
}

/** Methods from `required` missing on `cls.prototype`. */
function missingMethods(cls: unknown, required: readonly string[]): string[] {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype;
  if (!proto) return [...required];
  return required.filter(m => typeof proto[m] !== 'function');
}

/**
 * Checks the loaded engine modules (after their WASM was initialized).
 * Returns null when they match this host, else a description of the mismatch.
 */
export function checkEngineModules(core: Record<string, unknown>, canvas?: Record<string, unknown>): string | null {
  const problems: string[] = [];
  const abi = typeof core.engine_abi_version === 'function'
    ? (core.engine_abi_version as () => number)()
    : null;
  if (abi === null) problems.push('rs-engine-core has no ABI version (build predates the handshake)');
  else if (abi !== ENGINE_ABI_VERSION) problems.push(`rs-engine-core ABI ${abi}, app expects ${ENGINE_ABI_VERSION}`);
  const engineMissing = missingMethods(core.WasmEngine, REQUIRED_ENGINE_METHODS);
  if (engineMissing.length > 0) problems.push(`WasmEngine lacks ${engineMissing.join(', ')}`);
  if (canvas) {
    const canvasMissing = missingMethods(canvas.WasmCanvas, REQUIRED_CANVAS_METHODS);
    if (canvasMissing.length > 0) problems.push(`WasmCanvas lacks ${canvasMissing.join(', ')}`);
  }
  return problems.length > 0 ? `Engine build does not match the app: ${problems.join('; ')}.` : null;
}

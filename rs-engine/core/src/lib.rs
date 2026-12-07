// ── rs-engine-core ───────────────────────────────
//
// Platform-agnostic DMX engine: layout, chasers, effects (motion mask,
// textures), signature mapping, phase, beat clock, blending. Modifiers run behind `runtime::ModifierRuntime`.

pub mod types;
pub mod engine;
pub mod bin_protocol;
pub mod signatures;
pub mod phase;
pub mod timing;
pub mod motion;
pub mod motion_front;
pub mod texture;
pub mod texture_units;
pub mod texture_wave;
pub mod effects;
pub mod distribution;
pub mod beat_clock;
pub mod speed_layer;
pub mod runtime;
pub mod room;
pub mod view;
pub mod blend;
pub mod output_layers;
pub mod intensity;

// ── Host ABI ─────────────────────────────────────

/// Version of the interface between the host (app/utils/engine) and this
/// engine: the `WasmEngine` JS API and the packet formats the host sends.
/// The worker compares it with `ENGINE_ABI_VERSION` in
/// `app/utils/engine/engine-abi.ts` and refuses to run a mismatched build
/// (stale or foreign `pkg/`). Bump both on every incompatible change.
/// 2: chaser packet 0x15 v2, effects packet 0x17, `WasmEngine::beat_time`.
/// 3: effects packet 0x17 v2 (spot width, pattern rank count, texture area).
/// 4: intensity packet 0x18, tempo layers (`align_beat`, `base_beat_time`, `speed_time`, `request_speed`, `speed`).
/// 5: merge of 3 (effect editor) and 4 (tempo / intensity).
/// 6: effects packet 0x17 v3 (pattern ranks per head).
/// 7: view faces: effects packet 0x17 v4 and modifiers packet 0x16 v3 carry a view face byte.
/// 8: per-element view faces: effects packet 0x17 v5 (view byte per motion segment and texture).
/// 9: element blend modes: effects packet 0x17 v6 (blend byte + timeline row per motion segment and texture).
/// 10: final output in the engine (ADR 0005 D1): overrides packet 0x19, highlight packet 0x1A, `WasmEngine::set_wall_clock`.
/// 11 (effect editor): motion features: effects packet 0x17 v7 (pulse kind, pass, rotate arms/twist, expand origins, easing curve LUT).
/// 12 (effect editor): texture features: effects packet 0x17 v8 (texture units, sparkle mode, wave shape / offset, arrow).
/// 11 (perf): no project size limit: u32 counts and indices in layout 0x14 v4, channels 0x15 v3, modifiers 0x16 v4, effects 0x17 v7.
/// 12 (perf): edit deltas: channels delta 0x1B, layout delta 0x1C, intensity map 0x18 (replaces the factor list) + factors 0x1D.
/// 13 (perf): effects packet 0x17 v8 (chaser cycles per effect; the engine derives the member chasers' common cycle).
/// 14: both lines merged: effects packet 0x17 v9 (u32 counts, chaser cycles, motion + texture features, u32 texture unit table).
pub const ENGINE_ABI_VERSION: u32 = 14;

// Browser bindings (WasmEngine + JS plugin runtime).
#[cfg(target_arch = "wasm32")]
pub mod runtime_js;
#[cfg(target_arch = "wasm32")]
pub mod wasm_bindings;

// Native plugin runtime (wasmtime, ADR 0005 D7); never built for wasm32.
#[cfg(all(feature = "native-runtime", not(target_arch = "wasm32")))]
pub mod runtime_wasmtime;

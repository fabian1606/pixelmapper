// ── Render digests at scale ──────────────────────
//
// Prints an FNV-1a 64 digest of `dmx_buffer`, `render_buffer` and
// `base_buffer` (f32 bits) over a series of frames for large scale
// scenarios, using only the public engine API that existed before the
// million-channels work. Running it on an old checkout and on the current
// one proves bit-identical output at sizes the golden frames do not reach:
//
//   cargo run --release --example render_bench_digest -- [--sizes 100k,1M]
//
// (from rs-engine/; an old checkout: `git archive <rev> rs-engine | tar -x`).
// `RAYON_NUM_THREADS=1` runs the chunked loops in one chunk (thread-count
// independence). With `--features native-runtime` it also digests stacks of
// real plugins (the six built-ins and the golden probe) through
// `WasmtimeRuntime` (`plugins-*` rows).

#[path = "../tests/support/scale.rs"]
mod scale;
#[path = "../tests/support/stacks.rs"]
mod stacks;
#[cfg(feature = "native-runtime")]
#[path = "../tests/support/plugins.rs"]
mod plugins;

use rs_engine_core::effects::EffectDef;
use rs_engine_core::engine::{EffectEngine, ModifierInstance};
use rs_engine_core::signatures::Signature;
use rs_engine_core::texture::TextureKind;
use scale::{NativeStandIn, Variant};
use stacks::{mixed_effects, mixed_modifiers};

/// FNV-1a 64 over bytes.
struct Fnv(u64);

impl Fnv {
    fn bytes(&mut self, data: &[u8]) {
        for &b in data {
            self.0 = (self.0 ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    fn floats(&mut self, data: &[f32]) {
        for v in data {
            self.bytes(&v.to_bits().to_le_bytes());
        }
    }
}

/// Renders `frames` frames and returns the digest over all buffers.
fn digest(e: &mut EffectEngine, times: &[f32]) -> u64 {
    let mut h = Fnv(0xcbf2_9ce4_8422_2325);
    for &t in times {
        e.render(t, 16.0);
        h.bytes(&e.dmx_buffer);
        h.floats(&e.render_buffer);
        h.floats(&e.base_buffer);
    }
    h.0
}

fn main() {
    let mut sizes = vec![100_000usize, 1_000_000];
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--sizes" => {
                sizes = it
                    .next()
                    .expect("--sizes a,b")
                    .split(',')
                    .map(|s| match s.strip_suffix(['k', 'K']) {
                        Some(n) => n.parse::<usize>().unwrap() * 1_000,
                        None => match s.strip_suffix(['m', 'M']) {
                            Some(n) => n.parse::<usize>().unwrap() * 1_000_000,
                            None => s.parse().unwrap(),
                        },
                    })
                    .collect()
            }
            other => panic!("unknown argument {other}"),
        }
    }
    // Coarse jumps, then a run of 16 ms ticks (caches that only advance).
    let mut times: Vec<f32> = (0..12).map(|k| 900.0 + k as f32 * 137.0).collect();
    times.extend((0..40).map(|k| 3000.0 + k as f32 * 16.0));
    for n in sizes {
        let strips = scale::strip_count(n);
        let cases: Vec<(&str, Variant, bool, Vec<EffectDef>, Vec<ModifierInstance>, bool)> = vec![
            ("own-playing-ranged", Variant::OwnPlaying, true, vec![], vec![], false),
            ("shared-heavy", Variant::SharedPlaying, false, scale::effects_heavy(), vec![], false),
            (
                "own-realistic",
                Variant::OwnPlaying,
                false,
                vec![
                    scale::effect(1, vec![scale::travel_segment()], vec![scale::texture(TextureKind::Noise, 7)]),
                    scale::effect(2, vec![scale::travel_segment()], vec![scale::texture(TextureKind::Sparkle, 8)]),
                ],
                vec![scale::modifier(1, Signature::Scalar), scale::modifier(2, Signature::Rgb)],
                false,
            ),
            ("own-mixed", Variant::OwnStatic, true, mixed_effects(strips), mixed_modifiers(strips), true),
        ];
        for (name, variant, ranged, effects, mods, intensity) in cases {
            let mut e = scale::build(n, variant, ranged, Box::new(NativeStandIn)).engine;
            e.sync_effects(effects);
            e.sync_modifiers(mods);
            if intensity {
                e.set_intensity((0..n).step_by(7).map(|i| (scale::dmx_index(i), 0.5 + (i % 5) as f32 * 0.1)).collect());
            }
            println!("{n} {name} {:016x}", digest(&mut e, &times));
        }
        // 16-bit dimmer / pan / tilt + RGBW fixtures (10 channels each).
        let mut e = stacks::wide_engine(n / 10, Box::new(NativeStandIn));
        println!("{n} wide-16bit {:016x}", digest(&mut e, &times));
        #[cfg(feature = "native-runtime")]
        plugin_digests(n, &times);
    }
}

/// Real plugins through wasmtime on own playing values: every plugin of the
/// table alone (scalar ones on every channel, rgb ones on every head), then
/// all of them stacked under the realistic effects. A plugin error is a
/// failure (it would hide a difference behind a disabled instance).
#[cfg(feature = "native-runtime")]
fn plugin_digests(n: usize, times: &[f32]) {
    let (table, blobs) = plugins::table();
    let check = |e: &EffectEngine, events: &plugins::Events, name: &str| {
        let errors: Vec<_> = events.lock().unwrap().iter().filter(|ev| matches!(ev, rs_engine_core::runtime_wasmtime::RuntimeEvent::PluginError { .. })).cloned().collect();
        assert!(errors.is_empty() && e.instances.iter().all(|i| !i.disabled), "{name}: plugin errors {errors:?}");
    };
    for p in &table {
        let (runtime, events) = plugins::runtime(&blobs);
        let mut e = scale::build(n, Variant::OwnPlaying, false, Box::new(runtime)).engine;
        e.sync_modifiers(vec![plugins::instance(0x300 + p.index, p)]);
        let d = digest(&mut e, times);
        check(&e, &events, &p.name);
        println!("{n} plugins-{} {d:016x}", p.name);
    }
    let (runtime, events) = plugins::runtime(&blobs);
    let mut e = scale::build(n, Variant::OwnPlaying, false, Box::new(runtime)).engine;
    e.sync_effects(vec![
        scale::effect(1, vec![scale::travel_segment()], vec![scale::texture(TextureKind::Noise, 7)]),
        scale::effect(2, vec![scale::travel_segment()], vec![scale::texture(TextureKind::Sparkle, 8)]),
    ]);
    e.sync_modifiers(table.iter().map(|p| plugins::instance(0x400 + p.index, p)).collect());
    let d = digest(&mut e, times);
    check(&e, &events, "stack");
    println!("{n} plugins-stack {d:016x}");
}

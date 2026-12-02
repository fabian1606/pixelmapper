// ── Render benchmark ─────────────────────────────
//
// Measures `EffectEngine::render` (mean / p50 / p99 / max per frame, warm-up frames
// excluded) for scale scenarios of up to 1,000,000 DMX channels
// (`tests/support/scale.rs`), plus the `sync_layout` / `sync_channels` times.
// Baseline numbers: architecture/performance-baseline.md.
//
// Run (from rs-engine/):
//   cargo run --release --example render_bench --features native-runtime
//   … -- --sizes 10k,65k --frames 50 --case plugin --markdown
//
// Options:
//   --sizes a,b,…   channel counts (k = 1,000, M = 1,000,000); default 10k,65k,250k,1M
//   --frames n      max measured frames per case (default 100; fewer when a
//                   case is slow, see FRAME_BUDGET)
//   --time s        measuring time per case that limits the frame count
//                   (default 3 s; `--frames 600 --time 60` = 600 frames)
//   --case s        only cases whose id contains `s`
//   --markdown      print the result table as Markdown
//   --serial        render on one thread (`EffectEngine::set_parallel(false)`,
//                   the code path of the wasm32 build)
//   --threads n     render pool of n threads set up like the desktop host's
//                   (`par::configure`; pool and calling thread at the
//                   user-interactive QoS class on macOS); default: rayon's pool
//   --stages        print the median wall time per render stage of each case
//                   (`EffectEngine::stage_times`)
//   --paced         start frames on a 16 ms grid (idle time between frames,
//                   as the engine thread) instead of back to back
//   --rt            calling thread with the Mach time-constraint policy of the
//                   desktop engine thread (period 16 ms, computation 5 ms)
//   --in-pool       each render runs on a render-pool worker (the calling
//                   thread only waits), instead of on the calling thread
//   --show dir      case `show`: replays the native show test's packets
//                   (`src-tauri/src/engine/tests/native_show_e2e.rs`, generated
//                   by `tests/native-show`) instead of the scale cases:
//                   layout, channels, intensity map (+ `factors-0.bin` with
//                   `--show-factors`), effects, modifiers with the built-in
//                   plugins of `public/plugins`
//
// Modifier cases use a cheap native stand-in plugin (engine overhead only);
// `plugin-*` cases run every built-in plugin through `WasmtimeRuntime` with
// the default config. Plugin params, signature, output and blend are read by
// replaying the single-plugin parity fixtures. An instance the runtime
// disables (trap, memory cap, budget, timeout) is reported as `TRAP`.
// `realistic-plugins-2` / `-4` are the realistic stack with real built-in
// plugins (golden default params, `tests/support/plugins.rs`) instead of
// the stand-in: waveform (scalar, every channel) + color-adjust (rgb, every
// head), and additionally sequencer (scalar) + corner-wave (rgb).

#[path = "../tests/support/scale.rs"]
mod scale;
#[path = "../tests/support/plugins.rs"]
mod plugins;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rs_engine_core::engine::{EffectEngine, ModifierInstance};
use rs_engine_core::runtime_wasmtime::{PluginBlob, RuntimeEvent, WasmtimeRuntime};
use rs_engine_core::signatures::Signature;
use scale::{NativeStandIn, Variant};
use serde_json::Value;

// ── Settings ─────────────────────────────────────

/// Unmeasured frames before each case.
const WARMUP_FRAMES: usize = 3;
/// Default max measured frames per case.
const DEFAULT_FRAMES: usize = 100;
/// Min measured frames per case.
const MIN_FRAMES: usize = 5;
/// Rough measuring time per case: slow cases get fewer frames.
const FRAME_BUDGET: Duration = Duration::from_secs(3);
/// Frame interval (ms) of the simulated engine tick.
const TICK_MS: f32 = 16.0;
/// Single-plugin parity fixtures (plugin name = fixture name).
const PLUGIN_FIXTURES: [&str; 6] = ["waveform", "noise", "sequencer", "mirror-runner", "color-adjust", "corner-wave"];

// ── Arguments ────────────────────────────────────

/// `--paced` (read by `measure`).
static PACED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// `--stages` (read by `measure`).
static STAGES: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// `--in-pool`: render on a pool worker.
static IN_POOL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Parsed command line.
struct Args {
    sizes: Vec<usize>,
    frames: usize,
    case: Option<String>,
    markdown: bool,
    serial: bool,
    /// Measuring time per case (limits the frame count).
    time: Duration,
    /// Render pool size (`--threads`; 0 = rayon's default pool).
    threads: usize,
    /// `--show dir`: the native show's packets.
    show: Option<PathBuf>,
    /// `--show-factors`: also dispatch the show's first fader factors.
    show_factors: bool,
}

/// Parses `10k`, `65000`, `1M`.
fn parse_size(s: &str) -> usize {
    let s = s.trim();
    let (num, mul) = match s.chars().last() {
        Some('k' | 'K') => (&s[..s.len() - 1], 1_000.0),
        Some('m' | 'M') => (&s[..s.len() - 1], 1_000_000.0),
        _ => (s, 1.0),
    };
    let v: f64 = num.parse().unwrap_or_else(|_| panic!("bad size {s:?}"));
    (v * mul).round() as usize
}

/// Reads the command line (see the header).
fn parse_args() -> Args {
    let mut args = Args { sizes: vec![10_000, 65_000, 250_000, 1_000_000], frames: DEFAULT_FRAMES, case: None, markdown: false, serial: false, time: FRAME_BUDGET, threads: 0, show: None, show_factors: false };
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--sizes" => args.sizes = it.next().expect("--sizes a,b").split(',').map(parse_size).collect(),
            "--frames" => args.frames = it.next().expect("--frames n").parse::<usize>().expect("--frames n").max(1),
            "--case" => args.case = it.next(),
            "--markdown" => args.markdown = true,
            "--serial" => args.serial = true,
            "--threads" => args.threads = it.next().expect("--threads n").parse::<usize>().expect("--threads n"),
            "--paced" => PACED.store(true, std::sync::atomic::Ordering::Relaxed),
            "--stages" => STAGES.store(true, std::sync::atomic::Ordering::Relaxed),
            "--show" => args.show = Some(PathBuf::from(it.next().expect("--show dir"))),
            "--show-factors" => args.show_factors = true,
            "--in-pool" => IN_POOL.store(true, std::sync::atomic::Ordering::Relaxed),
            "--rt" => time_constraint(),
            "--time" => args.time = Duration::from_secs_f64(it.next().expect("--time s").parse::<f64>().expect("--time s")),
            "-h" | "--help" => {
                println!("render_bench [--sizes 10k,65k,250k,1M] [--frames n] [--case <substring>] [--markdown] [--serial] [--time s] [--threads n] [--paced] [--stages]");
                std::process::exit(0);
            }
            other => panic!("unknown argument {other:?} (see --help)"),
        }
    }
    args
}

// ── Built-in plugins ─────────────────────────────

/// A built-in plugin and its default instance from the parity fixture.
struct PluginCase {
    name: String,
    blob: PluginBlob,
    instance: ModifierInstance,
}

/// Parity fixture directory.
fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/parity")
}

/// Decodes hex.
fn hex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex")).collect()
}

/// Plugin blob of a `sha256:<hex>` hash from the fixture plugins.
fn blob(hash: &str) -> PluginBlob {
    let path = fixture_dir().join("plugins").join(format!("{}.wasm", hash.strip_prefix("sha256:").unwrap_or(hash)));
    PluginBlob { hash: hash.to_string(), wasm: std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())) }
}

/// Replays a fixture up to its first modifiers packet and returns the plugin
/// and the decoded instance (default params, signature, output, blend);
/// `None` when the fixture's packets no longer decode (stale fixture).
fn plugin_case(name: &str) -> Option<PluginCase> {
    let path = fixture_dir().join(format!("{name}.json"));
    let json: Value = serde_json::from_str(&std::fs::read_to_string(&path).expect("read fixture")).expect("parse fixture");
    let runtime = WasmtimeRuntime::new().expect("runtime");
    runtime.set_event_sink(|_| {});
    let mut engine = EffectEngine::with_runtime(Box::new(runtime.clone()));
    let mut plugin: Option<PluginBlob> = None;
    for step in json["steps"].as_array().expect("steps") {
        let num = |k: &str| step[k].as_f64().expect("number") as f32;
        match step["op"].as_str().expect("op") {
            "reset_clock" => engine.reset_clock(num("bpm")),
            "set_bpm_at" => engine.set_bpm_at(num("bpm"), num("atMs")),
            "plugins" => {
                let table = step["table"].as_array().expect("table");
                assert_eq!(table.len(), 1, "{name}: not a single-plugin fixture");
                let b = blob(table[0].as_str().expect("hash"));
                runtime.sync_plugins(std::slice::from_ref(&b));
                plugin = Some(b);
            }
            "dispatch" => {
                let ty = step["type"].as_u64().expect("type") as u8;
                if engine.dispatch_bin(ty, &hex(step["data"].as_str().expect("data"))) < 0 {
                    eprintln!("plugin {name}: fixture packet 0x{ty:x} rejected (stale parity fixture?), case skipped");
                    return None;
                }
                if ty == 0x16 {
                    break;
                }
            }
            _ => break,
        }
    }
    let instance = engine.instances.first().cloned()?;
    Some(PluginCase { name: name.to_string(), blob: plugin?, instance })
}

// ── Measuring ────────────────────────────────────

/// Result of one case at one size.
enum Outcome {
    /// Frame times in ms.
    Timed { mean: f64, p50: f64, p99: f64, max: f64, frames: usize },
    /// One-off duration (syncs).
    Once(f64),
    /// The runtime disabled an instance.
    Trap(String),
    /// Case does not apply.
    Skip(String),
}

impl Outcome {
    /// Table cell text.
    fn cell(&self) -> String {
        match self {
            Outcome::Timed { mean, p50, p99, max, .. } => format!("{mean:.2} / {p50:.2} / {p99:.2} / {max:.2}"),
            Outcome::Once(ms) => format!("{ms:.1}"),
            Outcome::Trap(m) => format!("TRAP ({m})"),
            Outcome::Skip(m) => format!("n/a ({m})"),
        }
    }
}

/// Runtime events of the current case.
type Events = Arc<Mutex<Vec<RuntimeEvent>>>;

/// Reason an instance of `e` got disabled (last plugin error, if any).
fn trap_reason(e: &EffectEngine, events: &Events) -> Option<String> {
    if !e.instances.iter().any(|i| i.disabled) {
        return None;
    }
    let events = events.lock().unwrap();
    let last = events.iter().rev().find_map(|ev| match ev {
        // Drop the repeated "trap: wasm trap: wasm" prefixes of wasmtime messages.
        RuntimeEvent::PluginError { message, .. } => {
            let mut m = message.as_str();
            while let Some(rest) = m.strip_prefix("trap: ").or_else(|| m.strip_prefix("wasm trap: ")) {
                m = rest;
            }
            Some(m.to_string())
        }
        _ => None,
    });
    let msg = last.unwrap_or_else(|| "instance disabled".to_string());
    // One line, bounded length.
    let msg: String = msg.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(if msg.chars().count() > 90 { format!("{}…", msg.chars().take(90).collect::<String>()) } else { msg })
}

/// Renders warm-up frames, then up to `max_frames` measured 16 ms frames.
/// `budget`: measuring time (about; limits the frame count).
fn measure(e: &mut EffectEngine, max_frames: usize, budget: Duration, events: &Events) -> Outcome {
    events.lock().unwrap().clear();
    let mut time = 1000.0f32;
    // `--paced`: next frame start on the 16 ms grid (restarted after an overrun).
    let paced = PACED.load(std::sync::atomic::Ordering::Relaxed);
    let mut next = Instant::now();
    let mut frame = |e: &mut EffectEngine| {
        if paced {
            let now = Instant::now();
            if next > now {
                std::thread::sleep(next - now);
            }
            next = next.max(now) + Duration::from_millis(TICK_MS as u64);
        }
        let t = Instant::now();
        if IN_POOL.load(std::sync::atomic::Ordering::Relaxed) {
            /// The engine is not `Send`; the calling thread waits until the job is done.
            struct AssertSend<T>(T);
            // SAFETY: only one thread touches the engine at a time (this one waits in `join`).
            unsafe impl<T> Send for AssertSend<T> {}
            let job = AssertSend(&mut *e);
            rayon::join(move || { let job = job; job.0.render(time, TICK_MS) }, || ());
        } else {
            e.render(time, TICK_MS);
        }
        time += TICK_MS;
        t.elapsed()
    };
    let mut warm = Duration::ZERO;
    for _ in 0..WARMUP_FRAMES {
        warm += frame(e);
        if let Some(r) = trap_reason(e, events) {
            return Outcome::Trap(r);
        }
    }
    // Adaptive frame count: about FRAME_BUDGET of measuring per case.
    let per_frame = (warm / WARMUP_FRAMES as u32).max(Duration::from_micros(1));
    let frames = ((budget.as_secs_f64() / per_frame.as_secs_f64()) as usize).clamp(MIN_FRAMES.min(max_frames), max_frames);
    let mut ms: Vec<f64> = Vec::with_capacity(frames);
    let mut stages: [Vec<f64>; 5] = Default::default();
    for _ in 0..frames {
        ms.push(frame(e).as_secs_f64() * 1e3);
        if let Some(r) = trap_reason(e, events) {
            return Outcome::Trap(r);
        }
        let st = e.stage_times;
        for (list, v) in stages.iter_mut().zip([st.chasers, st.effects, st.plugins, st.blend, st.output]) {
            list.push(v);
        }
    }
    if STAGES.load(std::sync::atomic::Ordering::Relaxed) {
        // Median per stage (robust against frames hit by background load), and p99.
        let sorted = stages.map(|mut v| {
            v.sort_by(|a, b| a.total_cmp(b));
            v
        });
        let m = sorted.each_ref().map(|v| v[v.len() / 2] / 1e3);
        let p = sorted.each_ref().map(|v| v[((v.len() - 1) as f64 * 0.99).round() as usize] / 1e3);
        eprintln!("    stages (p50 ms): chasers {:.2}  effects {:.2}  plugins {:.2}  blend {:.2}  output {:.2}", m[0], m[1], m[2], m[3], m[4]);
        eprintln!("    stages (p99 ms): chasers {:.2}  effects {:.2}  plugins {:.2}  blend {:.2}  output {:.2}", p[0], p[1], p[2], p[3], p[4]);
    }
    ms.sort_by(|a, b| a.total_cmp(b));
    let mean = ms.iter().sum::<f64>() / ms.len() as f64;
    // Nearest-rank percentiles.
    let pct = |q: f64| ms[((ms.len() as f64 * q).ceil() as usize).clamp(1, ms.len()) - 1];
    Outcome::Timed { mean, p50: pct(0.5), p99: pct(0.99), max: ms[ms.len() - 1], frames }
}

// ── Cases ────────────────────────────────────────

/// Results: case id → size → outcome (case order kept separately).
struct Results {
    order: Vec<String>,
    cells: BTreeMap<String, BTreeMap<usize, Outcome>>,
}

impl Results {
    /// Records (and echoes to stderr) one outcome.
    fn put(&mut self, case: &str, size: usize, outcome: Outcome) {
        if !self.order.iter().any(|c| c == case) {
            self.order.push(case.to_string());
        }
        let extra = match &outcome {
            Outcome::Timed { frames, .. } => format!("  ({frames} frames)"),
            _ => String::new(),
        };
        eprintln!("  {:<28} {:>9}  {}{extra}", case, label(size), outcome.cell());
        let row = self.cells.entry(case.to_string()).or_default();
        // Syncs run once per built engine: keep the best of a size's builds.
        if let (Some(Outcome::Once(prev)), Outcome::Once(now)) = (row.get(&size), &outcome) {
            if prev <= now {
                return;
            }
        }
        row.insert(size, outcome);
    }
}

/// `10k`, `1M`, … for a channel count.
fn label(n: usize) -> String {
    if n >= 1_000_000 && n % 1_000_000 == 0 {
        format!("{}M", n / 1_000_000)
    } else if n >= 1_000 && n % 1_000 == 0 {
        format!("{}k", n / 1_000)
    } else {
        n.to_string()
    }
}

/// Runs every selected case at `n` channels.
fn run_size(n: usize, args: &Args, plugins: &[PluginCase], res: &mut Results) {
    let want = |id: &str| args.case.as_deref().is_none_or(|f| id.contains(f));
    let events: Events = Arc::default();
    let serial = args.serial;
    let build = |variant: Variant, runtime: Box<dyn rs_engine_core::runtime::ModifierRuntime>, res: &mut Results, sync_case: &str| {
        let mut b = scale::build(n, variant, false, runtime);
        res.put("sync_layout", n, Outcome::Once(b.sync_layout.as_secs_f64() * 1e3));
        res.put(sync_case, n, Outcome::Once(b.sync_channels.as_secs_f64() * 1e3));
        b.engine.set_parallel(!serial);
        b.engine
    };
    eprintln!("── {n} channels ({} strips)", scale::strip_count(n));

    // Own values: one ChannelEntry per channel.
    if want("static-own") {
        let mut e = build(Variant::OwnStatic, Box::new(NativeStandIn), res, "sync_channels (own)");
        res.put("static-own", n, measure(&mut e, args.frames, args.time, &events));
    }
    if want("chasers-own") {
        let mut e = build(Variant::OwnPlaying, Box::new(NativeStandIn), res, "sync_channels (own)");
        res.put("chasers-own", n, measure(&mut e, args.frames, args.time, &events));
    }

    // Own timing per channel: one distinct timing (step length) per channel.
    if want("chasers-own-timing") {
        let mut e = build(Variant::OwnPlaying, Box::new(NativeStandIn), res, "sync_channels (own)");
        let t = Instant::now();
        e.sync_channels(own_timing_entries(n));
        res.put("sync_channels (own timing)", n, Outcome::Once(t.elapsed().as_secs_f64() * 1e3));
        res.put("chasers-own-timing", n, measure(&mut e, args.frames, args.time, &events));
    }

    // Realistic stack: own playing chasers + 2 effects (segment + texture
    // each) + a scalar and an rgb modifier (stand-in plugin).
    if want("realistic") {
        let mut e = build(Variant::OwnPlaying, Box::new(NativeStandIn), res, "sync_channels (own)");
        e.sync_effects(realistic_effects());
        e.sync_modifiers(vec![scale::modifier(1, Signature::Scalar), scale::modifier(2, Signature::Rgb)]);
        // First frame after the syncs: builds the effect plans / caches and
        // the modifier sample caches.
        let t = Instant::now();
        e.render(1000.0 - TICK_MS, TICK_MS);
        res.put("realistic first frame", n, Outcome::Once(t.elapsed().as_secs_f64() * 1e3));
        res.put("realistic", n, measure(&mut e, args.frames, args.time, &events));
        if want("realistic-edit") {
            measure_edits(&mut e, n, args.frames, res);
        }
    }

    // Realistic stack with real built-in plugins through wasmtime.
    for (id, names) in [("realistic-plugins-2", &["waveform", "color-adjust"][..]), ("realistic-plugins-4", &["waveform", "color-adjust", "sequencer", "corner-wave"][..])] {
        if !want(id) {
            continue;
        }
        let (table, blobs) = plugins::table();
        let (runtime, plugin_events) = plugins::runtime(&blobs);
        let mut e = build(Variant::OwnPlaying, Box::new(runtime), res, "sync_channels (own)");
        e.sync_effects(realistic_effects());
        e.sync_modifiers(names.iter().enumerate().map(|(k, name)| plugins::instance(0x200 + k as u32, plugins::find(&table, name))).collect());
        let t = Instant::now();
        e.render(1000.0 - TICK_MS, TICK_MS);
        res.put(&format!("{id} first frame"), n, Outcome::Once(t.elapsed().as_secs_f64() * 1e3));
        res.put(id, n, measure(&mut e, args.frames, args.time, &plugin_events));
    }

    // Shared playing chaser + effects / stand-in modifiers on top.
    let shared = ["chasers-shared", "effect-segment", "effect-segment-noise", "effects-heavy-3", "mod-scalar-1", "mod-scalar-4", "mod-rgb-1"];
    if shared.iter().any(|c| want(c)) {
        let mut e = build(Variant::SharedPlaying, Box::new(NativeStandIn), res, "sync_channels (shared)");
        if want("chasers-shared") {
            res.put("chasers-shared", n, measure(&mut e, args.frames, args.time, &events));
        }
        for (id, effects) in [("effect-segment", scale::effects_segment()), ("effect-segment-noise", scale::effects_segment_noise()), ("effects-heavy-3", scale::effects_heavy())] {
            if want(id) {
                e.sync_effects(effects);
                res.put(id, n, measure(&mut e, args.frames, args.time, &events));
                e.sync_effects(vec![]);
            }
        }
        let mods: [(&str, Vec<ModifierInstance>); 3] = [
            ("mod-scalar-1", vec![scale::modifier(1, Signature::Scalar)]),
            ("mod-scalar-4", (1..=4).map(|k| scale::modifier(k, Signature::Scalar)).collect()),
            ("mod-rgb-1", vec![scale::modifier(1, Signature::Rgb)]),
        ];
        for (id, list) in mods {
            if want(id) {
                e.sync_modifiers(list);
                res.put(id, n, measure(&mut e, args.frames, args.time, &events));
                e.sync_modifiers(vec![]);
            }
        }
    }

    // Built-in plugins through wasmtime (default config) on the shared chaser.
    let selected: Vec<(usize, &PluginCase)> = plugins.iter().enumerate().filter(|(_, p)| want(&format!("plugin-{}", p.name))).collect();
    if !selected.is_empty() {
        let runtime = WasmtimeRuntime::new().expect("wasmtime runtime");
        let sink = events.clone();
        runtime.set_event_sink(move |ev| sink.lock().unwrap().push(ev));
        let blobs: Vec<PluginBlob> = plugins.iter().map(|p| p.blob.clone()).collect();
        runtime.sync_plugins(&blobs);
        let mut e = build(Variant::SharedPlaying, Box::new(runtime.clone()), res, "sync_channels (shared)");
        for (k, p) in selected {
            let id = format!("plugin-{}", p.name);
            let mut inst = p.instance.clone();
            // Fresh key per case; every fixture and every channel type of the layout.
            inst.key = 0x100 + k as u32;
            inst.plugin = k as u32;
            inst.fixture_mask = None;
            inst.channel_types.clear();
            let samples = match inst.signature {
                Signature::Scalar => e.targets.len(),
                Signature::Rgb => e.heads.iter().filter(|h| h.color.is_some()).count(),
                Signature::PanTilt => 0,
            };
            if samples == 0 {
                res.put(&id, n, Outcome::Skip(format!("{:?}: no samples in an RGB layout", inst.signature)));
                continue;
            }
            events.lock().unwrap().clear();
            e.sync_modifiers(vec![inst]);
            let outcome = match trap_reason(&e, &events) {
                Some(r) => Outcome::Trap(format!("prepare: {r}")),
                None => match measure(&mut e, args.frames, args.time, &events) {
                    // Name the sample count: the memory cap is per call.
                    Outcome::Trap(r) => Outcome::Trap(format!("{samples} samples: {r}")),
                    timed => timed,
                },
            };
            res.put(&id, n, outcome);
            e.sync_modifiers(vec![]);
        }
    }
}

// ── Native show replay ───────────────────────────

/// `--show dir`: the packets of the native show test, dispatched in the
/// host's order, then measured like every case (size column 0).
fn run_show(dir: &Path, args: &Args, res: &mut Results) {
    let read = |name: &str| std::fs::read(dir.join(name)).unwrap_or_else(|e| panic!("{}: {e}", dir.join(name).display()));
    let hashes: Vec<String> = serde_json::from_slice(&read("plugins.json")).expect("plugins.json");
    let table: Vec<String> = serde_json::from_slice(&read("modifiers.json")).expect("modifiers.json");
    let public = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../public/plugins");
    let runtime = WasmtimeRuntime::new().expect("wasmtime runtime");
    let events: Events = Arc::default();
    let sink = events.clone();
    runtime.set_event_sink(move |ev| sink.lock().unwrap().push(ev));
    for h in &hashes {
        let wasm = std::fs::read(public.join(format!("{}.wasm", h.trim_start_matches("sha256:")))).expect("built-in plugin wasm (bun run build:plugins)");
        runtime.load(h, &wasm).expect("plugin load");
    }
    let mut e = EffectEngine::with_runtime(Box::new(runtime.clone()));
    e.set_parallel(!args.serial);
    let t = Instant::now();
    for (ty, name) in [(0x14u8, "layout.bin"), (0x15, "channels.bin"), (0x18, "intensity.bin"), (0x17, "effects.bin")] {
        assert!(e.dispatch_bin(ty, &read(name)) >= 0, "{name} rejected");
    }
    if args.show_factors {
        assert!(e.dispatch_bin(0x1D, &read("factors-0.bin")) >= 0, "factors rejected");
    }
    runtime.set_table(&table);
    assert!(e.dispatch_bin(0x16, &read("modifiers.bin")) >= 0, "modifiers rejected");
    res.put("show syncs", 0, Outcome::Once(t.elapsed().as_secs_f64() * 1e3));
    let t = Instant::now();
    e.render(1000.0 - TICK_MS, TICK_MS);
    res.put("show first frame", 0, Outcome::Once(t.elapsed().as_secs_f64() * 1e3));
    res.put("show", 0, measure(&mut e, args.frames, args.time, &events));
}

// ── Edits on the realistic stack ─────────────────

/// Timed outcome of a list of durations in ms (nearest-rank percentiles).
fn timed(mut ms: Vec<f64>) -> Outcome {
    ms.sort_by(|a, b| a.total_cmp(b));
    let mean = ms.iter().sum::<f64>() / ms.len() as f64;
    let pct = |q: f64| ms[((ms.len() as f64 * q).ceil() as usize).clamp(1, ms.len()) - 1];
    Outcome::Timed { mean, p50: pct(0.5), p99: pct(0.99), max: ms[ms.len() - 1], frames: ms.len() }
}

/// Layout packet 0x14 v4 of `entries` (what the host dispatches on add / delete).
fn layout_packet(entries: &[rs_engine_core::engine::LayoutEntry], meters_per_unit: f32) -> Vec<u8> {
    let mut b = Vec::with_capacity(8 + entries.iter().map(|f| 12 + 32 * f.channels.len()).sum::<usize>());
    b.extend(meters_per_unit.to_le_bytes());
    b.extend((entries.len() as u32).to_le_bytes());
    let wire = |v: usize| if v == rs_engine_core::bin_protocol::NO_FINE_BYTE { u32::MAX } else { v as u32 };
    for f in entries {
        b.extend((f.group_index as u32).to_le_bytes());
        b.extend(f.id_hash.to_le_bytes());
        b.extend((f.channels.len() as u32).to_le_bytes());
        for c in &f.channels {
            b.extend((c.dmx_index as u32).to_le_bytes());
            b.push(c.channel_type_id);
            for v in [c.world_x, c.world_y, c.world_z] {
                b.extend(v.to_le_bytes());
            }
            b.push(c.resolution);
            b.extend(wire(c.fine_offsets[0]).to_le_bytes());
            b.extend(wire(c.fine_offsets[1]).to_le_bytes());
            b.push(c.range_min);
            b.push(c.range_max);
            b.extend(c.head_index.to_le_bytes());
        }
    }
    b
}

/// Edits on a running realistic engine, each followed by the next frame:
///   - `move` drags one inner strip (a layout delta per frame, room unchanged),
///   - `move edge` drags the last strip outward (the room grows every frame),
///   - `relayout` dispatches a full layout packet (add / delete a fixture).
fn measure_edits(e: &mut EffectEngine, n: usize, frames: usize, res: &mut Results) {
    use rs_engine_core::engine::layout::LayoutDelta;
    let base = scale::layout(n, false);
    let strips = base.len();
    let mut time = 100_000.0f32;
    for (id, strip, step) in [("realistic-edit move", strips / 2, 1e-5f32), ("realistic-edit move edge", strips - 1, 1e-3)] {
        let (mut apply, mut after) = (Vec::new(), Vec::new());
        for k in 0..frames.min(60) {
            let f = &base[strip];
            let dx = step * (k + 1) as f32;
            let delta = LayoutDelta {
                fixtures: vec![(f.group_index, f.channels.len())],
                xyz: f.channels.iter().map(|c| [c.world_x + dx, c.world_y, c.world_z]).collect(),
            };
            let t = Instant::now();
            assert!(e.apply_layout_delta(&delta));
            apply.push(t.elapsed().as_secs_f64() * 1e3);
            let t = Instant::now();
            e.render(time, TICK_MS);
            after.push(t.elapsed().as_secs_f64() * 1e3);
            time += TICK_MS;
        }
        res.put(&format!("{id} (delta)"), n, timed(apply));
        res.put(&format!("{id} (frame)"), n, timed(after));
    }
    // Full layout (positions back to the base layout) through the packet parser.
    let packet = layout_packet(&base, e.meters_per_unit);
    let (mut sync, mut after) = (Vec::new(), Vec::new());
    for _ in 0..3 {
        let t = Instant::now();
        assert_eq!(e.dispatch_bin(0x14, &packet), strips as i32);
        sync.push(t.elapsed().as_secs_f64() * 1e3);
        let t = Instant::now();
        e.render(time, TICK_MS);
        after.push(t.elapsed().as_secs_f64() * 1e3);
        time += TICK_MS;
        for _ in 0..5 {
            e.render(time, TICK_MS);
            time += TICK_MS;
        }
    }
    res.put("realistic-edit relayout (dispatch)", n, timed(sync));
    res.put("realistic-edit relayout (frame)", n, timed(after));
    // The same as a layout job (native host): engine-thread part (take +
    // install), the build on another thread, and the first frame after it.
    let (mut thread, mut build, mut after) = (Vec::new(), Vec::new(), Vec::new());
    for _ in 0..3 {
        let t = Instant::now();
        let job = e.layout_job(packet.clone(), true);
        let taken = t.elapsed();
        let t = Instant::now();
        let prepared = std::thread::spawn(move || job.build()).join().unwrap().expect("layout parses");
        build.push(t.elapsed().as_secs_f64() * 1e3);
        let t = Instant::now();
        assert_eq!(e.install_layout(prepared), strips as i32);
        thread.push((taken + t.elapsed()).as_secs_f64() * 1e3);
        let t = Instant::now();
        e.render(time, TICK_MS);
        after.push(t.elapsed().as_secs_f64() * 1e3);
        time += TICK_MS;
        for _ in 0..5 {
            e.render(time, TICK_MS);
            time += TICK_MS;
        }
    }
    res.put("realistic-edit relayout job (engine thread)", n, timed(thread));
    res.put("realistic-edit relayout job (build, other thread)", n, timed(build));
    res.put("realistic-edit relayout job (frame)", n, timed(after));
}

// ── Extra scenarios ──────────────────────────────

/// One `ChannelEntry` per channel with its own 4 steps and its own step
/// length (1–2.5 beats): every channel has a distinct timing.
fn own_timing_entries(n: usize) -> Vec<rs_engine_core::engine::ChannelEntry> {
    (0..n)
        .map(|i| {
            let mut chaser = scale::playing_chaser(scale::own_steps(i));
            chaser.step_duration.beat_value = 1.0 + (i % 1024) as f32 / 1024.0 * 1.5 + (i / 1024) as f32 * 1e-6;
            rs_engine_core::engine::ChannelEntry { dmx_indices: vec![scale::dmx_index(i)], chaser }
        })
        .collect()
}

/// Two effects on every fixture: travel segment + noise, travel segment + sparkle.
fn realistic_effects() -> Vec<rs_engine_core::effects::EffectDef> {
    use rs_engine_core::texture::TextureKind;
    vec![
        scale::effect(1, vec![scale::travel_segment()], vec![scale::texture(TextureKind::Noise, 7)]),
        scale::effect(2, vec![scale::travel_segment()], vec![scale::texture(TextureKind::Sparkle, 8)]),
    ]
}

// ── Output ───────────────────────────────────────

/// Prints the table (plain or Markdown).
fn print_table(res: &Results, sizes: &[usize], markdown: bool) {
    let head: Vec<String> = sizes.iter().map(|&n| label(n)).collect();
    if markdown {
        println!("| case | {} |", head.join(" | "));
        println!("|---|{}", "---|".repeat(sizes.len()));
    } else {
        println!("\nrender ms: mean / p50 / p99 / max (sync rows: ms once)");
        print!("{:<24}", "case");
        for h in &head {
            print!(" | {h:<34}");
        }
        println!();
    }
    for case in &res.order {
        let row = &res.cells[case];
        let cells: Vec<String> = sizes.iter().map(|n| row.get(n).map(Outcome::cell).unwrap_or_else(|| "-".into())).collect();
        if markdown {
            println!("| {case} | {} |", cells.join(" | "));
        } else {
            print!("{case:<24}");
            for c in &cells {
                print!(" | {c:<34}");
            }
            println!();
        }
    }
}

/// `--threads n`: the render pool as the desktop host sets it up
/// (`src-tauri/src/engine/activity.rs`): n workers at the user-interactive
/// QoS class, the calling (engine) thread at the same class.
fn configure_pool(threads: usize) {
    use rs_engine_core::engine::par::{configure, PoolConfig, PoolRole};
    let setup = Arc::new(|role: PoolRole| {
        if role == PoolRole::Render {
            qos_user_interactive();
        }
    });
    configure(PoolConfig { render_threads: threads, background_threads: 2, setup: Some(setup) }).expect("render pool");
    qos_user_interactive();
    eprintln!("render pool: {threads} threads (user-interactive QoS)");
}

/// `--rt`: the Mach time-constraint policy of the desktop engine thread on
/// the calling thread (period 16 ms, computation 5 ms; macOS only).
fn time_constraint() {
    #[cfg(target_os = "macos")]
    {
        #[repr(C)]
        struct Policy { period: u32, computation: u32, constraint: u32, preemptible: u32 }
        #[repr(C)]
        #[derive(Default)]
        struct Timebase { numer: u32, denom: u32 }
        unsafe extern "C" {
            fn mach_thread_self() -> u32;
            fn mach_timebase_info(info: *mut Timebase) -> i32;
            fn thread_policy_set(thread: u32, flavor: u32, policy_info: *const u32, count: u32) -> i32;
        }
        let mut tb = Timebase::default();
        // SAFETY: valid out pointer.
        unsafe { mach_timebase_info(&mut tb) };
        let abs = |ns: u64| (u128::from(ns) * u128::from(tb.denom) / u128::from(tb.numer.max(1))) as u32;
        let p = Policy { period: abs(16_000_000), computation: abs(5_000_000), constraint: abs(16_000_000), preemptible: 1 };
        // SAFETY: documented layout and count (4) of THREAD_TIME_CONSTRAINT_POLICY (2).
        let rc = unsafe { thread_policy_set(mach_thread_self(), 2, &p as *const Policy as *const u32, 4) };
        eprintln!("time-constraint policy: {}", if rc == 0 { "on" } else { "failed" });
    }
}

/// User-interactive QoS for the current thread (macOS; no-op elsewhere).
fn qos_user_interactive() {
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: i32) -> i32;
        }
        // SAFETY: libSystem call on the current thread; 0x21 = QOS_CLASS_USER_INTERACTIVE.
        unsafe { pthread_set_qos_class_self_np(0x21, 0) };
    }
}

fn main() {
    let args = parse_args();
    if args.threads > 0 {
        configure_pool(args.threads);
    }
    // Plugin fixtures are only replayed when a plugin case is selected.
    let wanted = |name: &&&str| args.case.as_deref().is_none_or(|f| format!("plugin-{name}").contains(f));
    let plugins: Vec<PluginCase> = PLUGIN_FIXTURES.iter().filter(wanted).filter_map(|n| plugin_case(n)).collect();
    for p in &plugins {
        let i = &p.instance;
        eprintln!(
            "plugin {:<14} {:?} output {:?} blend {:?} strength {} params {} distribution {:?} (fixture ranks {})",
            p.name, i.signature, i.output, i.blend, i.strength, i.params.len(), i.distribution.mode, i.distribution.ranks.len()
        );
    }
    let mut res = Results { order: Vec::new(), cells: BTreeMap::new() };
    let started = Instant::now();
    if let Some(dir) = &args.show {
        run_show(dir, &args, &mut res);
        print_table(&res, &[0], args.markdown);
        return;
    }
    for &n in &args.sizes {
        run_size(n, &args, &plugins, &mut res);
    }
    print_table(&res, &args.sizes, args.markdown);
    eprintln!("total {:.1} s", started.elapsed().as_secs_f64());
}

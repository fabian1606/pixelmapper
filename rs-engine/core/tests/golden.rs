// ── Golden frames (Rust API) ─────────────────────
//
// Recorded final DMX frames of scenarios built through the public Rust API
// (`sync_layout`, `sync_channels`, `sync_effects`, `sync_modifiers`,
// `set_intensity`, `output.*`, tempo calls) — no packets, so a packet format
// change cannot touch them. See tests/fixtures/golden/README.md for the file
// format and the regeneration rule (only for intended behaviour changes).
//
//   cargo test --test golden                            chasers, effects, output
//   cargo test --features native-runtime --test golden  + modifiers (wasmtime)
//   PM_WRITE_GOLDEN=1 … --test golden                   rewrite rust/*.json
//
// Scenario groups live in tests/golden/*.rs; this file holds the recorder,
// the frame codec and the compare / write harness.

#![cfg(not(target_arch = "wasm32"))]

mod golden {
    pub mod chasers;
    pub mod effects;
    #[cfg(feature = "native-runtime")]
    pub mod modifiers;
    pub mod output;
    pub mod rig;
}

use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

use rs_engine_core::engine::EffectEngine;
use serde_json::Value;

// ── Paths and mode ───────────────────────────────

/// Golden fixture directory.
pub fn golden_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden")
}

/// True in write mode (`PM_WRITE_GOLDEN=1`).
fn writing() -> bool {
    std::env::var("PM_WRITE_GOLDEN").is_ok_and(|v| v == "1")
}

// ── Frame codec ──────────────────────────────────

/// Frames whose bytes up to the last non-zero one exceed this are hashed.
const HEX_LIMIT: usize = 1024;

/// FNV-1a 64 state.
#[derive(Clone, Copy)]
pub struct Fnv(u64);

impl Fnv {
    pub fn new() -> Self {
        Fnv(0xcbf2_9ce4_8422_2325)
    }
    pub fn bytes(&mut self, data: &[u8]) {
        for &b in data {
            self.0 = (self.0 ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    pub fn hex(self) -> String {
        format!("{:016x}", self.0)
    }
}

/// FNV-1a 64 of `data`.
fn fnv(data: &[u8]) -> String {
    let mut h = Fnv::new();
    h.bytes(data);
    h.hex()
}

/// Lowercase hex of bytes.
fn to_hex(data: &[u8]) -> String {
    let mut s = String::with_capacity(data.len() * 2);
    for b in data {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// One recorded frame.
#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    /// Engine time passed to `render`.
    pub t: f32,
    /// Buffer length.
    pub len: usize,
    /// Hex of the bytes up to the last non-zero one, or `None` when hashed.
    pub dmx: Option<String>,
    /// FNV-1a 64 of all bytes when the frame is too large for hex.
    pub fnv: Option<String>,
}

impl Frame {
    /// Encodes a rendered buffer by the README rule.
    fn encode(t: f32, buf: &[u8]) -> Self {
        let used = buf.iter().rposition(|&b| b != 0).map_or(0, |i| i + 1);
        if used <= HEX_LIMIT {
            Frame { t, len: buf.len(), dmx: Some(to_hex(&buf[..used])), fnv: None }
        } else {
            Frame { t, len: buf.len(), dmx: None, fnv: Some(fnv(buf)) }
        }
    }

    /// JSON line of the frame.
    fn json(&self) -> String {
        match (&self.dmx, &self.fnv) {
            (Some(d), _) => format!("{{ \"t\": {}, \"len\": {}, \"dmx\": \"{d}\" }}", self.t, self.len),
            (_, Some(h)) => format!("{{ \"t\": {}, \"len\": {}, \"fnv\": \"{h}\" }}", self.t, self.len),
            _ => unreachable!(),
        }
    }

    /// Parses a JSON frame.
    fn parse(v: &Value) -> Self {
        Frame {
            t: v["t"].as_f64().expect("frame t") as f32,
            len: v["len"].as_u64().expect("frame len") as usize,
            dmx: v["dmx"].as_str().map(str::to_string),
            fnv: v["fnv"].as_str().map(str::to_string),
        }
    }
}

// ── Recorder ─────────────────────────────────────

/// Renders frames and records a sample of them plus a digest over all.
pub struct Rec {
    pub frames: Vec<Frame>,
    digest: Fnv,
    rendered: usize,
}

impl Rec {
    fn new() -> Self {
        Rec { frames: Vec::new(), digest: Fnv::new(), rendered: 0 }
    }

    /// Renders one frame at `t` (16 ms delta); records it when `record`.
    pub fn render(&mut self, e: &mut EffectEngine, t: f32, record: bool) {
        e.render(t, 16.0);
        let buf = &e.dmx_buffer;
        self.digest.bytes(&(buf.len() as u32).to_le_bytes());
        self.digest.bytes(buf);
        self.rendered += 1;
        if record {
            self.frames.push(Frame::encode(t, buf));
        }
    }

    /// Renders and records every time of `times` (ascending).
    pub fn at(&mut self, e: &mut EffectEngine, times: &[f32]) {
        for &t in times {
            self.render(e, t, true);
        }
    }

    /// Renders ticks `from, from + step, … < to`, recording every `every`-th.
    pub fn sweep(&mut self, e: &mut EffectEngine, from: f32, to: f32, step: f32, every: usize) {
        let mut i = 0usize;
        loop {
            let t = from + step * i as f32;
            if t >= to {
                break;
            }
            self.render(e, t, i % every.max(1) == 0);
            i += 1;
        }
    }
}

// ── Scenarios ────────────────────────────────────

/// One golden scenario: drives its own engine through `run`.
pub struct Scenario {
    pub name: &'static str,
    pub description: &'static str,
    pub run: fn(&mut Rec),
}

/// Result of one scenario run.
struct Outcome {
    name: &'static str,
    description: &'static str,
    frames: Vec<Frame>,
    digest: String,
    rendered: usize,
}

/// Runs a scenario.
fn run(s: &Scenario) -> Outcome {
    let mut rec = Rec::new();
    (s.run)(&mut rec);
    assert!(!rec.frames.is_empty(), "{}: records no frame", s.name);
    Outcome { name: s.name, description: s.description, frames: rec.frames, digest: rec.digest.hex(), rendered: rec.rendered }
}

/// Serializes a group file (one frame per line for stable diffs).
fn serialize(outcomes: &[Outcome]) -> String {
    let mut out = String::from("{\n  \"source\": \"rust\",\n  \"scenarios\": [\n");
    for (i, o) in outcomes.iter().enumerate() {
        let frames: Vec<String> = o.frames.iter().map(|f| format!("        {}", f.json())).collect();
        let _ = write!(
            out,
            "    {{\n      \"name\": {},\n      \"description\": {},\n      \"rendered\": {},\n      \"digest\": \"{}\",\n      \"frames\": [\n{}\n      ]\n    }}{}\n",
            Value::from(o.name),
            Value::from(o.description),
            o.rendered,
            o.digest,
            frames.join(",\n"),
            if i + 1 < outcomes.len() { "," } else { "" }
        );
    }
    out.push_str("  ]\n}\n");
    out
}

/// First differing byte of two hex strings (`None` = equal).
fn first_diff(a: &str, b: &str) -> Option<usize> {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    (0..a.len().max(b.len()) / 2).find(|&i| a.get(2 * i..2 * i + 2) != b.get(2 * i..2 * i + 2))
}

/// Compares one outcome with its recorded scenario; returns the problems.
fn compare(o: &Outcome, recorded: &Value) -> Vec<String> {
    let mut problems = Vec::new();
    let frames: Vec<Frame> = recorded["frames"].as_array().expect("frames").iter().map(Frame::parse).collect();
    if frames.len() != o.frames.len() {
        problems.push(format!("{}: {} recorded frames, {} now", o.name, frames.len(), o.frames.len()));
    }
    for (want, got) in frames.iter().zip(&o.frames) {
        if want == got {
            continue;
        }
        let detail = match (&want.dmx, &got.dmx) {
            _ if want.t != got.t || want.len != got.len => format!("t/len {}/{} vs {}/{}", want.t, want.len, got.t, got.len),
            (Some(w), Some(g)) => {
                let i = first_diff(w, g).unwrap_or(0);
                let byte = |s: &str| s.get(2 * i..2 * i + 2).unwrap_or("00").to_string();
                format!("first differing DMX byte {i}: expected 0x{}, got 0x{}", byte(w), byte(g))
            }
            _ => "frame hash differs".to_string(),
        };
        problems.push(format!("{}: t = {} ms: {detail}", o.name, want.t));
        break; // the first differing frame is enough per scenario
    }
    if recorded["digest"].as_str() != Some(o.digest.as_str()) && problems.is_empty() {
        problems.push(format!("{}: digest over all {} rendered frames differs (an unrecorded frame changed)", o.name, o.rendered));
    }
    problems
}

/// Runs a group and compares it with (or, in write mode, writes) `rust/<group>.json`.
fn check_group(group: &str, scenarios: Vec<Scenario>) {
    let outcomes: Vec<Outcome> = scenarios.iter().map(run).collect();
    let path = golden_dir().join("rust").join(format!("{group}.json"));
    if writing() {
        fs::create_dir_all(path.parent().unwrap()).expect("golden/rust dir");
        fs::write(&path, serialize(&outcomes)).expect("write golden file");
        return;
    }
    let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e} (PM_WRITE_GOLDEN=1 to record)", path.display()));
    let json: Value = serde_json::from_str(&text).expect("golden json");
    let recorded = json["scenarios"].as_array().expect("scenarios");
    let mut problems = Vec::new();
    let names: Vec<&str> = recorded.iter().filter_map(|s| s["name"].as_str()).collect();
    let current: Vec<&str> = outcomes.iter().map(|o| o.name).collect();
    if names != current {
        problems.push(format!("scenario list differs: recorded {names:?}, now {current:?}"));
    }
    for o in &outcomes {
        if let Some(r) = recorded.iter().find(|s| s["name"].as_str() == Some(o.name)) {
            problems.extend(compare(o, r));
        }
    }
    assert!(problems.is_empty(), "golden frames of group `{group}` differ ({} problems):\n  {}", problems.len(), problems.join("\n  "));
}

// ── Tests ────────────────────────────────────────

#[test]
fn golden_chasers() {
    check_group("chasers", golden::chasers::scenarios());
}

#[test]
fn golden_effects() {
    check_group("effects", golden::effects::scenarios());
}

#[test]
fn golden_output() {
    check_group("output", golden::output::scenarios());
}

#[cfg(feature = "native-runtime")]
#[test]
fn golden_modifiers() {
    check_group("modifiers", golden::modifiers::scenarios());
}

#[test]
fn frame_codec_follows_the_readme() {
    // Hex up to the last non-zero byte; a zero frame is empty hex.
    let f = Frame::encode(5.0, &[1, 0, 2, 0, 0]);
    assert_eq!(f.dmx.as_deref(), Some("010002"));
    assert_eq!(Frame::encode(0.0, &[0; 512]).dmx.as_deref(), Some(""));
    // Large frames are hashed (FNV-1a 64 over every byte).
    let mut big = vec![0u8; 2048];
    big[1500] = 7;
    let f = Frame::encode(1.0, &big);
    assert_eq!((f.dmx.clone(), f.fnv.clone()), (None, Some(fnv(&big))));
    // FNV-1a 64 reference values.
    assert_eq!(fnv(b""), "cbf29ce484222325");
    assert_eq!(fnv(b"a"), "af63dc4c8601ec8c");
}

#[test]
fn probe_wasm_matches_wat() {
    let wat_src = fs::read_to_string(golden_dir().join("probe.wat")).expect("probe.wat");
    let wasm = wat::parse_str(&wat_src).expect("probe.wat compiles");
    let path = golden_dir().join("probe.wasm");
    if writing() {
        fs::write(&path, &wasm).expect("write probe.wasm");
    }
    assert_eq!(fs::read(&path).expect("probe.wasm (PM_WRITE_GOLDEN=1)"), wasm, "probe.wasm is stale: PM_WRITE_GOLDEN=1 cargo test --test golden");
}

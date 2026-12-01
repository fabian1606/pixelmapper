// ── Chaser store ─────────────────────────────────
//
// Chaser configs of all render targets in a compact form (render step 1):
//   - timings: every distinct timing (everything of a `ChaserConfig` except
//     the step values: playing, step count, active step, durations, step
//     lengths, playback, cycle, and the number of step values) once,
//     deduplicated by their exact bits,
//   - values: the step values of every config in one flat arena,
//   - per target: timing id + arena offset (`NONE` = no config).
// A frame evaluates each timing once (`evaluate`: step position, fade
// factor) and then every target only looks up its timing's result and its
// own step values (`value`). The arithmetic per target is exactly the one of
// `EffectEngine::chaser_value`, so the values are bit-identical.
//
// Configs assigned by one `ChannelEntry` share one arena range. Replaced
// configs leave garbage behind; `compact` rebuilds both tables once they
// are more than twice their live size.

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

use crate::timing::{layer_clock, length_in_unit, step_lengths, step_position};
use crate::types::{ChaserConfig, Playback, SpeedConfig, SpeedMode};

/// Marker of a target without chaser config.
pub const NONE: u32 = u32::MAX;

/// Arena / table sizes below which `compact` never runs.
const COMPACT_MIN: usize = 4096;

// ── Hashing ──────────────────────────────────────

/// Small multiplicative hasher for timing keys (sync of up to a million
/// configs; the keys are plain integers, no DoS concern).
#[derive(Default)]
struct KeyHasher(u64);

impl Hasher for KeyHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.write_u64(b as u64);
        }
    }
    fn write_u8(&mut self, v: u8) {
        self.write_u64(v as u64);
    }
    fn write_u32(&mut self, v: u32) {
        self.write_u64(v as u64);
    }
    fn write_usize(&mut self, v: usize) {
        self.write_u64(v as u64);
    }
    fn write_u64(&mut self, v: u64) {
        self.0 = (self.0.rotate_left(5) ^ v).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
    }
}

/// Map from timing keys to ids.
type KeyMap = HashMap<TimingKey, u32, BuildHasherDefault<KeyHasher>>;

// ── Timing ───────────────────────────────────────

/// One distinct chaser timing (a `ChaserConfig` without its step values).
#[derive(Debug, Clone)]
struct Timing {
    /// Dedup key (kept for rebuilding the index after `compact`).
    key: TimingKey,
    /// Number of step values of the configs using it.
    values_len: usize,
    steps_count: usize,
    active_edit_step: usize,
    is_playing: bool,
    step_duration: SpeedConfig,
    fade_duration: SpeedConfig,
    /// `timing::step_lengths` of the config (precomputed, same values).
    lengths: Vec<f32>,
    playback: Playback,
    cycle: f32,
}

/// Exact-bit key of a timing (dedup).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TimingKey {
    values_len: usize,
    steps_count: usize,
    active_edit_step: usize,
    is_playing: bool,
    step_duration: [u32; 4],
    fade_duration: [u32; 4],
    step_lengths: Vec<u32>,
    playback: u8,
    cycle: u32,
}

/// Bits of a speed config (mode + its three numbers).
fn speed_bits(s: &SpeedConfig) -> [u32; 4] {
    let mode = match s.mode {
        SpeedMode::Time => 0,
        SpeedMode::Beat => 1,
    };
    [mode, s.time_ms.to_bits(), s.beat_value.to_bits(), s.beat_offset.to_bits()]
}

impl TimingKey {
    /// Key of a config's timing.
    fn of(c: &ChaserConfig) -> Self {
        Self {
            values_len: c.step_values.len(),
            steps_count: c.steps_count,
            active_edit_step: c.active_edit_step,
            is_playing: c.is_playing,
            step_duration: speed_bits(&c.step_duration),
            fade_duration: speed_bits(&c.fade_duration),
            step_lengths: c.step_lengths.iter().map(|v| v.to_bits()).collect(),
            playback: c.playback as u8,
            cycle: c.cycle.to_bits(),
        }
    }
}

impl Timing {
    /// Timing of a config.
    fn of(c: &ChaserConfig, key: TimingKey) -> Self {
        Self {
            key,
            values_len: c.step_values.len(),
            steps_count: c.steps_count,
            active_edit_step: c.active_edit_step,
            is_playing: c.is_playing,
            step_duration: c.step_duration,
            fade_duration: c.fade_duration,
            lengths: step_lengths(c),
            playback: c.playback,
            cycle: c.cycle,
        }
    }

    /// Result for one frame: mirrors `EffectEngine::chaser_value` up to the
    /// step lookups (same operations in the same order).
    fn evaluate(&self, time_ms: f32, beat_time: f32, bpm: f32) -> Eval {
        let len = self.values_len;
        let active = self.active_edit_step.min(len.saturating_sub(1));
        if !self.is_playing || self.steps_count <= 1 {
            return Eval { len, step: Step::At(active) };
        }
        let clock = layer_clock(&self.step_duration, beat_time, time_ms);
        let Some(pos) = step_position(&self.lengths, clock, self.cycle, self.playback) else {
            return Eval { len, step: Step::At(active) };
        };
        let fade = length_in_unit(&self.fade_duration, self.step_duration.mode, bpm).max(0.0);
        let factor = if fade > 0.0 && pos.in_step < fade { pos.in_step / fade } else { 1.0 };
        Eval { len, step: Step::Fade { prev: pos.prev, index: pos.index, factor } }
    }
}

/// Which step(s) a timing shows in the current frame.
#[derive(Debug, Clone, Copy)]
enum Step {
    /// Static: the value of this step.
    At(usize),
    /// `step(prev) + (step(index) − step(prev)) × factor`.
    Fade { prev: usize, index: usize, factor: f32 },
}

/// A timing's result for the current frame (with its value count, so a
/// target needs no second lookup into the timing table).
#[derive(Debug, Clone, Copy)]
struct Eval {
    len: usize,
    step: Step,
}

impl Default for Eval {
    fn default() -> Self {
        Eval { len: 0, step: Step::At(0) }
    }
}

// ── Store ────────────────────────────────────────

/// Chaser configs of all targets (see the module header).
#[derive(Debug, Clone, Default)]
pub struct Chasers {
    timings: Vec<Timing>,
    timing_ids: KeyMap,
    /// Key and id of the last added timing (consecutive configs usually share it).
    last: Option<(TimingKey, u32)>,
    values: Vec<f32>,
    /// Timing id per target (`NONE` = no config).
    target_timing: Vec<u32>,
    /// Arena offset of the step values per target.
    target_values: Vec<u32>,
    /// Results of the last `evaluate`, by timing id.
    evals: Vec<Eval>,
}

impl Chasers {
    /// Number of targets the store holds slots for.
    pub fn len(&self) -> usize {
        self.target_timing.len()
    }

    /// True when the store holds no target.
    pub fn is_empty(&self) -> bool {
        self.target_timing.is_empty()
    }

    /// Slot of target `i`: (timing id, arena offset).
    pub fn slot(&self, i: usize) -> (u32, u32) {
        (self.target_timing[i], self.target_values[i])
    }

    /// Replaces the per-target slots (layout sync); `slots[i]` comes from
    /// `slot` of the previous layout or is `(NONE, 0)`.
    pub fn set_slots(&mut self, timing: Vec<u32>, values: Vec<u32>) {
        self.target_timing = timing;
        self.target_values = values;
        self.maybe_compact();
    }

    /// Adds a config to the tables (timing deduplicated, values appended)
    /// and returns its slot.
    pub fn add(&mut self, c: &ChaserConfig) -> (u32, u32) {
        let key = TimingKey::of(c);
        let timing = match &self.last {
            Some((k, id)) if *k == key => *id,
            _ => {
                let id = match self.timing_ids.get(&key) {
                    Some(&id) => id,
                    None => {
                        let id = self.timings.len() as u32;
                        self.timings.push(Timing::of(c, key.clone()));
                        self.timing_ids.insert(key.clone(), id);
                        id
                    }
                };
                self.last = Some((key, id));
                id
            }
        };
        let offset = self.values.len() as u32;
        self.values.extend_from_slice(&c.step_values);
        (timing, offset)
    }

    /// Assigns `slot` to target `i`.
    pub fn assign(&mut self, i: usize, slot: (u32, u32)) {
        self.target_timing[i] = slot.0;
        self.target_values[i] = slot.1;
    }

    /// Drops garbage once the arena or the timing table is more than twice
    /// its live size (live values are estimated per target, counting a
    /// range shared by consecutive targets once).
    pub fn maybe_compact(&mut self) {
        let mut live_timings = vec![false; self.timings.len()];
        let (mut live_values, mut timing_count) = (0usize, 0usize);
        let mut prev = (NONE, NONE);
        for i in 0..self.target_timing.len() {
            let t = self.target_timing[i];
            if t == NONE {
                continue;
            }
            let slot = (t, self.target_values[i]);
            if slot != prev {
                live_values += self.timings[t as usize].values_len;
                prev = slot;
            }
            if !live_timings[t as usize] {
                live_timings[t as usize] = true;
                timing_count += 1;
            }
        }
        let wasteful = |now: usize, live: usize| now > COMPACT_MIN && now > 2 * live;
        if wasteful(self.values.len(), live_values) || wasteful(self.timings.len(), timing_count) {
            self.compact();
        }
    }

    /// Rebuilds the timing table and the arena with the live entries only
    /// (slots that shared a range keep sharing it).
    fn compact(&mut self) {
        let mut timing_map = vec![NONE; self.timings.len()];
        // New offset by old offset (ranges never overlap, so the start is unique).
        let mut value_map = vec![NONE; self.values.len() + 1];
        let mut timings = Vec::new();
        let mut values = Vec::new();
        for i in 0..self.target_timing.len() {
            let t = self.target_timing[i];
            if t == NONE {
                continue;
            }
            if timing_map[t as usize] == NONE {
                timing_map[t as usize] = timings.len() as u32;
                timings.push(self.timings[t as usize].clone());
            }
            let len = self.timings[t as usize].values_len;
            let old = self.target_values[i] as usize;
            self.target_timing[i] = timing_map[t as usize];
            if len == 0 {
                // No values to keep (an empty range may share its start
                // with the next range, so it must not claim the offset).
                self.target_values[i] = 0;
                continue;
            }
            if value_map[old] == NONE {
                value_map[old] = values.len() as u32;
                values.extend_from_slice(&self.values[old..old + len]);
            }
            self.target_values[i] = value_map[old];
        }
        self.timing_ids = timings.iter().zip(0u32..).map(|(t, id)| (t.key.clone(), id)).collect();
        self.last = None;
        self.timings = timings;
        self.values = values;
    }

    /// Evaluates every timing for one frame (`parallel`: chunked on native).
    pub fn evaluate(&mut self, time_ms: f32, beat_time: f32, bpm: f32, parallel: bool) {
        self.evals.resize(self.timings.len(), Eval::default());
        let timings = &self.timings;
        crate::engine::par::for_slices(&mut self.evals, parallel, 4096, |start, out| {
            for (k, e) in out.iter_mut().enumerate() {
                *e = timings[start + k].evaluate(time_ms, beat_time, bpm);
            }
        });
    }

    /// Value 0–255 of target `i` after `evaluate` (0 without config).
    #[inline]
    pub fn value(&self, i: usize) -> f32 {
        let t = self.target_timing[i];
        if t == NONE {
            return 0.0;
        }
        let off = self.target_values[i] as usize;
        let Eval { len, step: s } = self.evals[t as usize];
        let step = |k: usize| if k < len { self.values[off + k] } else { 0.0 };
        let v = match s {
            Step::At(k) => step(k),
            Step::Fade { prev, index, factor } => step(prev) + (step(index) - step(prev)) * factor,
        };
        v.clamp(0.0, 255.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EffectEngine;

    /// A varied config (value counts, step counts, playback, lengths, units).
    fn config(k: usize) -> ChaserConfig {
        let mode = if k % 3 == 0 { SpeedMode::Time } else { SpeedMode::Beat };
        let speed = |v: f32| SpeedConfig { mode, time_ms: 250.0 + v * 100.0, beat_value: 0.5 + v * 0.25, beat_offset: (k % 4) as f32 * 0.125 };
        let fade_mode = if k % 5 == 0 { SpeedMode::Time } else { mode };
        ChaserConfig {
            step_values: (0..k % 6).map(|s| ((k * 37 + s * 91) % 256) as f32 + 0.25).collect(),
            steps_count: k % 5,
            active_edit_step: k % 7,
            is_playing: k % 4 != 1,
            step_duration: speed((k % 3) as f32),
            fade_duration: SpeedConfig { mode: fade_mode, ..speed((k % 2) as f32) },
            step_lengths: (0..k % 3).map(|s| (s as f32 + 1.0) * 0.5).collect(),
            playback: Playback::from_id((k % 3) as u8),
            cycle: if k % 8 == 0 { 3.0 } else { 0.0 },
        }
    }

    /// Store values equal `EffectEngine::chaser_value` bit for bit, through
    /// several update rounds (shared and own ranges) and compactions.
    #[test]
    fn values_match_chaser_value_through_updates_and_compaction() {
        let n = 6000;
        let mut c = Chasers::default();
        c.set_slots(vec![NONE; n], vec![0; n]);
        let mut configs: Vec<Option<ChaserConfig>> = vec![None; n];
        for round in 0..8usize {
            if round % 2 == 0 {
                // Own config per target.
                for i in (round..n).step_by(round + 1) {
                    let cf = config(i * 7 + round);
                    let slot = c.add(&cf);
                    c.assign(i, slot);
                    configs[i] = Some(cf);
                }
            } else {
                // One shared config for a range of targets.
                let cf = config(round * 13);
                let slot = c.add(&cf);
                for i in (round * 100)..(round * 100 + 2000).min(n) {
                    c.assign(i, slot);
                    configs[i] = Some(cf.clone());
                }
            }
            c.maybe_compact();
            for &(t, b) in &[(0.0, 0.0), (123.0, 0.7), (1600.0, 3.3), (9999.0, 17.9), (-50.0, -0.3)] {
                c.evaluate(t, b, 128.0, false);
                for (i, cf) in configs.iter().enumerate() {
                    let want = cf.as_ref().map(|cf| EffectEngine::chaser_value(cf, t, b, 128.0)).unwrap_or(0.0).clamp(0.0, 255.0);
                    assert_eq!(c.value(i).to_bits(), want.to_bits(), "round {round}, target {i}, t {t}");
                }
            }
        }
        // Garbage stays bounded: at most twice the live values (+ the minimum).
        assert!(c.values.len() <= 2 * n * 6 + COMPACT_MIN, "arena {} values", c.values.len());
    }

    /// Identical timings share one table entry.
    #[test]
    fn timings_are_deduplicated() {
        let mut c = Chasers::default();
        c.set_slots(vec![NONE; 3], vec![0; 3]);
        let a = config(2);
        let mut b = config(2);
        b.step_values = vec![1.0; a.step_values.len()];
        let (ta, va) = c.add(&a);
        let (tb, vb) = c.add(&b);
        assert_eq!(ta, tb);
        assert_ne!(va, vb);
        assert_eq!(c.timings.len(), 1);
    }
}

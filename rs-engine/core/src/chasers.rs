// ── Chaser store ─────────────────────────────────
//
// Chaser configs of all render targets in a compact form (render step 1):
//   - timings: every distinct timing (everything of a `ChaserConfig` except
//     the step values: playing, step count, active step, durations, step
//     lengths, playback, cycle, and the number of step values) once,
//     deduplicated by their exact bits,
//   - the cycle of a timing is its effective one: the config's own (wire)
//     cycle, or the common cycle of the effects the target belongs to
//     (`retime`, chaser_cycles.rs); both are part of the timing's identity,
//   - values: the step values of every config in one flat arena,
//   - per target: timing id + arena offset (`NONE` = no config).
// A frame evaluates each timing once (`evaluate`: step position, fade
// factor) and then every target only looks up its timing's result and its
// own step values (`value`). The arithmetic per target is exactly the one of
// `EffectEngine::chaser_value`, so the values are bit-identical.
//
// Configs assigned by one `ChannelEntry` share one arena range. Replaced
// configs leave garbage behind; `compact` rebuilds both tables once they
// are more than twice their live size. The check walks every target, so it
// runs only after the arena grew by a quarter since the last one (a delta of
// a few channels costs nothing; layout syncs always check).
//
// Memory order: `value` reads each target's range in target order. A packet
// whose entries group equal configs from all over the rig (the app's
// builder does) leaves the ranges scattered, so the per-target read became a
// random access (1M channels: ~3× the sequential pass). When the check finds
// many targets whose range is neither the previous target's nor right after
// it, `compact` lays the arena out in target order: ranges used by fewer
// than `HOT_USES` targets get one copy per run of consecutive targets, hot
// ranges stay shared (they stay in cache anyway). Values are copied bit for
// bit, so `value` is unchanged.

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

use super::chaser_cycles::CycleRules;
use crate::timing::{layer_clock, length_in_unit, speed_length, step_position};
use crate::types::{ChaserConfig, Playback, SpeedConfig, SpeedMode};

/// Marker of a target without chaser config.
pub const NONE: u32 = u32::MAX;

/// Arena / table sizes below which `compact` never runs.
const COMPACT_MIN: usize = 4096;
/// Targets sharing a range from which it stays shared in a target-order layout.
const HOT_USES: u32 = 64;

// ── Hashing ──────────────────────────────────────

/// Hasher for keys that already are well-mixed 64-bit hashes (identity).
#[derive(Default)]
struct PreHashed(u64);

impl Hasher for PreHashed {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        // Only u64 keys are hashed; fold anything else in for completeness.
        for &b in bytes {
            self.0 = self.0.rotate_left(8) ^ b as u64;
        }
    }
    fn write_u64(&mut self, v: u64) {
        self.0 = v;
    }
}

/// Map from a timing hash to the first timing id with that hash.
type HashIndex = HashMap<u64, u32, BuildHasherDefault<PreHashed>>;

// ── Timing ───────────────────────────────────────

/// One distinct chaser timing (a `ChaserConfig` without its step values,
/// with its step lengths resolved). Two configs with the same timing
/// evaluate identically, whatever their raw `step_lengths` looked like.
#[derive(Debug, Clone, Copy)]
struct Timing {
    /// Number of step values of the configs using it.
    values_len: usize,
    steps_count: usize,
    active_edit_step: usize,
    is_playing: bool,
    playback: Playback,
    step_duration: SpeedConfig,
    fade_duration: SpeedConfig,
    /// Effective common cycle (what `evaluate` uses).
    cycle: f32,
    /// The config's own cycle as sent (`ChaserConfig::cycle`); the effective
    /// one falls back to it when the target leaves every effect.
    wire_cycle: f32,
    /// The steps' own section as sent (`ChaserConfig::section`, effect cycles).
    section: f32,
    /// `timing::step_lengths` of the config: `steps_count` entries in the
    /// lengths arena from this offset.
    lengths_at: u32,
}

/// Resolved length of step `i` (`timing::step_lengths`, same expression).
#[inline]
fn step_length(c: &ChaserConfig, default: f32, i: usize) -> f32 {
    c.step_lengths.get(i).copied().unwrap_or(default).max(0.0)
}

/// Bits of a speed config (mode + its three numbers).
fn speed_bits(s: &SpeedConfig) -> [u32; 4] {
    let mode = match s.mode {
        SpeedMode::Time => 0,
        SpeedMode::Beat => 1,
    };
    [mode, s.time_ms.to_bits(), s.beat_value.to_bits(), s.beat_offset.to_bits()]
}

/// Mixes one word into a hash state.
#[inline]
fn mix(h: u64, v: u64) -> u64 {
    (h.rotate_left(5) ^ v).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95)
}

/// Hash of a config's timing with `values_len` step values and the
/// effective `cycle` (exact bits; resolved step lengths).
fn timing_hash(c: &ChaserConfig, values_len: usize, cycle: f32) -> u64 {
    let mut h = 0u64;
    for v in [values_len, c.steps_count, c.active_edit_step, c.is_playing as usize, c.playback as usize] {
        h = mix(h, v as u64);
    }
    for v in speed_bits(&c.step_duration).into_iter().chain(speed_bits(&c.fade_duration)).chain([c.cycle.to_bits(), cycle.to_bits(), c.section.to_bits()]) {
        h = mix(h, v as u64);
    }
    let default = speed_length(&c.step_duration);
    for i in 0..c.steps_count {
        h = mix(h, step_length(c, default, i).to_bits() as u64);
    }
    // Murmur3 fmix64: spreads the high bits into the low ones the map uses.
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^= h >> 33;
    h = h.wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    h ^ (h >> 33)
}

impl Timing {
    /// True when `c` with `values_len` values and the effective `cycle` has
    /// exactly this timing (`lengths` = the arena).
    fn matches(&self, c: &ChaserConfig, values_len: usize, cycle: f32, lengths: &[f32]) -> bool {
        let same_speed = |a: &SpeedConfig, b: &SpeedConfig| speed_bits(a) == speed_bits(b);
        if self.values_len != values_len
            || self.steps_count != c.steps_count
            || self.active_edit_step != c.active_edit_step
            || self.is_playing != c.is_playing
            || self.playback != c.playback
            || self.wire_cycle.to_bits() != c.cycle.to_bits()
            || self.cycle.to_bits() != cycle.to_bits()
            || self.section.to_bits() != c.section.to_bits()
            || !same_speed(&self.step_duration, &c.step_duration)
            || !same_speed(&self.fade_duration, &c.fade_duration)
        {
            return false;
        }
        let default = speed_length(&c.step_duration);
        let own = &lengths[self.lengths_at as usize..self.lengths_at as usize + self.steps_count];
        own.iter().enumerate().all(|(i, l)| l.to_bits() == step_length(c, default, i).to_bits())
    }

    /// Result for one frame: mirrors `EffectEngine::chaser_value` up to the
    /// step lookups (same operations in the same order).
    fn evaluate(&self, lengths: &[f32], time_ms: f32, beat_time: f32, bpm: f32) -> Eval {
        let len = self.values_len;
        let active = self.active_edit_step.min(len.saturating_sub(1));
        if !self.is_playing || self.steps_count <= 1 {
            return Eval { len, step: Step::At(active) };
        }
        let clock = layer_clock(&self.step_duration, beat_time, time_ms);
        let own = &lengths[self.lengths_at as usize..self.lengths_at as usize + self.steps_count];
        let Some(pos) = step_position(own, clock, self.cycle, self.playback) else {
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
    /// Resolved step lengths of all timings.
    lengths: Vec<f32>,
    /// First timing id per timing hash; further ids with the same hash
    /// follow `same_hash` (a chain, `NONE` = end).
    by_hash: HashIndex,
    same_hash: Vec<u32>,
    /// Id of the last added timing (consecutive configs usually share it).
    last: u32,
    values: Vec<f32>,
    /// Timing id per target (`NONE` = no config).
    target_timing: Vec<u32>,
    /// Arena offset of the step values per target.
    target_values: Vec<u32>,
    /// Results of the last `evaluate`, by timing id.
    evals: Vec<Eval>,
    /// Arena / timing table length after the last garbage check.
    checked: (usize, usize),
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
        self.check(true);
    }

    /// Id of the timing of `c` with `values_len` step values and the
    /// effective `cycle`, added when new.
    fn timing_id(&mut self, c: &ChaserConfig, values_len: usize, cycle: f32) -> u32 {
        if let Some(t) = self.timings.get(self.last as usize) {
            if t.matches(c, values_len, cycle, &self.lengths) {
                return self.last;
            }
        }
        let h = timing_hash(c, values_len, cycle);
        let head = self.by_hash.get(&h).copied().unwrap_or(NONE);
        let mut id = head;
        while id != NONE {
            if self.timings[id as usize].matches(c, values_len, cycle, &self.lengths) {
                self.last = id;
                return id;
            }
            id = self.same_hash[id as usize];
        }
        // New timing: resolved lengths into the arena, head of its chain.
        let id = self.timings.len() as u32;
        let lengths_at = self.lengths.len() as u32;
        let default = speed_length(&c.step_duration);
        self.lengths.extend((0..c.steps_count).map(|i| step_length(c, default, i)));
        self.timings.push(Timing {
            values_len,
            steps_count: c.steps_count,
            active_edit_step: c.active_edit_step,
            is_playing: c.is_playing,
            playback: c.playback,
            step_duration: c.step_duration,
            fade_duration: c.fade_duration,
            cycle,
            wire_cycle: c.cycle,
            section: c.section,
            lengths_at,
        });
        self.same_hash.push(head);
        self.by_hash.insert(h, id);
        self.last = id;
        id
    }

    /// Adds a config to the tables (timing deduplicated, values appended)
    /// and returns its slot.
    pub fn add(&mut self, c: &ChaserConfig) -> (u32, u32) {
        // Effective cycle = the config's own until `retime` applies effects.
        let timing = self.timing_id(c, c.step_values.len(), c.cycle);
        let offset = self.values.len() as u32;
        self.values.extend_from_slice(&c.step_values);
        (timing, offset)
    }

    /// Assigns `slot` to target `i`.
    pub fn assign(&mut self, i: usize, slot: (u32, u32)) {
        self.target_timing[i] = slot.0;
        self.target_values[i] = slot.1;
    }

    // ── Effect cycles ───────────────────────────

    /// Sets the effective cycle of the targets in `targets` from `rules`
    /// (chaser_cycles.rs): a target with a rule gets the derived cycle, any
    /// other its config's own cycle. Targets keep their step values; only
    /// the timing id changes (equal results share one lookup). Returns true
    /// when a target's timing changed.
    pub fn retime(&mut self, rules: &CycleRules, targets: impl Iterator<Item = usize>) -> bool {
        // (old timing, rule) → new timing; consecutive targets usually repeat.
        let mut memo: HashMap<(u32, u32), u32> = HashMap::new();
        let mut last = (NONE, NONE, NONE);
        let mut changed = false;
        for i in targets {
            let Some(&t) = self.target_timing.get(i) else { continue };
            if t == NONE {
                continue;
            }
            let rule = rules.rule_of(i);
            let id = if (t, rule) == (last.0, last.1) {
                last.2
            } else {
                let id = match memo.get(&(t, rule)) {
                    Some(&id) => id,
                    None => {
                        let id = self.retimed(t, rules.cycles(rule));
                        memo.insert((t, rule), id);
                        id
                    }
                };
                last = (t, rule, id);
                id
            };
            if id != t {
                self.target_timing[i] = id;
                changed = true;
            }
        }
        changed
    }

    /// Id of timing `t` with the effective cycle for `rule` (`None` = the
    /// config's own cycle), added when new.
    fn retimed(&mut self, t: u32, rule: Option<[f32; 2]>) -> u32 {
        let old = self.timings[t as usize];
        let at = old.lengths_at as usize;
        let lengths = &self.lengths[at..at + old.steps_count];
        let cycle = match rule {
            Some(r) => derived_cycle(&old, r),
            None => old.wire_cycle,
        };
        if cycle.to_bits() == old.cycle.to_bits() {
            return t;
        }
        // The timing as a config (resolved lengths resolve to themselves).
        let c = ChaserConfig {
            step_values: Vec::new(),
            steps_count: old.steps_count,
            active_edit_step: old.active_edit_step,
            is_playing: old.is_playing,
            step_duration: old.step_duration,
            fade_duration: old.fade_duration,
            step_lengths: lengths.to_vec(),
            playback: old.playback,
            cycle: old.wire_cycle,
            section: old.section,
        };
        self.timing_id(&c, old.values_len, cycle)
    }

    /// Drops garbage once the arena or the timing table is more than twice
    /// its live size, after configs were added (see the module header: the
    /// check runs once the tables grew by a quarter since the last one).
    pub fn maybe_compact(&mut self) {
        self.check(false);
    }

    /// The garbage / memory-order check (`force`: whatever the growth).
    /// Live values are estimated per target, counting a range shared by
    /// consecutive targets once.
    fn check(&mut self, force: bool) {
        let grown = |now: usize, at: usize| now > COMPACT_MIN && now >= at + at / 4;
        if !force && !grown(self.values.len(), self.checked.0) && !grown(self.timings.len(), self.checked.1) {
            return;
        }
        let mut live_timings = vec![false; self.timings.len()];
        let (mut live_values, mut timing_count) = (0usize, 0usize);
        let mut prev = (NONE, NONE);
        // Targets whose range is neither the previous target's nor right after it.
        let mut jumps = 0usize;
        let mut next_off = NONE;
        for i in 0..self.target_timing.len() {
            let t = self.target_timing[i];
            if t == NONE {
                continue;
            }
            let slot = (t, self.target_values[i]);
            let len = self.timings[t as usize].values_len;
            if slot != prev {
                live_values += len;
                if len > 0 && slot.1 != prev.1 && slot.1 != next_off {
                    jumps += 1;
                }
                prev = slot;
                next_off = slot.1.saturating_add(len as u32);
            }
            if !live_timings[t as usize] {
                live_timings[t as usize] = true;
                timing_count += 1;
            }
        }
        let wasteful = |now: usize, live: usize| now > COMPACT_MIN && now > 2 * live;
        let scattered = jumps > COMPACT_MIN && jumps > self.target_timing.len() / 16;
        if wasteful(self.values.len(), live_values) || wasteful(self.timings.len(), timing_count) || scattered {
            let uses = if scattered { self.cold_layout(live_values) } else { None };
            self.compact(uses.as_deref());
        }
        self.checked = (self.values.len(), self.timings.len());
    }

    /// Uses per arena offset when a target-order layout pays off: many
    /// targets on cold ranges (fewer than `HOT_USES` users) and a layout
    /// that stays within 4× the live values; `None` otherwise.
    fn cold_layout(&self, live_values: usize) -> Option<Vec<u32>> {
        let mut uses = vec![0u32; self.values.len() + 1];
        for i in 0..self.target_timing.len() {
            if self.target_timing[i] != NONE {
                let u = &mut uses[self.target_values[i] as usize];
                *u = u.saturating_add(1);
            }
        }
        // Size of the target-order arena (`compact` with these uses).
        let (mut size, mut cold_runs) = (0usize, 0usize);
        let mut seen_hot = vec![false; self.values.len() + 1];
        let mut prev = (NONE, NONE);
        for i in 0..self.target_timing.len() {
            let t = self.target_timing[i];
            if t == NONE {
                continue;
            }
            let (off, len) = (self.target_values[i], self.timings[t as usize].values_len);
            if len == 0 || (t, off) == prev {
                prev = (t, off);
                continue;
            }
            prev = (t, off);
            if uses[off as usize] >= HOT_USES {
                if !seen_hot[off as usize] {
                    seen_hot[off as usize] = true;
                    size += len;
                }
            } else {
                size += len;
                cold_runs += 1;
            }
        }
        (cold_runs > self.target_timing.len() / 16 && size <= 4 * live_values + COMPACT_MIN).then_some(uses)
    }

    /// Rebuilds the tables and arenas with the live entries only (slots
    /// that shared a range keep sharing it). With `uses` (per old offset,
    /// `cold_layout`) the arena is laid out in target order: a range with
    /// fewer than `HOT_USES` users gets a copy per run of consecutive
    /// targets instead of being shared across the rig.
    fn compact(&mut self, uses: Option<&[u32]>) {
        let mut timing_map = vec![NONE; self.timings.len()];
        // New offset by old offset (non-empty ranges never share a start).
        let mut value_map = vec![NONE; self.values.len() + 1];
        let mut timings: Vec<Timing> = Vec::new();
        let mut lengths = Vec::new();
        let mut values = Vec::new();
        // (old offset, new offset) of the previous target (consecutive runs share).
        let mut run = (NONE, NONE);
        for i in 0..self.target_timing.len() {
            let t = self.target_timing[i];
            if t == NONE {
                continue;
            }
            let old_timing = self.timings[t as usize];
            if timing_map[t as usize] == NONE {
                timing_map[t as usize] = timings.len() as u32;
                let at = old_timing.lengths_at as usize;
                let lengths_at = lengths.len() as u32;
                lengths.extend_from_slice(&self.lengths[at..at + old_timing.steps_count]);
                timings.push(Timing { lengths_at, ..old_timing });
            }
            let len = old_timing.values_len;
            let old = self.target_values[i] as usize;
            self.target_timing[i] = timing_map[t as usize];
            if len == 0 {
                // No values to keep (an empty range may share its start
                // with the next range, so it must not claim the offset).
                self.target_values[i] = 0;
                continue;
            }
            if uses.is_some_and(|u| u[old] < HOT_USES) {
                // Cold range: one copy per run of consecutive targets.
                if run.0 != old as u32 {
                    run = (old as u32, values.len() as u32);
                    values.extend_from_slice(&self.values[old..old + len]);
                }
                self.target_values[i] = run.1;
                continue;
            }
            run = (NONE, NONE);
            if value_map[old] == NONE {
                value_map[old] = values.len() as u32;
                values.extend_from_slice(&self.values[old..old + len]);
            }
            self.target_values[i] = value_map[old];
        }
        // Rebuild the hash chains from the surviving timings' (hash, id).
        self.same_hash = vec![NONE; timings.len()];
        self.by_hash.clear();
        let mut hashes: Vec<(u64, u32)> = Vec::with_capacity(timings.len());
        for (id, t) in timings.iter().enumerate() {
            hashes.push((stored_hash(t, &lengths), id as u32));
        }
        for (h, id) in hashes {
            let head = self.by_hash.insert(h, id).unwrap_or(NONE);
            self.same_hash[id as usize] = head;
        }
        self.timings = timings;
        self.lengths = lengths;
        self.values = values;
        self.last = NONE;
    }

    /// Evaluates every timing for one frame (`parallel`: chunked on native).
    pub fn evaluate(&mut self, time_ms: f32, beat_time: f32, bpm: f32, parallel: bool) {
        self.evals.resize(self.timings.len(), Eval::default());
        let (timings, lengths) = (&self.timings, &self.lengths);
        crate::engine::par::for_slices(&mut self.evals, parallel, 4096, |start, out| {
            for (k, e) in out.iter_mut().enumerate() {
                *e = timings[start + k].evaluate(lengths, time_ms, beat_time, bpm);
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

/// Effective cycle of a timing inside effects whose common cycles are
/// `rule` (`[beat, time]`, the longest section of each unit over all its
/// effects): the cycle of the steps' unit, or the steps' own section when it
/// is longer (`section`, the host's f64 sum sent as f32; 0 for static
/// steps); 0 = none. Mirrors the host's former per-channel write
/// (`Math.max(cycleFor(sections, unit), ownLength)`, sent as f32).
fn derived_cycle(t: &Timing, rule: [f32; 2]) -> f32 {
    let unit = match t.step_duration.mode {
        SpeedMode::Beat => rule[0],
        SpeedMode::Time => rule[1],
    };
    let cycle = unit.max(t.section);
    if cycle > 0.0 { cycle } else { 0.0 }
}

/// `timing_hash` of a stored timing (same words in the same order).
fn stored_hash(t: &Timing, lengths: &[f32]) -> u64 {
    let c = ChaserConfig {
        step_values: Vec::new(),
        steps_count: t.steps_count,
        active_edit_step: t.active_edit_step,
        is_playing: t.is_playing,
        step_duration: t.step_duration,
        fade_duration: t.fade_duration,
        step_lengths: lengths[t.lengths_at as usize..t.lengths_at as usize + t.steps_count].to_vec(),
        playback: t.playback,
        cycle: t.wire_cycle,
        section: t.section,
    };
    // Value count and effective cycle are not fields of the config above.
    timing_hash(&c, t.values_len, t.cycle)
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
            section: if k % 6 == 0 { 2.5 } else { 0.0 },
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

    /// After a compaction the rebuilt hash chains still find every live timing.
    #[test]
    fn compaction_keeps_dedup() {
        let n = 10_000;
        let mut c = Chasers::default();
        c.set_slots(vec![NONE; n], vec![0; n]);
        for round in 0..3 {
            for i in 0..n {
                let slot = c.add(&config(i % 50 + round));
                c.assign(i, slot);
            }
            c.maybe_compact();
        }
        let live = c.timings.len();
        for k in 0..50 {
            c.add(&config(k + 2));
        }
        assert_eq!(c.timings.len(), live, "re-adding live timings creates no new entry");
        assert!(c.values.len() < 3 * n * 6, "arena was compacted");
    }

    /// Entries that group equal configs from all over the rig (as the app's
    /// builder does) leave the ranges scattered; the check lays them out in
    /// target order (cold ranges copied, hot ones shared) without changing
    /// any value.
    #[test]
    fn scattered_ranges_are_laid_out_in_target_order() {
        let n = 200_000;
        let mut c = Chasers::default();
        c.set_slots(vec![NONE; n], vec![0; n]);
        // A hot config on every 10th target, 20k cold configs of 9 targets
        // each, spread over the rig (target i uses config i % 20_000).
        let hot = config(4);
        let hot_slot = c.add(&hot);
        let cold: Vec<ChaserConfig> = (0..20_000).map(|k| ChaserConfig { step_values: vec![k as f32, 1.0, 2.0, 3.0], ..config(4) }).collect();
        let cold_slots: Vec<(u32, u32)> = cold.iter().map(|cf| c.add(cf)).collect();
        let pick = |i: usize| if i % 10 == 0 { (&hot, hot_slot) } else { (&cold[i % 20_000], cold_slots[i % 20_000]) };
        for i in 0..n {
            c.assign(i, pick(i).1);
        }
        c.maybe_compact();
        // Every cold target now reads right after the previous cold one.
        let mut jumps = 0;
        let mut next = NONE;
        for i in (0..n).filter(|i| i % 10 != 0) {
            if next != NONE && c.target_values[i] != next {
                jumps += 1;
            }
            next = c.target_values[i] + 4;
        }
        assert!(jumps <= n / 10, "{jumps} jumps after the layout");
        assert!(c.values.len() <= 4 * (n + 1) + COMPACT_MIN, "arena {} values", c.values.len());
        for &(t, b) in &[(0.0, 0.0), (1600.0, 3.3), (9999.0, 17.9)] {
            c.evaluate(t, b, 128.0, false);
            for i in (0..n).step_by(7) {
                let want = EffectEngine::chaser_value(pick(i).0, t, b, 128.0).clamp(0.0, 255.0);
                assert_eq!(c.value(i).to_bits(), want.to_bits(), "target {i}");
            }
        }
    }
}

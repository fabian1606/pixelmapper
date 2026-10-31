// ── Layer timing ─────────────────────────────────
//
// Timing math of the effect editor (architecture/effect-editor-implementation-plan.md
// §2.3), shared by steps (chasers), motion and texture. Mirrored in
// `app/utils/effects/timing.ts`; both are checked against `timing_vectors.json`.
//
//   clock  = beatTime + beatOffset (beat mode) or timeMs (time mode)
//   c      = clock mod cycle            (cycle 0 = no common restart)
//   n, p   = floor(c / length), frac(c / length)
//   loop → p, pingpong → n odd ? 1 − p : p, once-hold → n ≥ 1 ? 1 : p

use crate::types::{ChaserConfig, Playback, SpeedConfig, SpeedMode};

// ── Clock ────────────────────────────────────────

/// Clock of a layer in its own unit (beats or ms).
pub fn layer_clock(speed: &SpeedConfig, beat_time: f32, time_ms: f32) -> f32 {
    match speed.mode {
        SpeedMode::Time => time_ms,
        SpeedMode::Beat => beat_time + speed.beat_offset,
    }
}

/// Section length of a speed setting in its unit (`beatValue` or `timeMs`).
pub fn speed_length(speed: &SpeedConfig) -> f32 {
    match speed.mode {
        SpeedMode::Time => speed.time_ms,
        SpeedMode::Beat => speed.beat_value,
    }
}

/// Converts a speed length into the unit of `mode` at `bpm` (fade lengths).
pub fn length_in_unit(speed: &SpeedConfig, mode: SpeedMode, bpm: f32) -> f32 {
    let bpm = bpm.max(1e-3);
    match (speed.mode, mode) {
        (SpeedMode::Time, SpeedMode::Time) => speed.time_ms,
        (SpeedMode::Beat, SpeedMode::Beat) => speed.beat_value,
        (SpeedMode::Time, SpeedMode::Beat) => speed.time_ms * bpm / 60000.0,
        (SpeedMode::Beat, SpeedMode::Time) => speed.beat_value * 60000.0 / bpm,
    }
}

// ── Progress ─────────────────────────────────────

/// Progress 0–1 of a section and whether it runs forward (pingpong runs
/// backward on odd passes). A non-positive length gives `(0, true)`.
pub fn playback_state(clock: f32, length: f32, cycle: f32, playback: Playback) -> (f32, bool) {
    if !(length > 0.0) || !clock.is_finite() {
        return (0.0, true);
    }
    // Common restart: all layers of one unit start over together.
    let c = if cycle > 0.0 { clock.rem_euclid(cycle) } else { clock };
    let x = c / length;
    let n = x.floor();
    let p = (x - n).clamp(0.0, 1.0);
    match playback {
        Playback::Loop => (p, true),
        Playback::PingPong => {
            if (n as i64).rem_euclid(2) == 1 { (1.0 - p, false) } else { (p, true) }
        }
        Playback::OnceHold => {
            if n >= 1.0 { (1.0, true) } else if n < 0.0 { (0.0, true) } else { (p, true) }
        }
    }
}

/// Progress 0–1 of a section (see `playback_state`).
pub fn playback_progress(clock: f32, length: f32, cycle: f32, playback: Playback) -> f32 {
    playback_state(clock, length, cycle, playback).0
}

/// Progress 0–1 of a layer at the given clocks.
pub fn layer_progress(speed: &SpeedConfig, playback: Playback, cycle: f32, beat_time: f32, time_ms: f32) -> f32 {
    playback_progress(layer_clock(speed, beat_time, time_ms), speed_length(speed), cycle, playback)
}

/// Local progress 0–1 inside an element window `start..end` (progress
/// units), or `None` outside. Half-open, except that a window ending at 1
/// includes 1 (once-hold keeps its last element).
pub fn window(start: f32, end: f32, p: f32) -> Option<f32> {
    if !(end > start) || p < start || p > end || (p == end && end < 1.0) {
        return None;
    }
    Some(((p - start) / (end - start)).clamp(0.0, 1.0))
}

// ── Steps ────────────────────────────────────────

/// Where a chaser is inside its steps section.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StepPosition {
    /// Step shown now.
    pub index: usize,
    /// Step shown before it in play order (fade source).
    pub prev: usize,
    /// Time since the step started (in play direction), in the step unit.
    pub in_step: f32,
}

/// Length of every step in `step_duration`'s unit (`step_lengths` entries,
/// missing ones = the step duration; negative → 0).
pub fn step_lengths(chaser: &ChaserConfig) -> Vec<f32> {
    let default = speed_length(&chaser.step_duration);
    (0..chaser.steps_count)
        .map(|i| chaser.step_lengths.get(i).copied().unwrap_or(default).max(0.0))
        .collect()
}

/// Step at `clock` for steps of `lengths` (the section is their sum).
pub fn step_position(lengths: &[f32], clock: f32, cycle: f32, playback: Playback) -> Option<StepPosition> {
    let total: f32 = lengths.iter().sum();
    if !(total > 0.0) {
        return None;
    }
    let (p, forward) = playback_state(clock, total, cycle, playback);
    let pos = p * total;
    let count = lengths.len();
    // The last step with a length (end of the section, once-hold).
    let last = (0..count).rev().find(|&i| lengths[i] > 0.0).unwrap_or(0);
    let mut start = 0.0f32;
    let mut found = (last, total - lengths[last]);
    for (i, &len) in lengths.iter().enumerate() {
        if len > 0.0 && pos >= start && pos < start + len {
            found = (i, start);
            break;
        }
        start += len;
    }
    let (index, step_start) = found;
    let len = lengths[index];
    let in_step = if forward { pos - step_start } else { step_start + len - pos };
    // Previous step in play order, skipping steps without a length; loop
    // wraps, pingpong/once-hold stop at the section edge (no fade there).
    let mut prev = index;
    let mut j = index;
    for _ in 0..count {
        j = match (playback, forward) {
            (Playback::Loop, _) => (j + count - 1) % count,
            (_, true) if j == 0 => break,
            (_, true) => j - 1,
            (_, false) if j + 1 >= count => break,
            (_, false) => j + 1,
        };
        if lengths[j] > 0.0 {
            prev = j;
            break;
        }
    }
    Some(StepPosition { index, prev, in_step: in_step.clamp(0.0, len) })
}

/// Step of a chaser at the given clocks (`None` = no section, static).
pub fn chaser_step_position(chaser: &ChaserConfig, beat_time: f32, time_ms: f32) -> Option<StepPosition> {
    let clock = layer_clock(&chaser.step_duration, beat_time, time_ms);
    step_position(&step_lengths(chaser), clock, chaser.cycle, chaser.playback)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const VECTORS: &str = include_str!("timing_vectors.json");
    const EPS: f32 = 1e-4;

    fn playback(v: &Value) -> Playback {
        match v.as_str().unwrap_or("loop") {
            "pingpong" => Playback::PingPong,
            "once-hold" => Playback::OnceHold,
            _ => Playback::Loop,
        }
    }

    fn f(v: &Value) -> f32 {
        v.as_f64().unwrap() as f32
    }

    #[test]
    fn progress_vectors() {
        let table: Value = serde_json::from_str(VECTORS).unwrap();
        for c in table["progress"].as_array().unwrap() {
            let got = playback_progress(f(&c["clock"]), f(&c["length"]), f(&c["cycle"]), playback(&c["playback"]));
            assert!((got - f(&c["p"])).abs() < EPS, "{}: got {got}", c["name"]);
        }
    }

    #[test]
    fn layer_vectors() {
        let table: Value = serde_json::from_str(VECTORS).unwrap();
        for c in table["layer"].as_array().unwrap() {
            let s = &c["speed"];
            let speed = SpeedConfig {
                mode: if s["mode"] == "time" { SpeedMode::Time } else { SpeedMode::Beat },
                time_ms: f(&s["timeMs"]),
                beat_value: f(&s["beatValue"]),
                beat_offset: f(&s["beatOffset"]),
            };
            let got = layer_progress(&speed, playback(&c["playback"]), f(&c["cycle"]), f(&c["beatTime"]), f(&c["timeMs"]));
            assert!((got - f(&c["p"])).abs() < EPS, "{}: got {got}", c["name"]);
        }
    }

    #[test]
    fn step_vectors() {
        let table: Value = serde_json::from_str(VECTORS).unwrap();
        for c in table["steps"].as_array().unwrap() {
            let lengths: Vec<f32> = c["lengths"].as_array().unwrap().iter().map(f).collect();
            let got = step_position(&lengths, f(&c["clock"]), f(&c["cycle"]), playback(&c["playback"])).unwrap();
            assert_eq!(got.index as u64, c["index"].as_u64().unwrap(), "{}", c["name"]);
            assert_eq!(got.prev as u64, c["prev"].as_u64().unwrap(), "{}", c["name"]);
            assert!((got.in_step - f(&c["inStep"])).abs() < EPS, "{}: in_step {}", c["name"], got.in_step);
        }
    }

    #[test]
    fn window_is_half_open_except_at_one() {
        assert_eq!(window(0.25, 0.5, 0.5), None);
        assert_eq!(window(0.25, 0.5, 0.375), Some(0.5));
        assert_eq!(window(0.5, 1.0, 1.0), Some(1.0));
        assert_eq!(window(0.5, 0.5, 0.5), None);
    }
}

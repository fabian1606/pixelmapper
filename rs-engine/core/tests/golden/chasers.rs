// ── Golden scenarios: chasers ────────────────────
//
// Base values from chasers (render step 1) on the mixed rig: static and
// playing configs, per-step lengths, playback modes, cycles, beat offsets,
// tempo / speed changes, fine bytes and range remap. 120 bpm unless noted
// (1 beat = 500 ms); sample times sit just before / after step and fade
// boundaries.

use rs_engine_core::engine::{ChannelEntry, EffectEngine};
use rs_engine_core::runtime::NullRuntime;
use rs_engine_core::types::{ChaserConfig, Playback};

use super::rig::*;
use crate::{Rec, Scenario};

/// Mixed rig, every channel at its own static value (salt 1).
fn base_engine(bpm: f32) -> EffectEngine {
    let mut e = engine_on(mixed_rig(), Box::new(NullRuntime), bpm);
    own_static(&mut e, 1);
    e
}

/// Own 4-step values of channel `d` (salt per scenario).
fn own_steps(d: usize, salt: u32) -> Vec<f32> {
    (0..4).map(|k| own(d * 4 + k, salt)).collect()
}

/// Gives every channel of fixture groups `groups` `chaser(dmx)`.
fn program(e: &mut EffectEngine, groups: &[usize], chaser: impl Fn(usize) -> ChaserConfig) {
    let dmx: Vec<usize> = e.targets.iter().filter(|t| groups.contains(&t.group_index)).map(|t| t.dmx_index).collect();
    e.sync_channels(per_channel(&dmx, chaser));
}

/// Boundary times of a step length `step` and fade `fade` (ms) over `n` steps.
fn boundaries(step: f32, fade: f32, n: usize) -> Vec<f32> {
    let mut t = vec![0.0];
    for k in 0..n {
        let s = step * k as f32;
        t.extend([s + 1.0, s + fade * 0.5, s + fade - 1.0, s + fade + 1.0, s + step - 1.0]);
    }
    t.retain(|v| *v >= 0.0);
    t.sort_by(|a, b| a.partial_cmp(b).unwrap());
    t.dedup();
    t
}

pub fn scenarios() -> Vec<Scenario> {
    vec![
        Scenario {
            name: "static-own-values",
            description: "every channel (fine bytes included) its own static value; non-playing multi-step chasers show the active edit step; fractional, >255 and negative values; empty step list",
            run: |r: &mut Rec| {
                let mut e = base_engine(120.0);
                e.sync_channels(vec![
                    ChannelEntry { dmx_indices: vec![700], chaser: ChaserConfig { active_edit_step: 2, steps_count: 3, ..playing(&[10.0, 20.0, 30.0], beats(1.0), beats(0.0)) } },
                    ChannelEntry { dmx_indices: vec![701], chaser: ChaserConfig { is_playing: false, ..playing(&[90.0, 180.0], beats(1.0), beats(0.0)) } },
                    ChannelEntry { dmx_indices: vec![702], chaser: fixed(127.6) },
                    ChannelEntry { dmx_indices: vec![0], chaser: fixed(300.0) },
                    ChannelEntry { dmx_indices: vec![1], chaser: fixed(-5.0) },
                    ChannelEntry { dmx_indices: vec![2], chaser: ChaserConfig { step_values: vec![], steps_count: 0, ..fixed(0.0) } },
                    ChannelEntry { dmx_indices: vec![3], chaser: ChaserConfig { active_edit_step: 9, ..playing(&[40.0, 50.0], beats(1.0), beats(0.0)) } },
                ]);
                r.at(&mut e, &[0.0, 16.0, 1000.0]);
            },
        },
        Scenario {
            name: "loop-beat",
            description: "own 4-step chasers, 0.5-beat steps with 0.25-beat fades on the RGB/RGBW strips and pars; times around every step and fade edge, then 4 s of ticks",
            run: |r: &mut Rec| {
                let mut e = base_engine(120.0);
                program(&mut e, &[0, 1, 2, 3], |d| playing(&own_steps(d, 2), beats(0.5), beats(0.25)));
                r.at(&mut e, &boundaries(250.0, 125.0, 5));
                r.sweep(&mut e, 1300.0, 5300.0, 16.0, 30);
            },
        },
        Scenario {
            name: "loop-time",
            description: "time-mode chasers: 400 ms steps with 150 ms fades, a fade longer than its step (600 ms) and a hard cut (fade 0)",
            run: |r: &mut Rec| {
                let mut e = base_engine(120.0);
                program(&mut e, &[0, 1], |d| playing(&own_steps(d, 3), millis(400.0), millis(150.0)));
                program(&mut e, &[2], |d| playing(&own_steps(d, 4), millis(400.0), millis(600.0)));
                program(&mut e, &[7], |d| playing(&own_steps(d, 5), millis(300.0), millis(0.0)));
                r.at(&mut e, &boundaries(400.0, 150.0, 5));
                r.sweep(&mut e, 2100.0, 4100.0, 16.0, 30);
            },
        },
        Scenario {
            name: "step-lengths",
            description: "per-step lengths (0.25, 1, 0.5, 0.75 beats; missing entries = step length) in beat and time mode",
            run: |r: &mut Rec| {
                let mut e = base_engine(120.0);
                program(&mut e, &[0, 2], |d| ChaserConfig { step_lengths: vec![0.25, 1.0, 0.5, 0.75], ..playing(&own_steps(d, 6), beats(0.5), beats(0.125)) });
                program(&mut e, &[1], |d| ChaserConfig { step_lengths: vec![200.0, 50.0], ..playing(&own_steps(d, 7), millis(300.0), millis(40.0)) });
                r.at(&mut e, &[0.0, 60.0, 124.0, 126.0, 180.0, 624.0, 626.0, 700.0, 874.0, 876.0, 1249.0, 1251.0, 1400.0]);
                r.sweep(&mut e, 1500.0, 4500.0, 16.0, 30);
            },
        },
        Scenario {
            name: "pingpong-once-hold",
            description: "ping-pong (strips) and once-hold (pars, dimmers) playback across the turn and the hold",
            run: |r: &mut Rec| {
                let mut e = base_engine(120.0);
                program(&mut e, &[0, 1], |d| ChaserConfig { playback: Playback::PingPong, ..playing(&own_steps(d, 8), beats(0.5), beats(0.25)) });
                program(&mut e, &[2, 3, 7], |d| ChaserConfig { playback: Playback::OnceHold, ..playing(&own_steps(d, 9), beats(0.5), beats(0.25)) });
                r.at(&mut e, &[0.0, 249.0, 251.0, 749.0, 751.0, 999.0, 1001.0, 1124.0, 1126.0, 1250.0, 1499.0, 1501.0, 1751.0, 2001.0, 2600.0]);
                r.sweep(&mut e, 2700.0, 5700.0, 16.0, 30);
            },
        },
        Scenario {
            name: "cycle-and-offset",
            description: "common cycle (3 beats over 4 one-beat steps, 900 ms in time mode) and beat offsets (+0.25, -0.5)",
            run: |r: &mut Rec| {
                let mut e = base_engine(120.0);
                program(&mut e, &[0], |d| ChaserConfig { cycle: 3.0, ..playing(&own_steps(d, 10), beats(1.0), beats(0.5)) });
                program(&mut e, &[1], |d| ChaserConfig { cycle: 900.0, ..playing(&own_steps(d, 11), millis(400.0), millis(100.0)) });
                program(&mut e, &[2], |d| playing(&own_steps(d, 12), beats_offset(0.5, 0.25), beats(0.25)));
                program(&mut e, &[3], |d| playing(&own_steps(d, 13), beats_offset(0.5, -0.5), beats(0.1)));
                r.at(&mut e, &[0.0, 499.0, 501.0, 899.0, 901.0, 1499.0, 1501.0, 1749.0, 1801.0, 2000.0, 2999.0, 3001.0]);
                r.sweep(&mut e, 3100.0, 6100.0, 16.0, 30);
            },
        },
        Scenario {
            name: "tempo-and-speed",
            description: "beat and time chasers through bpm changes (set_bpm_at 140 / 90), speed requests (x2, x0.5, effective on the next common beat) and a beat-grid nudge (align_beat)",
            run: |r: &mut Rec| {
                let mut e = base_engine(120.0);
                program(&mut e, &[0, 2], |d| playing(&own_steps(d, 14), beats(0.5), beats(0.25)));
                program(&mut e, &[1, 3], |d| playing(&own_steps(d, 15), millis(350.0), millis(100.0)));
                r.sweep(&mut e, 0.0, 1000.0, 16.0, 30);
                e.set_bpm_at(140.0, 1000.0);
                r.sweep(&mut e, 1000.0, 1500.0, 16.0, 30);
                e.request_speed(2.0, 1500.0);
                r.sweep(&mut e, 1500.0, 3000.0, 16.0, 30);
                e.set_bpm_at(90.0, 3000.0);
                r.sweep(&mut e, 3000.0, 3500.0, 16.0, 30);
                e.request_speed(0.5, 3500.0);
                r.sweep(&mut e, 3500.0, 4100.0, 16.0, 30);
                e.align_beat(4080.0, 4100.0);
                r.sweep(&mut e, 4100.0, 6000.0, 16.0, 30);
            },
        },
        Scenario {
            name: "fine-bytes-and-range",
            description: "16-bit coarse/fine pairs with own playing values, range-remapped channels (20-200, 255-0, 0-127, 128-255, 50-50)",
            run: |r: &mut Rec| {
                let mut layout = mixed_rig();
                // Extra ranged dimmers on fixture 7.
                for (i, (lo, hi)) in [(0u8, 127u8), (128, 255), (50, 50)].into_iter().enumerate() {
                    layout[7].channels.push(ranged(ch(710 + i, DIMMER, 0, 0.5, 0.6, 0.0), lo, hi));
                }
                let mut e = engine_on(layout, Box::new(NullRuntime), 120.0);
                own_static(&mut e, 16);
                program(&mut e, &[4, 5, 7], |d| playing(&own_steps(d, 17), beats(0.5), beats(0.3)));
                r.at(&mut e, &boundaries(250.0, 150.0, 4));
            },
        },
        Scenario {
            name: "degenerate-configs",
            description: "zero step length, steps_count larger than the value list, a single playing step, a zero-length fade, a 0-ms time step",
            run: |r: &mut Rec| {
                let mut e = base_engine(120.0);
                e.sync_channels(vec![
                    ChannelEntry { dmx_indices: vec![0, 1, 2], chaser: playing(&[10.0, 200.0], beats(0.0), beats(0.0)) },
                    ChannelEntry { dmx_indices: vec![3, 4, 5], chaser: ChaserConfig { steps_count: 5, ..playing(&[30.0, 60.0, 90.0], beats(0.5), beats(0.1)) } },
                    ChannelEntry { dmx_indices: vec![6], chaser: playing(&[77.0], beats(0.5), beats(0.1)) },
                    ChannelEntry { dmx_indices: vec![7], chaser: playing(&[0.0, 255.0], millis(0.0), millis(0.0)) },
                    ChannelEntry { dmx_indices: vec![8], chaser: ChaserConfig { is_playing: true, ..playing(&[5.0, 250.0], beats(0.25), beats(0.0)) } },
                ]);
                r.at(&mut e, &[0.0, 100.0, 300.0, 600.0, 1300.0, 2900.0]);
            },
        },
    ]
}

// ── Golden scenarios: output stages ──────────────
//
// Intensity factors (step 5, packet 0x18 content), range remap (step 6),
// fader overrides and highlight (step 7, packets 0x19 / 0x1A content), and
// layouts spread over many universes (frames hashed).

use rs_engine_core::engine::{ChannelEntry, LayoutEntry};
use rs_engine_core::motion::MotionKind;
use rs_engine_core::output_layers::HighlightSlot;
use rs_engine_core::runtime::NullRuntime;
use rs_engine_core::types::Playback;

use super::rig::*;
use crate::{Rec, Scenario};

/// Highlight slots of fixture group `g` of `layout`: intensity channels
/// full when on, 0 when off; pan keeps 128 in both halves.
fn highlight_slots(layout: &[LayoutEntry], g: usize) -> Vec<HighlightSlot> {
    layout[g]
        .channels
        .iter()
        .map(|c| match c.channel_type_id {
            PAN | TILT => HighlightSlot { index: c.dmx_index, on: 128, off: 128 },
            _ => HighlightSlot { index: c.dmx_index, on: 255, off: 0 },
        })
        .collect()
}

pub fn scenarios() -> Vec<Scenario> {
    vec![
        Scenario {
            name: "intensity",
            description: "intensity factors over playing chasers and an effect: master-like 0.5 on most channels, 0 and >1 (clamped) on some, fine bytes scaled separately, a factor on an unused index",
            run: |r: &mut Rec| {
                let mut e = engine_on(mixed_rig(), Box::new(NullRuntime), 120.0);
                let dmx = all_dmx(&mixed_rig());
                e.sync_channels(per_channel(&dmx, |d| playing(&[own(d, 81), own(d, 82)], beats(0.5), beats(0.25))));
                e.sync_effects(vec![effect(1, timing(beats(2.0), Playback::Loop, 0.0), timing(beats(2.0), Playback::Loop, 0.0), vec![segment(MotionKind::Travel, (0.0, 0.0), (1.0, 1.0), 0.0)], vec![])]);
                let mut factors: Vec<(usize, f32)> = dmx.iter().map(|&d| (d, 0.5)).collect();
                factors.extend([(80, 0.0), (81, 1.7), (100, 0.33), (113, 0.33), (900, 0.5)]);
                e.set_intensity(factors);
                r.at(&mut e, &[0.0, 130.0, 260.0, 600.0, 1100.0]);
                e.set_intensity(vec![(0, 0.25), (505, 0.75)]);
                r.at(&mut e, &[1200.0, 1700.0]);
            },
        },
        Scenario {
            name: "overrides-highlight",
            description: "fader overrides (incl. ranged and fine channels, an index beyond the buffer) and a blinking highlight on top (default and 100 ms half period, both halves; non-positive period falls back to 250 ms)",
            run: |r: &mut Rec| {
                let layout = mixed_rig();
                let mut e = engine_on(layout, Box::new(NullRuntime), 120.0);
                let layout = mixed_rig();
                own_static(&mut e, 83);
                e.output.set_overrides(vec![(0, 255), (112, 10), (102, 77), (703, 3), (36, 99), (5000, 1)]);
                e.set_wall_clock(1_700_000_000_000.0);
                r.at(&mut e, &[0.0]);
                let mut slots = highlight_slots(&layout, 4);
                slots.extend(highlight_slots(&layout, 2));
                slots.push(HighlightSlot { index: 0, on: 1, off: 2 });
                e.output.set_highlight(250.0, slots.clone());
                for (t, wall) in [(16.0, 1_700_000_000_000.0), (32.0, 1_700_000_000_249.0), (48.0, 1_700_000_000_250.0), (64.0, 1_700_000_000_499.0), (80.0, 1_700_000_000_500.0)] {
                    e.set_wall_clock(wall);
                    r.render(&mut e, t, true);
                }
                e.output.set_highlight(100.0, slots.clone());
                for (t, wall) in [(96.0, 1_700_000_000_050.0), (112.0, 1_700_000_000_150.0)] {
                    e.set_wall_clock(wall);
                    r.render(&mut e, t, true);
                }
                e.output.set_highlight(-3.0, slots);
                e.set_wall_clock(1_700_000_000_260.0);
                r.render(&mut e, 128.0, true);
                e.output.set_highlight(250.0, vec![]);
                e.output.set_overrides(vec![]);
                r.render(&mut e, 144.0, true);
            },
        },
        Scenario {
            name: "many-universes",
            description: "fixtures in universes 1, 4, 9 and 40 (a strip straddling 2047/2048, gaps between), own playing values and an effect; frames hashed",
            run: |r: &mut Rec| {
                let layout = vec![
                    strip(0, 0x9001, 0, 20, &[RED, GREEN, BLUE], (0.0, 0.0), (1.0, 0.0), 0.0),
                    strip(1, 0x9002, 2030, 12, &[RED, GREEN, BLUE, WHITE], (0.0, 0.3), (1.0, 0.3), 0.2),
                    strip(2, 0x9003, 4096, 50, &[DIMMER], (0.0, 0.6), (1.0, 0.6), 0.4),
                    strip(3, 0x9004, 20_000, 30, &[RED, GREEN, BLUE], (0.0, 1.0), (1.0, 1.0), 0.6),
                ];
                let dmx = all_dmx(&layout);
                let mut e = engine_on(layout, Box::new(NullRuntime), 128.0);
                e.sync_channels(per_channel(&dmx, |d| playing(&[own(d, 84), own(d, 85), own(d, 86)], beats(0.5), beats(0.2))));
                e.sync_channels(vec![ChannelEntry { dmx_indices: vec![2047, 2048], chaser: fixed(255.0) }]);
                e.sync_effects(vec![effect(2, timing(beats(2.0), Playback::Loop, 0.0), timing(beats(2.0), Playback::Loop, 0.0), vec![segment(MotionKind::Travel, (0.0, 0.0), (1.0, 1.0), 0.0)], vec![])]);
                r.sweep(&mut e, 0.0, 2000.0, 16.0, 50);
            },
        },
    ]
}

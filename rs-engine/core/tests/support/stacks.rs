// ── Effect / modifier stacks (scale tests) ──────
//
// Mixed effect and modifier stacks over the scale layouts (`scale.rs`) that
// touch every branch the parallel render paths have: every texture kind and
// anchor, side faces, spots, channel-type filters, fixture masks, random /
// every-n grouping, scope within, every output and several blend modes.
// Shared by `tests/threads.rs` and `examples/render_bench_digest.rs`; include
// next to `scale.rs` (`#[path = "support/stacks.rs"] mod stacks;`).

#![allow(dead_code)]

use rs_engine_core::bin_protocol::NO_FINE_BYTE;
use rs_engine_core::distribution::{Distribution, Grouping, Mode, Scope};
use rs_engine_core::effects::EffectDef;
use rs_engine_core::engine::{ChannelEntry, EffectEngine, LayoutChannelEntry, LayoutEntry, ModifierInstance};
use rs_engine_core::runtime::ModifierRuntime;
use rs_engine_core::motion::{Front, MotionKind, Segment};
use rs_engine_core::signatures::Signature;
use rs_engine_core::texture::{Anchor, TextureKind};
use rs_engine_core::types::{BlendMode, OutputMode};
use rs_engine_core::view::ViewFace;

use super::scale;

/// Effects of the "mixed" stack: every texture kind and anchor, a side face,
/// a spot, a channel-type filter and a fixture mask.
pub fn mixed_effects(strips: usize) -> Vec<EffectDef> {
    let mut spot = scale::travel_segment();
    spot.front = Front::Spot;
    spot.width = 0.3;
    let mut front = scale::travel_segment();
    front.view = ViewFace::Front;
    front.kind = MotionKind::Expand;
    front.distribution = Segment::distribution_for(MotionKind::Expand, (0.5, 0.0), (0.5, 0.0), 0.6, vec![], 0);
    let mut strobe = scale::texture(TextureKind::Strobe, 21);
    strobe.params[0] = 0.5;
    strobe.params[1] = 0.3;
    strobe.params[2] = 1.0;
    let mut space = scale::texture(TextureKind::Noise, 22);
    space.anchor = Anchor::Space;
    space.area = (0.3, 0.3, 0.4, 0.4);
    let mut sparkle = scale::texture(TextureKind::Sparkle, 23);
    sparkle.anchor = Anchor::Front;
    let mut a = scale::effect(1, vec![spot, front], vec![strobe, space]);
    a.fixture_mask = Some((0..strips).map(|g| g % 3 != 1).collect());
    let mut b = scale::effect(2, vec![scale::travel_segment()], vec![sparkle]);
    b.channel_types = vec![0, 2];
    vec![a, b]
}

/// Modifiers of the "mixed" stack: grouping, scope, masks, faces, modes.
pub fn mixed_modifiers(strips: usize) -> Vec<ModifierInstance> {
    let mut random = scale::modifier(1, Signature::Scalar);
    random.distribution = Distribution { mode: Mode::Linear, origin: (0.0, 0.0), end: (1.0, 0.3), grouping: Grouping::Random, grouping_n: 3, grouping_seed: 42, ..Default::default() };
    random.channel_types = vec![1];
    random.blend = BlendMode::Add;
    random.output = OutputMode::Bipolar;
    random.strength = 0.6;
    let mut within = scale::modifier(2, Signature::Rgb);
    within.distribution = Distribution { scope: Scope::Within, grouping: Grouping::EveryN, grouping_n: 4, ..Default::default() };
    within.fixture_mask = Some((0..strips).map(|g| g % 2 == 0).collect());
    within.view = ViewFace::Left;
    within.blend = BlendMode::Max;
    within.output = OutputMode::Absolute;
    within.strength = 0.8;
    let mut radial = scale::modifier(3, Signature::Rgb);
    radial.distribution = Distribution { mode: Mode::Radial, origin: (0.5, 0.5), end: (0.9, 0.5), ..Default::default() };
    radial.view = ViewFace::Front;
    vec![random, within, radial]
}


/// Fixtures with 16-bit dimmer, pan and tilt (fine bytes as their own
/// targets) and an RGBW head: the 16-bit effect scaling and the panTilt /
/// rgbw modifier paths.
pub fn wide_layout(fixtures: usize) -> Vec<LayoutEntry> {
    let cols = (fixtures as f32).sqrt().ceil() as usize;
    (0..fixtures)
        .map(|g| {
            let base = g * 16;
            let (x, y) = ((g % cols) as f32 / cols as f32, (g / cols) as f32 / cols as f32);
            // (type, slot offset, resolution, fine offset)
            let chans: [(u8, usize, u8, Option<usize>); 10] =
                [(13, 0, 2, Some(1)), (13, 1, 0, None), (14, 2, 2, Some(3)), (14, 3, 0, None), (15, 4, 2, Some(5)), (15, 5, 0, None), (0, 6, 1, None), (1, 7, 1, None), (2, 8, 1, None), (3, 9, 1, None)];
            let channels = chans
                .iter()
                .map(|&(ty, off, res, fine)| LayoutChannelEntry {
                    dmx_index: base + off,
                    channel_type_id: ty,
                    world_x: x,
                    world_y: y,
                    world_z: (g % 7) as f32 * 0.1,
                    resolution: res,
                    fine_offsets: [fine.map(|f| base + f).unwrap_or(NO_FINE_BYTE), NO_FINE_BYTE],
                    range_min: if ty == 0 { 10 } else { 0 },
                    range_max: 255,
                    head_index: 0,
                })
                .collect();
            LayoutEntry { group_index: g, id_hash: 0x9e37_79b9u32.wrapping_mul(g as u32 + 1), channels }
        })
        .collect()
}

/// Engine on `wide_layout(fixtures)` with own playing chasers, a sparkle
/// effect and panTilt / rgbw / dimmer modifiers on `runtime`.
pub fn wide_engine(fixtures: usize, runtime: Box<dyn ModifierRuntime>) -> EffectEngine {
    let mut e = EffectEngine::with_runtime(runtime);
    e.reset_clock(scale::BPM);
    let layout = wide_layout(fixtures);
    let entries: Vec<_> = layout
        .iter()
        .flat_map(|f| f.channels.iter().map(|c| c.dmx_index).collect::<Vec<_>>())
        .enumerate()
        .map(|(i, d)| ChannelEntry { dmx_indices: vec![d], chaser: scale::playing_chaser(scale::own_steps(i)) })
        .collect();
    e.sync_layout(layout);
    e.sync_channels(entries);
    e.sync_effects(vec![scale::effect(1, vec![scale::travel_segment()], vec![scale::texture(TextureKind::Sparkle, 5)])]);
    let mut pan_tilt = scale::modifier(1, Signature::PanTilt);
    pan_tilt.output = OutputMode::Bipolar;
    pan_tilt.blend = BlendMode::Override;
    pan_tilt.distribution = Distribution { mode: Mode::Linear, origin: (0.0, 0.0), end: (1.0, 1.0), grouping: Grouping::Sections, grouping_n: 5, ..Default::default() };
    let mut rgbw = scale::modifier(2, Signature::Rgb);
    rgbw.output = OutputMode::Absolute;
    rgbw.blend = BlendMode::Min;
    let dimmer: ModifierInstance = ModifierInstance { channel_types: vec![13], ..scale::modifier(3, Signature::Scalar) };
    e.sync_modifiers(vec![pan_tilt, rgbw, dimmer]);
    e
}

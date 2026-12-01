// ── Golden scenarios: effects ────────────────────
//
// Motion masks and textures (render step 2, `EffectDef` = the decoded
// content of packet 0x17) on the mixed rig with own static values: every
// motion kind and front, envelopes, easings, element blend modes, textures
// with every anchor, view faces, stacked effects with fixture masks and
// channel-type filters, 16-bit intensity, tempo changes.

use rs_engine_core::blend::ElementBlend;
use rs_engine_core::effects::EffectDef;
use rs_engine_core::engine::EffectEngine;
use rs_engine_core::motion::{Easing, Envelope, Front, MotionKind, Segment};
use rs_engine_core::runtime::NullRuntime;
use rs_engine_core::texture::{Anchor, Texture, TextureKind};
use rs_engine_core::types::Playback;
use rs_engine_core::view::ViewFace;

use super::rig::*;
use crate::{Rec, Scenario};

/// Mixed rig with own static values and `effects`.
fn with_effects(effects: Vec<EffectDef>) -> EffectEngine {
    let mut e = engine_on(mixed_rig(), Box::new(NullRuntime), 120.0);
    own_static(&mut e, 21);
    e.sync_effects(effects);
    e
}

/// Motion-only effect looping over `beats_len` beats.
fn motion(key: u32, beats_len: f32, segments: Vec<Segment>) -> EffectDef {
    let t = timing(beats(beats_len), Playback::Loop, 0.0);
    effect(key, t, t, segments, vec![])
}

/// Segment in window `[start, end]`.
fn windowed(mut s: Segment, start: f32, end: f32) -> Segment {
    s.start = start;
    s.end = end;
    s
}

/// Texture in window `[start, end]`.
fn tex_windowed(mut t: Texture, start: f32, end: f32) -> Texture {
    t.start = start;
    t.end = end;
    t
}

/// A 4-second sweep recording every 20th tick (13 frames).
fn sweep4(r: &mut Rec, e: &mut EffectEngine) {
    r.sweep(e, 0.0, 4000.0, 16.0, 50);
}

pub fn scenarios() -> Vec<Scenario> {
    vec![
        Scenario {
            name: "travel-band",
            description: "travel band left to right, attack/hold/release/gap envelope, repeat 2, 4-beat loop",
            run: |r: &mut Rec| {
                let mut s = segment(MotionKind::Travel, (0.1, 0.5), (0.9, 0.5), 0.0);
                s.envelope = Envelope { attack: 0.2, hold: 0.3, release: 0.4, gap: 0.1, repeat: 2 };
                let mut e = with_effects(vec![motion(1, 4.0, vec![s])]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "spots",
            description: "travel spot (width 0.3, diagonal) and rotate spot (orbit radius 0.3, then direction length, then default) in sequence",
            run: |r: &mut Rec| {
                let mut a = segment(MotionKind::Travel, (0.1, 0.1), (0.9, 0.9), 0.0);
                a.front = Front::Spot;
                a.width = 0.3;
                let mut b = segment(MotionKind::Rotate, (0.5, 0.5), (0.5, 0.5), 0.3);
                b.front = Front::Spot;
                b.width = 0.25;
                let mut c = redistribute(segment(MotionKind::Rotate, (0.5, 0.5), (0.8, 0.6), 0.0));
                c.front = Front::Spot;
                c.width = 0.4;
                let mut d = segment(MotionKind::Rotate, (0.4, 0.4), (0.4, 0.4), 0.0);
                d.front = Front::Spot;
                d.width = 0.2;
                let segs = vec![windowed(a, 0.0, 0.25), windowed(b, 0.25, 0.5), windowed(c, 0.5, 0.75), windowed(d, 0.75, 1.0)];
                let mut e = with_effects(vec![motion(2, 4.0, segs)]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "expand-rotate",
            description: "expand ring (radius 0.6) then rotate band (repeat 3, ease-in-out) in one effect",
            run: |r: &mut Rec| {
                let mut a = segment(MotionKind::Expand, (0.5, 0.5), (0.5, 0.5), 0.6);
                a.front = Front::Ring;
                let mut b = segment(MotionKind::Rotate, (0.5, 0.5), (0.9, 0.5), 0.0);
                b.envelope.repeat = 3;
                b.easing = Easing::EaseInOut;
                let mut e = with_effects(vec![motion(3, 4.0, vec![windowed(a, 0.0, 0.5), windowed(b, 0.5, 1.0)])]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "pattern-ranks",
            description: "pattern by fixture ranks (one fixture unranked, explicit rank count 5) then by head ranks of the two strips (head ranks win over fixture ranks)",
            run: |r: &mut Rec| {
                let a = pattern(vec![0, 1, 2, 3, -1, 1, 0, 2], 5, vec![]);
                let heads = vec![(0..12).map(|h| (h % 4) as i32).collect(), vec![], vec![], vec![], vec![], vec![], (0..10).map(|h| if h == 3 { -1 } else { (9 - h) / 3 }).collect()];
                let mut b = pattern(vec![0, 0, 1, 1, 2, 2, 3, 3], 0, heads);
                b.envelope = Envelope { attack: 0.0, hold: 0.5, release: 0.5, gap: 0.0, repeat: 2 };
                let mut e = with_effects(vec![motion(4, 4.0, vec![windowed(a, 0.0, 0.5), windowed(b, 0.5, 1.0)])]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "easings",
            description: "four travel segments in quarter windows, one per easing (linear, ease-in, ease-out, ease-in-out), strength 0.7",
            run: |r: &mut Rec| {
                let easings = [Easing::Linear, Easing::EaseIn, Easing::EaseOut, Easing::EaseInOut];
                let segs = easings
                    .iter()
                    .enumerate()
                    .map(|(i, &ez)| {
                        let mut s = segment(MotionKind::Travel, (0.0, 0.2), (1.0, 0.8), 0.0);
                        s.easing = ez;
                        s.strength = 0.7;
                        windowed(s, i as f32 * 0.25, (i + 1) as f32 * 0.25)
                    })
                    .collect();
                let mut e = with_effects(vec![motion(5, 4.0, segs)]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "segment-blends",
            description: "overlapping segments in bottom-to-top order: add, max (union), min (darken), override, intersect (multiply), subtract",
            run: |r: &mut Rec| {
                let blends = [ElementBlend::Add, ElementBlend::Max, ElementBlend::Min, ElementBlend::Override, ElementBlend::Multiply, ElementBlend::Subtract];
                let segs = blends
                    .iter()
                    .enumerate()
                    .map(|(i, &b)| {
                        let kind = if i % 2 == 0 { MotionKind::Travel } else { MotionKind::Expand };
                        let mut s = segment(kind, (0.1 + 0.1 * i as f32, 0.3), (0.9, 0.7), 0.5);
                        s.blend = b;
                        s.row = (blends.len() - i) as u16;
                        s.strength = 0.6 + 0.07 * i as f32;
                        windowed(s, 0.1 * i as f32, 0.5 + 0.1 * i as f32)
                    })
                    .collect();
                let mut e = with_effects(vec![motion(6, 4.0, segs)]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "texture-noise",
            description: "noise textures with progress, front and space anchors (coherence, sync, hardness varied), texture layer in time mode, a travel segment for the front anchor",
            run: |r: &mut Rec| {
                let mut a = texture(TextureKind::Noise, Anchor::Progress, 31);
                a.params[2] = 0.6;
                let mut b = texture(TextureKind::Noise, Anchor::Front, 32);
                b.params[3] = 1.0;
                b.strength = ramp_lut();
                let mut c = texture(TextureKind::Noise, Anchor::Space, 33);
                c.params[4] = 0.9;
                let seg = segment(MotionKind::Travel, (0.0, 0.5), (1.0, 0.5), 0.0);
                let fx = effect(7, timing(beats(4.0), Playback::Loop, 0.0), timing(millis(3000.0), Playback::Loop, 0.0), vec![seg], vec![tex_windowed(a, 0.0, 0.4), tex_windowed(b, 0.3, 0.7), tex_windowed(c, 0.6, 1.0)]);
                let mut e = with_effects(vec![fx]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "texture-sparkle-strobe",
            description: "sparkle and strobe textures with every anchor; one effect's texture layer in beats, the other in time mode (strobe rate in Hz)",
            run: |r: &mut Rec| {
                let anchors = [Anchor::Progress, Anchor::Front, Anchor::Space];
                let seg = segment(MotionKind::Expand, (0.5, 0.5), (0.5, 0.5), 0.7);
                let sparkles = anchors.iter().enumerate().map(|(i, &a)| tex_windowed(texture(TextureKind::Sparkle, a, 40 + i as u32), i as f32 / 3.0, (i + 1) as f32 / 3.0)).collect();
                let strobes: Vec<Texture> = anchors.iter().enumerate().map(|(i, &a)| tex_windowed(texture(TextureKind::Strobe, a, 50 + i as u32), i as f32 / 3.0, (i + 1) as f32 / 3.0)).collect();
                let mut strobes_hz = strobes.clone();
                for t in &mut strobes_hz {
                    t.params[0] = 6.0;
                }
                let beat_fx = effect(8, timing(beats(4.0), Playback::Loop, 0.0), timing(beats(6.0), Playback::Loop, 0.0), vec![seg.clone()], sparkles);
                let mut beat_strobe = effect(9, timing(beats(4.0), Playback::Loop, 0.0), timing(beats(6.0), Playback::Loop, 0.0), vec![seg.clone()], strobes);
                beat_strobe.fixture_mask = mask(MIXED_FIXTURES, &[0, 2, 4, 6]);
                let mut time_strobe = effect(10, timing(beats(4.0), Playback::Loop, 0.0), timing(millis(2500.0), Playback::Loop, 0.0), vec![seg], strobes_hz);
                time_strobe.fixture_mask = mask(MIXED_FIXTURES, &[1, 3, 5, 7]);
                let mut e = with_effects(vec![beat_fx, beat_strobe, time_strobe]);
                r.sweep(&mut e, 0.0, 3000.0, 16.0, 36);
            },
        },
        Scenario {
            name: "texture-blends",
            description: "stacked textures (bottom to top) with add, max, min, override, subtract and multiply blends over a band",
            run: |r: &mut Rec| {
                let blends = [ElementBlend::Add, ElementBlend::Max, ElementBlend::Min, ElementBlend::Override, ElementBlend::Subtract, ElementBlend::Multiply];
                let kinds = [TextureKind::Noise, TextureKind::Sparkle, TextureKind::Strobe];
                let texs = blends
                    .iter()
                    .enumerate()
                    .map(|(i, &b)| {
                        let mut t = texture(kinds[i % 3], Anchor::Progress, 60 + i as u32);
                        t.blend = b;
                        t.row = (blends.len() - i) as u16;
                        tex_windowed(t, 0.12 * i as f32, 0.4 + 0.12 * i as f32)
                    })
                    .collect();
                let fx = effect(11, timing(beats(4.0), Playback::Loop, 0.0), timing(beats(4.0), Playback::Loop, 0.0), vec![segment(MotionKind::Travel, (0.0, 0.0), (1.0, 1.0), 0.0)], texs);
                let mut e = with_effects(vec![fx]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "view-faces",
            description: "segments in the bottom, front, back, left and right faces (rig heights 0–1) and a space-anchored noise texture in the front face",
            run: |r: &mut Rec| {
                let faces = [ViewFace::Bottom, ViewFace::Front, ViewFace::Back, ViewFace::Left, ViewFace::Right];
                let segs = faces
                    .iter()
                    .enumerate()
                    .map(|(i, &f)| {
                        let mut s = segment(MotionKind::Travel, (0.0, -1.0), (1.0, 0.0), 0.0);
                        s.view = f;
                        windowed(s, 0.2 * i as f32, 0.2 * (i + 1) as f32 + 0.05)
                    })
                    .collect();
                let mut t = texture(TextureKind::Noise, Anchor::Space, 70);
                t.view = ViewFace::Front;
                t.area = (0.5, -0.5, 0.5, 0.6);
                let fx = effect(12, timing(beats(4.0), Playback::Loop, 0.0), timing(beats(4.0), Playback::Loop, 0.0), segs, vec![t]);
                let mut e = with_effects(vec![fx]);
                sweep4(r, &mut e);
            },
        },
        Scenario {
            name: "stacked-masks-playback",
            description: "three stacked effects: red only on fixtures 0/1 (ping-pong), dimmer only on 2/3/4 incl. the 16-bit dimmer (once-hold), all intensity types everywhere with a 3-beat cycle",
            run: |r: &mut Rec| {
                let mut a = motion(13, 2.0, vec![segment(MotionKind::Travel, (0.2, 0.0), (0.8, 0.0), 0.0)]);
                a.channel_types = vec![RED];
                a.fixture_mask = mask(MIXED_FIXTURES, &[0, 1]);
                a.motion.playback = Playback::PingPong;
                let mut b = motion(14, 2.0, vec![segment(MotionKind::Expand, (0.3, 0.5), (0.3, 0.5), 0.5)]);
                b.channel_types = vec![DIMMER];
                b.fixture_mask = mask(MIXED_FIXTURES, &[2, 3, 4]);
                b.motion.playback = Playback::OnceHold;
                let mut c = motion(15, 4.0, vec![segment(MotionKind::Rotate, (0.5, 0.5), (1.0, 0.5), 0.0)]);
                c.motion.cycle = 3.0;
                c.textures = vec![texture(TextureKind::Noise, Anchor::Progress, 71)];
                c.texture = timing(beats(2.0), Playback::PingPong, 0.0);
                let mut e = with_effects(vec![a, b, c]);
                r.sweep(&mut e, 0.0, 5000.0, 16.0, 72);
            },
        },
        Scenario {
            name: "effects-tempo",
            description: "travel + sparkle effect through a bpm change and a x2 speed request (motion in beats, texture in time)",
            run: |r: &mut Rec| {
                let fx = effect(16, timing(beats(2.0), Playback::Loop, 0.0), timing(millis(1500.0), Playback::Loop, 0.0), vec![segment(MotionKind::Travel, (0.0, 0.5), (1.0, 0.5), 0.0)], vec![texture(TextureKind::Sparkle, Anchor::Front, 72)]);
                let mut e = with_effects(vec![fx]);
                r.sweep(&mut e, 0.0, 1000.0, 16.0, 36);
                e.set_bpm_at(150.0, 1000.0);
                r.sweep(&mut e, 1000.0, 2000.0, 16.0, 36);
                e.request_speed(2.0, 2000.0);
                r.sweep(&mut e, 2000.0, 4000.0, 16.0, 36);
            },
        },
    ]
}

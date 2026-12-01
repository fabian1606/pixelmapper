//! Light colour of a beam / fixture from the DMX buffer.
//!
//! Mirrors the canonical formula in app/utils/engine/core/photometry.ts:
//!   rgb  = Σ colorAdd·(dmx/255) + Σ colorLut[dmx]     (no color source → white)
//!   gate = Π shutterGate(freqLut[dmx], tSec)
//!   out  = rgb × Π(dimmer/255) × gate
//! Pure CPU code (no femtovg), shared by the instanced head pass and the
//! femtovg paths (SVG fixtures).

use crate::types::{ColorChannel, FixtureBeam, FixtureCanvasData, LutChannel, ShutterChannel};

/// Blink rate of `highlighted` fixtures (Hz), like the engine's Highlight.
const HIGHLIGHT_HZ: f64 = 2.0;

/// True while a highlighted fixture shows its white phase (50 % duty).
pub fn highlight_on(f: &FixtureCanvasData, t_sec: f64) -> bool {
    f.highlighted && (t_sec * HIGHLIGHT_HZ).fract() < 0.5
}

/// Borrowed view over the photometry-relevant channels of a beam or fixture.
pub struct PhotoRefs<'a> {
    pub color_channels: &'a [ColorChannel],
    pub color_luts: &'a [LutChannel],
    pub shutter_channels: &'a [ShutterChannel],
    pub dimmer_indices: &'a [usize],
    pub legacy_dimmer: Option<usize>,
}

impl<'a> PhotoRefs<'a> {
    /// Channels of one beam.
    pub fn from_beam(b: &'a FixtureBeam) -> Self {
        Self {
            color_channels: &b.color_channels,
            color_luts: &b.color_luts,
            shutter_channels: &b.shutter_channels,
            dimmer_indices: &b.dimmer_indices,
            legacy_dimmer: b.dimmer_index,
        }
    }

    /// Fixture-level channels (single-beam / beamless fixtures).
    pub fn from_fixture(f: &'a FixtureCanvasData) -> Self {
        Self {
            color_channels: &f.color_channels,
            color_luts: &f.color_luts,
            shutter_channels: &f.shutter_channels,
            dimmer_indices: &f.dimmer_indices,
            legacy_dimmer: f.dimmer_index,
        }
    }

    /// Smallest and largest DMX index read (None without any channel).
    pub fn dmx_span(&self) -> Option<(usize, usize)> {
        let idx = self.color_channels.iter().map(|c| c.index)
            .chain(self.color_luts.iter().map(|c| c.index))
            .chain(self.shutter_channels.iter().map(|c| c.index))
            .chain(self.dimmer_indices.iter().copied())
            .chain(self.legacy_dimmer);
        idx.fold(None, |acc, i| match acc {
            None => Some((i, i)),
            Some((lo, hi)) => Some((lo.min(i), hi.max(i))),
        })
    }
}

/// Gate factor of one shutter LUT entry: -1 = closed, 0 = open, >0 = strobe Hz.
fn shutter_gate(freq: f32, t_sec: f64) -> f32 {
    if freq < 0.0 { return 0.0; }
    if freq == 0.0 { return 1.0; }
    let phase = t_sec * freq as f64;
    if phase - phase.floor() < 0.5 { 1.0 } else { 0.0 }
}

/// Resolved opaque RGB of a beam / fixture.
pub fn resolve_rgb(p: &PhotoRefs, buf: &[u8], t_sec: f64) -> [u8; 3] {
    let (mut r, mut g, mut b) = (0.0f32, 0.0f32, 0.0f32);

    for ch in p.color_channels {
        let factor = buf.get(ch.index).copied().unwrap_or(0) as f32 / 255.0;
        r += ch.r as f32 * factor;
        g += ch.g as f32 * factor;
        b += ch.b as f32 * factor;
    }
    for ch in p.color_luts {
        let v = buf.get(ch.index).copied().unwrap_or(0) as usize * 3;
        r += ch.lut.get(v).copied().unwrap_or(255) as f32;
        g += ch.lut.get(v + 1).copied().unwrap_or(255) as f32;
        b += ch.lut.get(v + 2).copied().unwrap_or(255) as f32;
    }

    // No color source at all (e.g. dimmer-only fixture): white so it stays visible.
    if p.color_channels.is_empty() && p.color_luts.is_empty() {
        r = 255.0; g = 255.0; b = 255.0;
    }

    let mut factor = 1.0f32;
    if p.dimmer_indices.is_empty() {
        factor *= p.legacy_dimmer.and_then(|idx| buf.get(idx)).copied().unwrap_or(255) as f32 / 255.0;
    } else {
        for &idx in p.dimmer_indices {
            factor *= buf.get(idx).copied().unwrap_or(0) as f32 / 255.0;
        }
    }
    for sh in p.shutter_channels {
        let dmx = buf.get(sh.index).copied().unwrap_or(0) as usize;
        factor *= shutter_gate(sh.freq.get(dmx).copied().unwrap_or(0.0), t_sec);
    }

    let clamp = |v: f32| (v * factor).round().clamp(0.0, 255.0) as u8;
    [clamp(r), clamp(g), clamp(b)]
}

/// Light colour of a beam / fixture: white in a highlight's on phase, else
/// from the DMX buffer.
pub fn fixture_rgb(f: &FixtureCanvasData, p: &PhotoRefs, buf: &[u8], t_sec: f64) -> [u8; 3] {
    if highlight_on(f, t_sec) { [255, 255, 255] } else { resolve_rgb(p, buf, t_sec) }
}

/// Same as `fixture_rgb`, as an opaque femtovg colour (SVG fixtures).
pub fn fixture_color(f: &FixtureCanvasData, p: &PhotoRefs, buf: &[u8], t_sec: f64) -> femtovg::Color {
    let [r, g, b] = fixture_rgb(f, p, buf, t_sec);
    femtovg::Color::rgba(r, g, b, 255)
}

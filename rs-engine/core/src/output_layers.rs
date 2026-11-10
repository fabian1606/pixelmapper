// ── Output layers ────────────────────────────────
//
// Everything between render and wire (ADR 0005 D1): the engine writes these
// layers onto `dmx_buffer` at the end of every frame, so `get_dmx_view()` is
// the final output and the host never modifies frames.
//
//   1. fader overrides (packet 0x19): absolute DMX index → raw value
//      (Simple Desk / universe inspector); they replace the rendered byte,
//      after the range remap, like the former main-thread `overrideMap` pass;
//   2. highlight (packet 0x1A): identified fixtures blink white on top of
//      everything (overrides included), so no effect can mask it.
//
// Highlight timing uses the host's *wall clock* (`EffectEngine::set_wall_clock`,
// ms since the Unix epoch as f64), not the engine clock: the blink phase is
// `floor(wall_ms / half_period) % 2 == 0` exactly as the former
// `highlightPhaseOn(Date.now())`. The engine clock (`time_ms`, f32 since the
// project's clock epoch) loses millisecond precision once the epoch is a few
// hours old, which would make the 250 ms halves jitter.

/// Blink half period when a packet carries none (250 ms on, 250 ms off = 2 Hz;
/// mirrors `HIGHLIGHT_HALF_PERIOD_MS` in `app/utils/engine/highlight-overlay.ts`).
pub const DEFAULT_HIGHLIGHT_HALF_PERIOD_MS: f64 = 250.0;

/// One buffer slot the highlight writes, with its value in the on and off phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HighlightSlot {
    /// 0-based absolute DMX index.
    pub index: usize,
    /// Value in the lit half of the blink.
    pub on: u8,
    /// Value in the dark half (shutter / color wheel keep their open value).
    pub off: u8,
}

/// Fader overrides and highlight, applied after the range remap.
#[derive(Debug, Clone)]
pub struct OutputLayers {
    /// (dmx index, value) of every overridden channel.
    overrides: Vec<(usize, u8)>,
    /// Slots of the highlighted fixtures (empty = no highlight).
    highlight: Vec<HighlightSlot>,
    /// Blink half period in ms (> 0).
    half_period_ms: f64,
}

impl Default for OutputLayers {
    fn default() -> Self {
        Self { overrides: Vec::new(), highlight: Vec::new(), half_period_ms: DEFAULT_HIGHLIGHT_HALF_PERIOD_MS }
    }
}

impl OutputLayers {
    /// Replaces the overrides (an empty list = none).
    pub fn set_overrides(&mut self, entries: Vec<(usize, u8)>) {
        self.overrides = entries;
    }

    /// Replaces the highlight slots and blink half period. A non-positive or
    /// non-finite period falls back to the default (250 ms).
    pub fn set_highlight(&mut self, half_period_ms: f64, slots: Vec<HighlightSlot>) {
        self.half_period_ms = if half_period_ms.is_finite() && half_period_ms > 0.0 {
            half_period_ms
        } else {
            DEFAULT_HIGHLIGHT_HALF_PERIOD_MS
        };
        self.highlight = slots;
    }

    /// Current overrides (dmx index, value).
    pub fn overrides(&self) -> &[(usize, u8)] {
        &self.overrides
    }

    /// Current highlight slots.
    pub fn highlight(&self) -> &[HighlightSlot] {
        &self.highlight
    }

    /// True during the lit half of the blink cycle at `wall_ms`
    /// (same result as JS `Math.floor(ms / half) % 2 === 0`, negatives included).
    pub fn highlight_on(&self, wall_ms: f64) -> bool {
        (wall_ms / self.half_period_ms).floor().rem_euclid(2.0) == 0.0
    }

    /// Writes overrides, then the highlight's blink phase at `wall_ms`, into
    /// `dmx`. Indexes beyond the buffer are ignored (as on the host before).
    pub fn apply(&self, dmx: &mut [u8], wall_ms: f64) {
        for &(i, v) in &self.overrides {
            if let Some(b) = dmx.get_mut(i) { *b = v; }
        }
        if self.highlight.is_empty() { return; }
        let on = self.highlight_on(wall_ms);
        for s in &self.highlight {
            if let Some(b) = dmx.get_mut(s.index) { *b = if on { s.on } else { s.off }; }
        }
    }
}

#[cfg(test)]
#[path = "output_layers_tests.rs"]
mod tests;

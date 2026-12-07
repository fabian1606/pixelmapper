//! Previews for the UI (ADR 0005 D3): binary encoding and flow control.
//!
//! A preview is the latest final frame (DMX, clock, signature tuples). The
//! UI gets at most one per display frame and never a backlog:
//!
//! - **Rate cap:** at most one preview per [`PREVIEW_MIN_INTERVAL`] (under
//!   the engine period so tick jitter never skips a frame).
//! - **Credits + ack:** every preview carries a sequence number. The UI acks
//!   the newest one it handled (`engine_preview_ack { seq }`, cumulative).
//!   While [`PREVIEW_MAX_IN_FLIGHT`] previews are unacked, newer frames are
//!   dropped, not queued: a busy main thread only sees fewer, fresh previews.
//!   Two credits keep 60 Hz despite the ack round trip.
//! - **Resync:** a lost ack (page reload, missed message) would stall the
//!   previews for good, so credits are restored after [`ACK_TIMEOUT`].
//!
//! Output is unaffected by all of this: sinks get every frame on the engine
//! thread before a preview is even considered.

use std::time::{Duration, Instant};

use super::core::Frame;

/// Minimum time between two previews. Below the 16 ms engine period on
/// purpose: a tick woken a little late followed by one on time must not
/// skip a preview, so the UI gets every engine frame (62.5 Hz ≈ display rate).
pub const PREVIEW_MIN_INTERVAL: Duration = Duration::from_millis(10);
/// Previews sent but not yet acked before newer ones are dropped.
pub const PREVIEW_MAX_IN_FLIGHT: u32 = 2;
/// Unacked previews are written off after this time (credits restored).
pub const ACK_TIMEOUT: Duration = Duration::from_millis(1000);

// ── Flow control ─────────────────────────────────────

/// Decides per frame whether a preview goes out (see module comment).
#[derive(Debug, Clone)]
pub struct PreviewGate {
    min_interval: Duration,
    max_in_flight: u32,
    ack_timeout: Duration,
    /// Sequence of the last preview sent (0 = none yet).
    sent: u32,
    /// Highest acked sequence.
    acked: u32,
    last_sent_at: Option<Instant>,
    /// Last send or ack (stall detection for the resync).
    last_progress: Option<Instant>,
    /// Previews dropped because the UI had not caught up.
    dropped: u64,
}

impl Default for PreviewGate {
    fn default() -> Self {
        Self::new(PREVIEW_MIN_INTERVAL, PREVIEW_MAX_IN_FLIGHT, ACK_TIMEOUT)
    }
}

impl PreviewGate {
    /// A gate with explicit limits.
    pub fn new(min_interval: Duration, max_in_flight: u32, ack_timeout: Duration) -> Self {
        Self { min_interval, max_in_flight: max_in_flight.max(1), ack_timeout, sent: 0, acked: 0, last_sent_at: None, last_progress: None, dropped: 0 }
    }

    /// Previews sent and not acked.
    pub fn in_flight(&self) -> u32 {
        self.sent.wrapping_sub(self.acked)
    }

    /// Previews dropped so far (UI too slow).
    #[cfg(test)]
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    /// Returns the sequence number of a preview to send now, or `None` when
    /// this frame is skipped (rate cap) or dropped (no credit).
    pub fn admit(&mut self, now: Instant) -> Option<u32> {
        if self.last_sent_at.is_some_and(|t| now.duration_since(t) < self.min_interval) {
            return None;
        }
        if self.in_flight() >= self.max_in_flight {
            let stalled = self.last_progress.is_some_and(|t| now.duration_since(t) >= self.ack_timeout);
            if !stalled {
                self.dropped += 1;
                return None;
            }
            // Lost acks: write the unacked previews off.
            self.acked = self.sent;
        }
        self.sent = self.sent.wrapping_add(1);
        // 0 is never a valid sequence (it means "none acked").
        if self.sent == 0 {
            self.sent = 1;
            self.acked = 0;
        }
        self.last_sent_at = Some(now);
        self.last_progress = Some(now);
        Some(self.sent)
    }

    /// The UI handled every preview up to `seq` (cumulative; stale acks are ignored).
    pub fn ack(&mut self, seq: u32, now: Instant) {
        // Accept only sequences in (acked, sent] (wrapping-aware).
        let ahead = seq.wrapping_sub(self.acked);
        if ahead == 0 || ahead > self.in_flight() {
            return;
        }
        self.acked = seq;
        self.last_progress = Some(now);
    }

    /// Forgets in-flight previews (new subscriber).
    pub fn reset(&mut self) {
        self.acked = self.sent;
        self.last_sent_at = None;
        self.last_progress = None;
    }
}

// ── Encoding ─────────────────────────────────────────

/// First byte of a preview message (events are JSON, previews raw bytes).
pub const PREVIEW_KIND: u8 = 0x01;
/// Version of the preview layout.
pub const PREVIEW_VERSION: u8 = 1;
/// Flag: the preview carries signature tuples.
pub const PREVIEW_FLAG_SIGNATURES: u16 = 0x0001;
/// Header bytes; the f32 signature values start here (4-byte aligned).
pub const PREVIEW_HEADER_BYTES: usize = 56;

/// Encodes a preview (all little endian):
///
/// ```text
///  0  u8   kind = 0x01          1  u8  version = 1      2  u16 flags (bit 0: signatures)
///  4  u32  seq (ack with engine_preview_ack)
///  8  f64  elapsedMs           16  f64 wallMs (Date.now() of the frame)
/// 24  f32  beatTime            28  f32 baseBeat
/// 32  f32  speedTimeMs         36  f32 speed
/// 40  u32  signature generation
/// 44  u32  signature value count n (3 per requested pair; NaN = unavailable)
/// 48  u32  DMX length m        52  u32 reserved (0)
/// 56  f32 × n  signature values
/// 56 + 4n  u8 × m  final DMX
/// ```
///
/// The result is the only copy of the DMX per sent preview: the Tauri
/// channel takes an owned body (`InvokeResponseBody::Raw`), so it is
/// allocated once at its exact size; frames that are not previewed cost nothing.
pub fn encode_preview(seq: u32, frame: &Frame<'_>) -> Vec<u8> {
    let sig: &[f32] = frame.signatures.unwrap_or(&[]);
    let mut out = Vec::with_capacity(PREVIEW_HEADER_BYTES + sig.len() * 4 + frame.dmx.len());
    let flags = if frame.signatures.is_some() { PREVIEW_FLAG_SIGNATURES } else { 0 };
    out.push(PREVIEW_KIND);
    out.push(PREVIEW_VERSION);
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&seq.to_le_bytes());
    out.extend_from_slice(&frame.elapsed_ms.to_le_bytes());
    out.extend_from_slice(&frame.wall_ms.to_le_bytes());
    for v in [frame.clock.beat_time, frame.clock.base_beat, frame.clock.speed_time_ms, frame.clock.speed] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&frame.signature_generation.to_le_bytes());
    out.extend_from_slice(&(sig.len() as u32).to_le_bytes());
    out.extend_from_slice(&(frame.dmx.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    debug_assert_eq!(out.len(), PREVIEW_HEADER_BYTES);
    for v in sig {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(frame.dmx);
    debug_assert_eq!(out.len(), out.capacity());
    out
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::core::FrameClock;

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn rate_cap_allows_one_preview_per_display_frame() {
        let t0 = Instant::now();
        let mut g = PreviewGate::new(15 * MS, 8, ACK_TIMEOUT);
        assert_eq!(g.admit(t0), Some(1));
        assert_eq!(g.admit(t0 + 5 * MS), None, "too soon");
        assert_eq!(g.admit(t0 + 16 * MS), Some(2));
        assert_eq!(g.dropped(), 0, "rate-capped frames are not counted as drops");
    }

    #[test]
    fn unacked_previews_drop_newer_frames_until_acked() {
        let t0 = Instant::now();
        let mut g = PreviewGate::new(15 * MS, 2, ACK_TIMEOUT);
        assert_eq!(g.admit(t0), Some(1));
        assert_eq!(g.admit(t0 + 16 * MS), Some(2));
        // Busy UI: no acks, every further frame is dropped (nothing queues).
        for i in 2..10 {
            assert_eq!(g.admit(t0 + i * 16 * MS), None);
        }
        assert_eq!(g.dropped(), 8);
        // The UI catches up with the newest one: credits are back.
        g.ack(2, t0 + 170 * MS);
        assert_eq!(g.in_flight(), 0);
        assert_eq!(g.admit(t0 + 176 * MS), Some(3));
    }

    #[test]
    fn stale_or_future_acks_are_ignored() {
        let t0 = Instant::now();
        let mut g = PreviewGate::new(MS, 4, ACK_TIMEOUT);
        g.admit(t0);
        g.admit(t0 + 2 * MS);
        g.ack(5, t0 + 3 * MS);
        assert_eq!(g.in_flight(), 2, "ack ahead of what was sent");
        g.ack(1, t0 + 3 * MS);
        assert_eq!(g.in_flight(), 1);
        g.ack(1, t0 + 4 * MS);
        assert_eq!(g.in_flight(), 1, "repeated ack");
    }

    #[test]
    fn lost_acks_resync_after_the_timeout() {
        let t0 = Instant::now();
        let mut g = PreviewGate::new(MS, 1, 100 * MS);
        assert_eq!(g.admit(t0), Some(1));
        assert_eq!(g.admit(t0 + 50 * MS), None);
        assert_eq!(g.admit(t0 + 101 * MS), Some(2), "credits restored after the ack timeout");
    }

    #[test]
    fn preview_layout_matches_the_documented_offsets() {
        let frame = Frame {
            dmx: &[1, 2, 3, 255],
            elapsed_ms: 1234.5,
            wall_ms: 1_700_000_000_123.0,
            clock: FrameClock { beat_time: 2.5, base_beat: 2.0, speed_time_ms: 99.0, speed: 1.25 },
            signature_generation: 9,
            signatures: Some(&[0.5, f32::NAN, 1.0]),
        };
        let b = encode_preview(42, &frame);
        let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let f32_at = |o: usize| f32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let f64_at = |o: usize| f64::from_le_bytes(b[o..o + 8].try_into().unwrap());
        assert_eq!((b[0], b[1]), (PREVIEW_KIND, PREVIEW_VERSION));
        assert_eq!(u16::from_le_bytes([b[2], b[3]]), PREVIEW_FLAG_SIGNATURES);
        assert_eq!(u32_at(4), 42);
        assert_eq!(f64_at(8), 1234.5);
        assert_eq!(f64_at(16), 1_700_000_000_123.0);
        assert_eq!((f32_at(24), f32_at(28), f32_at(32), f32_at(36)), (2.5, 2.0, 99.0, 1.25));
        assert_eq!((u32_at(40), u32_at(44), u32_at(48), u32_at(52)), (9, 3, 4, 0));
        assert_eq!(f32_at(56), 0.5);
        assert!(f32_at(60).is_nan());
        assert_eq!(f32_at(64), 1.0);
        assert_eq!(&b[68..], &[1, 2, 3, 255]);

        let plain = encode_preview(1, &Frame { dmx: &[7; 512], ..Frame::default() });
        assert_eq!(u16::from_le_bytes([plain[2], plain[3]]), 0);
        assert_eq!(plain.len(), PREVIEW_HEADER_BYTES + 512);
    }
}

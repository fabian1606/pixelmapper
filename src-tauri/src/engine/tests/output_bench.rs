//! Opt-in benchmark of the native output path at 1,000,000 channels
//! (1,960 universes, one Art-Net route per universe):
//!
//! - Art-Net frame set build + hand-over to the slot per tick (p50/p99);
//! - `RouteTable` rebuild for 1,960 targets (`set_specs`);
//! - `encode_preview` for the full frame;
//! - heap allocations per tick on the engine thread.
//!
//! Allocations are counted by a thin wrapper around the system allocator
//! that counts per thread (thread-local counters), so only the measuring
//! thread's allocations are seen, not those of other tests running in
//! parallel. Run with
//! `cargo test --manifest-path src-tauri/Cargo.toml --release -- --ignored output_bench --nocapture`.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::engine::core::{Frame, FrameClock};
use crate::engine::preview::encode_preview;
use crate::engine::sinks::artnet::{ArtNetOutput, ArtNetSinkRoute, ArtNetSinkSpec, ArtNetSinkTarget, BridgeEndpoint, FrameSlot, UNIVERSE_SIZE};
use crate::engine::sinks::{ArtNetLink, Emit};

/// Universes of a 1M-channel show.
const UNIVERSES: usize = 1960;
/// Measured ticks per scenario.
const TICKS: usize = 600;

// ── Counting allocator ───────────────────────────────

thread_local! {
    /// Allocations (alloc + realloc) made by this thread.
    static ALLOCS: Cell<u64> = const { Cell::new(0) };
    /// Bytes requested by this thread's allocations.
    static ALLOC_BYTES: Cell<u64> = const { Cell::new(0) };
}

/// The system allocator plus per-thread counters (test binary only).
struct CountingAlloc;

/// Counts one allocation of `size` bytes on the current thread.
fn count(size: usize) {
    // `try_with`: the counters may already be gone while a thread exits.
    let _ = ALLOCS.try_with(|c| c.set(c.get() + 1));
    let _ = ALLOC_BYTES.try_with(|c| c.set(c.get() + size as u64));
}

unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(layout.size());
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        count(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        count(new_size);
        unsafe { System.realloc(ptr, layout, new_size) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

/// `(allocations, bytes)` of this thread so far.
fn allocs() -> (u64, u64) {
    (ALLOCS.with(Cell::get), ALLOC_BYTES.with(Cell::get))
}

// ── Helpers ──────────────────────────────────────────

/// Link that only keeps the slot; the bench plays the session task.
struct SlotLink(Mutex<Option<Arc<FrameSlot>>>);

impl ArtNetLink for SlotLink {
    fn start(&self, slot: Arc<FrameSlot>, _emit: Emit) {
        *self.0.lock().unwrap() = Some(slot);
    }
}

/// One spec with a manual target `127.0.0.1`, Port-Address `u`, per universe `u + 1`.
fn spec() -> ArtNetSinkSpec {
    let routes = (0..UNIVERSES)
        .map(|u| ArtNetSinkRoute { universe: u as u32 + 1, target: ArtNetSinkTarget { node_id: None, ip: Some("127.0.0.1".into()), port_address: u as u32 } })
        .collect();
    ArtNetSinkSpec { bridge: BridgeEndpoint::InProcess, routes, sync: true }
}

/// p50 / p99 / max of `samples`, µs.
fn percentiles(samples: &mut [Duration]) -> (f64, f64, f64) {
    samples.sort();
    let at = |q: f64| samples[((samples.len() - 1) as f64 * q).round() as usize].as_secs_f64() * 1e6;
    (at(0.5), at(0.99), at(1.0))
}

/// A frame of `UNIVERSES` universes whose bytes change with `tick`.
fn fill(dmx: &mut [u8], tick: usize) {
    for (i, b) in dmx.iter_mut().enumerate() {
        *b = (i + tick) as u8;
    }
}

// ── Bench ────────────────────────────────────────────

#[test]
#[ignore = "benchmark: run with --release -- --ignored output_bench --nocapture"]
fn output_bench() {
    let mut dmx = vec![0u8; UNIVERSES * UNIVERSE_SIZE];

    // Route table for 1,960 targets (runs on the engine thread on every engine_set_sinks).
    let link = SlotLink(Mutex::new(None));
    let mut out = ArtNetOutput::start(&link, Arc::new(|_| {}));
    let slot = link.0.lock().unwrap().clone().unwrap();
    let specs = vec![("c1".to_string(), spec())];
    let t = Instant::now();
    out.set_specs(&specs);
    let first_rebuild = t.elapsed();
    let t = Instant::now();
    out.set_specs(&specs);
    let same_rebuild = t.elapsed();
    let _ = slot.take();

    eprintln!("[output-bench] {UNIVERSES} universes, {UNIVERSES} routes, {TICKS} ticks");
    eprintln!("[output-bench] route table rebuild: first {:.0} µs, unchanged {:.0} µs", first_rebuild.as_secs_f64() * 1e6, same_rebuild.as_secs_f64() * 1e6);
    let mut checksum = 0u64;
    // Frame set build + hand-over; the bench takes each frame like the
    // session task. Either the bridge still holds it (dropped here: the
    // worst case, a fresh buffer per tick) or it released it and the task
    // recycles it (steady state, see `artnet_link.rs`).
    for recycle in [false, true] {
        let mut times = Vec::with_capacity(TICKS);
        let (mut n_allocs, mut n_bytes) = (0u64, 0u64);
        for tick in 0..TICKS + 20 {
            fill(&mut dmx, tick);
            let (a0, b0) = allocs();
            let t = Instant::now();
            out.submit(&dmx);
            let dt = t.elapsed();
            let (a1, b1) = allocs();
            let frame = slot.take().frame.expect("frame set");
            checksum = checksum.wrapping_add(frame.len() as u64 + u64::from(frame[frame.len() / 2]));
            if recycle {
                slot.recycle(frame);
            }
            // The first ticks warm caches and buffers.
            if tick >= 20 {
                times.push(dt);
                n_allocs += a1 - a0;
                n_bytes += b1 - b0;
            }
        }
        let (p50, p99, max) = percentiles(&mut times);
        let mode = if recycle { "buffer recycled" } else { "buffer kept by the bridge" };
        eprintln!("[output-bench] artnet submit ({mode}): p50 {p50:.0} µs, p99 {p99:.0} µs, max {max:.0} µs");
        eprintln!("[output-bench] artnet submit ({mode}) allocations/tick: {:.2} ({:.0} bytes/tick)", n_allocs as f64 / TICKS as f64, n_bytes as f64 / TICKS as f64);
    }

    // Preview encoding (only for previewed frames).
    let mut times = Vec::with_capacity(TICKS);
    let (mut n_allocs, mut n_bytes) = (0u64, 0u64);
    let signatures = vec![0.5f32; 30];
    for tick in 0..TICKS + 20 {
        fill(&mut dmx, tick);
        let frame = Frame { dmx: &dmx, elapsed_ms: 1.0, wall_ms: 2.0, clock: FrameClock::default(), signature_generation: 1, signatures: Some(&signatures) };
        let (a0, b0) = allocs();
        let t = Instant::now();
        let bytes = encode_preview(tick as u32, &frame);
        let dt = t.elapsed();
        let (a1, b1) = allocs();
        checksum = checksum.wrapping_add(bytes.len() as u64);
        drop(bytes);
        if tick >= 20 {
            times.push(dt);
            n_allocs += a1 - a0;
            n_bytes += b1 - b0;
        }
    }
    let (p50, p99, max) = percentiles(&mut times);
    eprintln!("[output-bench] encode_preview: p50 {p50:.0} µs, p99 {p99:.0} µs, max {max:.0} µs");
    eprintln!("[output-bench] encode_preview allocations/preview: {:.2} ({:.0} bytes)", n_allocs as f64 / TICKS as f64, n_bytes as f64 / TICKS as f64);

    // Reference: one full copy of the frame (what `EngineCore::tick` did per tick before).
    let mut copy = Vec::with_capacity(dmx.len());
    let mut times = Vec::with_capacity(TICKS);
    for tick in 0..TICKS {
        fill(&mut dmx, tick);
        let t = Instant::now();
        copy.clear();
        copy.extend_from_slice(&dmx);
        times.push(t.elapsed());
        checksum = checksum.wrapping_add(u64::from(copy[tick]));
    }
    let (p50, p99, _) = percentiles(&mut times);
    eprintln!("[output-bench] reference 1 MB frame copy: p50 {p50:.0} µs, p99 {p99:.0} µs");
    eprintln!("[output-bench] checksum {checksum}");
}

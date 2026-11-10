//! Per-port writer thread of the native `serial-esp` sink (ADR 0005 D6).
//!
//! A serial write blocks: 921 600 baud move about 90 kB/s, so one DMX frame
//! takes ~6 ms and a full device buffer up to `WRITE_TIMEOUT`. The engine
//! thread therefore never writes itself. It puts each frame's work into a
//! one-entry slot ([`PortWriterThread::put`], latest wins, never waits) and a
//! dedicated thread per port writes it through the port's [`SerialWriter`]
//! (under the port's writer lock, so frames never interleave with the
//! connector's own writes such as version requests or OTA packets).
//!
//! - A job replaced before the thread took it, or a failed write, is a drop
//!   (`sink.stats.drops`).
//! - The universe map state lives here, not on the engine thread, so a
//!   dropped frame never swallows a map that still has to go out.
//! - `Closed` (port closed or unplugged) is fatal: one `sink.error` with
//!   `fatal: true`, then the thread ends. Other write errors (timeouts) are
//!   reported once per streak as non-fatal and the thread keeps going.
//! - Dropping the handle stops the thread before its next write; it is not
//!   joined (that could wait for a write in progress), it just ends.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use super::esp_protocol::UniverseMapState;
use super::{Emit, SinkStats};
use crate::engine::clock::system_now_ms;
use crate::engine::events::EngineEvent;
use crate::serial::{SerialError, SerialErrorKind, SerialWriter};

// ── Port abstraction ─────────────────────────────────

/// The writing half of a port (a [`SerialWriter`], or a fake in tests).
pub trait PortWrite: Send + 'static {
    /// Writes the whole buffer (atomic with respect to other writers of the port).
    fn write_all(&self, data: &[u8]) -> Result<(), SerialError>;
}

impl PortWrite for SerialWriter {
    fn write_all(&self, data: &[u8]) -> Result<(), SerialError> {
        SerialWriter::write_all(self, data)
    }
}

// ── Jobs ─────────────────────────────────────────────

/// One frame's work for the port.
#[derive(Debug, Clone, PartialEq)]
pub enum Job {
    /// `esp-dmx`: DMX frames, preceded by the universe map when `universes` changed.
    Dmx {
        /// All spec universes (the map's content).
        universes: Vec<u32>,
        /// Encoded `TYPE_DMX_FRAME`s (non-empty).
        frames: Vec<u8>,
    },
    /// Ready-made bytes (`esp-color`).
    Raw(Vec<u8>),
}

/// The slot between the engine thread and the writer thread.
#[derive(Default)]
struct Slot {
    job: Option<Job>,
    closed: bool,
}

/// State shared by the handle (engine thread) and the writer thread.
#[derive(Default)]
struct Shared {
    slot: Mutex<Slot>,
    wake: Condvar,
    /// Connector the events are addressed to.
    connector_id: Mutex<String>,
    sent: AtomicU64,
    dropped: AtomicU64,
    /// Wall clock (f64 bits) of the last successful write.
    last_send_at: AtomicU64,
    /// The thread ended because the port is gone.
    failed: AtomicBool,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Slot> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn connector_id(&self) -> String {
        self.connector_id.lock().map(|c| c.clone()).unwrap_or_default()
    }

    /// Emits a `sink.error` unless the sink was removed meanwhile.
    fn report(&self, emit: &Emit, message: String, fatal: bool) {
        if self.lock().closed {
            return;
        }
        emit(EngineEvent::SinkError { connector_id: self.connector_id(), message, fatal, at: system_now_ms() });
    }
}

// ── Handle ───────────────────────────────────────────

/// Owner side (engine thread) of one port's writer thread.
pub struct PortWriterThread {
    shared: Arc<Shared>,
    prev_sent: u64,
    prev_dropped: u64,
}

impl PortWriterThread {
    /// Starts the writer thread for `writer`; events go to `connector_id`.
    pub fn start<W: PortWrite>(writer: W, connector_id: &str, emit: Emit) -> Result<Self, String> {
        let shared = Arc::new(Shared { connector_id: Mutex::new(connector_id.to_string()), ..Shared::default() });
        let thread_shared = Arc::clone(&shared);
        std::thread::Builder::new()
            .name(format!("serial-sink-{connector_id}"))
            .spawn(move || run(writer, &thread_shared, &emit))
            .map_err(|e| format!("cannot start the serial sink thread: {e}"))?;
        Ok(Self { shared, prev_sent: 0, prev_dropped: 0 })
    }

    /// Engine thread: replaces the pending job (never waits for the writer).
    pub fn put(&self, job: Job) {
        if self.shared.lock().job.replace(job).is_some() {
            self.shared.dropped.fetch_add(1, Ordering::Relaxed);
        }
        self.shared.wake.notify_one();
    }

    /// True once the port is gone (the thread ended after a fatal `sink.error`).
    pub fn has_failed(&self) -> bool {
        self.shared.failed.load(Ordering::SeqCst)
    }

    /// Counters since the previous call, over `dt`.
    pub fn take_stats(&mut self, dt: Duration) -> SinkStats {
        let sent = self.shared.sent.load(Ordering::Relaxed);
        let dropped = self.shared.dropped.load(Ordering::Relaxed);
        let stats = SinkStats {
            fps: (sent - self.prev_sent) as f64 / dt.as_secs_f64().max(1e-3),
            drops: dropped - self.prev_dropped,
            last_send_at: f64::from_bits(self.shared.last_send_at.load(Ordering::Relaxed)),
        };
        self.prev_sent = sent;
        self.prev_dropped = dropped;
        stats
    }
}

impl Drop for PortWriterThread {
    fn drop(&mut self) {
        // The pending job is discarded; a write in progress completes (atomic on the port).
        let mut slot = self.shared.lock();
        slot.closed = true;
        slot.job = None;
        drop(slot);
        self.shared.wake.notify_one();
    }
}

// ── Thread ───────────────────────────────────────────

/// The writer loop: waits for a job, writes it, until closed or the port is gone.
fn run<W: PortWrite>(writer: W, shared: &Shared, emit: &Emit) {
    let mut map = UniverseMapState::default();
    let mut failing = false;
    loop {
        let job = {
            let mut slot = shared.lock();
            loop {
                if slot.closed {
                    return;
                }
                if let Some(job) = slot.job.take() {
                    break job;
                }
                slot = shared.wake.wait(slot).unwrap_or_else(|e| e.into_inner());
            }
        };
        let (bytes, map_sent) = match job {
            Job::Dmx { universes, frames } => match map.prefix(&universes) {
                Some(mut prefix) => {
                    prefix.extend_from_slice(&frames);
                    (prefix, Some(universes))
                }
                None => (frames, None),
            },
            Job::Raw(bytes) => (bytes, None),
        };
        match writer.write_all(&bytes) {
            Ok(()) => {
                if let Some(universes) = map_sent {
                    map.mark_sent(&universes);
                }
                shared.sent.fetch_add(1, Ordering::Relaxed);
                shared.last_send_at.store(system_now_ms().to_bits(), Ordering::Relaxed);
                failing = false;
            }
            Err(e) if e.kind == SerialErrorKind::Closed => {
                shared.failed.store(true, Ordering::SeqCst);
                shared.report(emit, format!("serial port gone: {e}"), true);
                return;
            }
            Err(e) => {
                shared.dropped.fetch_add(1, Ordering::Relaxed);
                if !failing {
                    shared.report(emit, e.message, false);
                }
                failing = true;
            }
        }
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Instant;

    /// A port that records writes, can be slowed down and made to fail.
    #[derive(Clone, Default)]
    struct FakePort {
        writes: Arc<Mutex<Vec<Vec<u8>>>>,
        delay_ms: Arc<AtomicU64>,
        fail: Arc<Mutex<Option<SerialErrorKind>>>,
    }

    impl PortWrite for FakePort {
        fn write_all(&self, data: &[u8]) -> Result<(), SerialError> {
            std::thread::sleep(Duration::from_millis(self.delay_ms.load(Ordering::SeqCst)));
            if let Some(kind) = *self.fail.lock().unwrap() {
                return Err(SerialError { kind, message: format!("{kind:?}") });
            }
            self.writes.lock().unwrap().push(data.to_vec());
            Ok(())
        }
    }

    /// An `Emit` that forwards events into a channel.
    fn events() -> (Emit, mpsc::Receiver<EngineEvent>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        (Arc::new(move |e| { let _ = tx.lock().unwrap().send(e); }), rx)
    }

    fn eventually(what: &str, f: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(3);
        while !f() {
            assert!(Instant::now() < end, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn a_slow_port_never_blocks_the_caller_and_drops_are_counted() {
        let port = FakePort::default();
        port.delay_ms.store(100, Ordering::SeqCst);
        let (emit, _rx) = events();
        let mut w = PortWriterThread::start(port.clone(), "c1", emit).unwrap();
        let start = Instant::now();
        for i in 0..200u32 {
            w.put(Job::Raw(i.to_le_bytes().to_vec()));
        }
        // 200 puts against a 100 ms port: no waiting at all.
        assert!(start.elapsed() < Duration::from_millis(20), "put blocked for {:?}", start.elapsed());
        eventually("the newest job", || port.writes.lock().unwrap().last() == Some(&199u32.to_le_bytes().to_vec()));
        let writes = port.writes.lock().unwrap().len() as u64;
        let s = w.take_stats(Duration::from_secs(1));
        // Every job was either written or dropped; the newest always wins.
        assert_eq!(writes + s.drops, 200, "writes {writes} + drops {}", s.drops);
        assert!(s.drops >= 190, "drops {}", s.drops);
        assert!(s.last_send_at > 0.0);
    }

    #[test]
    fn the_universe_map_survives_dropped_frames_and_is_resent_on_change() {
        let port = FakePort::default();
        port.delay_ms.store(30, Ordering::SeqCst);
        let (emit, _rx) = events();
        let w = PortWriterThread::start(port.clone(), "c1", emit).unwrap();
        let job = |u: Vec<u32>, tag: u8| Job::Dmx { universes: u, frames: vec![tag] };
        w.put(job(vec![1], 1));
        std::thread::sleep(Duration::from_millis(5));
        w.put(job(vec![1, 2], 2)); // replaced before written: its map must not be lost
        w.put(job(vec![1, 2], 3));
        eventually("frame 3", || port.writes.lock().unwrap().last().map(|b| *b.last().unwrap()) == Some(3));
        w.put(job(vec![1, 2], 4));
        eventually("frame 4", || port.writes.lock().unwrap().len() == 3);
        let writes = port.writes.lock().unwrap().clone();
        let map = |u: &[u32]| {
            let mut v = Vec::new();
            super::super::esp_protocol::push_universe_map(&mut v, u);
            v
        };
        assert_eq!(writes[0], [map(&[1]), vec![1]].concat());
        assert_eq!(writes[1], [map(&[1, 2]), vec![3]].concat());
        assert_eq!(writes[2], vec![4]);
    }

    #[test]
    fn a_closed_port_is_fatal_once_and_ends_the_thread() {
        let port = FakePort::default();
        let (emit, rx) = events();
        let w = PortWriterThread::start(port.clone(), "c1", emit).unwrap();
        *port.fail.lock().unwrap() = Some(SerialErrorKind::Io);
        w.put(Job::Raw(vec![1]));
        match rx.recv_timeout(Duration::from_secs(2)).unwrap() {
            EngineEvent::SinkError { fatal, connector_id, .. } => assert!(!fatal && connector_id == "c1"),
            e => panic!("unexpected {e:?}"),
        }
        // Further transient failures in the same streak are not repeated.
        w.put(Job::Raw(vec![2]));
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
        *port.fail.lock().unwrap() = Some(SerialErrorKind::Closed);
        w.put(Job::Raw(vec![3]));
        match rx.recv_timeout(Duration::from_secs(2)).unwrap() {
            EngineEvent::SinkError { fatal, .. } => assert!(fatal),
            e => panic!("unexpected {e:?}"),
        }
        eventually("failed flag", || w.has_failed());
        *port.fail.lock().unwrap() = None;
        w.put(Job::Raw(vec![4]));
        std::thread::sleep(Duration::from_millis(50));
        assert!(port.writes.lock().unwrap().is_empty(), "nothing is written after the port is gone");
    }

    #[test]
    fn dropping_the_handle_stops_writing_immediately() {
        let port = FakePort::default();
        port.delay_ms.store(50, Ordering::SeqCst);
        let (emit, rx) = events();
        let w = PortWriterThread::start(port.clone(), "c1", emit).unwrap();
        w.put(Job::Raw(vec![1]));
        std::thread::sleep(Duration::from_millis(10)); // write 1 in progress
        w.put(Job::Raw(vec![2])); // pending
        let start = Instant::now();
        drop(w);
        assert!(start.elapsed() < Duration::from_millis(5), "drop waited for the writer");
        std::thread::sleep(Duration::from_millis(150));
        // The write in progress completes, the pending one never goes out, no error is reported.
        assert_eq!(*port.writes.lock().unwrap(), vec![vec![1]]);
        assert!(rx.try_recv().is_err());
    }
}

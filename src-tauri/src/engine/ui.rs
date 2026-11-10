//! Delivery of previews and events to the webview.
//!
//! The engine thread must never wait for the UI, so it does not touch the
//! Tauri channel itself: it `try_send`s into a bounded queue that a
//! delivery thread drains into the current [`UiChannel`]. A full queue drops
//! the message (previews are flow-controlled before that, `preview.rs`).
//! Events raised while nobody is subscribed (start-up, page reload) are kept
//! (up to [`BACKLOG_EVENTS`]) and delivered on the next subscription.

use std::collections::VecDeque;
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use super::events::EngineEvent;

/// Messages queued for the delivery thread.
pub const OUTBOX_CAPACITY: usize = 256;
/// Events kept while no channel is subscribed.
pub const BACKLOG_EVENTS: usize = 64;

/// Where previews and events go (the Tauri `Channel` in the app, a recorder in tests).
pub trait UiChannel: Send + Sync {
    /// One binary preview (`preview.rs` layout); arrives in JS as an `ArrayBuffer`.
    fn send_preview(&self, bytes: Vec<u8>) -> Result<(), String>;
    /// One JSON event; arrives in JS as an object.
    fn send_event(&self, json: String) -> Result<(), String>;
}

/// A queued message.
enum UiMsg {
    Preview(Vec<u8>),
    Event(String),
    Stop,
}

/// Subscriber + backlog shared with the delivery thread.
#[derive(Default)]
struct Target {
    channel: Option<Arc<dyn UiChannel>>,
    backlog: VecDeque<String>,
}

/// Bounded, non-blocking outbox to the UI (cheap to clone; all clones share the queue).
#[derive(Clone)]
pub struct UiOutbox {
    tx: SyncSender<UiMsg>,
    target: Arc<Mutex<Target>>,
    worker: Arc<Mutex<Option<JoinHandle<()>>>>,
}

impl UiOutbox {
    /// Starts the delivery thread.
    pub fn start() -> Self {
        let (tx, rx) = mpsc::sync_channel(OUTBOX_CAPACITY);
        let target = Arc::new(Mutex::new(Target::default()));
        let t = Arc::clone(&target);
        let worker = std::thread::Builder::new()
            .name("pm-engine-ui".into())
            .spawn(move || deliver(rx, t))
            .map_err(|e| eprintln!("[engine] cannot start the UI delivery thread: {e}"))
            .ok();
        Self { tx, target, worker: Arc::new(Mutex::new(worker)) }
    }


    /// Sends to `channel` from now on; flushes the event backlog to it first.
    pub fn subscribe(&self, channel: Arc<dyn UiChannel>) {
        let mut t = self.lock();
        for json in t.backlog.drain(..) {
            if let Err(e) = channel.send_event(json) {
                eprintln!("[engine] cannot deliver an event: {e}");
            }
        }
        t.channel = Some(channel);
    }

    /// Stops sending (events are kept in the backlog until the next subscription).
    pub fn unsubscribe(&self) {
        self.lock().channel = None;
    }

    /// Queues a preview; false when it was dropped (queue full).
    pub fn preview(&self, bytes: Vec<u8>) -> bool {
        self.push(UiMsg::Preview(bytes))
    }

    /// Queues an event; false when it was dropped (queue full).
    pub fn event(&self, event: &EngineEvent) -> bool {
        self.push(UiMsg::Event(event.to_json()))
    }

    /// Stops the delivery thread after the queued messages.
    pub fn stop(&self) {
        let _ = self.tx.send(UiMsg::Stop);
        if let Some(h) = self.worker.lock().ok().and_then(|mut w| w.take()) {
            let _ = h.join();
        }
    }

    /// Non-blocking enqueue.
    fn push(&self, msg: UiMsg) -> bool {
        match self.tx.try_send(msg) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => false,
        }
    }

    /// The shared target (poisoning ignored: it holds no invariants).
    fn lock(&self) -> std::sync::MutexGuard<'_, Target> {
        self.target.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Delivery loop: forwards queued messages to the subscribed channel.
fn deliver(rx: Receiver<UiMsg>, target: Arc<Mutex<Target>>) {
    while let Ok(msg) = rx.recv() {
        let channel = {
            let mut t = target.lock().unwrap_or_else(|e| e.into_inner());
            match (&msg, &t.channel) {
                (_, Some(c)) => Some(Arc::clone(c)),
                (UiMsg::Event(json), None) => {
                    if t.backlog.len() >= BACKLOG_EVENTS {
                        t.backlog.pop_front();
                    }
                    t.backlog.push_back(json.clone());
                    None
                }
                _ => None,
            }
        };
        let result = match (msg, channel) {
            (UiMsg::Stop, _) => break,
            (UiMsg::Preview(bytes), Some(c)) => c.send_preview(bytes),
            (UiMsg::Event(json), Some(c)) => c.send_event(json),
            _ => Ok(()),
        };
        if let Err(e) = result {
            eprintln!("[engine] cannot deliver to the webview: {e}");
        }
    }
}

// ── Test channel ─────────────────────────────────────

/// Records everything it receives (tests).
#[cfg(test)]
#[derive(Default)]
pub struct RecordingChannel {
    /// Received previews.
    pub previews: Mutex<Vec<Vec<u8>>>,
    /// Received events (JSON).
    pub events: Mutex<Vec<String>>,
}

#[cfg(test)]
impl UiChannel for RecordingChannel {
    fn send_preview(&self, bytes: Vec<u8>) -> Result<(), String> {
        self.previews.lock().unwrap().push(bytes);
        Ok(())
    }
    fn send_event(&self, json: String) -> Result<(), String> {
        self.events.lock().unwrap().push(json);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::events::FailureKind;
    use std::time::{Duration, Instant};

    /// Waits until `f` holds (2 s).
    fn eventually(f: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(2);
        while !f() {
            assert!(Instant::now() < end, "condition not reached");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn events_before_the_subscription_are_delivered_on_subscribe() {
        let outbox = UiOutbox::start();
        assert!(outbox.event(&EngineEvent::failed(FailureKind::Render, "early", false)));
        assert!(outbox.preview(vec![1]), "queued even without a subscriber");
        // Let the delivery thread move the event into the backlog.
        std::thread::sleep(Duration::from_millis(20));
        let ch = Arc::new(RecordingChannel::default());
        outbox.subscribe(ch.clone());
        outbox.preview(vec![2]);
        eventually(|| ch.previews.lock().unwrap().len() == 1);
        assert_eq!(ch.events.lock().unwrap().len(), 1);
        assert!(ch.events.lock().unwrap()[0].contains("early"));
        assert_eq!(ch.previews.lock().unwrap()[0], vec![2], "previews without a subscriber are not kept");
        outbox.stop();
    }
}

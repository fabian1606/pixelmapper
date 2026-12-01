//! Frame-set buffer recycling through the real in-process bridge core and
//! the real UDP backend (loopback): the session task must hand the ~1 MB
//! frame-set buffers back to the engine thread once the bridge released
//! them, so steady-state output allocates no frame sets.

use std::net::UdpSocket;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pmnet_bridge::backend::pixelmapper_net::{BackendConfig, PixelmapperNetBackend};
use pmnet_bridge::bridge::{Bridge, BridgeConfig};

use crate::engine::sinks::artnet::{ArtNetOutput, ArtNetSinkRoute, ArtNetSinkSpec, ArtNetSinkTarget, BridgeEndpoint, FrameSlot, UNIVERSE_SIZE};
use crate::engine::sinks::artnet_link::BridgeLink;
use crate::engine::sinks::{ArtNetLink, Emit};

/// Universes routed in the test (manual `ip` targets on loopback).
const UNIVERSES: usize = 64;

/// Forwards to a real link and keeps the slot for inspection.
struct Capture<L: ArtNetLink> {
    inner: L,
    slot: Mutex<Option<Arc<FrameSlot>>>,
}

impl<L: ArtNetLink> ArtNetLink for Capture<L> {
    fn start(&self, slot: Arc<FrameSlot>, emit: Emit) {
        *self.slot.lock().unwrap() = Some(Arc::clone(&slot));
        self.inner.start(slot, emit);
    }
}

#[test]
fn released_frame_sets_are_recycled_to_the_engine_thread() {
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    // A loopback listener stands in for the nodes (ArtDmx to `ip` targets goes to its port).
    let listener = UdpSocket::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let (backend, bridge) = rt.block_on(async {
        let mut cfg = BackendConfig::local(vec![addr]);
        cfg.controller.node_port = addr.port();
        let backend = Arc::new(PixelmapperNetBackend::start(cfg).await);
        let bridge = Bridge::new(backend.clone(), BridgeConfig::default());
        (backend, bridge)
    });
    let link = Capture { inner: BridgeLink::with_bridge(rt.handle().clone(), bridge), slot: Mutex::new(None) };
    let mut out = ArtNetOutput::start(&link, Arc::new(|_| {}));
    let slot = link.slot.lock().unwrap().clone().expect("session started");
    let routes = (0..UNIVERSES)
        .map(|u| ArtNetSinkRoute { universe: u as u32 + 1, target: ArtNetSinkTarget { node_id: None, ip: Some("127.0.0.1".into()), port_address: u as u32 } })
        .collect();
    out.set_specs(&[("c".into(), ArtNetSinkSpec { bridge: BridgeEndpoint::InProcess, routes, sync: false })]);

    // 2 s of output at the engine rate.
    let mut dmx = vec![0u8; UNIVERSES * UNIVERSE_SIZE];
    let start = Instant::now();
    let mut frames = 0u64;
    while start.elapsed() < Duration::from_secs(2) {
        dmx.iter_mut().for_each(|b| *b = b.wrapping_add(1));
        out.submit(&dmx);
        frames += 1;
        std::thread::sleep(Duration::from_millis(16));
    }
    let sent = slot.sent.load(Ordering::Relaxed);
    let recycled = slot.recycled.load(Ordering::Relaxed);
    eprintln!("[artnet-recycle] {frames} frames submitted, {sent} sent, {recycled} buffers recycled");
    assert!(sent > frames / 2, "frame sets reach the bridge ({sent} of {frames})");
    // All but the few frame sets the bridge still holds (last/pending data, in-flight) come back.
    assert!(recycled + 8 >= sent, "released buffers are recycled ({recycled} of {sent})");

    drop(out);
    backend.shutdown();
    drop(rt);
}

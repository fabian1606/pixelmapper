//! Native Art-Net sink (ADR 0005 D6): the engine-thread half.
//!
//! Reproduces the TypeScript path (`ArtNetNodeConnector.sendFrame` →
//! `WsBridgeBackend.sendDmx` → `DmxRouter` → `encodeFrameSet`) without JS:
//!
//! - every spec route `{ universe, target }` addresses a node port (`nodeId`
//!   + Port-Address) or a manual target (`ip` + Port-Address), like the
//!   connector's `DmxTarget`s;
//! - targets get stable route ids (one per distinct target over all
//!   connectors, as the TS router's key `n|nodeId|pa` / `i|ip|pa`); the table
//!   goes to the bridge as `dmxRoutes` before the next frame set whenever it
//!   changes or the session is new;
//! - per frame, each route carries its universe's 512 slots (universes past
//!   the rendered frame are skipped, as `connections-store.sendFrame`),
//!   encoded as one bridge frame set (contract §7) with the spec's ArtSync flag.
//!
//! Rate limiting to the node's RefreshRate (44 Hz) and the 1 s keepalive are
//! the bridge core's `DmxRouter` (inside the session), as on the WS path.
//!
//! The frame set is written into a [`FrameSlot`] (latest wins) and the
//! session task (`artnet_link.rs`) sends it, so the engine thread never
//! waits for the bridge. An unconsumed frame that gets replaced is a drop.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pmnet_bridge::protocol::frame::encode_frame_set;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::Notify;

use super::{ArtNetLink, Emit, SinkStats};

/// Slots of one universe.
pub const UNIVERSE_SIZE: usize = 512;
/// Highest Art-Net Port-Address (15 bits).
pub const MAX_PORT_ADDRESS: u16 = 0x7fff;

// ── Spec (`ArtNetSinkSpec` in output-sinks.ts) ───────

/// How the engine reaches the bridge.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "transport", rename_all = "kebab-case")]
pub enum BridgeEndpoint {
    /// The bridge built into the desktop app.
    InProcess,
    /// `pmnet-bridge serve` over WebSocket (web only).
    Websocket {
        /// Bridge URL.
        url: String,
    },
}

/// Destination of one universe: exactly one of `nodeId` / `ip`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtNetSinkTarget {
    /// Discovered node (follows its IP).
    #[serde(default)]
    pub node_id: Option<String>,
    /// Manual target IP.
    #[serde(default)]
    pub ip: Option<String>,
    /// Port-Address of the ArtDmx (0–32767).
    pub port_address: u32,
}

/// One routed universe.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ArtNetSinkRoute {
    /// Pixelmapper universe (1-based).
    pub universe: u32,
    /// Where its slots go.
    pub target: ArtNetSinkTarget,
}

/// `{ kind: 'artnet', bridge, routes, sync }`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ArtNetSinkSpec {
    /// Bridge transport.
    pub bridge: BridgeEndpoint,
    /// Routes in output order.
    pub routes: Vec<ArtNetSinkRoute>,
    /// ArtSync after each frame set.
    #[serde(default)]
    pub sync: bool,
}

// ── Route table ──────────────────────────────────────

/// A validated destination (the TS router's target key).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TargetKey {
    /// Node port.
    Node(String, u16),
    /// Manual IP target.
    Ip(Ipv4Addr, u16),
}

impl ArtNetSinkTarget {
    /// Validates the target.
    pub fn key(&self) -> Result<TargetKey, String> {
        let pa = u16::try_from(self.port_address).ok().filter(|p| *p <= MAX_PORT_ADDRESS).ok_or_else(|| format!("Port-Address {} out of range 0–32767", self.port_address))?;
        match (&self.node_id, &self.ip) {
            (Some(id), None) if !id.is_empty() => Ok(TargetKey::Node(id.clone(), pa)),
            (None, Some(ip)) => ip.parse::<Ipv4Addr>().map(|ip| TargetKey::Ip(ip, pa)).map_err(|_| format!("invalid IPv4 address {ip:?}")),
            _ => Err("a target needs exactly one of nodeId / ip".into()),
        }
    }
}

/// One route of the table.
#[derive(Debug, Clone, PartialEq)]
pub struct Route {
    /// Route id in frame sets (1–65535).
    pub route: u16,
    /// Destination.
    pub key: TargetKey,
    /// Universe it carries.
    pub universe: u32,
}

/// Stable route ids for targets (ids survive spec updates while the target stays).
#[derive(Debug, Default)]
pub struct RouteTable {
    ids: HashMap<TargetKey, u16>,
    next: u16,
    routes: Vec<Route>,
}

impl RouteTable {
    /// Routes in id order.
    pub fn routes(&self) -> &[Route] {
        &self.routes
    }

    /// Rebuilds the table from `(connector, spec)` pairs; returns whether it
    /// changed (ids or destinations) and the connectors' problems. A target
    /// listed twice carries the universe of its last listing (last write wins,
    /// as the TS router per frame).
    pub fn rebuild(&mut self, specs: &[(String, ArtNetSinkSpec)]) -> (bool, Vec<(String, String)>) {
        let mut problems = Vec::new();
        let mut wanted: Vec<(TargetKey, u32)> = Vec::new();
        for (connector, spec) in specs {
            for r in &spec.routes {
                if r.universe == 0 {
                    problems.push((connector.clone(), "universe 0 is not a Pixelmapper universe".into()));
                    continue;
                }
                match r.target.key() {
                    Ok(key) => match wanted.iter_mut().find(|(k, _)| *k == key) {
                        Some(w) => w.1 = r.universe,
                        None => wanted.push((key, r.universe)),
                    },
                    Err(e) => problems.push((connector.clone(), e)),
                }
            }
        }
        // Keep ids of targets that stay; new targets get fresh ids.
        self.ids.retain(|k, _| wanted.iter().any(|(w, _)| w == k));
        let mut routes = Vec::with_capacity(wanted.len());
        for (key, universe) in wanted {
            let route = match self.ids.get(&key) {
                Some(id) => *id,
                None => {
                    let id = self.allocate();
                    self.ids.insert(key.clone(), id);
                    id
                }
            };
            routes.push(Route { route, key, universe });
        }
        routes.sort_by_key(|r| r.route);
        let changed = routes.iter().map(|r| (r.route, &r.key)).ne(self.routes.iter().map(|r| (r.route, &r.key)));
        self.routes = routes;
        (changed, problems)
    }

    /// The `routes` array of a `dmxRoutes` command (contract §6).
    pub fn routes_json(&self) -> String {
        let list: Vec<serde_json::Value> = self
            .routes
            .iter()
            .map(|r| match &r.key {
                TargetKey::Node(id, pa) => json!({"route": r.route, "nodeId": id, "portAddress": pa}),
                TargetKey::Ip(ip, pa) => json!({"route": r.route, "ip": ip.to_string(), "portAddress": pa}),
            })
            .collect();
        serde_json::Value::Array(list).to_string()
    }

    /// Encodes one frame set for `dmx` (the flat engine buffer).
    pub fn frame_set(&self, dmx: &[u8], sync: bool) -> Vec<u8> {
        let total = (dmx.len() / UNIVERSE_SIZE).max(1) as u32;
        let zeros = [0u8; UNIVERSE_SIZE];
        let entries: Vec<(u16, &[u8])> = self
            .routes
            .iter()
            .filter(|r| r.universe >= 1 && r.universe <= total)
            .map(|r| {
                let start = (r.universe as usize - 1) * UNIVERSE_SIZE;
                // An incomplete last universe is sent as zeros (`universeSlice`).
                let slice = dmx.get(start..start + UNIVERSE_SIZE).unwrap_or(&zeros);
                (r.route, slice)
            })
            .collect();
        encode_frame_set(&entries, sync)
    }

    /// Next unused id (1–65535, wrapping).
    fn allocate(&mut self) -> u16 {
        loop {
            self.next = if self.next == u16::MAX { 1 } else { self.next + 1 };
            if !self.ids.values().any(|id| *id == self.next) {
                return self.next;
            }
        }
    }
}

// ── Frame slot (engine thread → session task) ────────

/// What the session task has to send next.
#[derive(Debug, Default)]
struct SlotState {
    /// Current route table (`routes` JSON array).
    routes: String,
    /// The table must be (re)sent before the next frame set.
    routes_dirty: bool,
    /// Latest frame set not yet sent.
    frame: Option<Vec<u8>>,
    /// The output was dropped: the task ends its session.
    closed: bool,
}

/// Work taken from the slot.
#[derive(Debug, Default, PartialEq)]
pub struct SlotWork {
    /// `routes` array to send as `dmxRoutes` first.
    pub routes: Option<String>,
    /// Frame set to send.
    pub frame: Option<Vec<u8>>,
    /// Stop.
    pub closed: bool,
}

/// Latest-wins hand-over between the engine thread and the session task.
#[derive(Debug, Default)]
pub struct FrameSlot {
    state: Mutex<SlotState>,
    notify: Notify,
    /// Connectors fed by this output (events from the task go to them).
    connectors: Mutex<Vec<String>>,
    /// Frame sets handed to the bridge session.
    pub sent: AtomicU64,
    /// Frame sets replaced before the task took them.
    pub dropped: AtomicU64,
    /// Wall clock (f64 bits) of the last send.
    pub last_send_at: AtomicU64,
}

impl FrameSlot {
    /// Locks the state (poisoning ignored).
    fn lock(&self) -> std::sync::MutexGuard<'_, SlotState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Engine thread: replaces the pending frame set (never waits for the task).
    pub fn put_frame(&self, frame: Vec<u8>) {
        if self.lock().frame.replace(frame).is_some() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        self.notify.notify_one();
    }

    /// Engine thread: a new route table.
    pub fn put_routes(&self, routes: String) {
        let mut s = self.lock();
        s.routes = routes;
        s.routes_dirty = true;
        drop(s);
        self.notify.notify_one();
    }

    /// Session task: the table must be re-sent (new session).
    pub fn mark_routes_dirty(&self) {
        self.lock().routes_dirty = true;
    }

    /// Ends the session task.
    pub fn close(&self) {
        self.lock().closed = true;
        self.notify.notify_one();
    }

    /// Session task: takes everything pending.
    pub fn take(&self) -> SlotWork {
        let mut s = self.lock();
        let routes = if s.routes_dirty {
            s.routes_dirty = false;
            Some(s.routes.clone())
        } else {
            None
        };
        SlotWork { routes, frame: s.frame.take(), closed: s.closed }
    }

    /// True once the output was dropped.
    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }

    /// Session task: waits until something is put.
    pub async fn changed(&self) {
        self.notify.notified().await;
    }

    /// Session task: a frame set reached the session.
    pub fn record_send(&self, wall_ms: f64) {
        self.sent.fetch_add(1, Ordering::Relaxed);
        self.last_send_at.store(wall_ms.to_bits(), Ordering::Relaxed);
    }

    /// Connectors fed by this output.
    pub fn connectors(&self) -> Vec<String> {
        self.connectors.lock().map(|c| c.clone()).unwrap_or_default()
    }

    /// Sets the connectors fed by this output.
    fn set_connectors(&self, ids: Vec<String>) {
        if let Ok(mut c) = self.connectors.lock() {
            *c = ids;
        }
    }
}

// ── Output ───────────────────────────────────────────

/// All Art-Net sinks: one bridge session, one route table, one frame set per frame.
pub struct ArtNetOutput {
    slot: Arc<FrameSlot>,
    table: RouteTable,
    sync: bool,
    connectors: Vec<String>,
    /// Counter values at the previous stats interval.
    prev_sent: u64,
    prev_dropped: u64,
}

impl ArtNetOutput {
    /// Starts the bridge session task on `link`.
    pub fn start(link: &dyn ArtNetLink, emit: Emit) -> Self {
        let slot = Arc::new(FrameSlot::default());
        link.start(Arc::clone(&slot), emit);
        Self { slot, table: RouteTable::default(), sync: false, connectors: Vec::new(), prev_sent: 0, prev_dropped: 0 }
    }


    /// Connectors fed by this output.
    pub fn connectors(&self) -> &[String] {
        &self.connectors
    }

    /// Applies the Art-Net specs; returns the accepted connectors and problems.
    pub fn set_specs(&mut self, specs: &[(String, ArtNetSinkSpec)]) -> (Vec<String>, Vec<(String, String)>) {
        let (changed, problems) = self.table.rebuild(specs);
        if changed {
            self.slot.put_routes(self.table.routes_json());
        }
        self.sync = specs.iter().any(|(_, s)| s.sync);
        self.connectors = specs.iter().map(|(id, _)| id.clone()).collect();
        self.slot.set_connectors(self.connectors.clone());
        (self.connectors.clone(), problems)
    }

    /// Encodes the frame and hands it to the session task.
    pub fn submit(&mut self, dmx: &[u8]) {
        if self.table.routes().is_empty() {
            return;
        }
        self.slot.put_frame(self.table.frame_set(dmx, self.sync));
    }

    /// Counters since the previous call, over `dt`.
    pub fn take_stats(&mut self, dt: Duration) -> SinkStats {
        let sent = self.slot.sent.load(Ordering::Relaxed);
        let dropped = self.slot.dropped.load(Ordering::Relaxed);
        let secs = dt.as_secs_f64().max(1e-3);
        let stats = SinkStats {
            fps: (sent - self.prev_sent) as f64 / secs,
            drops: dropped - self.prev_dropped,
            last_send_at: f64::from_bits(self.slot.last_send_at.load(Ordering::Relaxed)),
        };
        self.prev_sent = sent;
        self.prev_dropped = dropped;
        stats
    }
}

impl Drop for ArtNetOutput {
    fn drop(&mut self) {
        // The task closes its session: the bridge stops refreshing these routes.
        self.slot.close();
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use pmnet_bridge::protocol::frame::decode_frame_set;

    /// Spec with `(universe, nodeId or ip, portAddress)` routes.
    fn spec(routes: &[(u32, &str, u32)], sync: bool) -> ArtNetSinkSpec {
        ArtNetSinkSpec {
            bridge: BridgeEndpoint::InProcess,
            routes: routes
                .iter()
                .map(|&(universe, t, pa)| ArtNetSinkRoute {
                    universe,
                    target: if t.parse::<Ipv4Addr>().is_ok() {
                        ArtNetSinkTarget { node_id: None, ip: Some(t.into()), port_address: pa }
                    } else {
                        ArtNetSinkTarget { node_id: Some(t.into()), ip: None, port_address: pa }
                    },
                })
                .collect(),
            sync,
        }
    }

    #[test]
    fn route_ids_are_stable_across_updates() {
        let mut t = RouteTable::default();
        let (changed, problems) = t.rebuild(&[("c1".into(), spec(&[(1, "N", 1), (2, "N", 2)], true))]);
        assert!(changed && problems.is_empty());
        assert_eq!(t.routes().iter().map(|r| r.route).collect::<Vec<_>>(), vec![1, 2]);
        // Same targets, other universes: ids and table unchanged (no dmxRoutes needed).
        let (changed, _) = t.rebuild(&[("c1".into(), spec(&[(3, "N", 1), (2, "N", 2)], true))]);
        assert!(!changed);
        assert_eq!(t.routes()[0].universe, 3);
        // A new target gets a fresh id, the kept one keeps its id.
        let (changed, _) = t.rebuild(&[("c1".into(), spec(&[(2, "N", 2), (1, "10.0.0.7", 3)], true))]);
        assert!(changed);
        let ids: Vec<(u16, TargetKey)> = t.routes().iter().map(|r| (r.route, r.key.clone())).collect();
        assert_eq!(ids, vec![(2, TargetKey::Node("N".into(), 2)), (3, TargetKey::Ip(Ipv4Addr::new(10, 0, 0, 7), 3))]);
        let json: serde_json::Value = serde_json::from_str(&t.routes_json()).unwrap();
        assert_eq!(json, serde_json::json!([{"route": 2, "nodeId": "N", "portAddress": 2}, {"route": 3, "ip": "10.0.0.7", "portAddress": 3}]));
    }

    #[test]
    fn invalid_targets_are_reported_and_skipped() {
        let mut t = RouteTable::default();
        let mut bad = spec(&[(1, "N", 40000), (0, "N", 1), (1, "N", 1)], true);
        bad.routes.push(ArtNetSinkRoute { universe: 1, target: ArtNetSinkTarget { node_id: Some("N".into()), ip: Some("1.2.3.4".into()), port_address: 1 } });
        bad.routes.push(ArtNetSinkRoute { universe: 1, target: ArtNetSinkTarget { node_id: None, ip: Some("nope".into()), port_address: 1 } });
        let (_, problems) = t.rebuild(&[("c".into(), bad)]);
        assert_eq!(problems.len(), 4);
        assert_eq!(t.routes().len(), 1);
    }

    #[test]
    fn frame_set_carries_each_routed_universe() {
        let mut t = RouteTable::default();
        t.rebuild(&[("a".into(), spec(&[(1, "N", 1), (2, "N", 2), (5, "N", 3)], false)), ("b".into(), spec(&[(2, "M", 0)], false))]);
        let mut dmx = vec![0u8; 1024];
        dmx[0] = 11;
        dmx[512] = 22;
        dmx[1023] = 33;
        let bytes = t.frame_set(&dmx, true);
        let set = decode_frame_set(&bytes.into()).unwrap();
        assert!(set.sync);
        // Universe 5 is past the rendered frame: skipped.
        assert_eq!(set.entries.len(), 3);
        assert_eq!((set.entries[0].route, set.entries[0].data[0]), (1, 11));
        assert_eq!((set.entries[1].route, set.entries[1].data[0], set.entries[1].data[511]), (2, 22, 33));
        assert_eq!((set.entries[2].route, set.entries[2].data[0]), (4, 22), "a second connector's port on universe 2");
        assert!(set.entries.iter().all(|e| e.data.len() == UNIVERSE_SIZE));
    }

    /// Link that only keeps the slot (no bridge session).
    struct SlotLink(Mutex<Option<Arc<FrameSlot>>>);

    impl ArtNetLink for SlotLink {
        fn start(&self, slot: Arc<FrameSlot>, _emit: Emit) {
            *self.0.lock().unwrap() = Some(slot);
        }
    }

    #[test]
    fn removing_one_connector_drops_its_routes_and_dropping_the_output_closes_the_session() {
        // Hand-over native → legacy (ADR 0005 P7): the bridge must stop refreshing a removed connector's routes.
        let link = SlotLink(Mutex::new(None));
        let mut out = ArtNetOutput::start(&link, Arc::new(|_| {}));
        let slot = link.0.lock().unwrap().clone().unwrap();
        out.set_specs(&[("a".into(), spec(&[(1, "N", 1)], true)), ("b".into(), spec(&[(2, "M", 7)], true))]);
        let first: serde_json::Value = serde_json::from_str(&slot.take().routes.unwrap()).unwrap();
        assert_eq!(first.as_array().unwrap().len(), 2);

        out.set_specs(&[("a".into(), spec(&[(1, "N", 1)], true))]);
        let routes: serde_json::Value = serde_json::from_str(&slot.take().routes.expect("reduced table re-sent")).unwrap();
        assert_eq!(routes, serde_json::json!([{"route": 1, "nodeId": "N", "portAddress": 1}]));
        assert_eq!(out.connectors(), ["a".to_string()]);

        drop(out);
        assert!(slot.is_closed(), "the session task closes the bridge session");
    }

    #[test]
    fn slot_is_latest_wins_and_counts_drops() {
        let slot = FrameSlot::default();
        slot.put_routes("[]".into());
        slot.put_frame(vec![1]);
        slot.put_frame(vec![2]);
        assert_eq!(slot.dropped.load(Ordering::Relaxed), 1);
        assert_eq!(slot.take(), SlotWork { routes: Some("[]".into()), frame: Some(vec![2]), closed: false });
        assert_eq!(slot.take(), SlotWork::default());
        slot.mark_routes_dirty();
        assert_eq!(slot.take().routes.as_deref(), Some("[]"), "re-sent on a new session");
    }
}

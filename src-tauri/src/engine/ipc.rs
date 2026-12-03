//! Tauri commands of the native engine host (ADR 0005 D4).
//!
//! Every command only decodes its arguments (`command.rs`) and queues an
//! [`EngineCommand`]; none waits for the engine thread. The thread starts on
//! the first command. Binary arguments are raw IPC bodies with parameters in
//! headers (table in `command.rs`); the rest are plain JSON arguments.
//!
//! Previews and events arrive on the `Channel` passed to `engine_subscribe`:
//! previews as `ArrayBuffer`s (layout in `preview.rs`), events as objects
//! (`events.rs`). The UI acks previews with `engine_preview_ack`.

use std::sync::{Arc, Mutex};

use pmnet_bridge::backend::pixelmapper_net::PixelmapperNetBackend;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, Manager, State};

use super::command::{self, finite, EngineCommand, EFFECTS_PACKET_TYPE};
use super::preview::{PREVIEW_MAX_IN_FLIGHT, PREVIEW_MIN_INTERVAL};
use super::runner::{EngineHandle, RunnerConfig};
use super::sinks::artnet_link::BridgeLink;
use super::sinks::{ArtNetLink, SerialResolver, SinkAssignment};
use super::timer::{TimingReport, FRAME_PERIOD};
use super::ui::UiChannel;
use crate::artnet::ArtNetBridge;
use crate::serial::{SerialPorts, SerialWriter};

// ── State ────────────────────────────────────────────

/// App state: the engine thread, started on first use.
#[derive(Default)]
pub struct NativeEngine {
    handle: Mutex<Option<EngineHandle>>,
}

impl NativeEngine {
    /// Queues `cmd`, starting the engine thread first if needed.
    fn send(&self, app: &AppHandle, cmd: EngineCommand) -> Result<(), String> {
        self.with_handle(app, |h| h.send(cmd))
    }

    /// Runs `f` on the engine handle, starting the engine thread first if needed.
    fn with_handle<T>(&self, app: &AppHandle, f: impl FnOnce(&EngineHandle) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.handle.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            let config = RunnerConfig { artnet: Some(artnet_link(app)), serial: Some(Arc::new(AppSerialPorts(app.clone()))), ..RunnerConfig::default() };
            *guard = Some(EngineHandle::spawn(config)?);
        }
        guard.as_ref().map_or_else(|| Err("engine not running".into()), f)
    }

    /// Sender + runtime for plugin loading, starting the engine if needed.
    fn plugin_loader(&self, app: &AppHandle) -> Result<(std::sync::mpsc::Sender<EngineCommand>, Option<rs_engine_core::runtime_wasmtime::WasmtimeRuntime>), String> {
        self.with_handle(app, |h| Ok(h.plugin_loader()))
    }

    /// Frame timing, if the engine runs.
    fn timing(&self) -> Option<TimingReport> {
        self.handle.lock().ok()?.as_ref().map(EngineHandle::timing)
    }

    /// Page-load hook: a reloading page cannot receive previews any more.
    /// The engine and its sinks keep running (light stays on); the new page
    /// subscribes again and re-sends its state.
    pub fn on_page_load<R: tauri::Runtime>(webview: &tauri::Webview<R>, payload: &tauri::webview::PageLoadPayload<'_>) {
        if payload.event() != tauri::webview::PageLoadEvent::Started {
            return;
        }
        let state = webview.state::<NativeEngine>();
        let guard = state.handle.lock();
        if let Ok(Some(h)) = guard.as_deref() {
            let _ = h.send(EngineCommand::Unsubscribe);
        }
    }
}

/// The Art-Net link on the app's built-in bridge (created on first use, shared with `artnet.rs`).
fn artnet_link(app: &AppHandle) -> Arc<dyn ArtNetLink> {
    let runtime = tauri::async_runtime::handle().inner().clone();
    let app = app.clone();
    Arc::new(BridgeLink::<PixelmapperNetBackend>::new(
        runtime,
        Arc::new(move || {
            let app = app.clone();
            Box::pin(async move { app.state::<ArtNetBridge>().bridge().await.clone() })
        }),
    ))
}

/// The app's serial ports (`serial.rs` state) as the `serial-esp` sinks' token resolver.
struct AppSerialPorts(AppHandle);

impl SerialResolver for AppSerialPorts {
    fn resolve(&self, token: &str) -> Result<SerialWriter, String> {
        self.0.state::<SerialPorts>().resolve(token)
    }
}

/// The webview channel as a [`UiChannel`].
struct TauriChannel(Channel<InvokeResponseBody>);

impl UiChannel for TauriChannel {
    fn send_preview(&self, bytes: Vec<u8>) -> Result<(), String> {
        self.0.send(InvokeResponseBody::Raw(bytes)).map_err(|e| e.to_string())
    }
    fn send_event(&self, json: String) -> Result<(), String> {
        self.0.send(InvokeResponseBody::Json(json)).map_err(|e| e.to_string())
    }
}

// ── Helpers ──────────────────────────────────────────

/// A header value of an IPC request.
fn header<'a>(request: &'a Request<'_>, name: &str) -> Option<&'a str> {
    request.headers().get(name).and_then(|v| v.to_str().ok())
}

/// The raw body of an IPC request.
fn raw_body(request: &Request<'_>) -> Result<Vec<u8>, String> {
    match request.body() {
        InvokeBody::Raw(data) => Ok(data.clone()),
        InvokeBody::Json(_) => Err("expected a raw byte body".into()),
    }
}

/// What `engine_subscribe` reports to the frontend.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    /// `ENGINE_ABI_VERSION` of the linked engine (the TS side checks it like the worker).
    pub abi_version: u32,
    /// Engine frame period in ms.
    pub frame_period_ms: f64,
    /// Minimum interval between previews in ms.
    pub preview_min_interval_ms: f64,
    /// Previews in flight before newer ones are dropped.
    pub preview_max_in_flight: u32,
}

// ── Commands ─────────────────────────────────────────

/// Subscribes `on_message` to previews (raw) and events (JSON); replaces an earlier subscription.
#[tauri::command]
pub async fn engine_subscribe(app: AppHandle, state: State<'_, NativeEngine>, on_message: Channel<InvokeResponseBody>) -> Result<EngineInfo, String> {
    state.send(&app, EngineCommand::Subscribe(Arc::new(TauriChannel(on_message))))?;
    Ok(EngineInfo {
        abi_version: rs_engine_core::ENGINE_ABI_VERSION,
        frame_period_ms: FRAME_PERIOD.as_secs_f64() * 1000.0,
        preview_min_interval_ms: PREVIEW_MIN_INTERVAL.as_secs_f64() * 1000.0,
        preview_max_in_flight: PREVIEW_MAX_IN_FLIGHT,
    })
}

/// Stops previews to the current subscriber.
#[tauri::command]
pub async fn engine_unsubscribe(app: AppHandle, state: State<'_, NativeEngine>) -> Result<(), String> {
    state.send(&app, EngineCommand::Unsubscribe)
}

/// Acks previews up to `seq` (preview flow control).
#[tauri::command]
pub async fn engine_preview_ack(app: AppHandle, state: State<'_, NativeEngine>, seq: u32) -> Result<(), String> {
    state.send(&app, EngineCommand::PreviewAck(seq))
}

/// Dispatches a packet payload. Header: `x-packet-type`.
#[tauri::command]
pub async fn engine_dispatch(app: AppHandle, state: State<'_, NativeEngine>, request: Request<'_>) -> Result<(), String> {
    let packet_type = command::parse_packet_type(header(&request, "x-packet-type"))?;
    state.send(&app, EngineCommand::Dispatch { packet_type, data: raw_body(&request)? })
}

/// Modifiers packet (0x16 payload) with its plugin table. Header: `x-plugins` (JSON array of hashes).
#[tauri::command]
pub async fn engine_sync_modifiers(app: AppHandle, state: State<'_, NativeEngine>, request: Request<'_>) -> Result<(), String> {
    let plugins = command::parse_plugin_table(header(&request, "x-plugins"))?;
    state.send(&app, EngineCommand::SyncModifiers { packet: raw_body(&request)?, plugins })
}

/// Effects packet (0x17 payload, header stripped).
#[tauri::command]
pub async fn engine_sync_effects(app: AppHandle, state: State<'_, NativeEngine>, request: Request<'_>) -> Result<(), String> {
    state.send(&app, EngineCommand::Dispatch { packet_type: EFFECTS_PACKET_TYPE, data: raw_body(&request)? })
}

/// Loads a plugin module (idempotent per hash). Header: `x-plugin-hash`.
#[tauri::command]
pub async fn engine_load_plugin(app: AppHandle, state: State<'_, NativeEngine>, request: Request<'_>) -> Result<(), String> {
    let hash = command::parse_required(header(&request, "x-plugin-hash"), "x-plugin-hash")?;
    let wasm = raw_body(&request)?;
    let (tx, runtime) = state.plugin_loader(&app)?;
    // Compile on a blocking worker, not on the engine thread (no frame stalls).
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(rt) = runtime {
            if rt.compile(&hash, &wasm).is_err() {
                return Ok(()); // reported as `plugin-error` by the runtime
            }
        }
        tx.send(EngineCommand::LoadPlugin { hash, wasm }).map_err(|_| "the engine thread has stopped".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Unloads a plugin module.
#[tauri::command]
pub async fn engine_unload_plugin(app: AppHandle, state: State<'_, NativeEngine>, hash: String) -> Result<(), String> {
    state.send(&app, EngineCommand::UnloadPlugin { hash })
}

/// Suspends plugin hashes (an empty list resumes all).
#[tauri::command]
pub async fn engine_suspend_plugins(app: AppHandle, state: State<'_, NativeEngine>, hashes: Vec<String>) -> Result<(), String> {
    state.send(&app, EngineCommand::SuspendPlugins { hashes })
}

/// Base tempo.
#[tauri::command]
pub async fn engine_set_bpm(app: AppHandle, state: State<'_, NativeEngine>, bpm: f64) -> Result<(), String> {
    state.send(&app, EngineCommand::SetBpm(finite(bpm, "bpm")?))
}

/// Speed multiplier.
#[tauri::command]
pub async fn engine_set_speed(app: AppHandle, state: State<'_, NativeEngine>, speed: f64) -> Result<(), String> {
    state.send(&app, EngineCommand::SetSpeed(finite(speed, "speed")?))
}

/// Clock epoch (wall-clock ms).
#[tauri::command]
pub async fn engine_set_epoch(app: AppHandle, state: State<'_, NativeEngine>, epoch: f64) -> Result<(), String> {
    state.send(&app, EngineCommand::SetEpoch(finite(epoch, "epoch")?))
}

/// Tap at wall-clock ms (`tapMs` in JS).
#[tauri::command]
pub async fn engine_align_beat(app: AppHandle, state: State<'_, NativeEngine>, tap_ms: f64) -> Result<(), String> {
    state.send(&app, EngineCommand::AlignBeat(finite(tap_ms, "tapMs")?))
}

/// Signature requests: body = u32 LE (group, signature) pairs. Header: `x-generation`.
#[tauri::command]
pub async fn engine_request_signatures(app: AppHandle, state: State<'_, NativeEngine>, request: Request<'_>) -> Result<(), String> {
    let cmd = command::signatures_command(&raw_body(&request)?, header(&request, "x-generation"))?;
    state.send(&app, cmd)
}

/// Replaces the output sinks: `[{ connectorId, spec: OutputSinkSpec }]`.
#[tauri::command]
pub async fn engine_set_sinks(app: AppHandle, state: State<'_, NativeEngine>, sinks: Vec<SinkAssignment>) -> Result<(), String> {
    state.send(&app, EngineCommand::SetSinks(sinks))
}

/// Fresh engine (project switch); the packet cache is cleared.
#[tauri::command]
pub async fn engine_reset(app: AppHandle, state: State<'_, NativeEngine>) -> Result<(), String> {
    state.send(&app, EngineCommand::Reset)
}

/// Frame interval statistics (diagnostics); null before the engine started.
#[tauri::command]
pub async fn engine_timing(state: State<'_, NativeEngine>) -> Result<Option<TimingReport>, String> {
    Ok(state.timing())
}

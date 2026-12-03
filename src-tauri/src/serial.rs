//! Native serial ports for the platform `SerialApi` (ADR 0003, step 3).
//!
//! WKWebView has no Web Serial, so the desktop app opens serial devices (ESP32
//! nodes over USB) through the `serialport` crate. Ports are listed by their OS
//! path (`/dev/cu.usbserial-…`, `COM3`), which is also their id. Open ports
//! live in a thread-safe handle table ([`SerialPorts`], app state) and are
//! addressed by a numeric handle:
//!
//! - **Reading:** one reader thread per port pushes received chunks to a
//!   callback. The Tauri command streams them to the webview over a
//!   `Channel<InvokeResponseBody>` (raw chunks arrive as `ArrayBuffer`s, the
//!   final `closed` notice as JSON).
//! - **Writing:** the frontend sends raw IPC bodies (`serial_write`, handle in
//!   the `x-handle` header, like `midi_send`). Each write holds the port's
//!   writer lock for the whole buffer, so packets never interleave.
//! - **Unexpected close:** a read error or end of stream (device unplugged)
//!   removes the port from the table and reports [`SerialEvent::Closed`] once.
//!   An explicit [`SerialPorts::close`] reports nothing.
//! - **Cleanup:** ports belong to the webview that opened them. A reloaded page
//!   or a destroyed window closes its ports ([`on_page_load`],
//!   [`on_window_event`]); app exit closes all ([`on_run_event`]).
//!
//! # Native API for output sinks (ADR 0005 P6)
//!
//! The `serial-esp` sink of the native engine must write DMX frames without
//! going through JavaScript. It uses the same table, so control traffic of the
//! connector (logs, version requests, OTA) and frames share one OS handle:
//!
//! ```ignore
//! let ports = app.state::<SerialPorts>();
//! // Port already opened by the connector (portToken = `native-serial:<handle>`):
//! let writer: SerialWriter = ports.writer_by_token("native-serial:3").ok_or(...)?;
//! // …or by OS path, whoever opened it:
//! let writer: SerialWriter = ports.writer_by_path("/dev/cu.usbserial-0001").ok_or(...)?;
//! // …or opened by the sink itself (owner = a non-webview label, e.g. "engine"):
//! let handle = ports.open("/dev/cu.usbserial-0001", 921_600, "engine", |event| { /* Data / Closed */ })?;
//! let writer = ports.writer(handle).unwrap();
//! // Engine thread, per frame (blocks at most WRITE_TIMEOUT):
//! writer.write_all(&frame)?;          // Err(kind: Closed) once the port is gone
//! ```
//!
//! [`SerialWriter`] is `Clone + Send + Sync`; a write is atomic with respect to
//! other writes on the same port (JS writes included).

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread::JoinHandle;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serialport::{SerialPort, SerialPortType, StopBits};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{Manager, RunEvent, State, Webview, WindowEvent};

// ── Constants ────────────────────────────────────────

/// Poll interval of the reader thread; bounds how long `close()` waits for it.
const READ_TIMEOUT: Duration = Duration::from_millis(20);

/// Max time one write may block (921 600 baud move ~90 kB/s, a DMX frame takes ~6 ms).
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(1);

/// Size of the reader thread's buffer (one chunk at most).
const READ_BUFFER: usize = 4096;

/// Prefix of the `portToken` of a native connection (`native-serial:<handle>`).
/// `app/platform/tauri/serial.ts` builds the same string from the handle
/// `serial_open` returns and exposes it as `SerialConnection.portToken`.
pub const PORT_TOKEN_PREFIX: &str = "native-serial:";

/// The `portToken` of an open handle.
#[allow(dead_code)] // used by tests and the TS mirror
pub fn port_token(handle: u32) -> String {
    format!("{PORT_TOKEN_PREFIX}{handle}")
}

// ── Types ────────────────────────────────────────────

/// One serial port as seen by the frontend's port picker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialPortInfo {
    /// OS path, also the id passed to `serial_open`.
    pub id: String,
    /// Display name: USB product name, else the path without `/dev/`.
    pub name: String,
    /// `usb`, `pci`, `bluetooth` or `unknown`.
    pub transport: &'static str,
    pub usb_vendor_id: Option<u16>,
    pub usb_product_id: Option<u16>,
    pub manufacturer: Option<String>,
    pub serial_number: Option<String>,
}

/// Error category; the frontend maps `notFound` to a `NotFoundError` (contract: device gone).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SerialErrorKind {
    /// The device does not exist (any more).
    NotFound,
    /// The device exists but another process (or handle) holds it.
    Busy,
    /// The handle was closed or the port dropped.
    Closed,
    /// Bad argument (baud rate, body, header).
    InvalidInput,
    /// Any other I/O error.
    Io,
}

/// Error of a serial operation, serialized to the frontend as `{ kind, message }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SerialError {
    pub kind: SerialErrorKind,
    pub message: String,
}

impl SerialError {
    fn new(kind: SerialErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    /// Error for an unknown or already closed handle.
    fn closed(handle: u32) -> Self {
        Self::new(SerialErrorKind::Closed, format!("serial handle {handle} is not open"))
    }

    /// Classifies an error from opening `path`. `serialport` reports a busy
    /// (TIOCEXCL-locked) device as `NoDevice`, so existence of the path decides.
    fn from_open(path: &str, e: serialport::Error) -> Self {
        let kind = match e.kind() {
            serialport::ErrorKind::InvalidInput => SerialErrorKind::InvalidInput,
            _ if !Path::new(path).exists() && cfg!(unix) => SerialErrorKind::NotFound,
            serialport::ErrorKind::Io(io::ErrorKind::NotFound) => SerialErrorKind::NotFound,
            serialport::ErrorKind::NoDevice => SerialErrorKind::Busy,
            _ => SerialErrorKind::Io,
        };
        let message = match kind {
            SerialErrorKind::NotFound => format!("serial port {path} not found"),
            SerialErrorKind::Busy => format!("serial port {path} is busy (in use by another app?): {e}"),
            _ => format!("cannot open serial port {path}: {e}"),
        };
        Self::new(kind, message)
    }
}

impl std::fmt::Display for SerialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SerialError {}

/// Output signals to set on a port (`SerialOutputSignals` of the platform
/// contract, API 1.13). `None` leaves a signal unchanged.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialSignals {
    /// Break condition on TX (DMX512 frame start).
    #[serde(rename = "break")]
    pub break_: Option<bool>,
    pub request_to_send: Option<bool>,
    pub data_terminal_ready: Option<bool>,
}

/// Converts the contract's stop bit count (1 or 2).
fn stop_bits_from(count: u8) -> Result<StopBits, SerialError> {
    match count {
        1 => Ok(StopBits::One),
        2 => Ok(StopBits::Two),
        other => Err(SerialError::new(SerialErrorKind::InvalidInput, format!("stop bits must be 1 or 2, not {other}"))),
    }
}

/// What a reader thread reports, in order. Nothing follows a `Closed`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SerialEvent {
    /// A chunk of received bytes.
    Data(Vec<u8>),
    /// The port went away (unplug, read error, end of stream). Not sent after `close()`.
    Closed { message: String },
}

// ── Open port ────────────────────────────────────────

/// Shared state of one open port: its writer half and the closed flag.
struct OpenPort {
    path: String,
    /// Webview label (or internal owner such as `engine`) for cleanup.
    owner: String,
    /// Writer half; `None` once closed, so the fd is released even while writers are cloned.
    writer: Mutex<Option<Box<dyn SerialPort>>>,
    /// Set by `close()` or by the reader on a drop; stops the reader thread.
    closed: AtomicBool,
}

impl OpenPort {
    /// Marks the port closed and releases the writer half. Returns `false` if it was closed already.
    fn shut(&self) -> bool {
        let first = !self.closed.swap(true, Ordering::SeqCst);
        if let Ok(mut writer) = self.writer.lock() {
            writer.take();
        }
        first
    }
}

/// Writer of one open port for native callers (output sinks, ADR 0005 P6).
///
/// Cheap to clone and usable from any thread. Each `write_all` writes the whole
/// buffer under the port's writer lock, so it never interleaves with other writes.
#[derive(Clone)]
pub struct SerialWriter {
    port: Arc<OpenPort>,
}

impl SerialWriter {
    /// Writes the whole buffer (blocks at most [`WRITE_TIMEOUT`] per OS write).
    pub fn write_all(&self, data: &[u8]) -> Result<(), SerialError> {
        let mut guard = self
            .port
            .writer
            .lock()
            .map_err(|_| SerialError::new(SerialErrorKind::Io, "serial writer lock poisoned"))?;
        let Some(port) = guard.as_mut() else {
            return Err(SerialError::new(SerialErrorKind::Closed, format!("serial port {} is closed", self.port.path)));
        };
        port.write_all(data)
            .map_err(|e| SerialError::new(SerialErrorKind::Io, format!("write to {} failed: {e}", self.port.path)))
    }

    /// Sets output signals (break, RTS, DTR) under the port's writer lock, so
    /// they keep their order with writes. RTS and DTR go first: a break that
    /// starts a DMX frame is then the last change before the data.
    pub fn set_signals(&self, signals: SerialSignals) -> Result<(), SerialError> {
        let mut guard = self
            .port
            .writer
            .lock()
            .map_err(|_| SerialError::new(SerialErrorKind::Io, "serial writer lock poisoned"))?;
        let Some(port) = guard.as_mut() else {
            return Err(SerialError::new(SerialErrorKind::Closed, format!("serial port {} is closed", self.port.path)));
        };
        let failed = |e: serialport::Error| SerialError::new(SerialErrorKind::Io, format!("setting signals on {} failed: {e}", self.port.path));
        if let Some(on) = signals.request_to_send {
            port.write_request_to_send(on).map_err(failed)?;
        }
        if let Some(on) = signals.data_terminal_ready {
            port.write_data_terminal_ready(on).map_err(failed)?;
        }
        match signals.break_ {
            Some(true) => port.set_break().map_err(failed)?,
            Some(false) => port.clear_break().map_err(failed)?,
            None => {}
        }
        Ok(())
    }

    /// `false` once the port was closed or dropped.
    #[allow(dead_code)] // native sink API (ADR 0005 P6), used by tests until then
    pub fn is_open(&self) -> bool {
        !self.port.closed.load(Ordering::SeqCst)
    }

    /// OS path of the port.
    #[allow(dead_code)] // native sink API (ADR 0005 P6)
    pub fn path(&self) -> &str {
        &self.port.path
    }
}

/// Table entry: shared port state plus its reader thread.
struct Entry {
    port: Arc<OpenPort>,
    reader: Option<JoinHandle<()>>,
}

type Table = Mutex<HashMap<u32, Entry>>;

// ── Handle table ─────────────────────────────────────

/// All open serial ports by handle (Tauri app state).
#[derive(Default)]
pub struct SerialPorts {
    next_id: AtomicU32,
    table: Arc<Table>,
}

impl SerialPorts {
    /// Lists the serial ports present right now (USB ports first, then by name).
    pub fn list(&self) -> Result<Vec<SerialPortInfo>, SerialError> {
        let ports = serialport::available_ports().map_err(|e| SerialError::new(SerialErrorKind::Io, e.to_string()))?;
        Ok(port_infos(ports))
    }

    /// Opens `path` at `baud` (8N1, no flow control) and starts its reader thread.
    #[allow(dead_code)] // native sink API (ADR 0005 P6) and tests; the command uses `open_with_stop_bits`
    pub fn open<F>(&self, path: &str, baud: u32, owner: &str, on_event: F) -> Result<u32, SerialError>
    where
        F: FnMut(SerialEvent) + Send + 'static,
    {
        self.open_with_stop_bits(path, baud, 1, owner, on_event)
    }

    /// `open` with 1 or 2 stop bits (8N2 = DMX512 interfaces without a controller).
    pub fn open_with_stop_bits<F>(&self, path: &str, baud: u32, stop_bits: u8, owner: &str, on_event: F) -> Result<u32, SerialError>
    where
        F: FnMut(SerialEvent) + Send + 'static,
    {
        if baud == 0 {
            return Err(SerialError::new(SerialErrorKind::InvalidInput, "baud rate must be > 0"));
        }
        self.open_unchecked(path, baud, stop_bits_from(stop_bits)?, owner, on_event)
    }

    /// `open` without the baud check: tests open ptys with baud 0, because they
    /// reject the macOS speed ioctl a real baud rate triggers.
    pub(crate) fn open_unchecked<F>(&self, path: &str, baud: u32, stop_bits: StopBits, owner: &str, on_event: F) -> Result<u32, SerialError>
    where
        F: FnMut(SerialEvent) + Send + 'static,
    {
        let port = serialport::new(path, baud)
            .stop_bits(stop_bits)
            .timeout(WRITE_TIMEOUT)
            .open()
            .map_err(|e| SerialError::from_open(path, e))?;
        self.attach(path, port, owner, on_event)
    }

    /// Registers an already opened port (also used by tests with a pty) and starts its reader.
    pub(crate) fn attach<F>(
        &self,
        path: &str,
        port: Box<dyn SerialPort>,
        owner: &str,
        on_event: F,
    ) -> Result<u32, SerialError>
    where
        F: FnMut(SerialEvent) + Send + 'static,
    {
        let mut reader = port
            .try_clone()
            .map_err(|e| SerialError::new(SerialErrorKind::Io, format!("cannot clone serial port {path}: {e}")))?;
        reader
            .set_timeout(READ_TIMEOUT)
            .map_err(|e| SerialError::new(SerialErrorKind::Io, e.to_string()))?;
        let shared = Arc::new(OpenPort {
            path: path.to_string(),
            owner: owner.to_string(),
            writer: Mutex::new(Some(port)),
            closed: AtomicBool::new(false),
        });
        let handle = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let mut table = self.table.lock().map_err(|_| poisoned())?;
        let thread = spawn_reader(handle, reader, shared.clone(), Arc::downgrade(&self.table), on_event)?;
        table.insert(handle, Entry { port: shared, reader: Some(thread) });
        Ok(handle)
    }

    /// Writer of an open handle (`None` if unknown or closed).
    pub fn writer(&self, handle: u32) -> Option<SerialWriter> {
        let table = self.table.lock().ok()?;
        table.get(&handle).map(|e| SerialWriter { port: e.port.clone() })
    }

    /// Writer of the port open at `path`, whoever opened it (`None` if not open).
    #[allow(dead_code)] // native sink API (ADR 0005 P6), used by tests until then
    pub fn writer_by_path(&self, path: &str) -> Option<SerialWriter> {
        let table = self.table.lock().ok()?;
        table.values().find(|e| e.port.path == path).map(|e| SerialWriter { port: e.port.clone() })
    }

    /// Writer of the connection a `portToken` names (`native-serial:<handle>`).
    /// Handles are never reused, so the token of a closed connection stays
    /// unresolvable even after the same device is opened again.
    pub fn writer_by_token(&self, token: &str) -> Option<SerialWriter> {
        let handle = token.strip_prefix(PORT_TOKEN_PREFIX)?.parse::<u32>().ok()?;
        self.writer(handle)
    }

    /// Writes the whole buffer to an open handle (blocking; the command uses `writer` + `spawn_blocking`).
    #[allow(dead_code)] // native sink API (ADR 0005 P6), used by tests until then
    pub fn write(&self, handle: u32, data: &[u8]) -> Result<(), SerialError> {
        self.writer(handle).ok_or_else(|| SerialError::closed(handle))?.write_all(data)
    }

    /// Closes a handle and waits for its reader thread. Unknown handles are ignored (idempotent).
    pub fn close(&self, handle: u32) -> Result<(), SerialError> {
        let entry = self.table.lock().map_err(|_| poisoned())?.remove(&handle);
        if let Some(entry) = entry {
            // Flag set right at removal (finish() runs unlocked) so a racing read error is not reported.
            entry.port.closed.store(true, Ordering::SeqCst);
            finish(entry);
        }
        Ok(())
    }

    /// Closes all ports of one owner (webview label); returns how many were closed.
    pub fn close_owner(&self, owner: &str) -> Result<usize, SerialError> {
        self.close_where(|p| p.owner == owner)
    }

    /// Closes every open port.
    pub fn close_all(&self) -> Result<usize, SerialError> {
        self.close_where(|_| true)
    }

    /// Number of open handles.
    #[allow(dead_code)] // diagnostics / tests
    pub fn open_count(&self) -> usize {
        self.table.lock().map(|t| t.len()).unwrap_or(0)
    }

    /// Removes and closes all entries matching `pred`.
    fn close_where(&self, pred: impl Fn(&OpenPort) -> bool) -> Result<usize, SerialError> {
        let entries: Vec<Entry> = {
            let mut table = self.table.lock().map_err(|_| poisoned())?;
            let handles: Vec<u32> = table.iter().filter(|(_, e)| pred(&e.port)).map(|(h, _)| *h).collect();
            handles.iter().filter_map(|h| table.remove(h)).collect()
        };
        entries.iter().for_each(|e| e.port.closed.store(true, Ordering::SeqCst));
        let n = entries.len();
        entries.into_iter().for_each(finish);
        Ok(n)
    }
}

/// Error for a poisoned table lock.
fn poisoned() -> SerialError {
    SerialError::new(SerialErrorKind::Io, "serial port table lock poisoned")
}

/// Shuts a removed entry down: releases the writer, then joins the reader
/// (unless called from that reader's own callback).
fn finish(mut entry: Entry) {
    entry.port.shut();
    if let Some(thread) = entry.reader.take() {
        if thread.thread().id() != std::thread::current().id() {
            let _ = thread.join();
        }
    }
}

/// Starts the reader thread of one port.
fn spawn_reader<F>(
    handle: u32,
    mut reader: Box<dyn SerialPort>,
    port: Arc<OpenPort>,
    table: Weak<Table>,
    mut on_event: F,
) -> Result<JoinHandle<()>, SerialError>
where
    F: FnMut(SerialEvent) + Send + 'static,
{
    std::thread::Builder::new()
        .name(format!("serial-reader-{handle}"))
        .spawn(move || {
            let mut buf = vec![0u8; READ_BUFFER];
            let drop_message = loop {
                if port.closed.load(Ordering::SeqCst) {
                    return;
                }
                match reader.read(&mut buf) {
                    Ok(0) => break "serial port closed (end of stream)".to_string(),
                    Ok(n) => on_event(SerialEvent::Data(buf[..n].to_vec())),
                    Err(e) if matches!(e.kind(), io::ErrorKind::TimedOut | io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock) => {}
                    Err(e) => break format!("serial port {} lost: {e}", port.path),
                }
            };
            // A concurrent close() wins: then this drop is not reported.
            if !port.shut() {
                return;
            }
            if let Some(table) = table.upgrade() {
                if let Ok(mut table) = table.lock() {
                    // Our own JoinHandle is dropped here (detaches this thread).
                    table.remove(&handle);
                }
            }
            drop(reader);
            on_event(SerialEvent::Closed { message: drop_message });
        })
        .map_err(|e| SerialError::new(SerialErrorKind::Io, format!("cannot start serial reader: {e}")))
}

// ── Port listing ─────────────────────────────────────

/// Converts and sorts the OS port list. On macOS every device appears as
/// `/dev/tty.*` and `/dev/cu.*`; only the `cu` (call-out) node is kept, which
/// does not wait for carrier detect.
fn port_infos(ports: Vec<serialport::SerialPortInfo>) -> Vec<SerialPortInfo> {
    let names: std::collections::HashSet<String> = ports.iter().map(|p| p.port_name.clone()).collect();
    let mut out: Vec<SerialPortInfo> = ports
        .into_iter()
        .filter(|p| match p.port_name.strip_prefix("/dev/tty.") {
            Some(rest) => !names.contains(&format!("/dev/cu.{rest}")),
            None => true,
        })
        .map(|p| {
            let short = p.port_name.strip_prefix("/dev/").unwrap_or(&p.port_name).to_string();
            match p.port_type {
                SerialPortType::UsbPort(usb) => SerialPortInfo {
                    name: usb.product.clone().filter(|s| !s.is_empty()).unwrap_or(short),
                    id: p.port_name,
                    transport: "usb",
                    usb_vendor_id: Some(usb.vid),
                    usb_product_id: Some(usb.pid),
                    manufacturer: usb.manufacturer,
                    serial_number: usb.serial_number,
                },
                other => SerialPortInfo {
                    id: p.port_name,
                    name: short,
                    transport: match other {
                        SerialPortType::PciPort => "pci",
                        SerialPortType::BluetoothPort => "bluetooth",
                        _ => "unknown",
                    },
                    usb_vendor_id: None,
                    usb_product_id: None,
                    manufacturer: None,
                    serial_number: None,
                },
            }
        })
        .collect();
    out.sort_by(|a, b| (a.transport != "usb", &a.name, &a.id).cmp(&(b.transport != "usb", &b.name, &b.id)));
    out
}

// ── Lifecycle hooks ──────────────────────────────────

/// A (re)loading page cannot `close()` the ports of its previous incarnation; close them.
pub fn on_page_load<R: tauri::Runtime>(webview: &Webview<R>, payload: &tauri::webview::PageLoadPayload<'_>) {
    if payload.event() != tauri::webview::PageLoadEvent::Started {
        return;
    }
    close_owner_logged(&webview.state::<SerialPorts>(), webview.label(), "page reload");
}

/// A destroyed window releases the ports its webview opened.
pub fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    if matches!(event, WindowEvent::Destroyed) {
        close_owner_logged(&window.state::<SerialPorts>(), window.label(), "window closed");
    }
}

/// App exit closes every port (reader threads stop, devices are unlocked).
pub fn on_run_event(app: &tauri::AppHandle, event: &RunEvent) {
    if matches!(event, RunEvent::Exit) {
        if let Err(e) = app.state::<SerialPorts>().close_all() {
            eprintln!("[serial] closing ports on exit failed: {e}");
        }
    }
}

/// Closes an owner's ports and logs the outcome.
fn close_owner_logged(ports: &SerialPorts, owner: &str, why: &str) {
    match ports.close_owner(owner) {
        Ok(0) => {}
        Ok(n) => eprintln!("[serial] {why}: closed {n} port(s) of {owner}"),
        Err(e) => eprintln!("[serial] {why}: closing the ports of {owner} failed: {e}"),
    }
}

// ── Commands ─────────────────────────────────────────

/// JSON notice sent on the channel when the port dropped (data chunks are raw).
#[derive(Serialize)]
struct ClosedNotice<'a> {
    kind: &'static str,
    message: &'a str,
}

/// Lists the serial ports present right now.
#[tauri::command]
pub async fn serial_list(state: State<'_, SerialPorts>) -> Result<Vec<SerialPortInfo>, SerialError> {
    state.list()
}

/// Opens a port and streams it to `on_event`: raw chunks (`ArrayBuffer`), then
/// at most one `{ kind: 'closed', message }`. Returns the handle.
/// `stop_bits` is 1 (default) or 2.
#[tauri::command]
pub async fn serial_open(
    webview: Webview,
    state: State<'_, SerialPorts>,
    id: String,
    baud_rate: u32,
    stop_bits: Option<u8>,
    on_event: Channel<InvokeResponseBody>,
) -> Result<u32, SerialError> {
    state.open_with_stop_bits(&id, baud_rate, stop_bits.unwrap_or(1), webview.label(), move |event| {
        let body = match event {
            SerialEvent::Data(bytes) => InvokeResponseBody::Raw(bytes),
            SerialEvent::Closed { message } => {
                let json = serde_json::to_string(&ClosedNotice { kind: "closed", message: &message })
                    .unwrap_or_else(|_| r#"{"kind":"closed","message":""}"#.into());
                InvokeResponseBody::Json(json)
            }
        };
        if let Err(e) = on_event.send(body) {
            eprintln!("[serial] forwarding to the webview failed: {e}");
        }
    })
}

/// Writes the raw request body to a port. Header: `x-handle`.
#[tauri::command]
pub async fn serial_write(state: State<'_, SerialPorts>, request: Request<'_>) -> Result<(), SerialError> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err(SerialError::new(SerialErrorKind::InvalidInput, "expected a raw byte body"));
    };
    let handle: u32 = request
        .headers()
        .get("x-handle")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| SerialError::new(SerialErrorKind::InvalidInput, "missing or invalid x-handle"))?;
    // The write may block up to WRITE_TIMEOUT; keep it off the async runtime's workers.
    let writer = state.writer(handle).ok_or_else(|| SerialError::closed(handle))?;
    let data = data.clone();
    tauri::async_runtime::spawn_blocking(move || writer.write_all(&data))
        .await
        .map_err(|e| SerialError::new(SerialErrorKind::Io, e.to_string()))?
}

/// Sets output signals of a port (`SerialConnection.setSignals`, API 1.13).
#[tauri::command]
pub async fn serial_set_signals(state: State<'_, SerialPorts>, handle: u32, signals: SerialSignals) -> Result<(), SerialError> {
    let writer = state.writer(handle).ok_or_else(|| SerialError::closed(handle))?;
    // Waits for the writer lock (a write in progress); keep it off the async runtime's workers.
    tauri::async_runtime::spawn_blocking(move || writer.set_signals(signals))
        .await
        .map_err(|e| SerialError::new(SerialErrorKind::Io, e.to_string()))?
}

/// Closes a port (idempotent).
#[tauri::command]
pub async fn serial_close(state: State<'_, SerialPorts>, handle: u32) -> Result<(), SerialError> {
    state.close(handle)
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
#[path = "serial_tests.rs"]
mod tests;

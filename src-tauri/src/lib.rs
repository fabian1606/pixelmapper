//! Pixelmapper desktop app (ADR 0003).
//!
//! Registers the native capabilities the frontend's Tauri platform
//! (`app/platform/tauri`) calls. Most commands only move bytes and leave
//! protocol logic to TypeScript; the exception is the built-in Art-Net
//! bridge (`artnet`), which embeds the Rust bridge core of `pmnet-bridge`
//! (the same code as `pmnet-bridge serve` for the browser) and only moves its
//! contract messages between that core and the webview.

mod artnet;
mod engine;
mod files;
mod lifecycle;
mod mcp;
mod menu;
mod midi;
mod net;
mod serial;

/// Builds and runs the Tauri app.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // Built-in Art-Net bridge; started on the first `artnet_connect`.
        .manage(artnet::ArtNetBridge::default())
        .manage(lifecycle::QuitGuard::default())
        .manage(midi::MidiConnections::default())
        .manage(serial::SerialPorts::default())
        // Native engine host (ADR 0005 P5); its thread starts on the first `engine_*` command.
        .manage(engine::NativeEngine::default())
        // Native menu bar (clicks forwarded as `app-menu` events) and the
        // main-thread MIDI client that receives hot-plug notifications.
        .setup(|app| {
            midi::warm_up();
            Ok(menu::setup(app.handle())?)
        })
        // A reloaded page leaves its Art-Net sessions behind; close them.
        .on_page_load(|webview, payload| {
            artnet::ArtNetBridge::on_page_load(webview, payload);
            // Same for its serial ports.
            serial::on_page_load(webview, payload);
            // A reload also ends the engine's preview subscription (the engine keeps running).
            engine::NativeEngine::on_page_load(webview, payload);
        })
        // Closing the window lets the frontend flush pending writes first.
        // A destroyed window releases its serial ports.
        .on_window_event(|window, event| {
            lifecycle::on_window_event(window, event);
            serial::on_window_event(window, event);
        })
        .invoke_handler(tauri::generate_handler![
            artnet::artnet_connect,
            artnet::artnet_send_text,
            artnet::artnet_send_binary,
            artnet::artnet_disconnect,
            midi::midi_list,
            midi::midi_open_input,
            midi::midi_open_output,
            midi::midi_send,
            midi::midi_close,
            serial::serial_list,
            serial::serial_open,
            serial::serial_write,
            serial::serial_set_signals,
            serial::serial_close,
            menu::menu_set_recent,
            menu::menu_set_project_open,
            files::save_project_file,
            files::open_project_file,
            net::http_get_bytes,
            net::resource_read,
            lifecycle::app_quit_ready,
            mcp::mcp_setup_info,
            engine::ipc::engine_subscribe,
            engine::ipc::engine_unsubscribe,
            engine::ipc::engine_preview_ack,
            engine::ipc::engine_dispatch,
            engine::ipc::engine_sync_modifiers,
            engine::ipc::engine_sync_effects,
            engine::ipc::engine_load_plugin,
            engine::ipc::engine_unload_plugin,
            engine::ipc::engine_suspend_plugins,
            engine::ipc::engine_set_bpm,
            engine::ipc::engine_set_speed,
            engine::ipc::engine_set_epoch,
            engine::ipc::engine_align_beat,
            engine::ipc::engine_request_signatures,
            engine::ipc::engine_set_sinks,
            engine::ipc::engine_reset,
            engine::ipc::engine_timing,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Pixelmapper desktop app")
        // Quitting (⌘Q, menu Quit) also waits for the frontend flush.
        // App exit also closes every serial port.
        .run(|app, event| {
            lifecycle::on_run_event(app, &event);
            serial::on_run_event(app, &event);
        });
}

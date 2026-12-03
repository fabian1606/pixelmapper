//! Tests of the serial handle table (`serial.rs`). The loopback tests use a
//! pseudo terminal pair (`openpty` via `TTYPort::pair`) instead of hardware:
//! the slave end is registered like a device, the master end plays the ESP.

use super::*;
use std::sync::mpsc;

/// Time to wait for an event from a reader thread.
const EVENT_WAIT: Duration = Duration::from_secs(2);

/// Callback that forwards every event into a channel.
fn collector() -> (impl FnMut(SerialEvent) + Send + 'static, mpsc::Receiver<SerialEvent>) {
    let (tx, rx) = mpsc::channel();
    (move |e| { let _ = tx.send(e); }, rx)
}

// ── Handle table without a device ────────────────────

#[test]
fn unknown_handles_fail_cleanly() {
    let ports = SerialPorts::default();
    assert_eq!(ports.write(42, &[1, 2]).unwrap_err().kind, SerialErrorKind::Closed);
    assert!(ports.writer(42).is_none());
    assert!(ports.writer_by_path("/dev/nothing").is_none());
    ports.close(42).unwrap();
    assert_eq!(ports.close_all().unwrap(), 0);
}

#[test]
fn opening_a_missing_device_is_not_found() {
    let ports = SerialPorts::default();
    let err = ports.open("/dev/cu.pixelmapper-does-not-exist", 921_600, "main", |_| {}).unwrap_err();
    assert_eq!(err.kind, SerialErrorKind::NotFound);
    assert_eq!(ports.open_count(), 0);
}

#[test]
fn zero_baud_is_invalid() {
    let err = SerialPorts::default().open("/dev/null", 0, "main", |_| {}).unwrap_err();
    assert_eq!(err.kind, SerialErrorKind::InvalidInput);
}

#[test]
fn stop_bits_other_than_one_or_two_are_invalid() {
    let err = SerialPorts::default().open_with_stop_bits("/dev/null", 250_000, 3, "main", |_| {}).unwrap_err();
    assert_eq!(err.kind, SerialErrorKind::InvalidInput);
    assert_eq!(stop_bits_from(2).unwrap(), StopBits::Two);
}

#[test]
fn signals_deserialize_from_the_contract_names() {
    let s: SerialSignals = serde_json::from_value(serde_json::json!({ "break": true, "requestToSend": false })).unwrap();
    assert_eq!(s, SerialSignals { break_: Some(true), request_to_send: Some(false), data_terminal_ready: None });
}

#[test]
fn errors_serialize_as_kind_and_message() {
    let json = serde_json::to_value(SerialError::new(SerialErrorKind::NotFound, "gone")).unwrap();
    assert_eq!(json, serde_json::json!({ "kind": "notFound", "message": "gone" }));
}

#[test]
fn lists_ports_without_error() {
    // Port presence depends on the machine; listing itself must work.
    assert!(SerialPorts::default().list().is_ok());
}

// ── Port listing ─────────────────────────────────────

/// A USB port as `serialport` reports it.
fn usb(path: &str, product: Option<&str>) -> serialport::SerialPortInfo {
    serialport::SerialPortInfo {
        port_name: path.into(),
        port_type: SerialPortType::UsbPort(serialport::UsbPortInfo {
            vid: 0x10c4,
            pid: 0xea60,
            serial_number: Some("0001".into()),
            manufacturer: Some("Silicon Labs".into()),
            product: product.map(Into::into),
        }),
    }
}

#[test]
fn listing_keeps_callout_nodes_and_sorts_usb_first() {
    let infos = port_infos(vec![
        serialport::SerialPortInfo { port_name: "/dev/cu.Bluetooth-Incoming-Port".into(), port_type: SerialPortType::BluetoothPort },
        usb("/dev/tty.usbserial-0001", Some("CP2102 USB to UART Bridge Controller")),
        usb("/dev/cu.usbserial-0001", Some("CP2102 USB to UART Bridge Controller")),
        usb("/dev/cu.usbmodem1101", None),
        serialport::SerialPortInfo { port_name: "/dev/tty.only-tty".into(), port_type: SerialPortType::Unknown },
    ]);
    let ids: Vec<&str> = infos.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, ["/dev/cu.usbserial-0001", "/dev/cu.usbmodem1101", "/dev/cu.Bluetooth-Incoming-Port", "/dev/tty.only-tty"]);
    assert_eq!(infos[0].name, "CP2102 USB to UART Bridge Controller");
    assert_eq!(infos[0].usb_vendor_id, Some(0x10c4));
    assert_eq!(infos[0].usb_product_id, Some(0xea60));
    // No product string: the path without /dev/ is the name.
    assert_eq!(infos[1].name, "cu.usbmodem1101");
    assert_eq!(infos[2].transport, "bluetooth");
    assert_eq!(infos[2].usb_vendor_id, None);
}

#[test]
fn port_info_serializes_camel_case() {
    let json = serde_json::to_value(&port_infos(vec![usb("COM3", Some("ESP32"))])[0]).unwrap();
    assert_eq!(json["usbVendorId"], 0x10c4);
    assert_eq!(json["serialNumber"], "0001");
    assert_eq!(json["transport"], "usb");
}

// ── pty loopback (unix) ──────────────────────────────

#[cfg(unix)]
mod pty {
    use super::*;
    use serialport::TTYPort;

    /// Reads from the master end until `n` bytes arrived (or the wait expires).
    fn read_master(master: &mut TTYPort, n: usize) -> Vec<u8> {
        master.set_timeout(Duration::from_millis(200)).unwrap();
        let mut got = Vec::new();
        let deadline = std::time::Instant::now() + EVENT_WAIT;
        let mut buf = [0u8; 256];
        while got.len() < n && std::time::Instant::now() < deadline {
            if let Ok(k) = master.read(&mut buf) {
                got.extend_from_slice(&buf[..k]);
            }
        }
        got
    }

    /// Collects data events until `n` bytes arrived.
    fn read_events(rx: &mpsc::Receiver<SerialEvent>, n: usize) -> Vec<u8> {
        let mut got = Vec::new();
        while got.len() < n {
            match rx.recv_timeout(EVENT_WAIT) {
                Ok(SerialEvent::Data(d)) => got.extend(d),
                other => panic!("expected data, got {other:?}"),
            }
        }
        got
    }

    #[test]
    fn reads_writes_and_closes_over_a_pty() {
        let (mut master, slave) = TTYPort::pair().unwrap();
        let path = slave.name().unwrap();
        let ports = SerialPorts::default();
        let (cb, rx) = collector();
        let handle = ports.attach(&path, Box::new(slave), "main", cb).unwrap();

        // Device → app: log lines arrive as data chunks.
        master.write_all(b"[boot] ok\n").unwrap();
        assert_eq!(read_events(&rx, 10), b"[boot] ok\n");

        // App → device: a whole DMX frame (0x21, universe, 512 bytes).
        let mut frame = vec![0x21, 0];
        frame.extend((0..512).map(|i| i as u8));
        ports.write(handle, &frame).unwrap();
        assert_eq!(read_master(&mut master, frame.len()), frame);

        // The native writer API reaches the same port by path.
        let writer = ports.writer_by_path(&path).unwrap();
        writer.write_all(b"xyz").unwrap();
        assert_eq!(read_master(&mut master, 3), b"xyz");

        // …and by the connection's port token (ADR 0005 P6); other tokens resolve to nothing.
        let by_token = ports.writer_by_token(&port_token(handle)).unwrap();
        by_token.write_all(b"tok").unwrap();
        assert_eq!(read_master(&mut master, 3), b"tok");
        assert!(ports.writer_by_token(&port_token(handle + 1)).is_none());
        assert!(ports.writer_by_token(&format!("{handle}")).is_none());
        assert!(ports.writer_by_token("esp-1#1").is_none());

        // Explicit close: no `Closed` event, handle gone, cloned writers fail.
        ports.close(handle).unwrap();
        assert_eq!(ports.open_count(), 0);
        assert!(!writer.is_open());
        assert_eq!(writer.write_all(b"late").unwrap_err().kind, SerialErrorKind::Closed);
        assert!(matches!(rx.recv_timeout(Duration::from_millis(200)), Err(_)));
        // The token of a closed connection stays dead.
        assert!(ports.writer_by_token(&port_token(handle)).is_none());
        ports.close(handle).unwrap();
    }

    #[test]
    fn reports_an_unexpected_close_once_and_frees_the_handle() {
        let (master, slave) = TTYPort::pair().unwrap();
        let path = slave.name().unwrap();
        let ports = SerialPorts::default();
        let (cb, rx) = collector();
        let handle = ports.attach(&path, Box::new(slave), "main", cb).unwrap();

        // "Unplug": the other end disappears.
        drop(master);
        match rx.recv_timeout(EVENT_WAIT) {
            Ok(SerialEvent::Closed { message }) => assert!(!message.is_empty()),
            other => panic!("expected Closed, got {other:?}"),
        }
        // Exactly once, and the table no longer has the handle.
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
        assert_eq!(ports.open_count(), 0);
        assert_eq!(ports.write(handle, b"x").unwrap_err().kind, SerialErrorKind::Closed);
        ports.close(handle).unwrap();
    }

    #[test]
    fn closes_ports_by_owner() {
        let ports = SerialPorts::default();
        let mut masters = Vec::new();
        for owner in ["main", "main", "engine"] {
            let (master, slave) = TTYPort::pair().unwrap();
            let path = slave.name().unwrap();
            ports.attach(&path, Box::new(slave), owner, |_| {}).unwrap();
            masters.push(master);
        }
        assert_eq!(ports.close_owner("main").unwrap(), 2);
        assert_eq!(ports.open_count(), 1);
        assert_eq!(ports.close_all().unwrap(), 1);
        assert_eq!(ports.open_count(), 0);
    }

    #[test]
    fn opens_a_pty_by_path_like_a_device() {
        let (mut master, slave) = TTYPort::pair().unwrap();
        let path = slave.name().unwrap();
        // Release the pair's own slave fd; `open()` reopens the node by path.
        drop(slave);
        let ports = SerialPorts::default();
        let (cb, rx) = collector();
        // Baud 0: ptys reject the macOS speed ioctl a real baud rate triggers.
        let open = |cb| ports.open_unchecked(&path, 0, StopBits::One, "main", cb);
        let handle = open(Box::new(cb) as Box<dyn FnMut(SerialEvent) + Send>).unwrap();

        // Exclusive: a second open of the same device fails as busy, not as not-found.
        let busy = open(Box::new(|_| {})).unwrap_err();
        assert_eq!(busy.kind, SerialErrorKind::Busy, "{busy}");

        master.write_all(b"[info] v1\n").unwrap();
        assert_eq!(read_events(&rx, 10), b"[info] v1\n");
        ports.write(handle, b"\xAA\x55").unwrap();
        assert_eq!(read_master(&mut master, 2), b"\xAA\x55");

        // After a close the device can be opened again (lock released).
        ports.close(handle).unwrap();
        let again = open(Box::new(|_| {})).unwrap();
        ports.close(again).unwrap();
    }
}

// ── Hardware (opt-in) ────────────────────────────────

/// Drives a real Open DMX interface for two seconds with the packet sequence
/// of `connector-dmx-usb` (250 000 baud 8N2, break, start code + 512 slots).
/// All slots carry `PM_OPEN_DMX_LEVEL` (default 0 = blackout).
///
/// `PM_OPEN_DMX_PORT=/dev/cu.usbserial-… cargo test open_dmx_hardware -- --ignored --nocapture`
#[test]
#[ignore = "needs an Open DMX interface (PM_OPEN_DMX_PORT)"]
fn open_dmx_hardware_accepts_line_settings_break_and_packets() {
    let path = std::env::var("PM_OPEN_DMX_PORT").expect("set PM_OPEN_DMX_PORT to the interface's port");
    let level: u8 = std::env::var("PM_OPEN_DMX_LEVEL").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    let ports = SerialPorts::default();
    let (cb, rx) = collector();
    let handle = ports.open_with_stop_bits(&path, 250_000, 2, "test", cb).unwrap();
    let writer = ports.writer(handle).unwrap();

    // Detection question of a DMX USB Pro: an Open DMX must stay silent.
    writer.write_all(&[0x7e, 3, 2, 0, 0, 0, 0xe7]).unwrap();
    let answer = rx.recv_timeout(Duration::from_millis(400));
    println!("answer to the Pro question: {answer:?}");

    let mut packet = vec![level; 513];
    packet[0] = 0;
    let started = std::time::Instant::now();
    let mut sent = 0;
    while started.elapsed() < Duration::from_secs(2) {
        writer.set_signals(SerialSignals { break_: Some(true), request_to_send: Some(false), data_terminal_ready: None }).unwrap();
        std::thread::sleep(Duration::from_millis(1));
        writer.set_signals(SerialSignals { break_: Some(false), request_to_send: Some(false), data_terminal_ready: None }).unwrap();
        writer.write_all(&packet).unwrap();
        sent += 1;
        std::thread::sleep(Duration::from_millis(26));
    }
    println!("{sent} packets in {:?} ({:.1}/s)", started.elapsed(), sent as f64 / started.elapsed().as_secs_f64());
    ports.close(handle).unwrap();
    assert!(sent > 40, "only {sent} packets in 2 s");
}

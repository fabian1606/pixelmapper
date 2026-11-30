// ── Golden frames (Rust API) ─────────────────────
//
// See tests/fixtures/golden/README.md. Placeholder: the probe plugin sync.

#![cfg(not(target_arch = "wasm32"))]

use std::fs;
use std::path::{Path, PathBuf};

/// Golden fixture directory.
fn golden_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden")
}

/// True in write mode (`PM_WRITE_GOLDEN=1`).
fn writing() -> bool {
    std::env::var("PM_WRITE_GOLDEN").is_ok_and(|v| v == "1")
}

#[test]
fn probe_wasm_matches_wat() {
    let wat_src = fs::read_to_string(golden_dir().join("probe.wat")).expect("probe.wat");
    let wasm = wat::parse_str(&wat_src).expect("probe.wat compiles");
    let path = golden_dir().join("probe.wasm");
    if writing() {
        fs::write(&path, &wasm).expect("write probe.wasm");
    }
    assert_eq!(fs::read(&path).expect("probe.wasm (PM_WRITE_GOLDEN=1)"), wasm, "probe.wasm is stale: PM_WRITE_GOLDEN=1 cargo test --test golden");
}

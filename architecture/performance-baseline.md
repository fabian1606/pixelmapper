# Engine performance baseline (render at up to 1M channels)

Baseline of `EffectEngine::render` before the million-channels work (shared chaser evaluation, cached per-sample data, threading, chunked plugin calls). Later changes compare against these numbers with the same benchmark.

## How to run

```bash
cd rs-engine
cargo run --release --example render_bench --features native-runtime
# options: -- --sizes 10k,65k,250k,1M --frames 100 --case <substring> --markdown
```

- Benchmark: `rs-engine/core/examples/render_bench.rs`. Scenarios: `rs-engine/core/tests/support/scale.rs` (N channels as RGB pixel strips, 170 pixels = 510 channels per universe, one fixture per strip, strips on a grid; 1M = 1,961 strips).
- Per case: 3 warm-up frames (not measured), then up to `--frames` (default 100) frames 16 ms apart; slow cases get fewer frames (about 3 s of measuring, at least 5). Cells: **mean / p50 / p99 / max in ms** per frame (nearest-rank percentiles; with few frames p99 = max). Sync rows: one call, best of the engines built at that size.
- Correctness at scale (must stay green): `cargo test --test scale` (10k, always on) and `cargo test --release --test scale -- --ignored` (1M).

### Cases

| id | scenario |
|---|---|
| `static-own` | every channel its own static value (one `ChannelEntry` per channel) |
| `chasers-own` | every channel its own 4 playing steps (beat mode, 1-beat steps, ½-beat fade) |
| `chasers-shared` | one playing chaser config for all channels (one `ChannelEntry`) |
| `effect-segment` | `chasers-shared` + 1 effect with a travel segment |
| `effect-segment-noise` | + segment and a noise texture |
| `effects-heavy-3` | + 3 effects, each 3 segments + noise + sparkle |
| `mod-scalar-1` / `mod-scalar-4` / `mod-rgb-1` | `chasers-shared` + 1 / 4 scalar or 1 rgb modifier on a cheap native stand-in plugin (one sine per sample: engine overhead only) |
| `plugin-<name>` | `chasers-shared` + one instance of each built-in plugin through `WasmtimeRuntime`, default runtime config; params, signature, output, blend from the plugin's parity fixture (`tests/fixtures/parity/<name>.json`), fixture mask and channel-type filter cleared so it targets every channel / head |

## Safety net (behaviour must not change)

Every performance change must keep these green without regenerating anything:

- Golden frames (`rs-engine/core/tests/fixtures/golden/README.md`): TS scenarios from app model objects through the real packet builders into the WASM engine (`bunx vitest run app/utils/engine/golden-frames.test.ts`) and Rust scenarios through the public API (`cd rs-engine && cargo test --features native-runtime --test golden`); both independent of the packet format.
- Scale correctness: `cargo test --test scale` / `cargo test --release --test scale -- --ignored`.
- Parity native == WASM: `cargo test --features native-runtime --test parity` (regenerate its packets with `bun run gen:parity` after a format change, only while the golden frames pass unchanged).

## Environment

- Date: 2026-12-01
- Machine: Apple M3, 8 cores (4 performance + 4 efficiency), 16 GB; rustc 1.94.0, release profile (workspace default)
- Commit: branch `perf/million-channels`, benchmark as in `ef21036`; engine source verified identical to `fc87fff` (`git diff --quiet fc87fff -- rs-engine/core/src`) when the measured binary was built (the first engine edits of other agents landed after it)
- Single-threaded engine (as shipped).

**Variance:** other agents loaded the machine heavily during the measurement (load average 13–31 on 8 cores, the system was paging). Four full runs were made; the table is run 3 (load 23 → 13), the lowest and most consistent one and in line with the earlier audit (static 7.6, chasers 34, segment 57 ms at 1M). Under the heavier load of the other runs means at 65k–250k were up to ~2–3× and at 1M up to ~5–10× higher (e.g. `static-own` 1M: 11.5 / 86 / 215 / 440 ms in the four runs). Compare p50 rather than mean, and rerun on an idle machine before drawing fine conclusions.

## Results (run 3)

| case | 10k | 65k | 250k | 1M |
|---|---|---|---|---|
| sync_layout | 0.8 | 7.8 | 29.1 | 135.8 |
| sync_channels (own) | 0.9 | 10.9 | 65.6 | 330.2 |
| sync_channels (shared) | 0.7 | 9.3 | 44.0 | 296.8 |
| static-own | 0.06 / 0.06 / 0.19 / 0.19 | 0.43 / 0.40 / 0.77 / 0.78 | 2.45 / 2.28 / 3.91 / 4.39 | 11.53 / 10.56 / 23.75 / 37.13 |
| chasers-own | 0.33 / 0.32 / 0.49 / 0.63 | 2.26 / 2.20 / 2.98 / 3.00 | 8.98 / 8.64 / 14.76 / 17.03 | 35.52 / 34.54 / 59.71 / 59.71 |
| chasers-shared | 0.32 / 0.31 / 0.42 / 0.54 | 2.49 / 2.20 / 10.80 / 11.59 | 9.78 / 9.26 / 15.16 / 16.33 | 36.68 / 35.11 / 57.22 / 57.22 |
| effect-segment | 0.47 / 0.45 / 0.66 / 0.82 | 3.23 / 3.15 / 4.09 / 5.39 | 12.32 / 12.05 / 14.02 / 32.93 | 49.87 / 49.78 / 88.27 / 88.27 |
| effect-segment-noise | 0.65 / 0.63 / 1.10 / 1.32 | 4.16 / 4.11 / 5.98 / 6.05 | 15.63 / 14.78 / 22.30 / 22.48 | 75.14 / 71.75 / 130.67 / 130.67 |
| effects-heavy-3 | 2.91 / 2.51 / 5.42 / 5.46 | 20.18 / 17.46 / 41.99 / 45.26 | 113.55 / 113.01 / 163.78 / 163.78 | 574.77 / 510.94 / 780.89 / 780.89 |
| mod-scalar-1 | 0.50 / 0.48 / 0.81 / 0.86 | 4.71 / 4.39 / 7.14 / 7.22 | 20.45 / 19.89 / 25.80 / 30.26 | 116.86 / 100.15 / 321.16 / 321.16 |
| mod-scalar-4 | 1.00 / 0.96 / 1.39 / 1.41 | 11.33 / 11.26 / 14.08 / 36.30 | 63.64 / 54.05 / 239.95 / 239.95 | 337.05 / 320.67 / 488.73 / 488.73 |
| mod-rgb-1 | 0.44 / 0.41 / 0.77 / 0.81 | 3.00 / 2.93 / 3.68 / 3.88 | 13.55 / 12.66 / 28.44 / 28.66 | 107.72 / 81.71 / 368.50 / 368.50 |
| plugin-waveform (scalar) | 0.70 / 0.66 / 1.19 / 1.29 | 6.44 / 5.68 / 17.52 / 18.67 | TRAP (250,000 samples) | TRAP (1,000,000 samples) |
| plugin-noise (scalar) | 1.12 / 1.05 / 1.89 / 1.94 | 8.00 / 7.95 / 9.44 / 11.10 | TRAP (250,000 samples) | TRAP (1,000,000 samples) |
| plugin-sequencer (scalar) | 0.73 / 0.69 / 1.29 / 1.45 | 6.16 / 6.08 / 7.57 / 7.89 | TRAP (250,000 samples) | TRAP (1,000,000 samples) |
| plugin-mirror-runner (scalar) | 0.64 / 0.59 / 1.30 / 1.32 | 5.78 / 5.62 / 7.71 / 9.30 | TRAP (250,000 samples) | TRAP (1,000,000 samples) |
| plugin-color-adjust (rgb) | 0.58 / 0.55 / 1.04 / 1.17 | 4.05 / 3.91 / 6.29 / 6.50 | 17.35 / 16.31 / 24.33 / 46.94 | TRAP (333,333 samples) |
| plugin-corner-wave (rgb) | 0.71 / 0.70 / 0.88 / 1.01 | 5.54 / 5.06 / 10.57 / 29.53 | 23.68 / 22.01 / 36.82 / 47.23 | TRAP (333,333 samples) |

**Traps:** every `TRAP` is `wasm 'unreachable' instruction executed` on the first rendered frame; the engine then disables the instance (`disabled = true`) and the runtime emits a `PluginError`. It hits every plugin call with ≥ 250k samples (scalar plugins at 250k and 1M, rgb plugins at 1M = 333k heads) and none with ≤ 83k samples. This matches the 16 MiB plugin memory cap (`RuntimeConfig::max_pages` = 256): 250k samples × 80 B = 20 MB of sample input alone, so the plugin's allocation fails and the AssemblyScript runtime aborts. (Inferred from the threshold and the earlier audit, where lifting the cap removed the trap; not re-verified with a raised cap here.)

## Takeaways for the 16 ms tick at 1M

- Already over budget at 1M with plain playing chasers (~35 ms; static ~11 ms), for own and shared configs alike: the per-channel chaser evaluation dominates, not the config count.
- Effects scale linearly and are expensive (segment ~50 ms, heavy ~510–575 ms at 1M); the stand-in modifier cost (scalar ~100 ms, 4 scalar ~320 ms at 1M) is engine overhead (sample building, distribution, blend), not plugin work.
- Real plugins cannot run at all above ~200k samples per instance until the memory cap / per-call sample count changes.
- `sync_channels` with one entry per channel costs ~0.3 s at 1M (2 s under load); `sync_layout` ~0.14 s.

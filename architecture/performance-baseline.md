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

## After the million-channels engine work

Same benchmark after the render changes of `perf/million-channels` (compact chaser store, layout index with clusters, cached effect / modifier data, chunked parallel loops on native; see [engine.md](engine.md) → *Render pipeline*). Output is bit-identical to the baseline engine: golden frames and parity unchanged, `tests/threads.rs` (parallel == single thread), and `examples/render_bench_digest.rs` digests at 100k and 1M equal on the pre-work checkout and now.

New cases:

| id | scenario |
|---|---|
| `chasers-own-timing` | every channel its own 4 steps **and its own step length** (≈1M distinct timings); its sync row is a second `sync_channels` over the built engine |
| `realistic` | `chasers-own` + 2 effects (travel segment + noise, travel segment + sparkle) + one scalar and one rgb modifier on the stand-in plugin |
| `realistic first frame` | the first render after the syncs (builds effect plans / caches and modifier sample caches), ms once |

Environment: same machine, 2026-12-01, branch at `a4586d7` + bench edits; load average 11–14 from other agents during the runs (lower than the baseline's run, still not idle). `--serial` = `set_parallel(false)`, the code path of the wasm32 build (measured natively).

### Native, multi-threaded (rayon pool, 8 threads)

| case | 10k | 65k | 250k | 1M |
|---|---|---|---|---|
| sync_layout | 0.2 | 0.9 | 5.4 | 22.7 |
| sync_channels (own) | 0.2 | 0.6 | 3.1 | 11.2 |
| sync_channels (shared) | 0.0 | 0.1 | 0.5 | 2.1 |
| sync_channels (own timing) | 0.9 | 6.2 | 29.3 | 128.2 |
| static-own | 0.05 / 0.05 / 0.08 / 0.09 | 0.13 / 0.12 / 0.26 / 0.27 | 0.32 / 0.30 / 0.54 / 0.55 | 1.23 / 1.19 / 1.62 / 1.68 |
| chasers-own | 0.05 / 0.05 / 0.07 / 0.07 | 0.12 / 0.12 / 0.21 / 0.26 | 0.37 / 0.37 / 0.56 / 0.58 | 1.30 / 1.30 / 1.73 / 1.89 |
| chasers-own-timing | 0.10 / 0.09 / 0.18 / 0.19 | 0.36 / 0.34 / 0.66 / 0.69 | 0.96 / 0.94 / 1.25 / 1.38 | 3.62 / 3.45 / 6.06 / 6.10 |
| chasers-shared | 0.05 / 0.05 / 0.08 / 0.19 | 0.24 / 0.18 / 1.77 / 1.95 | 0.41 / 0.37 / 1.21 / 1.48 | 1.92 / 1.51 / 5.26 / 6.63 |
| effect-segment | 0.09 / 0.08 / 0.15 / 0.17 | 0.28 / 0.26 / 0.49 / 0.88 | 0.68 / 0.67 / 0.87 / 0.91 | 2.95 / 2.65 / 9.19 / 17.37 |
| effect-segment-noise | 0.11 / 0.10 / 0.18 / 0.21 | 0.32 / 0.29 / 0.57 / 0.60 | 0.84 / 0.81 / 1.30 / 1.42 | 2.88 / 2.77 / 4.34 / 4.50 |
| effects-heavy-3 | 0.29 / 0.28 / 0.54 / 0.59 | 0.99 / 0.93 / 1.92 / 1.92 | 3.05 / 3.01 / 4.78 / 5.06 | 11.35 / 10.99 / 26.51 / 37.84 |
| mod-scalar-1 | 0.12 / 0.11 / 0.19 / 0.21 | 0.39 / 0.37 / 0.83 / 0.85 | 1.41 / 1.40 / 1.77 / 1.80 | 6.49 / 6.18 / 12.37 / 13.62 |
| mod-scalar-4 | 0.37 / 0.37 / 0.46 / 0.47 | 1.45 / 1.41 / 2.16 / 2.33 | 5.10 / 5.02 / 6.06 / 6.25 | 21.66 / 20.45 / 61.45 / 61.45 |
| mod-rgb-1 | 0.11 / 0.10 / 0.17 / 0.19 | 0.38 / 0.31 / 0.82 / 0.96 | 1.09 / 1.05 / 1.44 / 1.47 | 4.89 / 4.64 / 7.25 / 14.47 |
| realistic first frame | 0.7 | 3.0 | 10.2 | 45.5 |
| realistic | 0.28 / 0.27 / 0.39 / 0.47 | 1.39 / 1.15 / 3.25 / 5.87 | 3.50 / 3.54 / 4.31 / 4.41 | 13.18 / 12.97 / 18.12 / 19.06 |
| plugin-waveform | 0.30 / 0.28 / 0.45 / 0.53 | 1.67 / 1.48 / 9.53 / 10.33 | 5.19 / 5.00 / 6.45 / 6.48 | 21.48 / 20.96 / 24.75 / 25.66 |
| plugin-noise | 0.61 / 0.60 / 0.70 / 0.71 | 3.29 / 3.26 / 3.62 / 3.63 | 12.76 / 12.74 / 13.31 / 13.53 | 51.84 / 51.39 / 58.92 / 58.92 |
| plugin-sequencer | 0.33 / 0.32 / 0.48 / 0.53 | 1.66 / 1.63 / 1.98 / 2.00 | 6.39 / 6.36 / 6.90 / 6.96 | 26.94 / 26.29 / 46.92 / 46.92 |
| plugin-mirror-runner | 0.24 / 0.23 / 0.34 / 0.39 | 1.07 / 1.05 / 1.27 / 1.31 | 4.79 / 4.17 / 10.31 / 11.93 | 17.61 / 16.91 / 30.43 / 47.58 |
| plugin-color-adjust | 0.25 / 0.24 / 0.39 / 1.12 | 1.13 / 1.12 / 1.41 / 1.47 | 4.09 / 3.99 / 4.92 / 5.13 | 17.12 / 16.31 / 25.11 / 53.81 |
| plugin-corner-wave | 0.39 / 0.38 / 0.55 / 0.92 | 2.02 / 2.00 / 2.35 / 2.42 | 7.67 / 7.58 / 10.09 / 12.32 | 30.12 / 29.74 / 32.79 / 32.79 |

Three further 200-frame runs of `realistic` at 1M: 14.40 / 13.08 / 32.11 / 55.22, 12.76 / 12.56 / 16.29 / 19.06, 12.78 / 12.83 / 17.34 / 21.26 (first frame 49–64 ms). The plugin rows no longer trap (the plugin runtime now chunks large sample counts, separate work); they are dominated by the plugin itself, which runs serially per instance.

### Native, single thread (`--serial`, the wasm32 code path), 1M

| case | before (baseline run 3) | now |
|---|---|---|
| static-own | 11.53 / 10.56 / 23.75 / 37.13 | 2.48 / 2.45 / 2.95 / 2.95 |
| chasers-own | 35.52 / 34.54 / 59.71 / 59.71 | 2.71 / 2.69 / 3.17 / 3.17 |
| chasers-shared | 36.68 / 35.11 / 57.22 / 57.22 | 2.62 / 2.60 / 3.14 / 3.14 |
| effect-segment | 49.87 / 49.78 / 88.27 / 88.27 | 6.60 / 6.65 / 7.26 / 7.26 |
| effects-heavy-3 | 574.77 / 510.94 / 780.89 / 780.89 | 51.54 / 54.83 / 63.52 / 63.52 |
| mod-scalar-1 | 116.86 / 100.15 / 321.16 / 321.16 | 8.60 / 8.57 / 9.37 / 9.37 |
| mod-scalar-4 | 337.05 / 320.67 / 488.73 / 488.73 | 27.40 / 27.24 / 29.58 / 29.58 |
| mod-rgb-1 | 107.72 / 81.71 / 368.50 / 368.50 | 8.41 / 8.41 / 8.70 / 8.70 |
| realistic | — | 29.76 / 30.85 / 36.76 / 36.76 (first frame 78.7) |

### What dominates now (1M, realistic, multi-threaded, wall time per stage)

Chasers ~0.8 ms, effects 2–6 ms, modifiers 8–10 ms, output ~0.5 ms. Per modifier instance the sample fill is memory-bound (80-byte samples: ~1.9 ms for 1M scalar samples, ~1.4 ms for 333k rgb heads) and the plugin call is serial (stand-in: ~2.4 + 1.2 ms; real plugins far more, see the plugin rows). Spikes in p99 / max come from frames where many noise steps / Perlin slices refresh at once, cache rebuilds after an edit (first frame ~45–65 ms), and the machine's background load.

## Edits, p99 and the web ceiling (follow-up)

Same machine, 2026-12-01, `perf/million-channels` after the layout-delta, layout-job and pool commits. **The machine was never idle:** load average 4–80 from other agents (it peaked at 81 during the src-tauri tests); every row names the load it ran under. Treat absolute numbers as upper bounds and compare rows of one run.

### Realistic stack at 1M, native

`cargo run --release --example render_bench --features native-runtime -- --sizes 1M --case realistic --frames 200` (cases `realistic-edit *` are new: a one-strip drag as a layout delta per frame, the same for the last strip outward so the room grows every frame, and a full layout packet both dispatched and as a layout job).

| measurement (ms) | before (load ~5) | after (load 4–10) | after (load ~12) |
|---|---|---|---|
| frame, mean / p50 / p99 / max | 13.40 / 13.38 / 17.41 / 21.00 | 12.77 / 12.81 / 15.78 / 21.86 | 24.13 / 22.56 / 41.22 / 41.22 |
| move one strip: delta / next frame (mean) | 1.09 / 40.61 | 1.09 / 13.35 | 2.55 / 22.45 |
| move edge strip (room grows): delta / next frame | 1.09 / 42.14 | 1.33 / 14.71 | 1.80 / 24.47 |
| add / delete (full layout), synchronous: dispatch / next frame | 37.3 / 45.9 | 35.9 / 40.3 | 47.8 / 55.1 |
| add / delete as a layout job (native host): engine thread / build elsewhere / next frame | — | 5.2 / 76 / 15.7 | 4.2 / 83 / 17.9 |
| single thread (`--serial`, wasm32 path): frame mean / p50 / p99 | 29.76 / 30.85 / 36.76 | — | 27.90 / 25.40 / 51.53 |

Per stage at 1M on a quiet frame (load ~8, 8 rayon threads): chasers 1.4, effects 2.3 (two effects, fused factor + scale pass), modifiers 5.6 + 4.1 (fill 2.0 / 1.4, stand-in plugin 2.8 / 1.5 serial, blend 0.8 / 1.2), output 0.6. The remaining spikes come from the machine's load and from the serial plugin calls; the modifier fill / blend are memory-bound (80-byte samples).

Not reached: a p99 below 16 ms that holds under load. Under load ~5–10 the frame is 12.8–13.4 ms mean with p99 15.8–17.4 ms; the stand-in plugin's 4.3 ms are serial per instance by design (plugin calls are never split across threads), real plugins cost far more (`plugin-*` rows: 17–52 ms at 1M each), so a 1M show with real modifier plugins on every pixel does not fit 16 ms natively either.

### Frame-interval jitter of the running engine thread (Art-Net scale e2e)

`cargo test --manifest-path src-tauri/Cargo.toml --release -- --ignored artnet_scale --nocapture` (1,960 universes, static values, real bridge + UDP loopback, 17 s window ≈ 1,250 frames). `PM_ENGINE_THREADS=default` = rayon's pool (8 threads, default QoS) as before; `3` = the new default on an M3 (performance cores − 1, user-interactive QoS).

| pool | run 1 (load 14–23): p50 / p99 / max, overruns, max ArtDmx gap | run 2 (load 8–10) |
|---|---|---|
| rayon default (8) | 16.00 / 16.00 / 38.55 ms, 1, 65.0 ms | 16.00 / 16.00 / 32.16 ms, 1 |
| 3 workers (new default) | 16.00 / 16.00 / 16.00 ms, 0, 33.9 ms | 16.00 / 16.00 / 28.63 ms, 0 |
| 4 workers | 16.00 / 16.00 / 26.17 ms, 0, 39.1 ms | — |

Rendering here is cheap (static values); the e2e has no effects or modifier plugins, so this measures scheduling, not the realistic stack. No ArtDmx was lost in any run.

### Web ceiling (real WASM build, JS plugin bridge)

`PM_WASM_BENCH=1 bunx vitest run --config rs-engine/core/benches/vitest.config.ts` (`rs-engine/core/benches/wasm-render.bench.test.ts`): the `rs-engine-core` WASM build from `bun run build:wasm` in Node, packets from the real TS builders (`buildScaleFixtures` own playing chasers), built-in plugins through `WorkerPluginBridge`. `WasmEngine.render` per frame, ms mean / p50 / p99 / max; load fell from ~24 to 6 during the run.

| channels | dispatch layout / channels | chasers-own | + waveform (scalar on every channel) | + color-adjust (rgb on every pixel) |
|---|---|---|---|---|
| 100k | 12 / 17 | 0.83 / 0.79 / 1.37 / 1.37 | 4.12 / 3.49 / 9.00 / 9.00 | 5.71 / 5.64 / 9.14 / 9.14 |
| 250k | 13 / 41 | 1.16 / 1.07 / 2.62 / 2.62 | 8.22 / 8.07 / 10.65 / 10.65 | 13.90 / 13.81 / 15.39 / 15.39 |
| 500k | 25 / 49 | 2.19 / 2.10 / 3.52 / 3.52 | 26.59 / 17.54 / 146.88 / 146.88 | 30.80 / 28.96 / 52.09 / 52.09 |
| 1M | 63 / 120 | 7.34 / 5.32 / 50.33 / 50.33 | 40.31 / 35.46 / 74.09 / 74.09 | 61.34 / 57.76 / 94.73 / 94.73 |

**Honest ceiling for a 16 ms worker tick:** chasers alone fit up to 1M (p50 5 ms; the 1M p99 is GC / load); with one modifier plugin on every channel the web engine holds 16 ms up to about **250k channels** (8 ms mean with one scalar plugin, 14 ms with a scalar + an rgb plugin), and is over budget from ~500k. Effects are not in this table (no TS effect builder in the bench); natively they add 2–6 ms per effect at 1M single-threaded (`effect-segment` 6.6 ms `--serial`), so a web show with effects and plugins should stay at or below ~250k channels. Beyond that the desktop app (native, multi-threaded, layout jobs) is the target.

## Parallel plugin frames (native)

`perf/million-channels` after `188d619` (one modifier instance's chunks on the render pool, samples written straight into plugin memory) and the per-store wasm budget counter (see [engine.md](engine.md) → *Native plugin runtime*). Output unchanged: golden frames and parity green without regenerating, `tests/threads.rs` (built-ins, probe, abort / budget overrun / exact budget mid-frame, pool sizes 1–6 == serial), and `render_bench_digest` at 100k and 1M identical before / after, including new `plugins-*` rows (every built-in and the probe alone, and all seven stacked under the realistic effects, through wasmtime).

New cases: `realistic-plugins-2` = `chasers-own` + the two realistic effects + waveform (scalar, every channel) + color-adjust (rgb, every head) through `WasmtimeRuntime` (golden default params); `realistic-plugins-4` adds sequencer (scalar) and corner-wave (rgb). `--time s` raises the per-case measuring time (`--frames 600 --time 120` = 600 frames).

**The machine was loaded by other agents throughout** (load average in brackets; 8 cores). Rows of one line ran back to back; compare p50.

Single built-in plugins, `chasers-shared` + one instance (rayon default pool, 8 threads), ms mean / p50 / p99 / max, three alternating runs each (before = `00530ba` + the bench edits of `188d619`, serial plugin calls; after = parallel frames, before the budget counter):

| plugin | 250k before (p50 of 3 runs) | 250k after | 1M before | 1M after |
|---|---|---|---|---|
| waveform | 9.73 / 9.06 / 7.86 | 3.83 / 5.00 / 2.47 | 31.79 / 30.11 / 23.42 | 15.52 / 11.35 / 9.89 |
| noise | 22.22 / 17.87 / 19.88 | 5.92 / 7.61 / 4.28 | 75.97 / 69.66 / 60.57 | 25.59 / 26.52 / 15.34 |
| sequencer | 11.24 / 10.00 / 7.91 | 4.04 / 7.39 / 2.66 | 35.12 / 38.98 / 27.34 | 11.99 / 14.46 / 9.90 |
| mirror-runner | 6.18 / 6.14 / 4.56 | 2.86 / 2.72 / 1.75 | 24.66 / 26.62 / 17.80 | 11.55 / 10.15 / 7.87 |
| color-adjust | 8.52 / 7.10 / 4.60 | 3.15 / 3.62 / 2.15 | 21.04 / 28.04 / 22.34 | 13.75 / 10.09 / 8.62 |
| corner-wave | 10.71 / 10.13 / 8.71 | 5.25 / 6.31 / 3.41 | 39.21 / 45.81 / 32.70 | 16.83 / 20.89 / 13.39 |

(load 19–28 during these runs.) Realistic stack with real plugins at 1M, 600 frames, mean / p50 / p99 / max:

| build (load) | realistic-plugins-2 | realistic-plugins-4 |
|---|---|---|
| before, run 1 (19) | 54.02 / 46.94 / 146.94 / 241.89 | 122.45 / 104.91 / 420.61 / 924.18 |
| before, run 2 (14) | 73.88 / 56.28 / 254.76 / 535.82 | 135.27 / 117.31 / 323.39 / 498.87 |
| before, run 3 (9) | 47.74 / 44.48 / 90.23 / 277.02 | 137.13 / 119.93 / 365.23 / 968.76 |
| parallel frames (13) | 17.24 / 15.11 / 46.06 / 61.63 | 46.77 / 35.46 / 180.79 / 425.89 |
| parallel frames (13) | 21.80 / 20.70 / 43.04 / 151.62 | 46.04 / 43.38 / 98.86 / 154.68 |
| + budget counter (5) | 14.59 / 13.92 / 29.78 / 47.18 | 27.78 / 25.98 / 52.19 / 148.83 |
| + budget counter (16) | 22.63 / 19.37 / 75.55 / 203.58 | 43.73 / 37.93 / 154.48 / 219.18 |
| + budget counter, `RAYON_NUM_THREADS=3` (host default on an M3) (17) | 28.19 / 25.46 / 69.61 / 152.38 | 59.08 / 51.78 / 154.36 / 536.64 |

Threshold `parallel_min_samples` = 8,192: at 10k scalar samples the parallel frame was already faster than the serial one (waveform p50 0.30–0.47 vs 0.41–0.52 ms; noisy at load 20), below it the call is too short to be worth the pool round trip.

**Where a frame goes now** (`sample` profile of `realistic-plugins-2`, 1M, 8 threads, load ~19; share of the engine thread's frame): plugin frames 54 % (inside: plugin code, then `FrameSamples::write`, the 80-byte sample write into plugin memory, the largest single engine cost), effects 24 % (`CachedFrame::factor`, sparkle), modifier blend 12 %, chasers + output 9 %. The engine thread does almost no serial work any more: everything above runs on the pool and the thread waits. Not reached: **a p99 under 16 ms at 1M with real plugins**. Mean / p50 fit at low load with two plugins (14.6 / 13.9 ms); p99 (30 ms at load 5, 75 ms at load 16) is the pool waiting for workers that other processes preempted, which the engine cannot fix; four plugins on every pixel need ~26 ms even at low load. With three render threads (the host's default) the plugin work is ~1.5× longer.

## Heavy show limit (4 plugins at 1M)

`perf/million-channels` after `87c2ef2` (inline budget counter + Cranelift inlining in the native runtime) and `fda9707` (compact rgb slots, block-copied samples, no zeroing of fully written outputs, parallel buffer clears). Output unchanged: Rust goldens, parity, `tests/threads.rs`, scale tests and `render_bench_digest` at 100k / 1M (multi- and single-thread) identical to before without regenerating anything.

New bench options: `--threads n` (render pool set up like the desktop host: n workers + calling thread at user-interactive QoS), `--paced` (frames on a 16 ms grid), `--stages` (median wall time per stage, `EffectEngine::stage_times`); `PM_PLUGIN_DIR` swaps the built-in plugin copies (toolchain experiments). A/B: before = `4bfa17f` + the bench edits, built separately, binaries alternated round by round. **The machine was loaded throughout** (load average 9–14 from the owner's programs and other agents; it peaked at 150 in between, those runs were discarded); medians of the rounds, ms mean / p50 / p99 / max:

| case (1M) | pool | before | after |
|---|---|---|---|
| realistic-plugins-4 | 3 | 44.42 / 39.96 / 89.03 / 90.35 | 32.67 / 31.81 / 52.26 / 53.78 |
| realistic-plugins-4 | 8 | 29.46 / 27.08 / 57.6 / 88.6 | 24.77 / 23.19 / 52.9 / 65.8 |
| realistic-plugins-2 | 3 | 19.44 / 19.00 / 31.46 / 49.58 | 18.81 / 18.47 / 33.89 / 76.64 |
| realistic-plugins-2 | 8 | 15.79 / 14.34 / 36.2 / 98.3 | 14.02 / 13.09 / 36.1 / 61.4 |
| effects-heavy-3 | 8 | 12.02 / 12.31 / 27.45 / 33.38 | 11.29 / 11.05 / 21.55 / 33.04 |
| plugin waveform / noise / sequencer / mirror-runner / color-adjust / corner-wave (p50) | 8 | 6.5 / 12.6 / 8.4 / 5.8 / 5.8 / 7.8 | 5.6 / 10.4 / 7.4 / 7.2 / 5.5 / 7.1 (noisy ±1 ms) |
| mod-scalar-1 / -4 (native stand-in, serial plugin) | 8 | 6.3 / 22.7 (p50) | 6.6 / 22.9 (p50) |

Serial cycle counts (`/usr/bin/time -l`, `--serial`, (120 − 20 frames) / 100, robust against load): realistic-plugins-4 345M → 310M cycles per frame with the inline counter (instructions −14 %), → 285M with Cranelift inlining as well (waveform alone 66M → 55M). Epoch checks cost ~10–15 % of plugin cycles before inlining; with inlining the remaining cost is near zero.

**What did not help / was rejected:**
- *Static sample fields resident in plugin memory / delta writes:* not sound (a plugin may write anywhere in its memory; wasmtime has no write protection for a part of a linear memory) and impossible at scale anyway (1M samples = 80 MB, the memory cap is 16 MiB).
- *Concurrent independent instances:* no CPU saved; each instance's chunks already fill the pool. *Blend fused into the chunk jobs:* the instance's output must not be blended when a later chunk fails, which needs a snapshot of the working buffer per instance and frame (the bytes the fusion saves); not done.
- *Dropping epoch interruption:* the budget bounds loop iterations and calls, not wall time (straight-line code per unit is unbounded), so the 1 s runaway guard would be lost; kept.
- *AssemblyScript flags:* `--converge` and `--noAssert` change nothing measurable. `--runtime minimal` / `stub` (no shadow stack) cut realistic-plugins-4 by ~21 % instructions and ~20 % cycles with bit-identical output (digests), but change memory semantics for plugins that allocate while rendering (no collection inside a call; `minimal` needs the host to call `__collect` after calls in both runtimes) and all plugin hashes / goldens / parity fixtures. Not done; the largest remaining exact lever if that semantics change is accepted.

**Pool size** (`native_show_e2e`, 1M show with waveform + color-adjust on every pixel, edit stream, Art-Net sink over loopback, 30 s runs alternated, load 9–16): 3 workers (old default) frames 1,632–2,049, interval p50 18.2–23.4 ms, p99 35–50 ms, 238–451 overruns; 8 workers 1,740–2,297 frames, p50 16.0 ms in 3 of 4 runs (19.7 in one), p99 28–70 ms, 49–363 overruns; 4 and 6 workers in between. ArtDmx: 0 lost in every run, 36–40 per universe per second in all configurations (the Tokio sink tasks were not starved). The desktop default is now one worker per core (8 on an M3).

**Limit before the running-engine work (superseded below):** four real plugins over all 1M channels (2.67M plugin samples per frame) do **not** hold 16 ms on this M3: 23–25 ms mean with all 8 cores, 32 ms with 3. Frame cost at 1M is about 3.7 ms (chasers + two effects) + 7.5 ms per 1M plugin samples (8 workers, mixed scalar / rgb built-ins). What holds 16 ms mean / p50 on this hardware: about **1.5M plugin samples per frame** — e.g. one scalar plugin on every channel plus one rgb plugin on every pixel at 1M (realistic-plugins-2: 13–14 ms), or four plugins on every pixel up to ~500k channels. p99 under 16 ms is not reached under the owner's background load for any plugin stack at 1M (p99 28–50 ms: workers preempted by other processes).

## Running engine at 1M (stage timings, real-time pool)

`perf/million-channels`, commits `4d4fbe0`, `0792c01`, `4614aba`, `48c992c` and the opt-in pool policy. The native show test (`src-tauri/src/engine/tests/native_show_e2e.rs`) now renders a real show: its epoch was 0, so the engine clock sat ~1.8e12 ms past it, f32 had no fractional beats and every chaser, segment and texture froze (all-zero output); the epoch is now `now` like the app, and the effect has a travel segment **and** a noise texture. Show: 1M channels (1,961 strips), every channel its own playing chaser, the effect, waveform (scalar, every channel) + color-adjust (rgb, every pixel), intensity map, Art-Net sink with 1,961 universes on loopback, 60 Hz preview puller, edit stream (0x1D 20/s, 0x1B 10/s, 0x1C 4/s, full 0x14 every 15 s). `render_bench --show <dir>` replays the same packets without the host.

**Stage timings** (`stages.rs`, `PM_ENGINE_STAGES=1` in the app; ms p50 / p99 per tick, 1,024 ticks). The tick's own stages are negligible: sink submit (1,961-universe frame set) 0.04–0.07 / ≤ 0.4, preview encode + hand-over 0.02 / ≤ 0.5 (only admitted previews are encoded, ack-based), stats / events 0.00. The gap is the render and the commands:

| stage | before (4d4fbe0, load 20–26, 8 workers UI QoS) | after + opt-in real-time pool (load 20–27, 6 workers, `PM_ENGINE_POOL_RT=8`) |
|---|---|---|
| render | 21.4–25.4 / 50–84 | 11.8–11.9 / 15.5–16.0 |
| chasers | 3.6–4.9 / 13–27 | 1.2 / 2.2 |
| effects (1 effect: travel + noise) | 2.6–3.4 / 10–16 | 1.8 / 3.7 |
| plugin frames (2 plugins, 1.33M samples) | 10.8–12.6 / 23–35 | 5.9 / 7.9 |
| blend + output | ~4.5 | ~2.6 |
| command 0x1B (one strip's channels) | 1.48 mean | 0.04 |
| command 0x1D (fader factors) | 0.86 mean | 0.01 |
| command 0x14 (full layout, engine-thread part) | 15.5–19.4 | 2.1–11.4 |
| process cores busy | 3.2–4.0 | 4.0–4.1 |

**Why the running engine was slower than the benchmark.** (1) The show is heavier than the bench's scale rig: the app's builder groups equal chaser configs from all over the rig, so the per-target read of the value arena was a random access (chasers 2.4 ms vs 1.3 ms with the bench's packets, 5.7 vs 1.9 ms serial) — `render_bench --show` reproduces it; plus the intensity map (1M entries) and the edit stream (0x1B / 0x1D walked or rebuilt 1M entries each, ~30 ms of engine-thread work per second). (2) Scheduling: the workers at user-interactive QoS shared the cores with the owner's background load (load 12–140 during these runs), the in-process Tokio sink tasks (~75k UDP packets/s here) and the listener; the process got only 1–4 cores' worth (`cores busy`), rayon workers spent visible time yield-spinning (`swtch_pri`) between loops, and a frame waited for preempted workers. Bench frames had none of the sink traffic and ran back to back.

**What gave how much** (all bit-identical; Rust goldens, parity, `tests/threads.rs`, scale, `render_bench_digest` 100k / 1M multi- and single-thread equal to `96835de`, TS goldens, plugin goldens):
- *Minimal AS runtime for allocation-free plugins* (toolchain 1.1.0, engine.md → *AssemblyScript runtime*): plugin stage −30 % serial (realistic-plugins-4: 58 → 39–42 ms), −21 % instructions.
- *Chaser arena in target order*: show chasers serial 11.6 → 2.2–4.3 ms under load (5.7 → 1.9 idle-ish); serial show replay 14.6G → 11.6G cycles per 63 frames (−20 %), instructions −15 %.
- *Amortized garbage check / intensity from the class map*: 0x1B 1.48 → 0.04 ms, 0x1D 0.86 → 0.01 ms per command.
- *Replay cache without copies*: full layout on the engine thread 15–19 → 2–11 ms.
- *Real-time render workers*: the decisive lever for p99, made the default in *Real-time pool without starving Art-Net* below (first measured as the opt-in `PM_ENGINE_POOL_RT=<ms>`: p50 16.00 / p99 16.0–18.7 ms, but Art-Net output starved).

**Rejected / not done:** a custom frame pool instead of rayon (the bench showed no gain for rendering on a pool worker, `--in-pool`, or for the time-constraint calling thread, `--rt`; the scheduling class was the lever); parallel room min/max for layout deltas (sign of zero of `f32::min` is order-dependent on x86, so not provably bit-identical); moving the preview copy off the engine thread (p50 0.02 ms; the protocol belongs to `preview.rs` / `ui.rs`); `__collect` calls for minimal-runtime plugins that allocate (they stay on `incremental` instead).

### Real-time pool without starving Art-Net

**Root cause of the starvation.** The whole Art-Net path ran on Tauri's global Tokio runtime at default QoS: our session task (slot → `handle_binary`) *and* the bridge's session task, which does the DMX routing, the 44 Hz deadlines (`sleep_until(next_deadline)`) and the synchronous `send_dmx` (one `try_send_to` per ArtDmx). It needs ~30 % of one core at 1M (per-thread CPU, `ps -M`: 1,961 packets per 22.7 ms burst, 7.9 ms p50 per burst in `artnet_scale_e2e` ≈ 4 µs per packet incl. routing). Real-time render workers take their cores for ~11 ms of every 16 ms tick; the default-QoS Tokio threads then got leftovers shared with a load of 10–25, so frame sets and the bridge's deadline wake-ups were served late. Evidence (same build, 30 s runs, load 12–25): output thread at user-interactive QoS only → 23–39 ArtDmx/s per universe and 7–36 frame sets/s replaced unsent; same thread with the time-constraint policy → 41.3/s and 62.5 sets/s, nothing replaced. The previous agent's fix attempt raised only our task's thread, not the bridge session's. Also, part of the "lost" ArtDmx in the earlier show runs was the test's own listener (default QoS) overflowing its socket under the real-time pool (`netstat -s -p udp` "full socket buffers" grew by 140k in one run); the listener now runs with real-time scheduling, since it stands for the nodes.

**Design (default on macOS, `PM_ENGINE_RT=0` turns it off; engine.md → `activity.rs`, `pool_governor.rs`, `sinks/output_runtime.rs`):**
- *Output thread* `pm-artnet-out`: one current-thread Tokio runtime owned by the engine; `BridgeLink` resolves the bridge on the app's runtime and runs the session loop here, so `Bridge::connect`'s `tokio::spawn` puts the bridge session (routing + sending) here too. User-interactive QoS + time-constraint (period 16 ms, 8 ms computation).
- *Render pool*: cores − 2 workers (6 on the M3; render wall time equals 8 workers', 10–11 ms p50), user-interactive QoS + time-constraint (8 ms computation). Idle workers park after rayon's 32 yield rounds; small frames wake none (500-channel project: all 6 workers 0.00 s CPU over the run, process 0.10 cores).
- *Governor*: a show the pool cannot render within the tick keeps real-time workers busy without pause, and that starves the whole Mac (4 plugins at 1M with the pool pinned to real time: a 10 ms sleep at user-interactive QoS woke 7–16 ms late at p50, up to 0.9 s; 216–295 of ~1,200 wake-ups > 20 ms late). This first governor demoted the workers to time-sharing in place and retried after 5–60 s; replaced by the per-show pool choice below.
- Not needed: blocking idle workers immediately (process CPU per 50 ms never exceeded 5.4 cores of 8 in any run, so no worker spins through a stall), a frame-hand-over wake (the slot already wakes the task through `Notify`).

**Native show test** (`native_show_e2e`, 1M channels, 1,961 universes, 30 s runs alternated before / after in one session, release; before = 8 workers at user-interactive QoS + Art-Net on the shared runtime, the former default; listener at real-time priority in both; owner's apps only, load 8–20 incl. the test itself). Probe = 10 ms sleep loop, at user-interactive QoS in the test process and as a separate process (default QoS):

| show | config | interval p50 / p99 (ms) | overruns / 30 s | frame sets to bridge /s | ArtDmx /s per universe (lost) | probe p99 / max (ms), wake-ups > 20 ms |
|---|---|---|---|---|---|---|
| 2 plugins | before | 16.0 / 34–67 | 71–221 | 48–59 | 36.1–39.6 (0) | 7–12 / 19–89, 0–7 |
| 2 plugins | after | 16.0 / 16.0–17.7 | 0–2 | 62.4–62.5 | 40.7–41.4 (0) | 18–53 / 49–197, 18–114 |
| plain (no plugins) | before | 16.0 / 22.2–22.7 | 10 | 61.9–62.0 | 40.8 (0) | 5 / 23–31, 1–2 |
| plain (no plugins) | after | 16.0 / 16.0 | 0 | 62.5 | 41.3–41.5 (0) | 5–6 / 27–36, 1 |
| 4 plugins | before | 29.8–30.6 / 114–247 | 423–533 | 20.5–29.1 | 20.2–28.9 (0) | 12–17 / 52–98, 10–12 |
| 4 plugins | after (governor) | 23.5–24.0 / 64–71 | 491–493 | 37.3–39.1 | 36.3–37.9 (0) | 8–10 / 166–188, 12 |

(Four runs: two of the final build, two with the earlier threshold that did not trigger; an earlier build with a lower demotion threshold demoted the pool once after a load spike: p99 34 ms, 57 overruns — the reason the threshold is half the window.) The 2-plugin show now meets the target (p99 ≤ 18 ms, < 1 % overruns, ArtDmx ≥ 40/s per universe with 0 lost, 62.5 frame sets/s). Its price: the engine's ~4 cores are taken first, so the rest of the system shares the remaining cores — the responsiveness probe's p99 rises from 7–12 to 18–53 ms and single wake-ups come up to ~200 ms late under load 15–25 (same for the in-process user-interactive probe and the external process; a spinning external probe confirms these are scheduling gaps, not timer coalescing). The 4-plugin show does not fit the tick on this M3 either way; with the governor it alternates between real time and time-sharing and is still better than before on every metric, and the rest of the system stays as responsive as before. `artnet_scale_e2e` (1,960 universes, no plugins): 40.5 ArtDmx/s, 0 lost, interval p99 16.00 ms, bursts 7.9 ms p50.

### Over-budget shows: per-show pool choice

**Why real time was worse for the 4-plugin show.** Stage timings of the 4-plugin show (30 s runs, native show test): eight time-sharing workers (`PM_ENGINE_RT=0`) render in 16–18 ms p50, six time-sharing workers in 22 ms p50 / 58 ms p99 (440 overruns), six real-time workers about as fast as eight time-sharing ones but they never block. The governor demoted the six real-time workers *in place*, so the show ran on six time-sharing workers (the slow case, exactly the app's 22–28 ms p50) and was promoted back every 5–60 s (7 transitions per run), each time starving the UI/preview path until the next demotion. Not the cause: the output thread (real-time in both states).

**Policy now** (`pool_governor.rs`, `par::render`): two pools, frames on one of them. Real-time pool (6 workers, time-constraint) while frames fit; normal pool (8 workers, time-sharing) when ≥ 32 of 64 renders exceed 15 ms. Back to real time only when ≥ 48 of 64 renders *on the normal pool* take ≤ 12 ms; no timed retries; a promotion that fails within 30 s holds the next back 30 s → 10 min; a show sync (layout / channels / effects / modifiers) re-evaluates. The Art-Net output thread keeps the time-constraint policy in both modes.

**Native show test** (1M, 30 s runs alternated before / after / off, 3 rounds each, load 7–30; before = `e2af626` default; after and off = this build, which also contains another agent's uncommitted chaser work in `rs-engine` — compare after vs off for the policy):

| show | config | interval p50 / p99 (ms) | overruns / 30 s | frame sets /s | ArtDmx /s per universe (lost) | previews sent / pulled /s | pool transitions / run |
|---|---|---|---|---|---|---|---|
| 0 plugins | before | 16.0 / 16.0 | 0–2 | 62.3–62.5 | 40.5–40.8 (0) | 56–62 / 40–45 | 0 |
| 0 plugins | after | 16.0 / 16.0 | 0 | 62.4–62.5 | 40.5–40.7 (0) | 62 / 45–46 | 0 |
| 0 plugins | `PM_ENGINE_RT=0` | 16.0 / 34–39 | 14–51 | 46–57 | 35.0–38.8 (0) | 54–59 / 42–45 | 0 |
| 2 plugins | before | 16.0 / 16.0–19.3 | 1–3 | 62.3–62.5 | 40.3–40.4 (0) | 48–57 / 34–41 | 0 |
| 2 plugins | after | 16.0 / 16.0 | 1–2 | 62.4–62.5 | 40.1–40.2 (0) | 54–58 / 38–41 | 0 |
| 2 plugins | `PM_ENGINE_RT=0` | 16.0–17.3 / 41–61 | 60–238 | 47–59 | 35.3–39.1 (0) | 41–54 / 33–40 | 0 |
| 4 plugins | before | 18.0–22.8 / 37–66 | 240–469 | 39–52 | 36.3–39.8 (0) | 37–44 / 35–36 | 7 |
| 4 plugins | after | 16.0–16.2 / 33–39 | 99–232 | 51–58 | 38.5–40.0 (0) | 42–45 / 32–33 | 1 |
| 4 plugins | `PM_ENGINE_RT=0` | 16.1–16.9 / 33–43 | 154–242 | 51–55 | 38.2–39.1 (0) | 43–44 / 32–34 | 0 |

The 4-plugin show now runs like `PM_ENGINE_RT=0` (one demotion ~1 s after start, then steady on all cores) with the real-time output thread's Art-Net rate; 0 and 2 plugins keep 16.0 / 16.0 ms with no transition. "Pulled" previews are the test's 60 Hz UI stand-in. The real desktop app was not re-measured for this change (it needs a release app build of the shared worktree and a window on the owner's screen).

**Limit (plain statement, this M3 under the owner's background load), superseded by the section above:** with the former defaults, **no show with modifier plugins at 1M held a 16 ms interval at p99 in the running engine**: the show above (1M channels, own playing chasers, one motion + noise effect, waveform + color-adjust on every pixel, dimmer map, Art-Net to 1,961 universes, previews, edit stream) runs at p50 16–26 ms, p99 ≥ 50 ms under load 6–80, because the render workers (render CPU now ~45 ms per frame, ~11–12 ms wall on 6–8 cores) are preempted. With the real-time pool and the real-time output thread (now the default) the same show holds 16.0 ms at p50 and 16.0–17.7 ms at p99 with full Art-Net output; four plugins on every pixel at 1M still do not fit the tick; they now run on the normal 8-worker pool (interval p50 16.0–16.2 ms, p99 33–39 ms, 50–58 frame sets/s, *Over-budget shows* above) instead of flapping between the pools (p50 18–24 ms). Shows without plugins (chasers + effects) were already within 16 ms (p99 16–18 ms in the app). Four plugins on every pixel at 1M are further out (not re-measured). The real desktop app was not re-measured here: another agent was measuring its own app instance at the same time, and a second 1M app instance would have loaded the same cores; run it with `PM_ENGINE_STAGES=1` to see the same stage report.

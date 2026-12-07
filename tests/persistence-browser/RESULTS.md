# Persistence at 1,000,000 channels in Chromium: old vs new

Produced by `bun tests/persistence-browser/run.ts --channels 1000000` (2026-12-01, Apple Silicon Mac).
Headless Chromium 159.0.8154.6 (Playwright 1.65.1 headless shell, rev 1255), fresh **on-disk** profile
per (shape, path), flags `--js-flags=--max-old-space-size=8192 --enable-precise-memory-info`.
"Block" = longest main-thread block in the phase: max of `longtask` entries, a MessageChannel
heartbeat gap and the wall clock of synchronous calls. Heap = `performance.memory.usedJSHeapSize`
sampled after each phase (peak of those samples, not a true peak).

## Summary (ms: wall / longest block)

| phase | strips old | strips new | pixels old | pixels new |
|---|---|---|---|---|
| full capture (old: `serializeProject`; new: 8 ms prewarm slices + `capture`) | 708 / 708 | 2055 / 9 (169 slices) | 719 / 719 | 11748 / 18 (963 slices) |
| first IndexedDB write (old: one put; new: `putWorkingSnapshot`, all chunks) | 3474 / 3432 | 325 / 187 (334 chunks) | 3272 / 3244 | 930 / 384 (3011 chunks) |
| capture after 1-pixel edit (old: full `serializeProject` again) | 708 / 708 | 1 / 1 | 719 / 719 | 27 / 27 |
| write after 1-pixel edit (old: full put again) | 3474 / 3432 | 8 / 1 (1 chunk) | 3272 / 3244 | 92 / 54 (1 chunk) |
| `putBaseSnapshot` of the same doc | — | 2 / 1 (0 chunks) | — | 73 / 38 (0 chunks) |
| IndexedDB read (old: get; new: fresh store `getWorkingSnapshot`) | 1438 / 1431 | 202 / 60 | 1485 / 1477 | 537 / 242 |
| deserialize (old: `deserializeProject`; new: `deserializeDoc`) | 735 / 735 | 596 / 596 | 737 / 737 | 991 / 991 |
| full load = read + deserialize | 2173 | 798 | 2222 | 1528 |
| content hash (old: `snapshotContentHash`; new: `docContentHash`) | 8256 / 8256 | 2 / 2 | 12382 / 12382 | 46 / 46 |
| server body `snapshotRequestJson` | — | 1 / 1, json null (350.9 MiB) | — | 12 / 12, json null (428.0 MiB) |
| peak sampled JS heap | 3311 MB | 1564 MB | 4213 MB | 2237 MB |

Old-path "after edit" rows repeat the full serialize/put (the old path had no incremental write).
`snapshotContentHash` did not hit a string-length error in Chromium at this size (it did not fail).
The new path's first-capture wall time includes the yields between slices (`setTimeout(0)`, clamped
to ≥4 ms when nested) and the heartbeat; the work itself is spread over the slices.

## Raw output


### strips, 1,000,000 channels — old path

1961 fixtures; peak sampled JS heap 3311 MB

| phase | wall ms | longest block ms | heap after MB | note |
|---|---:|---:|---:|---|
| build project | 144 | 147 | 217 | 1961 fixtures |
| serializeProject | 708 | 708 | 448 |  |
| IndexedDB put { projectId, snapshot } | 3474 | 3432 | 858 |  |
| IndexedDB get | 1438 | 1431 | 1307 |  |
| deserializeProject | 735 | 735 | 1537 | 1961 nodes |
| snapshotContentHash | 8256 | 8256 | 3311 |  |

### strips, 1,000,000 channels — new path

1961 fixtures; peak sampled JS heap 1564 MB

| phase | wall ms | longest block ms | heap after MB | note |
|---|---:|---:|---:|---|
| build project | 100 | 100 | 217 | 1961 fixtures |
| first capture (prewarm slices + capture) | 2055 | 9 | 589 | 169 slices |
| putWorkingSnapshot (first, all chunks) | 325 | 187 | 971 | snapshot-chunks: 334 put, Σ186 ms, max 2 ms; working-snapshots: 1 put, Σ0 ms, max 0 ms |
| capture after 1-pixel edit | 1 | 1 | 972 |  |
| putWorkingSnapshot (after edit) | 8 | 1 | 974 | snapshot-chunks: 1 put, Σ1 ms, max 1 ms; working-snapshots: 1 put, Σ0 ms, max 0 ms |
| putBaseSnapshot (same doc) | 2 | 1 | 975 | base-snapshots: 1 put, Σ0 ms, max 0 ms |
| load: getWorkingSnapshot | 202 | 60 | 1328 |  |
| load: deserializeDoc | 596 | 596 | 1563 | 1961 nodes |
| docContentHash | 2 | 2 | 1563 |  |
| snapshotRequestJson | 1 | 1 | 1564 | json null, 350.9 MiB |

### pixels, 1,000,000 channels — old path

333333 fixtures; peak sampled JS heap 4213 MB

| phase | wall ms | longest block ms | heap after MB | note |
|---|---:|---:|---:|---|
| build project | 102 | 102 | 332 | 333333 fixtures |
| serializeProject | 719 | 719 | 635 |  |
| IndexedDB put { projectId, snapshot } | 3272 | 3244 | 1215 |  |
| IndexedDB get | 1485 | 1477 | 1802 |  |
| deserializeProject | 737 | 737 | 2138 | 333333 nodes |
| snapshotContentHash | 12382 | 12382 | 4213 |  |

### pixels, 1,000,000 channels — new path

333333 fixtures; peak sampled JS heap 2237 MB

| phase | wall ms | longest block ms | heap after MB | note |
|---|---:|---:|---:|---|
| build project | 103 | 103 | 332 | 333333 fixtures |
| first capture (prewarm slices + capture) | 11748 | 18 | 898 | 963 slices |
| putWorkingSnapshot (first, all chunks) | 930 | 384 | 1401 | snapshot-chunks: 3011 put, Σ252 ms, max 3 ms; working-snapshots: 1 put, Σ1 ms, max 1 ms |
| capture after 1-pixel edit | 27 | 27 | 1402 |  |
| putWorkingSnapshot (after edit) | 92 | 54 | 1350 | snapshot-chunks: 1 put, Σ0 ms, max 0 ms; working-snapshots: 1 put, Σ0 ms, max 0 ms |
| putBaseSnapshot (same doc) | 73 | 38 | 1368 | base-snapshots: 1 put, Σ1 ms, max 1 ms |
| load: getWorkingSnapshot | 537 | 242 | 1854 |  |
| load: deserializeDoc | 991 | 991 | 2191 | 333333 nodes |
| docContentHash | 46 | 46 | 2212 |  |
| snapshotRequestJson | 12 | 12 | 2237 | json null, 428.0 MiB |

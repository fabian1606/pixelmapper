# Cloud sync at scale: what goes over the wire

Measured with `app/utils/sync/wire/wire-bytes.bench.test.ts` (opt-in, see its header): payloads built the way the UI builds them (a colour change snapshots every channel of the selected fixtures, `useChannelValueHistory`), request body = what `supabase.functions.invoke` sends. Browsers never compress request bodies, so "as sent" = the JSON text. Projects from `buildScaleProject` (strips = 170 RGB heads per fixture, pixels = one RGB pixel per fixture) with UUID fixture ids and per-pixel random values. Code: `app/utils/sync/wire/`.

## Bytes per action (request body)

| action | small (1 fixture) | 100k strips | 100k pixels | 1M strips | 1M pixels |
|---|---|---|---|---|---|
| open project (`load-project` snapshot) | 12–14 KB → same | 35.6 MB → same (plain) | 44 MB, **never saved** → 2.3 MB | 351 MB, never saved → 17 MB | 437 MB, never saved → 25.8 MB |
| autosave snapshot (idle 10 s / 30 s cap / 20 commands; skipped when unchanged) | same as open | 35.6 MB → same | skipped → 2.3 MB (next save: one segment recompressed) | skipped → 17 MB | skipped → 25.8 MB (uniform values: 23.5 MB) |
| colour 1 pixel | 2.1 KB → 2.1 KB | 324 KB → 5 KB (a strip snapshots all 510 channels) | 2.1 KB → 2.1 KB | 324 KB → 5 KB | 2.1 KB → 2.1 KB |
| colour 10k pixels / colour-wheel drag over 10k (one push on release, none while dragging) | — | 18.6 MB → 63 KB | 18.5 MB → 372 KB | 18.6 MB → 63 KB | 18.5 MB → 372 KB |
| colour everything | 19 KB → 0.6–0.8 KB | 62 MB → 140 KB | 62 MB → 1.1 MB | ≈ 620 MB, unsendable (> JS string limit) → ≈ 1.4 MB (extrapolated) | ≈ 620 MB, unsendable → ≈ 11 MB (extrapolated) |
| chaser step edit, 10k px × 8 steps | — | 19.7 MB → 13 KB | 19.5 MB → 315 KB | 19.7 MB → 13 KB | 19.5 MB → 315 KB |
| move 10k px: `fixture.drag` row per ≥ 50 ms pause | — | 5.2 KB → 2.9 KB | 910 KB → 373 KB | 5.3 KB → 2.9 KB | 924 KB → 374 KB |
| move 10k px: `MoveFixture` on release | — | 9.7 KB → 3.6 KB | 1.8 MB → 744 KB | 9.8 KB → 4.0 KB | 1.8 MB → 745 KB |
| add / delete 1 fixture | 1.5 KB / 207 B, unchanged | 193 KB → 11 KB / 207 B | 1.5 KB / 207 B | 193 KB → 11 KB / 207 B | 1.5 KB / 207 B |
| delete 10k px | — | 2.4 → 1.9 KB | 381 → 288 KB | 2.4 → 1.9 KB | 381 → 288 KB |
| master fader (`engine.master`, coalesced) | 171 B | 171 B | 171 B | 171 B | 171 B |
| group fader (`widget.slide`, not persisted) | 0 | 0 | 0 | 0 | 0 |
| preset recall (`SetActivePreset`) | 210 B | 210 B | 210 B | 210 B | 210 B |
| undo of a value / move edit | 0 (no `inverse()`: only the next autosave carries it; pre-existing) | 0 | 0 | 0 | 0 |

Requests: the persist queue debounces 50 ms, so a continuous drag pushes nothing per frame: one request per pause ≥ 50 ms (rows coalesced per fixture set) plus one on release. Each flush is one `push-change` request (all outbox rows, now closed at ~4 MB of payload per request). A colour-wheel drag pushes once, on release. Encode / decode of the largest measured change (62 MB plain) ≈ 0.4–0.5 s each; a 1M compact snapshot takes ≈ 7–11 s of sliced work the first time per session, then ≈ 0.1–0.9 s per save; expanding it on open ≈ 13–18 s (the streaming reader, as for a plain body).

What scaled with project size instead of edit size: server snapshots (whole project per autosave; at > 40 MiB they were skipped entirely, so `load-project` replayed an unbounded tail), and single-pixel edits on strips (every channel of the strip). Redundancy removed: per-channel full before/after `chaserConfig` with `stepValues` twice, the fixture id per channel, identical states per channel (columnar form: ids and distinct states once, deflate for the rest).

## What the deployed server accepts (evidence: `supabase/`)

- `push-change` (`_shared/validate.ts` `parsePushChanges`, RPC `push_changes` in migration 009): `payload` only has to be present; it is stored as `jsonb` and no SQL reads user payloads (only the server-written `restore-snapshot` marker's `snapshotId`, migration 012). → Compressed payloads are accepted.
- `save-snapshot` / `create-project` (`parseSaveSnapshot`, `parseCreateProject`): `snapshot` must be a plain object, stored as `jsonb`. It is **not** opaque: SQL reads `sceneNodes` (010 `snapshot_summary` counts, 014 `snapshot_preview_layout`: positions, sizes, rotation, kind bounds, beam count, COLOR `colorValue`s, 015 highlights: per-node hashes, positions, presets / effects / live pages / settings), `load-shared-project` lists the patch from `sceneNodes`. → Plain JSON is kept wherever it fits; only snapshots that were not saved at all go compact.
- Compressed request bodies: every function reads `await req.json()` (`_shared/http.ts`) without looking at `Content-Encoding`; Supabase documents that a function must decompress such bodies itself ([Handling Compressed Requests](https://supabase.com/docs/guides/functions/compression)). → `Content-Encoding: gzip` would be a 400.
- Limits: no size limit in the repo. Platform ([limits](https://supabase.com/docs/guides/functions/limits)): 256 MB memory, 2 s CPU, 150 / 400 s wall clock; no request-size limit documented. The 40 MiB client limit stays an estimate (≈ 4.3× body in memory for a plain snapshot). A compact body is mostly one array of strings, far cheaper to parse than a 40 MiB object graph. Realtime: postgres-changes events above 1024 KB drop every field value > 64 bytes ([Realtime limits](https://supabase.com/docs/guides/realtime/limits)) — a large change used to arrive without payload and was silently skipped; now the client pulls instead.
- Supported cloud project size: plain ≤ 40 MiB (≈ 95k–115k individually programmed channels) with all version-history features; compact up to 40 MiB ≈ 1.5M channels (pixels) / ≈ 2.4M (strips), extrapolated from 1M = 25.8 / 17 MB. For compact versions the version history shows 0 fixtures / groups, an empty hover layout and no fixture highlights, and the share page an empty patch (the head-based highlights still work).

Trade-off left to the owner: `SERVER_SNAPSHOT_MAX_BYTES` is also the plain/compact switch. Lowering the plain limit (e.g. 4 MiB) would make 100k-strip autosaves ≈ 1.7 MB instead of 35.6 MB, but those versions lose the server-side fixture counts, preview and share patch until the server reads compact snapshots (below).

## Server-side proposal (not implemented)

1. **Content-addressed chunk upload.** `put-chunks { projectId, chunks: [{ hash, data }] }` → storage bucket `project-chunks/<project>/<hash>` (deflated, immutable, deduped); `save-snapshot { projectId, sequenceNumber, head, tree, chunkHashes }` stores a manifest row (~40 B per chunk + head) instead of the JSON. The client already has everything: fragment hashes (`fixture-fragment.ts`), content-defined chunks of ≤ 1 M chars (`doc-chunks.ts`, IndexedDB) and the compressed segments (`scene-segments.ts`). `load-project` returns the manifest; the client fetches only chunks it does not hold. Expected at 1M: per edit ≈ one chunk (30–60 KB) + manifest (~20 KB) instead of 17–26 MB per autosave; first open ≈ 17–26 MB, reopen on the same device ≈ manifest + changed chunks.
2. **Summaries at save time.** Compute fixture/group counts, the preview layout (≤ 400 fixtures) and the share patch when the snapshot is saved (in the function, from the uploaded head + chunks, or sent by the client) and store them in columns; the version history and share page then never read the full JSON, and the plain-JSON limit can go.
3. **Cheaper transport and loading.** Accept `Content-Encoding: gzip` in `_shared/http.ts` (`DecompressionStream`) for every body; let `load-project` take `{ snapshotOnly: true }` (tail through the paged `pull-changes`); compaction stays client-side (autosave after edits) because replay needs the command registry.

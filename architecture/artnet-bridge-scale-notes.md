# Art-Net bridge at 1,000,000 channels — change proposal

Target: ~1,960 universes from the engine every 16 ms → the bridge sends ~1,960 ArtDmx at up to 44 Hz each
≈ **86–88k ArtDmx/s, ~46 MB/s of UDP payload** (530 B per packet). This note audits the bridge
(`pixelmapper-hardware`, pinned rev `8bb49dd` in `src-tauri/Cargo.toml`) for that load and proposes changes
for that repo. Paths below are relative to its `crates/`. Nothing here is changed in the bridge itself.

## Audit (pinned rev `8bb49dd`)

| Claim | Verdict | Where |
| --- | --- | --- |
| One `try_send_to` syscall per ArtDmx | **true** | `pixelmapper-net/src/controller/mod.rs:710-725` (`try_send_dmx`), called per frame by `pmnet-bridge/src/backend/pixelmapper_net/mod.rs:1131-1143` (`send_dmx`) |
| Plus per packet: a mutex lock + `HashMap` entry for the sequence, two `Vec` allocations | true | `controller/mod.rs:719-722` (`dmx_seq_to`), `:861-876` (`dmx_data` copies the slots), `pixelmapper-net/src/artnet.rs:744-755` (`ArtDmx::encode`) |
| `SO_SNDBUF` never enlarged | **true** | `pixelmapper-net/src/controller/net.rs:173-186` (`bind_socket`: reuse, broadcast, non-blocking only) |
| No config option for socket buffers | **true** | `ControllerConfig` `controller/mod.rs:94-128`, `BackendConfig` `backend/pixelmapper_net/mod.rs:69-80`, `BridgeConfig` `bridge/mod.rs:66-86`, `serve` flags `pmnet-bridge/src/cli.rs:20-48`. So `src-tauri/src/artnet.rs` has nothing to set. |
| Dropped ArtDmx logged only at trace level, not counted | **true** | `backend/pixelmapper_net/mod.rs:1141`; `bridgeStatus.udp` has only `bound/port/error` (`protocol/model.rs:29-36`) |
| After the first `WouldBlock` the rest of the batch is dropped without a syscall | **true** (tokio) | `try_send_to` = `registration().try_io(WRITABLE, …)`; on `WouldBlock` the readiness is cleared and later calls return `WouldBlock` until the reactor sees the socket writable again (tokio 1.53 `net/udp.rs:1272`, `runtime/io/registration.rs:183-202`). `send_batch` runs synchronously in the session task (`bridge/session.rs:709-720`), so the reactor cannot re-arm mid-batch. |
| No change detection | **true** | `bridge/dmx.rs:120-145` sends every entry the rate limit allows, equal data or not |
| WebSocket limit 4 MiB | **true, fine** | `server/mod.rs:82` (`4 << 20`), applied as message *and* frame limit `server/ws.rs:57-59`. A set of 1,960 full universes is 6 + 1,960 × 516 = 1,011,366 B (limit ≈ 8,100 universes per set). `count` and route ids are u16 (`protocol/frame.rs:62-101`), so ≤ 65,535 routes. |
| `4003 client too slow` for frame sets | **false** | 4003 is only the *outbound* (bridge → app) queue of 1,024 messages (`bridge/outbound.rs:66-80`). Inbound binary goes through a 16-message channel that applies backpressure (`bridge/session.rs:49`), never a close. The native sink's latest-wins slot (`src-tauri/src/engine/sinks/artnet_link.rs`) absorbs that backpressure. |
| A timer / task per route | **false** | One task per session (`bridge/session.rs:198-240`) with one `sleep_until(router.next_deadline())`. Rate limit + 1 s refresh are state per route in one `HashMap<u16, Route>` (`bridge/dmx.rs:67-70`); `next_deadline` (`:173-187`) and `poll_due` (`:149-170`) are O(routes) per wake-up: ~100 wake-ups/s × 2,000 routes = 200k cheap visits/s. |
| Per-node RefreshRate limiter | true, per route | `interval_for_rate` (`bridge/dmx.rs:16-23`, 0 and `ip` routes → 44 Hz), looked up per entry under one `mirror.read()` per set (`bridge/session.rs:693-702`). With a 16 ms tick every route ends up on the same 22.7 ms grid, so the bridge emits **one burst of ~1,960 packets every ~23 ms**. |
| `dmxRoutes` with 2,000 routes is expensive | false | JSON parse (~150 KB) + `validate_routes` O(n · interfaces) with a `HashSet` (`bridge/validate.rs:187-225`) + `set_routes` O(n) (`bridge/dmx.rs:93-115`); sub-millisecond-to-ms, only when the table changes. |
| Parsing a frame set is expensive | false | `decode_frame_set` is one pass, one `Vec` of 1,960 entries, zero-copy `Bytes` slices (`protocol/frame.rs:62-101`). `DmxTarget::Node` clones a `String` per sent frame (`bridge/dmx.rs:51-57`); `send_dmx` builds a `Vec` of destinations under the node-table lock (`backend/pixelmapper_net/mod.rs:1123-1132`). |

## Proposed changes (bridge repo)

1. **Socket buffer.** `bind_socket` (`controller/net.rs`): `s.set_send_buffer_size(cfg.send_buffer)` with a new
   `ControllerConfig::send_buffer` (default 4 MiB; ≥ one burst of 1,960 × ~560 B ≈ 1.1 MB, 4–8 MiB leaves room for
   two). Also a receive buffer of ~1 MiB (ArtPollReply/RDM bursts from many nodes). Expose as `serve
   --udp-send-buffer`. Linux caps at `net.core.wmem_max` (often 208 KiB): log the effective size
   (`send_buffer_size()`) in `bridgeStatus`. Effect: removes `WouldBlock` drops caused by bursts on Linux;
   on macOS UDP is not queued in `SO_SNDBUF` (`ENOBUFS` from the interface queue instead), so pacing (3.) matters more.
2. **Count drops.** Count `WouldBlock`/`ENOBUFS` per destination in `send_dmx` and add `udp: { sent, dropped,
   lastDropAt }` to `bridgeStatus` (rate-limited event, e.g. on change at most 1/s). Keep the trace line. Effect:
   the app can show "network overloaded" instead of silent flicker; the scale test can assert on it.
3. **Pacing instead of bursts.** In `DmxRouter`, spread routes over the interval: give each route a phase
   (`route_index * interval / routes`), or drain a batch in chunks of e.g. 256 packets with a `yield_now()` between
   them (lets the tokio reactor re-arm writability, fixes the "rest of batch dropped" effect). Constraint: when the
   set asked for **ArtSync, all universes of that frame must be sent before the ArtSync** — pacing must stay
   within one frame per sync group (finish the frame, then sync), never interleave two frames' data before one sync.
   Without ArtSync per-route phases are free.
4. **Batch the syscalls.** Linux: `sendmmsg` (via `libc`/`nix`, or `quinn-udp`'s batched send) with 64–256
   datagrams per call → ~10–30× fewer syscalls (88k → ~1k syscalls/s). macOS has no `sendmmsg`
   (`sendmsg_x` is private): keep per-packet `sendto` but drop the per-packet overhead (5.).
5. **Cheaper per packet.** `try_send_dmx`: encode into a reused buffer (no `dmx_data` copy + `encode` `Vec`), take
   the sequence state lock once per batch (`try_send_dmx_batch(&[(dest, pa, &[u8])], physical)`), resolve
   destinations once per batch (already done), use `Arc<str>`/an index for `NodeId` in `DmxTarget`.
6. **Change detection — only as Art-Net allows.** Art-Net 4 lets a controller send an unchanged universe less
   often, but it must keep refreshing each universe (≥ 1 Hz; the bridge's 1 s idle refresh already does this,
   `bridge/dmx.rs:161-166`) and node failsafe (~4 s) must never trigger. Proposal: if an entry's data equals the
   route's `last` (`Bytes` compare, 512 B), treat it as "no new data" (keep the 1 s refresh) — **only for sets
   without ArtSync**. With ArtSync a node outputs only universes received since the last sync, so every universe
   of a synced frame must be sent. Effect: static shows drop to ~1,960 packets/s; animated pixels gain nothing.
7. **Burst-aware ArtSync.** `try_send_sync` should only follow a batch whose ArtDmx all went out; if any was
   dropped, skip or delay the sync (a sync after a partial frame tears the output).

## What helps on our side of the API

- Keep the native sink's **latest-wins slot** (no queueing of frame sets) — backpressure from the bridge then
  only skips frames, never delays them.
- **Send only changed universes in a frame set when `sync` is off** (the bridge refreshes idle routes every 1 s):
  cuts frame-set size and bridge work for static parts of the show. Not with `sync: true` (see 6.).
- **Avoid rendering faster than the node rate** for Art-Net-only output, or align: frame sets at 62.5 Hz are
  coalesced to 44 Hz anyway (1/3 of the sets' data is discarded after being copied).
- Prefer node routes over `ip` routes where the node reports a lower `RefreshRate` (the limiter follows it).
- Spread universes over several nodes/NICs; one gigabit link carries ~88k × 572 B ≈ 400 Mbit/s plus bursts.

## Measured (loopback)

M-series Mac, macOS loopback, release builds, machine shared with other heavy builds (load average 35–90),
listener with an 8 MiB `SO_RCVBUF`; losses = ArtDmx sequence gaps (the bridge increments the sequence before
`try_send_to`, so sender drops show up too).

- **Native path** (`src-tauri/src/engine/tests/artnet_scale_e2e.rs`, opt-in: `cargo test --manifest-path
  src-tauri/Cargo.toml --release -- --ignored artnet_scale --nocapture`; engine thread → native sink →
  in-process bridge → `PixelmapperNetBackend` → 1,960 `ip` routes to one loopback listener via `node_port`, no port
  6454 needed). 1,960 universes × 510 channels, 17 s window, 3 runs: **39.7 / 40.7 / 40.2 ArtDmx/s per
  universe** (min = p50 = max ± 0.1), 77.7–79.9k ArtDmx/s total, ArtSync 40/s, **0 lost**, max gap 122 / 41 / 35 ms
  (377 universes had one gap > 100 ms in the first, most loaded run), bursts of 1,960 packets taking **7.6–8.1 ms
  (p50)**, i.e. ~4 µs per `try_send_to` on the session task; engine frame interval p50 16.00 ms, p99 30.8 / 16.0 /
  16.0 ms, sink 62.5 sets/s, 0 slot drops. Earlier 10 s runs (timing incl. warm-up): 35.2–39.6/s, 0 lost, but
  gaps > 100 ms in all universes in one run while the engine overran (max 141 ms frame interval) under load.
  200 universes for comparison: 40.1/s, bursts 0.87 ms.
- **WebSocket path** (`pmnet-bridge serve` built from the pinned rev, Bun client sending the 1,011,366-byte frame
  set every 16 ms with `sync`, native listener): 1,960 universes 34.3–37.7/s per universe, 67–74k/s total, 0 lost;
  1,000 universes 36.7/s; 100 universes 40.6/s. The per-route rate falls with the route count because the
  synchronous batch send delays the session loop (next frame set / deadline handled late) — another reason for
  chunked sends (3.).
- Not covered: a real NIC (where `SO_SNDBUF`, `ENOBUFS`/`WouldBlock` and the 1 Gbit/s link apply), Linux, and
  real nodes. On loopback nothing was dropped, so items 1, 2, 4 are untested here.

## Scheduling of the session task (native engine, `perf/million-channels`)

The bridge runs a session's DMX routing and sending inside the session task that `Bridge::connect` spawns with
`tokio::spawn` (`bridge/session.rs:154`), i.e. on whatever runtime the caller is on. With real-time render workers
in the desktop engine, that task on Tauri's default-QoS runtime lost its cores: 23–39 ArtDmx/s per universe instead
of 41 (performance-baseline.md → *Real-time pool without starving Art-Net*). **Fixed on our side** without touching
the bridge: the engine opens its session from its own real-time output thread (`src-tauri/src/engine/sinks/
output_runtime.rs`), so the session task lands there. Cost measured there: one burst of 1,960 ArtDmx = 7.9 ms p50
(10.7 max) of one core every 22.7 ms, ~30 % of a core (≈ 4 µs per packet incl. routing, sequence lock, two
allocations and the syscall).

Proposals for the bridge repo (none needed for 1M on loopback today):
8. **Document (or make explicit) where the session task runs**, e.g. `Bridge::connect_on(handle, info)`, so an
   embedder can choose the runtime deliberately instead of relying on `tokio::spawn`'s context.
9. **Cut the per-packet cost** (items 4–5 above): at ~4 µs per ArtDmx the burst is the single largest block of
   real-time CPU after rendering; a reused encode buffer and one sequence lock per batch would roughly halve it on
   macOS (no `sendmmsg`), which shortens the time the output thread holds a core at real-time priority.

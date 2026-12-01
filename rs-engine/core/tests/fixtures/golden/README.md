# Golden frames

Recorded final DMX frames (`dmx_buffer` / `get_dmx_view()`, i.e. after range
remap, intensity, overrides and highlight) of the engine **as it behaved when
they were recorded**. They are the safety net for performance work: packet
formats, the render loop, caching and threading may change freely, the output
bytes may not.

The scenarios are defined above the wire format, so a packet format change
does not touch them:

| Side | Scenarios | Packets | Engine | Files |
|------|-----------|---------|--------|-------|
| TS | `app/utils/engine/golden-frames.test.ts` + `app/utils/engine/golden/scenarios-{chasers,effects,modifiers,output}.ts`: app model objects (`Fixture`, `Effect`, `ModifierInstance`, intensity levels, overrides, highlight) and a time line of engine calls | built by the real builders (`binary-encoder.ts`, `intensity.ts`, `overrides.ts`, `highlight-overlay.ts`) on every run | the WASM engine (`rs-engine/core/pkg`) + JS plugin bridge | `ts/*.json` |
| Rust | `rs-engine/core/tests/golden.rs` (harness) + `tests/golden/{chasers,effects,modifiers,output}.rs`: built through the public Rust API (`sync_layout`, `sync_channels`, `sync_effects`, `sync_modifiers`, `set_intensity`, `output.*`, tempo calls) | none | native `EffectEngine`, plugins through `WasmtimeRuntime` | `rust/*.json` |

If a later change renames or reshapes a public API the Rust scenarios use
(e.g. `head_index: u16` → `u32`), adapt the scenario code mechanically; the
recorded files stay as they are.

The parity fixtures (`../parity/`) are a different net: they pin native ==
WASM for the same recorded packets and must be regenerated (`bun run
gen:parity`) after a packet format change. Regenerating them is only safe while
the golden frames here still pass unchanged.

## Plugins

- `plugins/<hex>.wasm`: copies of the bundled built-ins the scenarios use
  (verify mode never reads `public/plugins`).
- `plugin-params.json`: per built-in its alias, hash, signature, manifest
  output mode and the encoded default param vector (`encodeParams`), so the
  Rust side runs the same plugin instances without the TS model.
- `probe.wat` / `probe.wasm`: a deterministic test-only plugin (any
  signature) whose output depends on almost every sample / context field;
  it covers what no built-in has (panTilt, every output × blend mode).

## File format

```jsonc
{
  "source": "ts",              // or "rust"
  "scenarios": [{
    "name": "chaser-pingpong",
    "description": "…",
    "frames": [                 // the recorded sample of rendered frames
      { "t": 1250, "len": 512, "dmx": "00ff80…" },   // bytes 0..last non-zero, hex
      { "t": 1266, "len": 1024, "fnv": "a1b2…" }     // large frames: FNV-1a 64 of all `len` bytes
    ],
    "digest": "0123456789abcdef", // FNV-1a 64 over every rendered frame (u32 LE length + bytes each)
    "rendered": 250               // Rust files only: number of rendered frames (informational)
  }]
}
```

- `t` is the engine time passed to `render` (ms since the clock epoch). A
  scenario may render more frames than it records; `digest` covers all of them.
- A frame is stored as readable hex when its bytes up to the last non-zero
  byte are at most 1024; otherwise as `fnv`.
- FNV-1a 64: offset `0xcbf29ce484222325`, prime `0x100000001b3`, lowercase hex
  (16 digits).

## Commands

```bash
bun run build:wasm                                             # TS side needs a current core pkg
bunx vitest run app/utils/engine/golden-frames.test.ts        # verify TS goldens
cd rs-engine && cargo test --test golden                      # verify Rust goldens without plugins
cd rs-engine && cargo test --features native-runtime --test golden   # … including the modifier group
```

Related nets: `tests/scale.rs` (every channel of a 10k / 1M "own value per
pixel" rig equals its programmed value or the per-channel chaser reference)
and `tests/parity.rs` (native == WASM on the recorded parity packets).

## Regenerating — only for intended behaviour changes

Regenerating rewrites the expected frames from whatever the code does now, so
it silently accepts any change. **Only regenerate when a behaviour change is
intended** (and say so in the commit). A performance change, a packet format
change or a refactor must pass against the existing files unchanged.

```bash
PM_WRITE_GOLDEN=1 bunx vitest run app/utils/engine/golden-frames.test.ts       # ts/*.json, plugins/, plugin-params.json
cd rs-engine && PM_WRITE_GOLDEN=1 cargo test --features native-runtime --test golden   # rust/*.json, probe.wasm
```

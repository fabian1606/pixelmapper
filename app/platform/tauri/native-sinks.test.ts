// @vitest-environment node
/**
 * Which sink specs the native engine host runs (mirror of
 * `NATIVE_SINK_KINDS` in `src-tauri/src/engine/sinks/mod.rs`).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { OutputSinkSpec } from '@pixelmapper/extension-api';
import { isNativeSinkSpec, NATIVE_SINK_KINDS } from './native-sinks';

describe('native sink kinds', () => {
  it('mirror the Rust constant', () => {
    const rust = readFileSync(new URL('../../../src-tauri/src/engine/sinks/mod.rs', import.meta.url), 'utf8');
    const line = /pub const NATIVE_SINK_KINDS[^=]*= &\[(.*)\];/.exec(rust)?.[1] ?? '';
    const pairs = [...line.matchAll(/\("([\w-]+)", "([\w-]+)"\)/g)].map(m => [m[1], m[2]]);
    expect(pairs).toEqual(NATIVE_SINK_KINDS.map(p => [...p]));
  });

  it('accept in-process Art-Net and serial ESP on native ports only', () => {
    const artnet = (transport: 'in-process' | 'websocket'): OutputSinkSpec => ({
      kind: 'artnet',
      bridge: transport === 'in-process' ? { transport } : { transport, url: 'ws://localhost:4848' },
      routes: [],
      sync: true,
    });
    expect(isNativeSinkSpec(artnet('in-process'))).toBe(true);
    expect(isNativeSinkSpec(artnet('websocket'))).toBe(false);
    expect(isNativeSinkSpec({ kind: 'serial-esp', encoding: 'esp-dmx', portToken: 'native-serial:3', universes: [1] })).toBe(true);
    expect(isNativeSinkSpec({ kind: 'serial-esp', encoding: 'esp-color', portToken: 'native-serial:4', channels: { r: 0, g: 1, b: 2, dimmer: -1 }, heartbeatMs: 1000 })).toBe(true);
    // A web connection's token cannot be resolved natively.
    expect(isNativeSinkSpec({ kind: 'serial-esp', encoding: 'esp-dmx', portToken: 'esp-1#1', universes: [1] })).toBe(false);
    expect(isNativeSinkSpec({ kind: 'ws-frames', url: 'ws://node/ws', encoding: 'esp-pixels', slots: [] })).toBe(false);
  });
});

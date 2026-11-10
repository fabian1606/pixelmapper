/**
 * Output sinks the native engine host runs (ADR 0005 P5/P6).
 *
 * Mirror of `NATIVE_SINK_KINDS` in `src-tauri/src/engine/sinks/mod.rs`
 * (keep both in sync). The desktop engine host hands only these specs to
 * `engine_set_sinks`; every other connector stays on the legacy path
 * (frames from previews). Not native:
 * - `artnet` over a WebSocket bridge (the desktop app has the built-in one);
 * - `ws-frames`: the strip node firmware feeds all WebSocket clients into
 *   one shared parser, so a native client next to the connector's own socket
 *   could corrupt frames.
 * `serial-esp` additionally needs a native port token (`native-serial:<handle>`,
 * `SerialConnection.portToken` of the Tauri serial API).
 */
import type { OutputSinkSpec } from '@pixelmapper/extension-api';
import { NATIVE_PORT_TOKEN_PREFIX } from './serial';

/** `[kind, variant]`: variant = Art-Net bridge `transport` or ESP `encoding`. */
export const NATIVE_SINK_KINDS: readonly (readonly [OutputSinkSpec['kind'], string])[] = [
  ['artnet', 'in-process'],
  ['serial-esp', 'esp-dmx'],
  ['serial-esp', 'esp-color'],
];

/** The variant of a spec as listed in `NATIVE_SINK_KINDS`. */
function variantOf(spec: OutputSinkSpec): string {
  switch (spec.kind) {
    case 'artnet': return spec.bridge.transport;
    case 'ws-frames':
    case 'serial-esp': return spec.encoding;
  }
}

/** True when the native engine host runs `spec` (else: legacy path). */
export function isNativeSinkSpec(spec: OutputSinkSpec): boolean {
  const variant = variantOf(spec);
  if (!NATIVE_SINK_KINDS.some(([k, v]) => k === spec.kind && v === variant)) return false;
  return spec.kind !== 'serial-esp' || spec.portToken.startsWith(NATIVE_PORT_TOKEN_PREFIX);
}

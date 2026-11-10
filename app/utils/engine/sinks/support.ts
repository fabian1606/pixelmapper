/**
 * Which output sinks the web engine host runs in its worker (ADR 0005 D5,
 * P3), and the socket URL each one sends to. Kept free of worker code so
 * the main thread can import it (`WorkerEngineHost.supportsSink`).
 *
 * - `artnet` over a WebSocket bridge (`pmnet-bridge serve`): yes.
 *   Over the in-process bridge (desktop app): no — the WebView worker has
 *   no access to it; the legacy path keeps serving it until the native
 *   engine host (P5) runs it.
 * - `ws-frames` (ESP strip nodes): yes.
 * - `serial-esp`: no (ADR 0005 O1: a transferred `port.writable` still
 *   writes on the main thread's event loop, so it would gain nothing).
 */
import type { OutputSinkSpec } from '@pixelmapper/extension-api';

/** True when the worker executes this sink (else the connector stays on the legacy path). */
export function workerSupportsSink(spec: OutputSinkSpec): boolean {
  if (spec.kind === 'artnet') return spec.bridge.transport === 'websocket';
  return spec.kind === 'ws-frames';
}

/** WebSocket URL a worker sink sends to ('' for kinds without one). */
export function sinkSocketUrl(spec: OutputSinkSpec): string {
  if (spec.kind === 'artnet') return spec.bridge.transport === 'websocket' ? spec.bridge.url : '';
  if (spec.kind === 'ws-frames') return spec.url;
  return '';
}

/**
 * Engine capability of the web platform (ADR 0005 D4, ADR 0003 D7):
 * `rs-engine-core` as WASM in a Web Worker. The Tauri platform has its own
 * native host (`app/platform/tauri/engine.ts`, ADR 0005 P5).
 */
import type { EngineHost } from '../../utils/engine/engine-host';
import { WorkerEngineHost } from '../../utils/engine/worker-engine-host';

/** Creates the engine host of this platform (one per app; the engine store owns it). */
export function createWebEngineHost(): EngineHost {
  return new WorkerEngineHost();
}

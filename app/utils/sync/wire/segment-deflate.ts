import { yieldTask } from '~/utils/sync/snapshot-doc/yield-task';
import { deflateSegmentText, type DeflateRequest, type DeflateResponse } from './segment-deflate-core';

/**
 * Off-main-thread compression of compact-snapshot scene segments.
 *
 * The first server snapshot of a session compresses the whole scene (1M
 * channels: ~150 segments of ≤ 1 MB, seconds of deflate in total, each
 * segment a long task of 50–500 ms on the main thread). Segments now go to a
 * dedicated worker running the same fflate code (`segment-deflate-core.ts`,
 * identical bytes); the main thread only posts the text and receives the
 * base64. Without `Worker` (tests, SSR) or after a worker failure, segments
 * are compressed inline, one per task as before.
 */

// ── Worker ───────────────────────────────────────────────────────────────────

/** The part of `Worker` used here (tests inject a fake through `globalThis.Worker`). */
interface DeflateWorkerLike {
  postMessage(message: DeflateRequest): void;
  terminate(): void;
  onmessage: ((e: MessageEvent<DeflateResponse>) => void) | null;
  onerror: ((e: unknown) => void) | null;
}

let worker: DeflateWorkerLike | null = null;
/** The worker failed once: compress inline from now on. */
let workerBroken = false;
let nextId = 1;
/** Answers awaited from the worker, by request id. */
const waiting = new Map<number, { resolve: (encoded: string) => void; reject: (err: Error) => void }>();

/** The deflate worker (created on first use), or null when unavailable. */
function deflateWorker(): DeflateWorkerLike | null {
  if (worker || workerBroken) return worker;
  if (typeof Worker === 'undefined') return null;
  try {
    // The literal `new URL` lets Vite bundle the worker.
    worker = new Worker(new URL('./segment-deflate-worker.ts', import.meta.url), { type: 'module' }) as unknown as DeflateWorkerLike;
  }
  catch (err) {
    console.warn('[sync] deflate worker unavailable, compressing on the main thread:', err);
    workerBroken = true;
    return null;
  }
  worker.onmessage = (e) => {
    const { id, encoded, error } = e.data;
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    if (encoded !== undefined) w.resolve(encoded);
    else w.reject(new Error(error ?? 'deflate failed'));
  };
  worker.onerror = (err) => {
    // A broken worker (e.g. failed to load): every waiting segment and all
    // later ones are compressed inline.
    console.warn('[sync] deflate worker failed, compressing on the main thread:', err);
    disposeWorker(true);
  };
  return worker;
}

/** Terminates the worker; `broken` = no new one (inline from now on). */
function disposeWorker(broken: boolean): void {
  worker?.terminate();
  worker = null;
  if (broken) workerBroken = true;
  const pending = [...waiting.values()];
  waiting.clear();
  for (const w of pending) w.reject(new Error('deflate worker gone'));
}

// ── API ──────────────────────────────────────────────────────────────────────

/** Inline compression, one segment per task (the fallback). */
async function deflateInline(text: string): Promise<string> {
  const encoded = deflateSegmentText(text);
  await yieldTask();
  return encoded;
}

/**
 * Base64 raw deflate of a segment text: in the worker when available (the
 * main thread stays free), else inline after which the caller's task ends.
 */
export function deflateSegment(text: string): Promise<string> {
  const w = deflateWorker();
  if (!w) return deflateInline(text);
  const id = nextId++;
  return new Promise<string>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    w.postMessage({ id, text });
  }).catch(() => deflateInline(text));
}

/** True when segments are compressed in a worker (tests). */
export function deflatesInWorker(): boolean {
  return deflateWorker() !== null;
}

/** Drops the worker and the failure flag (tests). */
export function resetSegmentDeflate(): void {
  disposeWorker(false);
  workerBroken = false;
}

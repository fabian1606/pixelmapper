import { deflateSync } from 'fflate';
import { bytesToBase64 } from './base64';

/**
 * Compression of one compact-snapshot scene segment (`scene-segments.ts`):
 * raw deflate (fflate, level 6) of the segment's UTF-8 text, as base64.
 * Shared by the deflate worker (`segment-deflate-worker.ts`) and the
 * main-thread fallback, so both produce the same bytes.
 */

/** Deflate level of segments (fflate default). */
export const SEGMENT_DEFLATE_LEVEL = 6;

/** Base64 of the raw deflate of `text` (UTF-8). */
export function deflateSegmentText(text: string): string {
  return bytesToBase64(deflateSync(new TextEncoder().encode(text), { level: SEGMENT_DEFLATE_LEVEL }));
}

/** Request to the deflate worker. */
export interface DeflateRequest {
  id: number;
  text: string;
}

/** Answer of the deflate worker (`error` when compressing threw). */
export interface DeflateResponse {
  id: number;
  encoded?: string;
  error?: string;
}

/** The worker's message handler (exported for tests with a fake worker). */
export function handleDeflateRequest(req: DeflateRequest): DeflateResponse {
  try {
    return { id: req.id, encoded: deflateSegmentText(req.text) };
  }
  catch (err) {
    return { id: req.id, error: String(err) };
  }
}

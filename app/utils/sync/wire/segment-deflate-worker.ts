/**
 * Worker that compresses compact-snapshot scene segments off the main
 * thread (`segment-deflate.ts`): one answer per request, in order.
 */
import { handleDeflateRequest, type DeflateRequest } from './segment-deflate-core';

self.onmessage = (e: MessageEvent<DeflateRequest>) => {
  (self as unknown as Worker).postMessage(handleDeflateRequest(e.data));
};

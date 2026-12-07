import { reportNetworkSuccess } from '~/utils/sync/connectivity';
import type { RemoteClient } from '~/utils/sync/remote-api-invoke';
import { loadProject, parseLoadFields } from '~/utils/sync/remote-api';
import type { LoadProjectResult, RemoteResult } from '~/utils/sync/remote-api-types';
import { LoadBodyReader } from '~/utils/sync/snapshot-doc/load-stream';
import { SLICE_MS, yieldTask } from '~/utils/sync/snapshot-doc/yield-task';
import { docFromSnapshot, type SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { expandCompactDoc } from '~/utils/sync/wire/snapshot-codec';

/**
 * `load-project` read as a stream (first open of a cloud project).
 *
 * `functions.invoke` parses the whole response body at once: at 1M
 * channels (~450 MB of JSON) its object graph next to the text crashed the
 * tab. Here the body is read chunk by chunk and turned into the project's
 * `SnapshotDoc` one scene node at a time (`load-stream.ts`), with the same
 * request (functions URL, headers, the client's authenticated fetch).
 * Error responses, non-JSON bodies and clients without that fetch (tests)
 * take the regular `invoke` path, so errors are classified as before.
 */

/** `load-project` with the snapshot as a doc. */
export interface LoadProjectDocResult extends Omit<LoadProjectResult, 'snapshot'> {
  doc: SnapshotDoc | null;
}

/** The raw request parts of a supabase-js `FunctionsClient`. */
interface RawFunctions {
  url: string;
  headers: Record<string, string>;
  fetch: typeof fetch;
}

/** Raw parts of `client.functions`, or null when the client does not expose them (mocks). */
function rawFunctions(client: RemoteClient): RawFunctions | null {
  const f = client.functions as unknown as Partial<RawFunctions>;
  if (typeof f.url !== 'string' || typeof f.fetch !== 'function' || !f.headers || typeof f.headers !== 'object') return null;
  return f as RawFunctions;
}

/** Characters fed to the reader at once (a local server may deliver huge chunks). */
const FEED_CHARS = 1 << 18;

/**
 * Reads a JSON response body through the streaming reader, yielding to the
 * event loop every `SLICE_MS` so the open stays responsive.
 */
async function readBody(body: ReadableStream<Uint8Array>): Promise<ReturnType<LoadBodyReader['finish']>> {
  const reader = new LoadBodyReader();
  const decoder = new TextDecoder();
  const stream = body.getReader();
  let sliceStart = performance.now();
  const feed = async (text: string) => {
    for (let i = 0; i < text.length; i += FEED_CHARS) {
      reader.push(text.length <= FEED_CHARS ? text : text.slice(i, i + FEED_CHARS));
      if (performance.now() - sliceStart > SLICE_MS) {
        await yieldTask();
        sliceStart = performance.now();
      }
    }
  };
  for (;;) {
    const { done, value } = await stream.read();
    if (done) break;
    await feed(decoder.decode(value, { stream: true }));
  }
  await feed(decoder.decode());
  return reader.finish();
}

/** Streamed request; null when the regular path must answer instead. */
async function loadStreamed(raw: RawFunctions, projectId: string): Promise<RemoteResult<LoadProjectDocResult> | null> {
  let res: Response;
  try {
    res = await raw.fetch(`${raw.url}/load-project`, {
      method: 'POST',
      headers: { ...raw.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId }),
    });
  }
  catch {
    // Network failure: `invoke` reports and classifies it.
    return null;
  }
  const type = (res.headers.get('Content-Type') ?? 'text/plain').split(';')[0]!.trim();
  if (!res.ok || type !== 'application/json' || !res.body) {
    void res.body?.cancel().catch(() => {});
    return null;
  }
  reportNetworkSuccess();
  let body: ReturnType<LoadBodyReader['finish']>;
  try {
    body = await readBody(res.body);
    // A compact snapshot (`wire/snapshot-codec.ts`) carries its scene compressed.
    if (body.doc) body = { ...body, doc: await expandCompactDoc(body.doc) };
  }
  catch (err) {
    return { ok: false, error: { kind: 'invalid-response', status: 200, message: 'unexpected response from load-project', retryable: false, cause: err } };
  }
  const fields = parseLoadFields(body.fields);
  if (!fields) {
    return { ok: false, error: { kind: 'invalid-response', status: 200, message: 'unexpected response from load-project', retryable: false, cause: body.fields } };
  }
  return { ok: true, data: { doc: body.doc, ...fields } };
}

/** Latest snapshot (as a doc) plus the change tail after it. */
export async function loadProjectDoc(client: RemoteClient, projectId: string): Promise<RemoteResult<LoadProjectDocResult>> {
  const raw = rawFunctions(client);
  const streamed = raw ? await loadStreamed(raw, projectId) : null;
  if (streamed) return streamed;
  const res = await loadProject(client, projectId);
  if (!res.ok) return res;
  const { snapshot, ...fields } = res.data;
  let doc: SnapshotDoc | null = null;
  try {
    doc = snapshot ? await expandCompactDoc(docFromSnapshot(snapshot)) : null;
  }
  catch (err) {
    return { ok: false, error: { kind: 'invalid-response', status: 200, message: 'unexpected response from load-project', retryable: false, cause: err } };
  }
  return { ok: true, data: { doc, ...fields } };
}

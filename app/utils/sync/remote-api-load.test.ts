/**
 * `loadProjectDoc`: streams the `load-project` body through the client's
 * raw fetch (same doc as the whole-body parse); errors, non-JSON bodies and
 * mock clients without a raw fetch take the regular `invoke` path.
 */
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { serializeProject } from '~/utils/engine/serialize';
import { buildScaleProject } from '~/utils/engine/scale-project';
import { docFromSnapshot } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { loadProjectDoc } from './remote-api-load';

const snapshot = serializeProject(buildScaleProject('pixels', 3000), [], {}, []);
const body = { snapshotSequence: 4, latestSequence: 5, tail: [{ sequence_number: 5, change_id: 'c5', user_id: 'u', command_type: 'Rename', payload: { a: 1 }, created_at: '2026-01-01T00:00:00Z' }], snapshot };

/** A response streaming `text` in small chunks. */
function streamed(text: string, init: ResponseInit = { headers: { 'Content-Type': 'application/json; charset=utf-8' } }): Response {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.length) { c.close(); return; }
      c.enqueue(bytes.subarray(at, at += 7777));
    },
  }), init);
}

describe('loadProjectDoc', () => {
  it('streams the body into the same doc and fields as invoke', async () => {
    const fetch = vi.fn(async () => streamed(JSON.stringify(body)));
    const invoke = vi.fn(async () => ({ data: body, error: null }));
    const client = { functions: { url: 'https://x/functions/v1', headers: { 'X-Client-Info': 't' }, fetch, invoke } };
    const res = await loadProjectDoc(client as never, 'p1');
    const viaInvoke = await loadProjectDoc({ functions: { invoke } } as never, 'p1');
    expect(fetch).toHaveBeenCalledWith('https://x/functions/v1/load-project', expect.objectContaining({ method: 'POST', body: JSON.stringify({ projectId: 'p1' }) }));
    expect(res.ok && viaInvoke.ok).toBe(true);
    if (!res.ok || !viaInvoke.ok) return;
    expect(res.data).toEqual(viaInvoke.data);
    expect(res.data.doc).toEqual(docFromSnapshot(snapshot));
    expect(res.data.tail.map(c => c.changeId)).toEqual(['c5']);
  });

  it('error responses and non-JSON bodies are answered by invoke', async () => {
    const invoke = vi.fn(async () => ({ data: null, error: { name: 'FunctionsHttpError', context: new Response('{}', { status: 403 }) } }));
    const fetch = vi.fn(async () => new Response('nope', { status: 403 }));
    const res = await loadProjectDoc({ functions: { url: 'u', headers: {}, fetch, invoke } } as never, 'p1');
    expect(invoke).toHaveBeenCalledOnce();
    expect(res.ok).toBe(false);
    const plain = vi.fn(async () => new Response('text', { headers: { 'Content-Type': 'text/plain' } }));
    const okInvoke = vi.fn(async () => ({ data: body, error: null }));
    const res2 = await loadProjectDoc({ functions: { url: 'u', headers: {}, fetch: plain, invoke: okInvoke } } as never, 'p1');
    expect(okInvoke).toHaveBeenCalledOnce();
    expect(res2.ok && res2.data.doc).toEqual(docFromSnapshot(snapshot));
  });

  it('a malformed streamed body is an invalid response', async () => {
    const fetch = vi.fn(async () => streamed('{"tail":[],"snapshot":{"sceneNodes":[{"id":1,}]}}'));
    const res = await loadProjectDoc({ functions: { url: 'u', headers: {}, fetch, invoke: vi.fn() } } as never, 'p1');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe('invalid-response');
  });
});

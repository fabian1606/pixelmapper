/**
 * Minimal in-memory stand-in for the Supabase backend (auth, REST, edge
 * functions) so the real Nuxt app can be driven headless without an account.
 * Semantics of the sync functions follow app/utils/sync/sync-test-server.ts.
 * Usage: bun stub-supabase.ts <port>
 * Opt-in: start it, then run the app with SUPABASE_URL=http://127.0.0.1:<port> SUPABASE_KEY=stub (no .env needed);
 * sign in on /auth/login with any e-mail/password. /__seed?id=&file= serves a snapshot JSON file via load-project.
 */

const PORT = Number(process.argv[2] ?? 3399);
const NOW = () => new Date().toISOString();

// ── Auth ─────────────────────────────────────────────────────────────────────

const USER = {
  id: '00000000-0000-4000-8000-000000000001',
  aud: 'authenticated',
  role: 'authenticated',
  email: 'e2e@example.test',
  email_confirmed_at: '2026-01-01T00:00:00Z',
  app_metadata: { provider: 'email', providers: ['email'] },
  user_metadata: { name: 'E2E' },
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

/** base64url of a string. */
function b64u(s: string): string {
  return Buffer.from(s).toString('base64url');
}

/** HS256-shaped token (signature is junk; HS256 makes supabase-js ask /user). */
function token(): string {
  const exp = Math.floor(Date.now() / 1000) + 3600 * 24;
  return `${b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ sub: USER.id, aud: 'authenticated', role: 'authenticated', email: USER.email, exp, iat: exp - 86400, session_id: 's1' }))}.c2ln`;
}

/** Session body of /token. */
function session() {
  return { access_token: token(), token_type: 'bearer', expires_in: 86400, expires_at: Math.floor(Date.now() / 1000) + 86400, refresh_token: 'refresh-e2e', user: USER };
}

// ── Sync state ───────────────────────────────────────────────────────────────

interface Row { project_id: string; sequence_number: number; change_id: string; user_id: string; command_type: string; payload: unknown; created_at: string }
interface Snap { id: string; project_id: string; sequence_number: number; label: string | null; snapshot: unknown; created_at: string }
const projects = new Map<string, Record<string, unknown>>();
const rows: Row[] = [];
const snaps: Snap[] = [];
let nextSeq = 1;
let nextSnap = 1;
/** Project id → snapshot JSON file served raw by load-project. */
const rawSnaps = new Map<string, string>();
const counts: Record<string, number> = {};

/** Highest sequence of a project. */
function latest(pid: string): number {
  return rows.filter(r => r.project_id === pid).reduce((m, r) => Math.max(m, r.sequence_number), 0);
}

/** Snapshot a load starts from. */
function latestSnap(pid: string): Snap | null {
  let best: Snap | null = null;
  for (const s of snaps) {
    if (s.project_id !== pid || s.label === 'before offline sync') continue;
    if (!best || s.sequence_number >= best.sequence_number) best = s;
  }
  return best;
}

/** Edge function dispatch. */
function fn(name: string, b: Record<string, any>): unknown {
  counts[name] = (counts[name] ?? 0) + 1;
  switch (name) {
    case 'create-project': {
      const id = b.id ?? crypto.randomUUID();
      const existing = projects.get(id);
      const p = existing ?? { id, name: b.name ?? 'Untitled', description: b.description ?? null, created_at: NOW(), updated_at: NOW(), owner_id: USER.id };
      projects.set(id, p);
      let meta = null;
      if (b.snapshot) {
        const s: Snap = { id: `snap-${nextSnap++}`, project_id: id, sequence_number: latest(id), label: b.snapshotLabel ?? null, snapshot: b.snapshot, created_at: NOW() };
        snaps.push(s);
        meta = { id: s.id, sequence_number: s.sequence_number, label: s.label, created_at: s.created_at };
      }
      return { ...p, created: !existing, snapshot: meta };
    }
    case 'get-projects':
      return [...projects.values()].map(p => ({ ...p, role: 'owner' }));
    case 'list-projects-sync':
      return { projects: [...projects.values()].map(p => ({ ...p, role: 'owner', owner_id: USER.id, latest_sequence: latest(p.id as string), latest_change_at: null, latest_snapshot_sequence: latestSnap(p.id as string)?.sequence_number ?? 0 })) };
    case 'rename-project': {
      const p = projects.get(b.projectId ?? b.id);
      if (p) p.name = b.name;
      return p ?? {};
    }
    case 'delete-project':
      projects.delete(b.projectId ?? b.id);
      return { ok: true };
    case 'load-project': {
      const s = latestSnap(b.projectId);
      const from = s?.sequence_number ?? 0;
      return { snapshot: s ? s.snapshot : null, snapshotSequence: from, tail: rows.filter(r => r.project_id === b.projectId && r.sequence_number > from), latestSequence: latest(b.projectId) };
    }
    case 'pull-changes': {
      const all = rows.filter(r => r.project_id === b.projectId && r.sequence_number > b.afterSequence);
      const page = all.slice(0, b.limit ?? 500);
      return { changes: page, hasMore: all.length > page.length, nextAfterSequence: page.length ? page[page.length - 1]!.sequence_number : b.afterSequence, latestSequence: latest(b.projectId), snapshotSequence: latestSnap(b.projectId)?.sequence_number ?? 0 };
    }
    case 'push-change': {
      const sequenceNumbers: number[] = [];
      const changeIds: string[] = [];
      for (const c of b.changes as Array<{ changeId: string; commandType: string; payload: unknown }>) {
        changeIds.push(c.changeId);
        let r = rows.find(x => x.project_id === b.projectId && x.change_id === c.changeId);
        if (!r) {
          r = { project_id: b.projectId, sequence_number: nextSeq++, change_id: c.changeId, user_id: USER.id, command_type: c.commandType, payload: c.payload, created_at: NOW() };
          rows.push(r);
        }
        sequenceNumbers.push(r.sequence_number);
      }
      return { sequenceNumbers, changeIds };
    }
    case 'save-snapshot': {
      const s: Snap = { id: `snap-${nextSnap++}`, project_id: b.projectId, sequence_number: b.sequenceNumber, label: b.label ?? null, snapshot: b.snapshot, created_at: NOW() };
      snaps.push(s);
      return { id: s.id, sequence_number: s.sequence_number, label: s.label, created_at: s.created_at };
    }
    case 'list-snapshots':
      return { snapshots: [], nextCursor: null };
    case 'get-collaborators':
      return [];
    default:
      return {};
  }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'Access-Control-Expose-Headers': '*',
};

/** JSON response with CORS. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

// ── Request log (`/__requests`, `?clear=1` empties it) ─────────────────────────

/** One handled request: path, request / response body bytes, handling time. */
interface LoggedRequest { at: string; method: string; path: string; reqBytes: number; resBytes: number; ms: number }
const requestLog: LoggedRequest[] = [];

Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',
  maxRequestBodySize: 1024 * 1024 * 1024,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/__requests') {
      const out = json(requestLog.slice());
      if (url.searchParams.get('clear') === '1') requestLog.length = 0;
      return out;
    }
    if (url.pathname.startsWith('/__') || req.method === 'OPTIONS') return handle(req);
    // Request bytes from the body itself (fetch bodies may come without content-length).
    const body = req.method === 'GET' || req.method === 'HEAD' ? null : new Uint8Array(await req.arrayBuffer());
    const t0 = performance.now();
    const res = await handle(new Request(req.url, { method: req.method, headers: req.headers, body }));
    const out = new Uint8Array(await res.arrayBuffer());
    requestLog.push({ at: NOW(), method: req.method, path: url.pathname, reqBytes: body?.byteLength ?? 0, resBytes: out.byteLength, ms: Math.round(performance.now() - t0) });
    return new Response(out, { status: res.status, headers: res.headers });
  },
});

/** The stub's routes (see the file header). */
async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;
  // Preflight: echo the requested headers. `*` does not cover `Authorization`
  // (Fetch spec); WebKit enforces that, Chromium-only runs never noticed.
  if (req.method === 'OPTIONS') {
    const asked = req.headers.get('access-control-request-headers');
    return new Response(null, { status: 204, headers: { ...CORS, ...(asked ? { 'Access-Control-Allow-Headers': asked } : {}) } });
  }
  // Seeds a project whose server snapshot is a JSON file on disk (raw text, spliced into load-project).
  if (p === '/__seed') {
    const id = url.searchParams.get('id')!;
    const file = url.searchParams.get('file')!;
    projects.set(id, { id, name: url.searchParams.get('name') ?? id, description: null, created_at: NOW(), updated_at: NOW(), owner_id: USER.id });
    rawSnaps.set(id, file);
    return json({ ok: true });
  }
  if (p === '/functions/v1/load-project' && req.method === 'POST') {
    const text = await req.text();
    const pid = JSON.parse(text).projectId as string;
    const file = rawSnaps.get(pid);
    if (file && !latestSnap(pid)) {
      counts['load-project(raw)'] = (counts['load-project(raw)'] ?? 0) + 1;
      const tail = JSON.stringify(rows.filter(r => r.project_id === pid));
      const body = `{"snapshotSequence":0,"latestSequence":${latest(pid)},"tail":${tail},"snapshot":${await Bun.file(file).text()}}`;
      return new Response(body, { headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
    return json(fn('load-project', JSON.parse(text)));
  }
  if (p === '/__stats') return json({ counts, projects: projects.size, rows: rows.length, snaps: snaps.map(s => ({ id: s.id, seq: s.sequence_number, label: s.label })) });
  if (p.startsWith('/auth/v1/token')) return json(session());
  if (p === '/auth/v1/user') return json(USER);
  if (p === '/auth/v1/logout') return new Response(null, { status: 204, headers: CORS });
  if (p.startsWith('/auth/v1/')) return json({});
  if (p.startsWith('/functions/v1/')) {
    const name = p.slice('/functions/v1/'.length);
    const text = await req.text();
    let body: Record<string, any> = {};
    try { body = text ? JSON.parse(text) : {}; } catch { /* keep empty */ }
    return json(fn(name, body));
  }
  if (p.startsWith('/rest/v1/')) {
    const single = (req.headers.get('accept') ?? '').includes('vnd.pgrst.object');
    return single ? json({ code: 'PGRST116', message: 'no rows' }, 406) : json([]);
  }
  return json({ error: 'not stubbed' }, 404);
}
console.log(`[stub-supabase] listening on ${PORT}`);

// @vitest-environment node
import { describe, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import { buildScaleProject, type ScaleShape } from '~/utils/engine/scale-project';
import { serializeNode, serializeProject } from '~/utils/engine/serialize';
import { docJsonParts, docFromSnapshot } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { makeFragment } from '~/utils/sync/snapshot-doc/fixture-fragment';
import { canonicalStringify } from '~/utils/sync/snapshot-doc/canonical-json';
import { clearSceneSegmentCache } from './scene-segments';
import { expandCompactDoc, snapshotWireBody } from './snapshot-codec';
import { jsonRoundTrip } from '~/utils/json-clone';
import { newUuid } from '~/utils/ids';
import { decodeChangePayload, encodeChangePayload } from './change-codec';

/**
 * Bytes on the wire per user action, plain JSON vs the wire codec (opt-in:
 * `PM_WIRE_BENCH=1 NODE_OPTIONS=--max-old-space-size=12000 bunx vitest run
 * app/utils/sync/wire/wire-bytes.bench.test.ts --silent=false`;
 * `PM_WIRE_CHANNELS` = comma list, default `30,100000,1000000`).
 *
 * Payloads are built the way the UI builds them: a colour change snapshots
 * every channel of the selected fixtures (`useChannelValueHistory`), a move
 * sends `fixture.drag` rows while dragging and one `MoveFixture` on release.
 * The request body is what `supabase.functions.invoke` sends:
 * `JSON.stringify({ projectId, changes: [{ changeId, commandType, payload }] })`,
 * uncompressed (browsers never compress request bodies).
 */

// ── Opt-in ───────────────────────────────────────────────────────────────────

const ENABLED = process.env.PM_WIRE_BENCH === '1';
const SIZES = (process.env.PM_WIRE_CHANNELS ?? '30,100000,1000000').split(',').map(Number);
const SHAPES: ScaleShape[] = process.env.PM_WIRE_SHAPE ? [process.env.PM_WIRE_SHAPE as ScaleShape] : ['strips', 'pixels'];

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Per-channel undo snapshot, as `createSnapshot` builds it. */
function snap(ch: Fixture['channels'][number]) {
  return { stepValues: [...ch.chaserConfig.stepValues], colorValue: ch.colorValue, chaserConfig: jsonRoundTrip(ch.chaserConfig) };
}

/** `SetChannelValues` payload of `edit` applied to every channel of `fixtures` (edit runs). */
function valuesPayload(fixtures: Fixture[], edit: (ch: Fixture['channels'][number], i: number) => void) {
  const changes: Array<{ fixtureId: string | number; channelIndex: number; before: unknown; after: unknown }> = [];
  for (const f of fixtures) {
    f.channels.forEach((ch, i) => {
      const before = snap(ch);
      edit(ch, i);
      changes.push({ fixtureId: f.id, channelIndex: i, before, after: snap(ch) });
    });
  }
  return { changes };
}

/** Request body length of one pushed change (null = larger than a JS string). */
function requestChars(type: string, payload: unknown): number | null {
  try {
    return JSON.stringify({ projectId: newUuid(), changes: [{ changeId: newUuid(), commandType: type, payload }] }).length;
  }
  catch { return null; }
}

/** Human-readable size. */
function size(n: number | null): string {
  if (n === null) return '> 512 MB (unsendable)';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ── Bench ────────────────────────────────────────────────────────────────────

describe.skipIf(!ENABLED)('wire bytes per action', () => {
  for (const channels of SIZES) {
    for (const shape of SHAPES) {
      it(`${shape}, ${channels} channels`, async () => {
        const fixtures = buildScaleProject(shape, channels);
        // Real projects use UUID fixture ids (worst case for compression).
        for (const f of fixtures) (f as { id: string | number }).id = newUuid();
        const rows: string[] = [];
        const measure = (name: string, type: string, payload: unknown) => {
          const plain = requestChars(type, payload);
          const t0 = performance.now();
          const wire = encodeChangePayload(type, payload);
          const tEnc = performance.now() - t0;
          const sent = requestChars(type, wire);
          const t1 = performance.now();
          decodeChangePayload(type, wire);
          const tDec = performance.now() - t1;
          rows.push(`| ${shape} ${channels} | ${name} | ${size(plain)} | ${size(sent)} | ${tEnc.toFixed(0)} / ${tDec.toFixed(0)} ms |`);
        };
        const pixelsPerFixture = shape === 'pixels' ? 1 : 170;
        const take = (pixels: number) => fixtures.slice(0, Math.max(1, Math.min(fixtures.length, Math.ceil(pixels / pixelsPerFixture))));
        const red = (ch: Fixture['channels'][number], i: number) => { ch.chaserConfig.stepValues[0] = i % 3 === 0 ? 255 : 0; };

        measure('colour 1 pixel', 'SetChannelValues', valuesPayload(take(1), red));
        measure('colour 10k pixels', 'SetChannelValues', valuesPayload(take(10_000), red));
        // ~GBs of payload objects at 1M: opt-in (`PM_WIRE_ALL=1`).
        if (channels <= 200_000 || process.env.PM_WIRE_ALL === '1') measure('colour everything', 'SetChannelValues', valuesPayload(fixtures, red));
        measure('chaser step edit 10k px (8 steps)', 'SetChannelValues', valuesPayload(take(10_000), (ch, i) => {
          while (ch.chaserConfig.stepValues.length < 8) ch.chaserConfig.stepValues.push(ch.chaserConfig.stepValues[0] ?? 0);
          ch.chaserConfig.stepsCount = 8;
          ch.chaserConfig.stepValues[3] = (i * 37) % 256;
        }));
        const moveSet = (pixels: number) => take(pixels).map(f => ({ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }));
        const moved = (list: Array<{ id: string | number; x: number; y: number }>) => list.map(p => ({ id: p.id, x: p.x + 0.0123456789, y: p.y - 0.0098765432 }));
        measure('drag frame 1 fixture', 'fixture.drag', { fixtures: moved(moveSet(1)) });
        measure('drag frame 10k px', 'fixture.drag', { fixtures: moved(moveSet(10_000)) });
        measure('MoveFixture 10k px', 'MoveFixture', { before: moveSet(10_000), after: moved(moveSet(10_000)) });
        measure('master fader', 'engine.master', { level: 0.73 });
        measure('add 1 fixture', 'AddFixtures', { nodes: [serializeNode(fixtures[0]!)] });
        measure('delete 1 fixture', 'DeleteNodes', { nodeIds: [fixtures[0]!.id] });
        measure('delete 10k px', 'DeleteNodes', { nodeIds: take(10_000).map(f => f.id) });
        measure('preset recall', 'SetActivePreset', { presetId: newUuid() });
        // ── Snapshot (autosave / safety / upload; load-project carries the same) ──
        for (const variant of ['per-pixel values', 'uniform values'] as const) {
          if (variant === 'uniform values') for (const f of fixtures) f.channels.forEach((ch, i) => { ch.chaserConfig.stepValues = [i % 3 === 0 ? 200 : 40]; });
          clearSceneSegmentCache();
          const doc = docFromSnapshot(serializeProject(fixtures, [], {}, []));
          let rawChars = 0;
          for (const p of docJsonParts(doc)) rawChars += p.length;
          const fields = { projectId: newUuid(), sequenceNumber: 1 };
          const t0 = performance.now();
          const body = await snapshotWireBody(fields, doc);
          const tFirst = performance.now() - t0;
          // One pixel edited: the next save recompresses one segment.
          const first = doc.nodes[Math.floor(doc.nodes.length / 2)]!;
          const edited = first.kind === 'fixture' ? makeFragment(first.id, canonicalStringify({ ...JSON.parse(first.json), name: 'edited' })) : first;
          const doc2 = { head: doc.head, nodes: doc.nodes.map(n => (n === first ? edited : n)) };
          const t1 = performance.now();
          await snapshotWireBody(fields, doc2);
          const tNext = performance.now() - t1;
          let tExpand = 0;
          if (body.compact && body.json) {
            const t2 = performance.now();
            const parsed = JSON.parse(body.json) as { snapshot: Record<string, unknown> };
            const { snapshot } = parsed;
            await expandCompactDoc({ head: snapshot as never, nodes: [] });
            tExpand = performance.now() - t2;
          }
          rows.push(`| ${shape} ${channels} | snapshot, ${variant} | ${size(rawChars + 80)}${rawChars > 40 * 1024 * 1024 ? ' (not sent: over 40 MiB)' : ''} | ${size(body.json ? body.json.length : null)}${body.compact ? ' compact' : ' plain'} | ${tFirst.toFixed(0)} first, ${tNext.toFixed(0)} next / ${tExpand.toFixed(0)} ms |`);
        }
        console.log(['| project | action | before | after | encode / decode |', '|---|---|---|---|---|', ...rows].join('\n'));
      }, 600_000);
    }
  }
});

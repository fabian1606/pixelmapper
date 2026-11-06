// @vitest-environment node
/**
 * Parity of the TS view face projection with rs-engine (view faces plan,
 * Phase 5): both run the shared vectors `rs-engine/core/src/view_vectors.json`
 * (Rust: `view.rs` tests).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { project, VIEW_FACE_ID, type ViewFace } from './view-faces';

/** One shared vector: a world point projected onto a face. */
interface ProjectCase {
  face: ViewFace;
  id: number;
  point: { x: number; y: number; z: number };
  u: number;
  v: number;
}

const vectors = JSON.parse(readFileSync(new URL('../../../rs-engine/core/src/view_vectors.json', import.meta.url), 'utf8')) as {
  project: ProjectCase[];
};

describe('view face parity with rs-engine', () => {
  it('covers every face', () => {
    expect(new Set(vectors.project.map(c => c.face)).size).toBe(6);
  });

  it.each(vectors.project)('project: $face ($point.x, $point.y, $point.z)', (c) => {
    // Wire id and table must match `view.rs`.
    expect(VIEW_FACE_ID[c.face]).toBe(c.id);
    const p = project(c.face, c.point);
    expect(p.u).toBeCloseTo(c.u, 6);
    expect(p.v).toBeCloseTo(c.v, 6);
  });
});

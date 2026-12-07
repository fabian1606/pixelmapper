/**
 * Head positions for the layout packet (0x14), computed once per fixture.
 *
 * `beamWorld3(f, beam)` rebuilds the fixture's rotation matrix (three
 * sin/cos pairs and two matrix products) for every beam; at 333k heads that
 * dominated the layout build. `fixtureBeamPositions` computes the matrix
 * once per fixture and applies it with the exact operations of
 * `fixtureLocalToWorld3`, so every coordinate is bit-identical to
 * `beamWorld3` (asserted by layout-geometry.test.ts).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Vec3 } from '~/utils/geometry/fixture-world-3d';
import { beamLocalPx, fixtureMat3, fixtureOrigin3 } from '~/utils/geometry/fixture-world-3d';
import { WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';

/** Positioner of one fixture: beam → normalized world position (as `beamWorld3`). */
export type BeamPositioner = (beam: Fixture['beams'][number]) => Vec3;

/**
 * Returns a positioner for the beams of `f` that shares one rotation matrix.
 * Mirrors `fixtureLocalToWorld3(f, beamLocalPx(f, beam).p, …up)` operation by
 * operation (same products, sums and divisions in the same order).
 */
export function fixtureBeamPositions(f: Fixture): BeamPositioner {
  const m = fixtureMat3(f);
  const z0 = Number.isFinite(f.positionZ) ? f.positionZ : 0;
  const px = f.fixturePosition.x;
  const py = f.fixturePosition.y;
  return (beam) => {
    const { p, up } = beamLocalPx(f, beam);
    // applyMat3(m, [p.x, up, p.y]) of fixture-world-3d.ts.
    const X = m[0] * p.x + m[1] * up + m[2] * p.y;
    const Y = m[3] * p.x + m[4] * up + m[5] * p.y;
    const Z = m[6] * p.x + m[7] * up + m[8] * p.y;
    return { x: px + X / WORLD_WIDTH, y: py + Z / WORLD_HEIGHT, z: z0 + Y / WORLD_WIDTH };
  };
}

/**
 * Head index and world position of each channel of one fixture, in channel
 * order — the one routine behind the layout packet (0x14) and the layout
 * delta (0x1C), so both carry bit-identical coordinates. `resolve(ch)` sets
 * `head`, `x`, `y`, `z` (no allocation per channel).
 *
 * Channel position = its beam's world position (kind beams via their offset,
 * classic beams via the rotated local offset), else the fixture origin. True
 * 3D position (view faces plan, Phase 1): tilt / roll lift heads into z, x/y
 * are the top view of that position. The head index per beam id follows a
 * `Map` built from the beam list (the last beam with an id wins).
 */
export class ChannelPositions {
  /** Head (beam) index of the last resolved channel (undefined = none). */
  head: number | undefined = undefined;
  x = 0;
  y = 0;
  z = 0;

  private readonly beams: Fixture['beams'];
  private readonly indexById = new Map<string, number>();
  private readonly position: BeamPositioner | null;
  /** Positions per beam, computed on first use (one rotation matrix per fixture). */
  private readonly xyz: Float64Array;
  private readonly known: Uint8Array;
  private readonly origin: Vec3;
  /** Consecutive channels of one head share the lookup. */
  private lastId: string | undefined = undefined;
  private lastIndex: number | undefined = undefined;

  constructor(f: Fixture) {
    this.beams = f.beams;
    for (let b = 0; b < this.beams.length; b++) this.indexById.set(this.beams[b]!.id, b);
    this.position = this.beams.length > 0 ? fixtureBeamPositions(f) : null;
    this.xyz = new Float64Array(this.beams.length * 3);
    this.known = new Uint8Array(this.beams.length);
    this.origin = fixtureOrigin3(f);
  }

  /** Resolves `ch` (the next channel of the fixture) into `head`, `x`, `y`, `z`. */
  resolve(ch: Fixture['channels'][number]): void {
    const id = ch.beamId;
    if (id !== this.lastId || this.lastIndex === undefined) {
      this.lastId = id;
      this.lastIndex = id !== undefined ? this.indexById.get(id) : undefined;
    }
    const head = this.lastIndex;
    this.head = head;
    if (id && head !== undefined) {
      const o = head * 3;
      if (!this.known[head]) {
        const p3 = this.position!(this.beams[head]!);
        this.xyz[o] = p3.x; this.xyz[o + 1] = p3.y; this.xyz[o + 2] = p3.z;
        this.known[head] = 1;
      }
      this.x = this.xyz[o]!; this.y = this.xyz[o + 1]!; this.z = this.xyz[o + 2]!;
    }
    else {
      this.x = this.origin.x; this.y = this.origin.y; this.z = this.origin.z;
    }
  }
}

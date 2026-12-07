/**
 * Motion-feature tail of a segment in the effects packet (0x17 v7, ABI 11),
 * written after the pattern ranks (rs-engine `bin_protocol.rs`
 * `parse_effects_bin`, `motion_front.rs`):
 *
 *   u8 pass (0 through, 1 fill, 2 clear); u8 arms (1–8); f32 twist;
 *   u8 originMode (0 handles, 1 random); u8 sequence (0 together, 1 chain);
 *   u8 originCount (1–5); u32 originSeed; f32 boundsX0, boundsY0, boundsX1, boundsY1;
 *   u16 nOrigins; { f32 x, y }[nOrigins]   (expand origins after `origin`)
 *   u16 curveLen; u16[curveLen]            (easing curve LUT, value × 65535; 0 = easing enum)
 *
 * 33 bytes + 8 per extra origin + 2 per LUT entry (a curve = 256 bytes:
 * u16 values keep the packet well inside its u16 frame length). Absent fields encode as
 * today's behaviour (through, 1 arm, no twist, handles, no curve).
 */
import { armsOf, curveLut, originCountOf, originModeOf, passOf, sequenceOf, twistOf, usesCurve } from '~/utils/effects/motion-features';
import type { MotionSegment } from '~/utils/effects/types';

/** The writer methods the tail needs (`BufWriter` of `binary-encoder.ts`). */
export interface WireWriter {
  u8(v: number): void;
  u16(v: number): void;
  u32(v: number): void;
  f32(v: number): void;
}

/** Selection bounds of a segment's face (random expand origins). */
export interface WireBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Wire ids of the pass. */
export const PASS_ID = { through: 0, fill: 1, clear: 2 } as const;

/** Writes the v7 tail of `seg`; `bounds` = the effect's fixtures in the segment's face. */
export function writeMotionTail(w: WireWriter, seg: MotionSegment, bounds: WireBounds): void {
  w.u8(PASS_ID[passOf(seg)]);
  const rotate = seg.kind === 'rotate';
  w.u8(rotate ? armsOf(seg) : 1);
  w.f32(rotate ? twistOf(seg) : 0);
  const expand = seg.kind === 'expand';
  const random = expand && originModeOf(seg) === 'random';
  w.u8(random ? 1 : 0);
  w.u8(expand && sequenceOf(seg) === 'chain' ? 1 : 0);
  w.u8(originCountOf(seg));
  w.u32((seg.originSeed ?? 0) >>> 0);
  w.f32(bounds.x0);
  w.f32(bounds.y0);
  w.f32(bounds.x1);
  w.f32(bounds.y1);
  // Extra origins only matter for an expand in handles mode.
  const origins = expand && !random ? (seg.origins ?? []).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y)).slice(0, 0xffff) : [];
  w.u16(origins.length);
  for (const p of origins) {
    w.f32(p.x);
    w.f32(p.y);
  }
  const lut = usesCurve(seg) ? curveLut(seg.curve!) : [];
  w.u16(lut.length);
  for (const v of lut) w.u16(Math.round(Math.min(1, Math.max(0, v)) * 0xffff));
}

/**
 * Texture-feature tail of a texture in the effects packet (0x17 v9, ABI 14),
 * written after the texture's 8 param slots (rs-engine `bin_protocol.rs`
 * `parse_effects_bin`, `texture_units.rs`, `texture_wave.rs`):
 *
 *   u8 unit (0 pixel, 1 fixture, 2 group, 3 all, 4 cells; informational)
 *   u8 sparkleMode (0 flash, 1 dropout)
 *   u8 waveShape (0 hard, 1 soft, 2 pump)
 *   u8 waveOffset (0 none, 1 random, 2 alternate, 3 direction)
 *   u8 hasArrow; f32 fromX, fromY, toX, toY     (noise drift / wave direction; zeros without)
 *   u32 nUnits; { u32 id; f32 x, y; f32 phase }[nUnits]
 *   u32 nEntries; { u32 fixtureIndex; u32 head; u32 unit }[nEntries]   (head 0xFFFFFFFF = every head)
 *
 * 29 bytes + 16 per unit + 12 per entry. Units are resolved on the host
 * (`texture-units.ts`); heads without an entry keep their own value. Absent
 * fields encode as today's behaviour (no units, flash, hard, the offset
 * derived from `scatter`, no arrow).
 */
import { driftOf, effectiveArrow, sparkleModeOf, unitOf, waveOffsetOf, waveShapeOf } from '~/utils/effects/texture-features';
import type { TextureUnitTable } from '~/utils/effects/texture-units';
import type { Texture, Vec2 } from '~/utils/effects/types';
import type { WireWriter } from './effects-motion-wire';

/** Wire ids of the unit (informational for the engine: the table carries the units). */
export const TEXTURE_UNIT_ID = { pixel: 0, fixture: 1, group: 2, all: 3, cells: 4 } as const;
/** Wire ids of the sparkle mode. */
export const SPARKLE_MODE_ID = { flash: 0, dropout: 1 } as const;
/** Wire ids of the wave shape. */
export const WAVE_SHAPE_ID = { hard: 0, soft: 1, pump: 2 } as const;
/** Wire ids of the wave offset. */
export const WAVE_OFFSET_ID = { none: 0, random: 1, alternate: 2, direction: 3 } as const;
/** Head of a unit entry that maps every head of the fixture. */
const ALL_HEADS = 0xffffffff;

/**
 * True when the arrow goes on the wire: a noise with a stored arrow or a
 * drift speed (the default arrow then gives the direction), a wave with the
 * direction offset.
 */
export function sendsArrow(t: Texture): boolean {
  if (t.kind === 'noise') return !!t.arrow || driftOf(t) > 0;
  if (t.kind === 'strobe') return waveOffsetOf(t) === 'direction';
  return false;
}

/**
 * Writes the v8 tail of `t`. `table` = its resolved units (null = none),
 * `indexOf` = layout index of a fixture id, `points` = the effect's heads in
 * the texture's face (default arrow; only read when that arrow is needed).
 */
export function writeTextureTail(
  w: WireWriter,
  t: Texture,
  table: TextureUnitTable | null,
  indexOf: (id: string | number) => number | undefined,
  points: () => readonly Vec2[],
): void {
  w.u8(TEXTURE_UNIT_ID[unitOf(t)]);
  w.u8(t.kind === 'sparkle' ? SPARKLE_MODE_ID[sparkleModeOf(t)] : 0);
  const wave = t.kind === 'strobe';
  w.u8(wave ? WAVE_SHAPE_ID[waveShapeOf(t)] : 0);
  w.u8(wave ? WAVE_OFFSET_ID[waveOffsetOf(t)] : 0);
  // Arrow (zeros when not sent).
  const arrow = sendsArrow(t) ? (t.arrow ?? effectiveArrow(t, points())) : null;
  w.u8(arrow ? 1 : 0);
  w.f32(arrow?.from.x ?? 0);
  w.f32(arrow?.from.y ?? 0);
  w.f32(arrow?.to.x ?? 0);
  w.f32(arrow?.to.y ?? 0);
  // Units, then the entries that point at them (layout index, head);
  // u32 counts and indices (packet v9: any number of pixels / fixtures).
  const units = table?.units ?? [];
  w.u32(units.length);
  for (const u of units) {
    w.u32(u.id >>> 0);
    w.f32(u.x);
    w.f32(u.y);
    w.f32(u.phase);
  }
  const entries = (table?.entries ?? [])
    .map(e => [indexOf(e.fixtureId), e.head ?? ALL_HEADS, e.unit] as const)
    .filter((e): e is readonly [number, number, number] => e[0] !== undefined && e[2] < units.length);
  w.u32(entries.length);
  for (const [index, head, unit] of entries) {
    w.u32(index);
    w.u32(head);
    w.u32(unit);
  }
}

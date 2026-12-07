// ── Packet format tests at scale (ABI 11) ────────
//
// Every count and index that scales with the project is a u32: DMX indices,
// fixture counts and indices, mask lengths, rank entries and heads above
// 65,535 round-trip, and corrupt counts or indices are rejected instead of
// allocating.

use super::*;

// ── Writer ───────────────────────────────────────

/// Little-endian writer.
#[derive(Default)]
struct W(Vec<u8>);
impl W {
    fn u8(&mut self, v: u8) -> &mut Self { self.0.push(v); self }
    fn u16(&mut self, v: u16) -> &mut Self { self.0.extend_from_slice(&v.to_le_bytes()); self }
    fn u32(&mut self, v: u32) -> &mut Self { self.0.extend_from_slice(&v.to_le_bytes()); self }
    fn f32(&mut self, v: f32) -> &mut Self { self.0.extend_from_slice(&v.to_le_bytes()); self }
    /// SpeedConfig: beat `beats`.
    fn beat(&mut self, beats: f32) -> &mut Self { self.u8(1).f32(500.0).f32(beats).f32(0.0) }
}

const DIMMER: u8 = 13;
const NONE: u32 = 0xFFFF_FFFF;

/// Layout v4: `fixtures` fixtures with one DIMMER each at `dmx(i)`.
fn layout(fixtures: u32, dmx: impl Fn(u32) -> u32) -> Vec<u8> {
    let mut w = W::default();
    w.f32(12.0).u32(fixtures);
    for i in 0..fixtures {
        w.u32(i).u32(i.wrapping_mul(2_654_435_761)).u32(1);
        w.u32(dmx(i)).u8(DIMMER).f32((i % 1000) as f32 / 1000.0).f32((i / 1000) as f32 / 1000.0).f32(0.0);
        w.u8(1).u32(NONE).u32(NONE).u8(0).u8(255).u32(0);
    }
    w.0
}

/// Channels v3: static values; channel `i` (at `dmx(i)`) gets `i % 256`,
/// grouped into 256 entries.
fn channels(count: u32, dmx: impl Fn(u32) -> u32) -> Vec<u8> {
    let mut w = W::default();
    w.u32(256);
    for v in 0..256u32 {
        let members: Vec<u32> = (0..count).filter(|i| i % 256 == v).collect();
        w.u32(members.len() as u32);
        for &i in &members { w.u32(dmx(i)); }
        w.u8(1).u8(0).u8(0).beat(1.0).beat(0.0).f32(v as f32);
        w.u8(0).f32(0.0).u8(0).f32(0.0);
    }
    w.0
}

// ── Layout + channels ────────────────────────────

/// 70,000 fixtures (> u16) spread over 1,050,000 DMX indices (> u16): every
/// channel outputs its own value.
#[test]
fn fixtures_and_dmx_indices_above_u16_round_trip() {
    const N: u32 = 70_000;
    let dmx = |i: u32| i * 15;
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x14, &layout(N, dmx)), N as i32);
    assert_eq!(e.dispatch_bin(0x15, &channels(N, dmx)), 256);
    e.render(0.0, 16.0);
    assert!(e.dmx_buffer.len() > dmx(N - 1) as usize);
    for i in 0..N {
        assert_eq!(e.dmx_buffer[dmx(i) as usize], (i % 256) as u8, "channel {i}");
    }
    // "No fine byte" is never a buffer index.
    assert!(e.targets.iter().all(|t| t.fine_offsets == [NO_FINE_BYTE, NO_FINE_BYTE]));
}

#[test]
fn fine_bytes_above_u16_are_kept() {
    let mut w = W::default();
    w.f32(12.0).u32(1).u32(0).u32(1).u32(1);
    w.u32(70_000).u8(14).f32(0.5).f32(0.5).f32(0.0).u8(2).u32(70_001).u32(NONE).u8(0).u8(255).u32(0);
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x14, &w.0), 1);
    assert_eq!(e.targets[0].fine_offsets, [70_001, NO_FINE_BYTE]);
}

#[test]
fn heads_above_u16_round_trip() {
    // Head indices are u32 end to end (fixtures with more than 65,535 heads).
    let mut w = W::default();
    w.f32(12.0).u32(1).u32(0).u32(1).u32(1);
    w.u32(0).u8(DIMMER).f32(0.5).f32(0.5).f32(0.0).u8(1).u32(NONE).u32(NONE).u8(0).u8(255).u32(70_000);
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x14, &w.0), 1);
    assert_eq!(e.targets[0].head_index, 70_000);
    assert_eq!((e.heads[0].head, e.heads[0].head_count), (70_000, 70_001));
}

#[test]
fn bogus_counts_are_rejected_without_allocating() {
    let mut e = EffectEngine::new();
    // Layout claiming 4 billion fixtures, channels claiming 4 billion entries.
    assert_eq!(e.dispatch_bin(0x14, &[0, 0, 0x40, 0x41, 0xff, 0xff, 0xff, 0xff]), -1);
    assert_eq!(e.dispatch_bin(0x15, &[0xff, 0xff, 0xff, 0xff]), -1);
    assert_eq!(e.dispatch_bin(0x18, &[0xff, 0xff, 0xff, 0xff]), -1);
}

// ── Modifiers ────────────────────────────────────

/// Modifiers v4: one scalar order instance with `ranks` and a mask of
/// `mask_bytes` bytes (all set).
fn modifiers(ranks: &[(u32, u32)], mask_bytes: u32) -> Vec<u8> {
    let mut w = W::default();
    w.u8(MODIFIERS_BIN_VERSION).u32(1);
    w.u32(7).u8(0).u16(0).u8(0).u8(2).u8(0).f32(1.0);
    w.beat(2.0);
    w.u8(0).u8(4).f32(0.0).f32(0.0).f32(1.0).f32(0.0).u8(0);
    w.u8(0).u8(1).u32(1).u8(0);
    w.u32(ranks.len() as u32);
    for &(f, r) in ranks { w.u32(f).u32(r); }
    w.u8(0).u32(mask_bytes);
    for _ in 0..mask_bytes { w.u8(0xff); }
    w.u16(1).f32(0.5);
    w.0
}

#[test]
fn modifier_ranks_and_masks_above_u16() {
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x16, &modifiers(&[(100_000, 70_000), (3, 1)], 75_000)), 1);
    let inst = &e.instances[0];
    assert_eq!(inst.distribution.ranks[100_000], 70_000);
    assert_eq!(inst.distribution.ranks[3], 1);
    assert_eq!(inst.distribution.rank_count, 70_001);
    assert_eq!(inst.fixture_mask.as_ref().map(|m| m.len()), Some(600_000));
    // A corrupt index must not allocate a huge rank table.
    assert_eq!(e.dispatch_bin(0x16, &modifiers(&[(u32::MAX - 1, 0)], 0)), -1);
}

// ── Effects ──────────────────────────────────────

/// Effects v8: one pattern effect, ranks (fixture, head, rank), mask bytes.
fn effects(ranks: &[(u32, u32, u32)], rank_count: u32, mask_bytes: u32) -> Vec<u8> {
    let mut w = W::default();
    w.u8(EFFECTS_BIN_VERSION).u32(1);
    w.u32(0xbeef).u8(0).u32(mask_bytes);
    for _ in 0..mask_bytes { w.u8(0xff); }
    for _ in 0..2 { w.beat(4.0).u8(0).f32(0.0); }
    w.u8(0).f32(0.0).f32(0.0); // v8: no chaser cycles
    w.u16(1);
    w.f32(0.0).f32(1.0).u8(0).u8(0).u16(0).u8(3).u8(0);
    for _ in 0..6 { w.f32(0.0); }
    w.f32(0.0).f32(1.0).f32(0.0).f32(0.0).u16(1).u8(0).f32(1.0);
    w.u8(0).u8(1).u32(rank_count).u32(ranks.len() as u32);
    for &(f, h, r) in ranks { w.u32(f).u32(h).u32(r); }
    // Motion tail: through, 1 arm, no twist, handles, no origins, no curve.
    w.u8(0).u8(1).f32(0.0).u8(0).u8(0).u8(1).u32(0).f32(0.0).f32(0.0).f32(1.0).f32(1.0).u16(0).u16(0);
    w.u16(0);
    w.0
}

/// Effects packet with one noise texture whose unit table holds `units`
/// units and the entries `entries` (fixture index, head, unit).
fn texture_units(units: u32, entries: &[(u32, u32, u32)]) -> Vec<u8> {
    let mut w = W::default();
    w.u8(EFFECTS_BIN_VERSION).u32(1);
    w.u32(0xbeef).u8(0).u32(0);
    for _ in 0..2 { w.beat(4.0).u8(0).f32(0.0); }
    w.u8(0).f32(0.0).f32(0.0); // no chaser cycles
    w.u16(0); // no segments
    w.u16(1);
    w.f32(0.0).f32(1.0).u8(0).u8(0).u16(0).u8(0).u8(0);
    for _ in 0..4 { w.f32(0.0); }
    for _ in 0..(STRENGTH_LUT_SIZE + TEXTURE_PARAM_COUNT) { w.f32(1.0); }
    // Tail: unit, sparkle mode, wave shape / offset, no arrow.
    w.u8(0).u8(0).u8(0).u8(0).u8(0);
    for _ in 0..4 { w.f32(0.0); }
    w.u32(units);
    for i in 0..units { w.u32(i).f32(0.5).f32(0.5).f32(0.0); }
    w.u32(entries.len() as u32);
    for &(f, h, u) in entries { w.u32(f).u32(h).u32(u); }
    w.0
}

#[test]
fn texture_unit_tables_above_u16() {
    let mut e = EffectEngine::new();
    // 70 000 units (one per pixel of a large strip), entries past u16.
    let packet = texture_units(70_000, &[(80_000, ALL_HEADS, 69_999), (3, 70_000, 66_000)]);
    assert_eq!(e.dispatch_bin(0x17, &packet), 1);
    let units = &e.effects[0].textures[0].units;
    assert_eq!(units.len(), 70_000);
    assert_eq!(units.lookup(80_000, 7), Some(69_999));
    assert_eq!(units.lookup(3, 70_000), Some(66_000));
    // Corrupt indices are rejected.
    assert_eq!(e.dispatch_bin(0x17, &texture_units(1, &[(u32::MAX - 1, ALL_HEADS, 0)])), -1);
}

#[test]
fn effect_ranks_heads_and_masks_above_u16() {
    let mut e = EffectEngine::new();
    let packet = effects(&[(90_000, ALL_HEADS, 80_000), (5, 70_000, 2)], 80_001, 70_000);
    assert_eq!(e.dispatch_bin(0x17, &packet), 1);
    let fx = &e.effects[0];
    assert_eq!(fx.fixture_mask.as_ref().map(|m| m.len()), Some(560_000));
    let seg = &fx.segments[0];
    assert_eq!(seg.distribution.ranks[90_000], 80_000);
    assert_eq!(seg.distribution.rank_count, 80_001);
    assert_eq!(seg.head_ranks[5][70_000], 2);
    // Head 0xFFFF is an ordinary head now (only 0xFFFFFFFF means "every head").
    assert_eq!(e.dispatch_bin(0x17, &effects(&[(1, 0xFFFF, 3)], 4, 1)), 1);
    assert_eq!(e.effects[0].segments[0].head_ranks[1][0xFFFF], 3);
    // Corrupt indices are rejected.
    assert_eq!(e.dispatch_bin(0x17, &effects(&[(u32::MAX - 1, ALL_HEADS, 0)], 1, 1)), -1);
}

// ── Texture units ────────────────────────────────
//
// Unit table of a texture (effects packet 0x17 v8): the host groups the
// fixture heads into units (pixel, fixture, group, all, cells) and sends one
// entry per unit (id, sample position, phase) plus a map
// (fixture index, head) → unit. Every head of one unit shares one texture
// value: the same seed (derived from the unit id and the texture key), the
// same sample position and the same phase. Heads without an entry keep the
// per-head seed and position of the engine (as before v8).
//
// The map mirrors the pattern ranks of a motion segment (`Segment::ranks` /
// `head_ranks`): a whole-fixture entry by fixture index, single-head entries
// by fixture index and head index; a head entry wins.

use crate::engine::fmix32;

/// Salt of the unit seeds (keeps them apart from the per-head seeds).
const UNIT_SEED_SALT: u32 = 0x632b_e5ab;

// ── Unit kind ────────────────────────────────────

/// How the host grouped the heads into units (informational: the table
/// carries the actual units).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TextureUnit {
    /// Every head its own value (no table needed).
    #[default]
    Pixel,
    /// All heads of a fixture share one value.
    Fixture,
    /// All fixtures of a group share one value.
    Group,
    /// Every head shares one value.
    All,
    /// Hand-made cells of heads.
    Cells,
}

impl TextureUnit {
    /// Wire id → unit kind (0 pixel, 1 fixture, 2 group, 3 all, 4 cells;
    /// unknown = pixel).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => TextureUnit::Fixture,
            2 => TextureUnit::Group,
            3 => TextureUnit::All,
            4 => TextureUnit::Cells,
            _ => TextureUnit::Pixel,
        }
    }
}

// ── Unit table ───────────────────────────────────

/// Units of one texture and the map heads → units.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TextureUnits {
    /// Stable id of every unit (seed source).
    pub ids: Vec<u32>,
    /// Sample position of every unit in the texture's view face (non-finite
    /// = use the head's own position).
    pub pos: Vec<(f32, f32)>,
    /// Phase offset 0–1 of every unit (wave offset `alternate`).
    pub phase: Vec<f32>,
    /// Unit of a whole fixture by fixture (group) index (-1 = none).
    pub fixture_units: Vec<i32>,
    /// Unit of single heads by fixture index, then head index (-1 = none).
    pub head_units: Vec<Vec<i32>>,
}

impl TextureUnits {
    /// Number of units.
    pub fn len(&self) -> usize {
        self.ids.len()
    }

    /// True without units (every head keeps its own value).
    pub fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }

    /// Appends a unit; a non-finite phase becomes 0.
    pub fn push_unit(&mut self, id: u32, x: f32, y: f32, phase: f32) {
        self.ids.push(id);
        self.pos.push((x, y));
        self.phase.push(if phase.is_finite() { phase } else { 0.0 });
    }

    /// Maps fixture `fixture` (`head` = `None`: every head of it) to `unit`.
    /// Entries pointing past the unit list are ignored.
    pub fn set_entry(&mut self, fixture: usize, head: Option<usize>, unit: usize) {
        if unit >= self.len() {
            return;
        }
        match head {
            None => {
                if self.fixture_units.len() <= fixture {
                    self.fixture_units.resize(fixture + 1, -1);
                }
                self.fixture_units[fixture] = unit as i32;
            }
            Some(head) => {
                if self.head_units.len() <= fixture {
                    self.head_units.resize(fixture + 1, Vec::new());
                }
                let heads = &mut self.head_units[fixture];
                if heads.len() <= head {
                    heads.resize(head + 1, -1);
                }
                heads[head] = unit as i32;
            }
        }
    }

    /// Unit of head `head_index` of fixture `group_index`: a head entry wins
    /// over a whole-fixture entry; `None` without either.
    pub fn lookup(&self, group_index: usize, head_index: usize) -> Option<usize> {
        let head = self.head_units.get(group_index).and_then(|h| h.get(head_index)).copied().unwrap_or(-1);
        let unit = if head >= 0 { head } else { self.fixture_units.get(group_index).copied().unwrap_or(-1) };
        (unit >= 0 && (unit as usize) < self.len()).then_some(unit as usize)
    }

    /// 24-bit seed of unit `u` for texture key `key` (like `sample_seed`).
    pub fn seed(&self, u: usize, key: u32) -> u32 {
        unit_seed(self.ids[u], key)
    }
}

/// 24-bit seed of a unit id for texture key `key`: murmur3-mixed, like
/// `engine::sample_seed`, salted so it differs from the per-head seeds.
pub fn unit_seed(id: u32, key: u32) -> u32 {
    fmix32(id.wrapping_mul(0x9e37_79b1) ^ key.wrapping_mul(0x85eb_ca6b) ^ UNIT_SEED_SALT) & 0x00ff_ffff
}

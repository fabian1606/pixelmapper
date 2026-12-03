// ── Effect chaser cycles ─────────────────────────
//
// Common restart of an effect's steps (effect-editor plan §2.3): the chasers
// of an effect's channels restart together with its motion and texture.
// The host sends one pair of cycles per effect (`EffectDef::chaser_cycle`,
// packet 0x17 v8: the longest section of each unit, beats and ms, over the
// effect's representative steps and its non-empty layers); the engine
// derives every target's effective cycle from it (chasers.rs `retime`):
//   - a target belongs to an effect when its fixture is in the effect's
//     mask and its channel type is one of the effect's types (an effect
//     without types or without chaser cycles has no chaser members),
//   - a target in several effects takes the longest cycle of each unit,
//   - its own steps section still counts when it is longer.
// This replaces the host writing `cycle` into every member chaser (and
// re-sending every member's chaser config): adding an effect to a million
// channels costs one small packet and one pass over the targets here.
//
// `CycleRules` stores per target an index into a small table of distinct
// cycle pairs (`NONE` = in no effect: the config's own cycle applies).

use std::collections::HashMap;

use crate::effects::EffectDef;
use crate::types::RenderTarget;

/// Marker of a target in no effect.
pub const NONE: u32 = u32::MAX;

/// Effect cycle pair per target (see the module header).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CycleRules {
    /// Index into `table` per target (`NONE` = in no effect).
    per_target: Vec<u32>,
    /// Distinct `[beat, time]` cycle pairs.
    table: Vec<[f32; 2]>,
}

impl CycleRules {
    /// Rules of `effects` over `targets` (empty when no effect carries
    /// chaser cycles).
    pub fn build(effects: &[EffectDef], targets: &[RenderTarget]) -> Self {
        let members: Vec<(&EffectDef, [f32; 2])> = effects
            .iter()
            .filter(|e| !e.channel_types.is_empty())
            .filter_map(|e| e.chaser_cycle.map(|c| (e, c)))
            .collect();
        if members.is_empty() {
            return Self::default();
        }
        let mut per_target = vec![NONE; targets.len()];
        let mut table: Vec<[f32; 2]> = Vec::new();
        let mut index: HashMap<[u32; 2], u32> = HashMap::new();
        // The previous target's pair and its index (rigs repeat them).
        let mut last: Option<([f32; 2], u32)> = None;
        for (i, t) in targets.iter().enumerate() {
            let mut pair: Option<[f32; 2]> = None;
            for (e, c) in &members {
                if e.channel_types.contains(&t.channel_type_id) && e.targets_group(t.group_index) {
                    pair = Some(match pair {
                        Some(p) => [p[0].max(c[0]), p[1].max(c[1])],
                        None => *c,
                    });
                }
            }
            let Some(pair) = pair else { continue };
            let id = match last {
                Some((p, id)) if p[0].to_bits() == pair[0].to_bits() && p[1].to_bits() == pair[1].to_bits() => id,
                _ => {
                    let key = [pair[0].to_bits(), pair[1].to_bits()];
                    let id = *index.entry(key).or_insert_with(|| {
                        table.push(pair);
                        (table.len() - 1) as u32
                    });
                    last = Some((pair, id));
                    id
                }
            };
            per_target[i] = id;
        }
        Self { per_target, table }
    }

    /// True when no target is in an effect.
    pub fn is_empty(&self) -> bool {
        self.table.is_empty()
    }

    /// Rule index of target `i` (`NONE` = in no effect).
    #[inline]
    pub fn rule_of(&self, i: usize) -> u32 {
        self.per_target.get(i).copied().unwrap_or(NONE)
    }

    /// Cycle pair of a rule index (`None` for `NONE`).
    #[inline]
    pub fn cycles(&self, rule: u32) -> Option<[f32; 2]> {
        self.table.get(rule as usize).copied()
    }
}

/// True when the parts of two effect lists the rules depend on (types, mask
/// and chaser cycles of every effect, in order) are equal: an edit of motion
/// or texture elements alone keeps every target's cycle.
pub fn same_inputs(a: &[EffectDef], b: &[EffectDef]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            x.channel_types == y.channel_types
                && x.fixture_mask == y.fixture_mask
                && x.chaser_cycle.map(|c| c.map(f32::to_bits)) == y.chaser_cycle.map(|c| c.map(f32::to_bits))
        })
}

// ── Intensity classes (ABI 12) ───────────────────
//
// Master and group dimmers scale the intensity slots of the fixtures they
// cover. The host sends which slots belong to which *class* (the set of
// group dimmers covering a fixture; class 0 = no group) once per patch /
// membership change (map, packet 0x18), and one factor per class on every
// fader tick (packet 0x1D). The engine expands both into its explicit
// `(dmx, factor)` list (`EffectEngine::intensity`), or — when no slot is
// listed twice — applies the map directly with a per-class factor table
// (`class_table`; same skips and clamping, one multiply per slot), so the
// render stage is the same as with the former explicit 0x18 list:
//   - map order (fixture order, then slot order, as the host lists them),
//   - entries at full skipped: factor ≥ 1.0 (the host used to omit those),
//     or a class without factor (class index ≥ factor count); NaN is kept,
//   - factors clamped to 0..1 like `EffectEngine::set_intensity`.
// A factor list longer than the class count has unused tail entries.

/// Intensity map + factors (see the module header).
#[derive(Debug, Clone, Default)]
pub struct IntensityClasses {
    /// Class count announced by the map (classes ≥ it never occur).
    pub class_count: usize,
    /// (dmx index, class) of every intensity slot, in host order.
    pub map: Vec<(u32, u32)>,
    /// Factor per class (index = class).
    pub factors: Vec<f32>,
    /// `(buffer length, map has no repeated / out-of-range slot)` of the
    /// last uniqueness scan (recomputed when the map or the length changes).
    unique: Option<(usize, bool)>,
}

impl IntensityClasses {
    /// Replaces the map (drops the cached uniqueness).
    pub fn set_map(&mut self, class_count: usize, map: Vec<(u32, u32)>) {
        self.class_count = class_count;
        self.map = map;
        self.unique = None;
    }

    /// Writes the explicit factor list into `out` (cleared first).
    pub fn entries_into(&self, out: &mut Vec<(usize, f32)>) {
        out.clear();
        for &(dmx, class) in &self.map {
            let Some(&f) = self.factors.get(class as usize) else { continue };
            // `!(f < 1.0)` would drop NaN; the former host list kept it.
            if f >= 1.0 {
                continue;
            }
            out.push((dmx as usize, f.clamp(0.0, 1.0)));
        }
    }

    /// Factor per class for applying the map directly: `(false, _)` =
    /// skipped (factor ≥ 1, the entries the list leaves out), else the
    /// clamped factor (NaN kept, as in `entries_into`). Classes without a
    /// factor have no entry (skipped as well).
    pub fn class_table(&self) -> Vec<(bool, f32)> {
        self.factors.iter().map(|&f| if f >= 1.0 { (false, 1.0) } else { (true, f.clamp(0.0, 1.0)) }).collect()
    }

    /// True when every map slot is below `len` and listed once (then every
    /// subset is, too). Cached per map and buffer length.
    pub fn map_unique(&mut self, len: usize) -> bool {
        if let Some((l, u)) = self.unique {
            if l == len {
                return u;
            }
        }
        let mut seen = vec![false; len];
        let mut unique = true;
        for &(dmx, _) in &self.map {
            match seen.get_mut(dmx as usize) {
                Some(s) if !*s => *s = true,
                _ => {
                    unique = false;
                    break;
                }
            }
        }
        self.unique = Some((len, unique));
        unique
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_map_and_factors_like_the_former_list() {
        let mut c = IntensityClasses::default();
        c.set_map(3, vec![(4, 1), (5, 0), (6, 2), (7, 1)]);
        c.factors = vec![1.0, 0.5, f32::NAN];
        let mut out = Vec::new();
        c.entries_into(&mut out);
        assert_eq!(out.len(), 3);
        assert_eq!((out[0].0, out[0].1), (4, 0.5));
        assert!(out[1].0 == 6 && out[1].1.is_nan(), "NaN factors stay listed");
        assert_eq!((out[2].0, out[2].1), (7, 0.5));
        // Fewer factors than classes: a class without factor stays at full.
        c.factors = vec![0.25];
        c.entries_into(&mut out);
        assert_eq!(out, vec![(5, 0.25)]);
        // Clamped like `set_intensity`.
        c.factors = vec![-1.0, 0.5];
        c.entries_into(&mut out);
        assert_eq!(out, vec![(4, 0.5), (5, 0.0), (7, 0.5)]);
    }

    #[test]
    fn uniqueness_is_cached_per_buffer_length() {
        let mut c = IntensityClasses::default();
        c.set_map(1, vec![(1, 0), (600, 0)]);
        assert!(!c.map_unique(512), "slot 600 is outside a 512-slot buffer");
        assert!(c.map_unique(1024));
        c.set_map(1, vec![(1, 0), (1, 0)]);
        assert!(!c.map_unique(1024));
    }
}

//! Decoder of the compact scene payload (`WasmCanvas::sync_scene`), the
//! counterpart of `app/components/engine/canvas-scene-encoder.ts` (layout
//! documented there): per fixture a keyed record of fixture-level JSON plus
//! packed photometry and beams. Records are compared byte by byte with the
//! previous payload, so only changed fixtures are decoded.

use crate::types::{ColorChannel, FixtureBeam, FixtureCanvasData, LutChannel, ShutterChannel};

/// Payload magic ('PMC1', little endian).
pub const MAGIC: u32 = 0x3143_4d50;

/// Move payload magic ('PMM1', little endian), see `split_moves`.
pub const MOVE_MAGIC: u32 = 0x314d_4d50;

/// Record length of a reference part: the record is the one the canvas
/// already holds for (key, version); no bytes follow.
pub const REFERENCE_LEN: u32 = 0xffff_ffff;

/// Little-endian reader over a byte slice; every read fails cleanly at the end.
struct Reader<'a> {
    buf: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.at.checked_add(n).filter(|&e| e <= self.buf.len()).ok_or("scene payload truncated")?;
        let s = &self.buf[self.at..end];
        self.at = end;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, String> { Ok(self.take(1)?[0]) }
    fn u16(&mut self) -> Result<u16, String> { Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap())) }
    fn u32(&mut self) -> Result<u32, String> { Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
    fn f32(&mut self) -> Result<f32, String> { Ok(f32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
}

/// One record of a payload: fixture key, record version (unique per page
/// session for that content) and the record bytes.
pub struct Part<'a> {
    pub key: u32,
    pub version: u32,
    pub bytes: &'a [u8],
    /// A reference to the record the canvas holds for (key, version)
    /// (`REFERENCE_LEN`): `bytes` is empty.
    pub reference: bool,
}

/// One item of a move payload: the record of `key` with only its world
/// position changed, now known as `version`.
pub struct Move {
    pub key: u32,
    pub version: u32,
    pub world_x: f32,
    pub world_y: f32,
}

/// Splits a move payload: 'PMM1' (u32), count (u32), { key (u32),
/// version (u32), worldX (f32), worldY (f32) }*.
pub fn split_moves(payload: &[u8]) -> Result<Vec<Move>, String> {
    let mut r = Reader { buf: payload, at: 0 };
    if r.u32()? != MOVE_MAGIC { return Err("not a canvas move payload".into()); }
    let count = r.u32()? as usize;
    let mut out = Vec::with_capacity(count.min(payload.len() / 16));
    for _ in 0..count {
        out.push(Move { key: r.u32()?, version: r.u32()?, world_x: r.f32()?, world_y: r.f32()? });
    }
    Ok(out)
}

/// Splits a payload into its records, in payload order.
pub fn split(payload: &[u8]) -> Result<Vec<Part<'_>>, String> {
    let mut r = Reader { buf: payload, at: 0 };
    if r.u32()? != MAGIC { return Err("not a canvas scene payload".into()); }
    let count = r.u32()? as usize;
    let mut out = Vec::with_capacity(count.min(payload.len() / 12));
    for _ in 0..count {
        let key = r.u32()?;
        let version = r.u32()?;
        let len = r.u32()?;
        if len == REFERENCE_LEN {
            out.push(Part { key, version, bytes: &[], reference: true });
        } else {
            out.push(Part { key, version, bytes: r.take(len as usize)?, reference: false });
        }
    }
    Ok(out)
}

/// Photometry block of a beam or fixture.
#[derive(Default)]
struct Photometry {
    colors: Vec<ColorChannel>,
    luts: Vec<LutChannel>,
    shutters: Vec<ShutterChannel>,
    dimmers: Vec<usize>,
}

fn photometry(r: &mut Reader) -> Result<Photometry, String> {
    let mut p = Photometry::default();
    for _ in 0..r.u16()? {
        let index = r.u32()? as usize;
        let (cr, cg, cb) = (r.u8()?, r.u8()?, r.u8()?);
        r.u8()?;
        p.colors.push(ColorChannel { index, r: cr, g: cg, b: cb });
    }
    for _ in 0..r.u16()? {
        let index = r.u32()? as usize;
        let len = r.u16()? as usize;
        p.luts.push(LutChannel { index, lut: r.take(len)?.to_vec() });
    }
    for _ in 0..r.u16()? {
        let index = r.u32()? as usize;
        let len = r.u16()? as usize;
        let mut freq = Vec::with_capacity(len);
        for _ in 0..len { freq.push(r.f32()?); }
        p.shutters.push(ShutterChannel { index, freq });
    }
    for _ in 0..r.u16()? {
        p.dimmers.push(r.u32()? as usize);
    }
    Ok(p)
}

/// Decodes one fixture record.
pub fn decode_record(record: &[u8]) -> Result<FixtureCanvasData, String> {
    let mut r = Reader { buf: record, at: 0 };
    let json_len = r.u32()? as usize;
    let mut f: FixtureCanvasData = serde_json::from_slice(r.take(json_len)?)
        .map_err(|e| format!("Failed to parse fixture: {e}"))?;
    let p = photometry(&mut r)?;
    f.color_channels = p.colors;
    f.color_luts = p.luts;
    f.shutter_channels = p.shutters;
    f.dimmer_indices = p.dimmers;
    let beams = r.u32()? as usize;
    f.beams = Vec::with_capacity(beams.min(record.len() / 12));
    for _ in 0..beams {
        let local_x = r.f32()?;
        let local_y = r.f32()?;
        let p = photometry(&mut r)?;
        let n = r.u32()? as usize;
        let mut emitters = Vec::with_capacity(n.min(record.len() / 8));
        for _ in 0..n { emitters.push([r.f32()?, r.f32()?]); }
        let emitter_radius = r.f32()?;
        let svg_len = r.u16()?;
        let svg_element_id = if svg_len == 0xffff {
            None
        } else {
            Some(String::from_utf8_lossy(r.take(svg_len as usize)?).into_owned())
        };
        f.beams.push(FixtureBeam {
            id: String::new(),
            local_x,
            local_y,
            color_channels: p.colors,
            dimmer_index: None,
            color_luts: p.luts,
            shutter_channels: p.shutters,
            dimmer_indices: p.dimmers,
            svg_element_id,
            emitters,
            emitter_radius,
        });
    }
    Ok(f)
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Builds a record like the TS encoder: JSON head, photometry, beams.
    pub fn record(json: &str, beams: &[(f32, f32, &[(u32, [u8; 3])])]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(json.len() as u32).to_le_bytes());
        out.extend_from_slice(json.as_bytes());
        out.extend_from_slice(&[0; 8]); // empty fixture photometry (four u16 counts)
        out.extend_from_slice(&(beams.len() as u32).to_le_bytes());
        for (x, y, colors) in beams {
            out.extend_from_slice(&x.to_le_bytes());
            out.extend_from_slice(&y.to_le_bytes());
            out.extend_from_slice(&(colors.len() as u16).to_le_bytes());
            for (idx, [r, g, b]) in colors.iter() {
                out.extend_from_slice(&idx.to_le_bytes());
                out.extend_from_slice(&[*r, *g, *b, 0]);
            }
            out.extend_from_slice(&[0; 6]); // no luts, shutters, dimmers
            out.extend_from_slice(&0u32.to_le_bytes()); // no emitters
            out.extend_from_slice(&0f32.to_le_bytes());
            out.extend_from_slice(&0xffffu16.to_le_bytes());
        }
        out
    }

    /// Wraps records into a payload (version = a hash of the bytes, like a
    /// fresh version per distinct content).
    /// Version of a record in these tests (FNV-1a of its bytes).
    pub fn version_of(rec: &[u8]) -> u32 {
        rec.iter().fold(2166136261u32, |h, &b| (h ^ b as u32).wrapping_mul(16777619))
    }

    /// Payload whose `refs` keys are references (the canvas holds their
    /// record already); the others carry their bytes.
    pub fn payload_with_refs(records: &[(u32, Vec<u8>)], refs: &std::collections::HashSet<u32>) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&MAGIC.to_le_bytes());
        out.extend_from_slice(&(records.len() as u32).to_le_bytes());
        for (key, rec) in records {
            out.extend_from_slice(&key.to_le_bytes());
            out.extend_from_slice(&version_of(rec).to_le_bytes());
            if refs.contains(key) {
                out.extend_from_slice(&REFERENCE_LEN.to_le_bytes());
            } else {
                out.extend_from_slice(&(rec.len() as u32).to_le_bytes());
                out.extend_from_slice(rec);
            }
        }
        out
    }

    /// Move payload of (key, new record bytes, worldX, worldY).
    pub fn moves(items: &[(u32, &[u8], f32, f32)]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&MOVE_MAGIC.to_le_bytes());
        out.extend_from_slice(&(items.len() as u32).to_le_bytes());
        for (key, rec, x, y) in items {
            out.extend_from_slice(&key.to_le_bytes());
            out.extend_from_slice(&version_of(rec).to_le_bytes());
            out.extend_from_slice(&x.to_le_bytes());
            out.extend_from_slice(&y.to_le_bytes());
        }
        out
    }

    pub fn payload(records: &[(u32, Vec<u8>)]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&MAGIC.to_le_bytes());
        out.extend_from_slice(&(records.len() as u32).to_le_bytes());
        for (key, rec) in records {
            let version = rec.iter().fold(2166136261u32, |h, &b| (h ^ b as u32).wrapping_mul(16777619));
            out.extend_from_slice(&key.to_le_bytes());
            out.extend_from_slice(&version.to_le_bytes());
            out.extend_from_slice(&(rec.len() as u32).to_le_bytes());
            out.extend_from_slice(rec);
        }
        out
    }

    #[test]
    fn decodes_beams_and_photometry() {
        let rec = record(r#"{"id":"a","name":"A","worldX":0.5,"worldY":0.5,"width":1,"height":1,"svg":null,"channelStart":1}"#,
            &[(-0.25, 0.0, &[(0, [255, 0, 0]), (1, [0, 255, 0])]), (0.25, 0.0, &[])]);
        let p = payload(&[(7, rec)]);
        let parts = split(&p).unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].key, 7);
        let f = decode_record(parts[0].bytes).unwrap();
        assert_eq!(f.id, "a");
        assert_eq!(f.beams.len(), 2);
        assert_eq!(f.beams[0].color_channels.len(), 2);
        assert_eq!(f.beams[0].color_channels[1].index, 1);
        assert_eq!(f.beams[1].local_x, 0.25);
        assert!(f.beams[1].svg_element_id.is_none());
    }

    #[test]
    fn rejects_truncated_payloads() {
        let mut p = payload(&[(1, record(r#"{"id":"a","name":"","worldX":0,"worldY":0,"width":1,"height":1,"svg":null,"channelStart":0}"#, &[]))]);
        p.truncate(p.len() - 3);
        assert!(split(&p).is_err());
        assert!(split(&[1, 2, 3]).is_err());
    }
}

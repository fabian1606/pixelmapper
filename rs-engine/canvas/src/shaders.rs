//! GLSL of the instanced shape pass (see `gpu.rs`).
//!
//! The fragment shader reproduces what femtovg rasterizes for the same
//! shapes, so heads, rings and strip bodies look exactly as before:
//!  • curves are flattened like femtovg's `tesselate_bezier` (screen-space
//!    flatness test with `tess_tol` 0.25, max. 10 subdivisions) and the
//!    distance is measured to the resulting chord, not to the true curve;
//!  • fills fade over a 1 px fringe centred on the edge (`0.5 − d`),
//!    strokes over 1 px at both sides of the line (`hw + 0.5 − |d|`);
//!  • strokes thinner than 1 px are drawn 1 px wide with alpha w².
//! Output is premultiplied (blend ONE, ONE_MINUS_SRC_ALPHA, like femtovg).

/// Version line, precision and the polygon size limit of exact small dots.
const HEADER: &str = "#version 300 es\nprecision highp float;\n";

/// Dots with at most this many flattened points (radius below ~2.5 px)
/// are rasterized from femtovg's triangles; larger ones from chord distances
/// (their fringe no longer overlaps itself, so both agree).
const SMALL_POINTS: usize = 8;

/// GLSL shared by both stages: femtovg's curve flattening and miters.
const COMMON: &str = r#"
const float KAPPA = 0.5522848;
const float TESS_TOL = 0.25;

float cross2(vec2 a, vec2 b) { return a.x * b.y - a.y * b.x; }

// ── Exact small fills ──────────────────────────────────────────────────────
// Small ellipses (≤ SMALLP flattened points) are rasterized like femtovg's
// actual triangles: its 1 px fringe overlaps itself on shapes this small
// (tiny dots look brighter than their area), which no distance formula
// reproduces. The vertex shader flattens the polygon and computes its
// miters once per instance; the fragment shader rebuilds the fan and the
// fringe strip and composites every triangle covering the pixel centre.

const int MAXP = 16;
vec2 g_pts[MAXP];
int g_n;

// femtovg add_point (no merging; overflow counts past MAXP).
void addPoint(vec2 p) {
    if (g_n < MAXP) g_pts[g_n] = p;
    g_n++;
}

// Flattens the ellipse { M·u } in femtovg's path order; false when it has
// more than MAXP points.
bool flattenEllipse(mat2 M) {
    vec2 dirs[5] = vec2[5](vec2(-1.0, 0.0), vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(0.0, -1.0), vec2(-1.0, 0.0));
    g_n = 0;
    addPoint(M * dirs[0]);
    for (int q = 0; q < 4; q++) {
        vec2 v0 = dirs[q];
        vec2 v1 = dirs[q + 1];
        // Depth-first subdivision stack (first half on top).
        vec2 s1[8]; vec2 s2[8]; vec2 s3[8]; vec2 s4[8]; int sl[8];
        int sp = 0;
        s1[0] = M * v0; s2[0] = M * (v0 + KAPPA * v1); s3[0] = M * (v1 + KAPPA * v0); s4[0] = M * v1; sl[0] = 0;
        sp = 1;
        for (int guard = 0; guard < 64; guard++) {
            if (sp == 0) break;
            sp--;
            vec2 p1 = s1[sp]; vec2 p2 = s2[sp]; vec2 p3 = s3[sp]; vec2 p4 = s4[sp]; int lv = sl[sp];
            vec2 d = p4 - p1;
            float d2 = abs(cross2(p2 - p4, d));
            float d3 = abs(cross2(p3 - p4, d));
            if ((d2 + d3) * (d2 + d3) < TESS_TOL * dot(d, d)) {
                addPoint(p4);
                if (g_n > MAXP) return false;
                continue;
            }
            if (lv >= 10 || sp > 5) return false;
            vec2 p12 = (p1 + p2) * 0.5; vec2 p23 = (p2 + p3) * 0.5; vec2 p34 = (p3 + p4) * 0.5;
            vec2 p123 = (p12 + p23) * 0.5; vec2 p234 = (p23 + p34) * 0.5; vec2 p1234 = (p123 + p234) * 0.5;
            s1[sp] = p1234; s2[sp] = p234; s3[sp] = p34; s4[sp] = p4; sl[sp] = lv + 1; sp++;
            s1[sp] = p1; s2[sp] = p12; s3[sp] = p123; s4[sp] = p1234; sl[sp] = lv + 1; sp++;
        }
    }
    // Closing point equal to the first one is dropped.
    vec2 e = g_pts[g_n - 1] - g_pts[0];
    if (dot(e, e) < 0.0001) g_n--;
    return true;
}

// Miter extrusion of point i (femtovg calculate_joins).
vec2 miter(int i) {
    vec2 p0 = g_pts[(i + g_n - 1) % g_n];
    vec2 p1 = g_pts[i];
    vec2 p2 = g_pts[(i + 1) % g_n];
    vec2 d0 = normalize(p1 - p0);
    vec2 d1 = normalize(p2 - p1);
    vec2 dm = (vec2(d0.y, -d0.x) + vec2(d1.y, -d1.x)) * 0.5;
    float r2 = dot(dm, dm);
    if (r2 > 0.000001) dm *= min(1.0 / r2, 600.0);
    return dm;
}

"#;

/// Vertex shader body: expands one quad per instance around its shape (screen px).
const VERTEX_BODY: &str = r#"
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec2 a_center;
layout(location = 2) in vec4 a_axes;
layout(location = 3) in vec4 a_shape;
layout(location = 4) in vec4 a_color;
uniform vec3 u_cam;
uniform vec2 u_view;
out vec2 v_p;
flat out vec4 v_m;
flat out vec4 v_shape;
flat out vec4 v_color;
flat out float v_hw;
// Small dots: inner / outer fringe vertices (two per vec4) and their count.
flat out uvec4 v_fringe[SMALLP / 2];
flat out int v_n;

// Half extents of the ellipse { M·u : |u| = 1 }.
vec2 ellipseExt(mat2 M) {
    return vec2(length(vec2(M[0].x, M[1].x)), length(vec2(M[0].y, M[1].y)));
}

// femtovg Transform2D::average_scale (row norms of [a c] / [b d]).
float avgScale(mat2 M) {
    return (length(vec2(M[0].x, M[1].x)) + length(vec2(M[0].y, M[1].y))) * 0.5;
}

void main() {
    float s = u_cam.z;
    vec2 c = a_center * s + u_cam.xy;
    int kind = int(a_shape.x + 0.5);
    float alpha = a_shape.w;
    vec2 pos;
    v_shape = a_shape;
    v_hw = 0.0;
    v_n = 0;
    for (int i = 0; i < SMALLP / 2; i++) v_fringe[i] = uvec4(0u);
    if (kind == 3) {
        // Stroke segment A→B (strip body / outline): width max(p0, p1 / s) world px.
        vec2 b = a_axes.xy * s + u_cam.xy;
        float w = max(a_shape.y, a_shape.z / s) * s;
        if (w < 1.0) { alpha *= w * w; w = 1.0; }
        v_hw = w * 0.5;
        vec2 d = b - c;
        float len = length(d);
        vec2 dir = len > 0.0 ? d / len : vec2(1.0, 0.0);
        vec2 n = vec2(-dir.y, dir.x);
        float pad = v_hw + 1.0;
        vec2 q = vec2(a_corner.x < 0.0 ? -pad : len + pad, a_corner.y * pad);
        pos = c + dir * q.x + n * q.y;
        v_m = vec4(d, a_axes.zw);
    } else {
        mat2 M = mat2(a_axes.xy, a_axes.zw) * s;
        vec2 ext;
        if (kind == 0) {
            // A mirrored fill fades out up to 1.5 px outside (femtovg's concave path).
            ext = ellipseExt(M) + (determinant(M) < 0.0 ? 0.5 : 0.0);
            v_m = vec4(M[0], M[1]);
            // Small dots are rasterized from femtovg's triangles (fragment shader):
            // per point the inner and outer fringe vertex (miter offsets).
            if (flattenEllipse(M) && g_n <= SMALLP) {
                v_n = g_n;
                float lw = (a_shape.y > 0.5 || determinant(M) < 0.0) ? 1.5 : 0.5;
                vec2 vin[SMALLP];
                vec2 vout[SMALLP];
                for (int i = 0; i < SMALLP; i++) {
                    vec2 dm = i < g_n ? miter(i) : vec2(0.0);
                    vec2 pt = i < g_n ? g_pts[i] : vec2(0.0);
                    vin[i] = pt + dm * lw;
                    vout[i] = pt - dm * 0.5;
                }
                // Half floats (two vertices per uvec4 lane pair) keep the varyings small.
                vec2 lim = vec2(0.0);
                for (int i = 0; i < SMALLP / 2; i++) {
                    v_fringe[i] = uvec4(packHalf2x16(vin[2 * i]), packHalf2x16(vin[2 * i + 1]),
                                        packHalf2x16(vout[2 * i]), packHalf2x16(vout[2 * i + 1]));
                }
                for (int i = 0; i < SMALLP; i++) {
                    if (i < g_n) lim = max(lim, max(abs(vin[i]), abs(vout[i])));
                }
                // The fringe triangles never reach beyond their vertices.
                ext = lim - 1.0;
            }
        } else {
            // Ring width in screen px = style::RING_WIDTH_PX (1.0).
            float w = 1.0 * avgScale(mat2(a_axes.xy, a_axes.zw));
            v_hw = max(w, 1.0) * 0.5;
            if (kind == 1) {
                M *= a_shape.y + 2.0 / s;
                ext = ellipseExt(M);
            } else {
                ext = abs(M[0]) * a_shape.y + abs(M[1]) * a_shape.z;
                v_shape.w = 4.0 / s;
            }
            ext += v_hw;
            v_m = vec4(M[0], M[1]);
        }
        ext += 1.0;
        v_p = a_corner * ext;
        pos = c + v_p;
    }
    if (kind == 3) v_p = pos - c;
    v_color = vec4(a_color.rgb, a_color.a * alpha);
    // Invisible instances (e.g. an outline that is off) produce no fragments.
    if (v_color.a <= 0.0) pos = vec2(-1e5);
    gl_Position = vec4(2.0 * pos.x / u_view.x - 1.0, 1.0 - 2.0 * pos.y / u_view.y, 0.0, 1.0);
}
"#;

/// Fragment shader body: coverage of the flattened shape.
const FRAGMENT_BODY: &str = r#"
in vec2 v_p;
flat in vec4 v_m;
flat in vec4 v_shape;
flat in vec4 v_color;
flat in float v_hw;
flat in uvec4 v_fringe[SMALLP / 2];
flat in int v_n;
out vec4 o_color;

// Inner / outer fringe vertex k of a small dot.
vec2 vIn(int k) { uvec4 v = v_fringe[k / 2]; return unpackHalf2x16(k % 2 == 0 ? v.x : v.y); }
vec2 vOut(int k) { uvec4 v = v_fringe[k / 2]; return unpackHalf2x16(k % 2 == 0 ? v.z : v.w); }

// Signed distance (screen px, outside positive) from p to the chord of the
// flattened quarter arc { M·(sx·cos t, sy·sin t) } that contains p's
// direction: femtovg's recursive bezier flattening, followed down to p.
float arcDist(vec2 p, mat2 M, vec2 sgn) {
    vec2 v0 = vec2(sgn.x, 0.0);
    vec2 v1 = vec2(0.0, sgn.y);
    vec2 p1 = M * v0;
    vec2 p2 = M * (v0 + KAPPA * v1);
    vec2 p3 = M * (v1 + KAPPA * v0);
    vec2 p4 = M * v1;
    for (int level = 0; level < 10; level++) {
        vec2 d = p4 - p1;
        float d2 = abs(cross2(p2 - p4, d));
        float d3 = abs(cross2(p3 - p4, d));
        if ((d2 + d3) * (d2 + d3) < TESS_TOL * dot(d, d)) break;
        vec2 p12 = (p1 + p2) * 0.5;
        vec2 p23 = (p2 + p3) * 0.5;
        vec2 p34 = (p3 + p4) * 0.5;
        vec2 p123 = (p12 + p23) * 0.5;
        vec2 p234 = (p23 + p34) * 0.5;
        vec2 p1234 = (p123 + p234) * 0.5;
        // Keep the half whose sector (seen from the centre) holds p.
        if (cross2(p1234, p) * cross2(p1234, p1) >= 0.0) {
            p2 = p12; p3 = p123; p4 = p1234;
        } else {
            p1 = p1234; p2 = p234; p3 = p34;
        }
    }
    vec2 e = p4 - p1;
    vec2 n = vec2(e.y, -e.x);
    float l = length(n);
    if (l <= 0.0) return length(p) - length(p1);
    n /= l;
    if (dot(n, p1) < 0.0) n = -n;
    return dot(p - p1, n);
}

// Barycentric weights of p in triangle abc (either winding: femtovg's
// fills are not culled); ties on a shared edge go to one triangle only.
// `ccw`: the winding (stencil increments for one, decrements for the other).
bool covers(vec2 p, vec2 a, vec2 b, vec2 c, out vec3 w, out bool ccw) {
    float area = cross2(b - a, c - a);
    ccw = area > 0.0;
    if (area == 0.0) return false;
    // Normalize to area < 0 by swapping b and c (weights swapped back below).
    bool swapped = area > 0.0;
    if (swapped) { vec2 t = b; b = c; c = t; area = -area; }
    float e0 = cross2(c - b, p - b);
    float e1 = cross2(a - c, p - c);
    float e2 = cross2(b - a, p - a);
    if (e0 > 0.0 || e1 > 0.0 || e2 > 0.0) return false;
    if (e0 == 0.0 && !(c.y - b.y > 0.0 || (c.y == b.y && c.x > b.x))) return false;
    if (e1 == 0.0 && !(a.y - c.y > 0.0 || (a.y == c.y && a.x > c.x))) return false;
    if (e2 == 0.0 && !(b.y - a.y > 0.0 || (b.y == a.y && b.x > a.x))) return false;
    w = vec3(e0, e1, e2) / area;
    if (swapped) w = w.xzy;
    return true;
}

// Coverage of femtovg's antialiased fill of the flattened polygon:
// convex = fan + half fringe (inner u 0.5); concave (multi-dot paths,
// mirrored frames) = stencil of the fan + tent fringe (inner u 0) outside it.
// The fan vertex is the inner vertex (convex) or the midpoint (concave).
float exactFill(vec2 p, bool concave) {
    vec3 w;
    bool ccw;
    vec2 in0 = vIn(0);
    vec2 out0 = vOut(0);
    vec2 f0 = concave ? (in0 + out0) * 0.5 : in0;
    vec2 fPrev = concave ? (vIn(1) + vOut(1)) * 0.5 : vIn(1);
    int winding = 0;
    for (int i = 2; i < SMALLP; i++) {
        if (i >= v_n) break;
        vec2 fc = concave ? (vIn(i) + vOut(i)) * 0.5 : vIn(i);
        if (covers(p, f0, fPrev, fc, w, ccw)) {
            // Convex: the fan is drawn directly; concave: stencil, non-zero rule.
            if (!concave) return 1.0;
            winding += ccw ? 1 : -1;
        }
        fPrev = fc;
    }
    if (winding != 0) return 1.0;
    float uIn = concave ? 0.0 : 0.5;
    float keep = 1.0;
    vec2 aIn = in0;
    vec2 aOut = out0;
    for (int k = 1; k <= SMALLP; k++) {
        bool closing = k >= v_n;
        int kk = min(k, SMALLP - 1);
        vec2 bIn = closing ? in0 : vIn(kk);
        vec2 bOut = closing ? out0 : vOut(kk);
        // Strip triangles (in_a, out_a, in_b) and (in_b, out_a, out_b).
        if (covers(p, aIn, aOut, bIn, w, ccw)) {
            float x = uIn * (w.x + w.z) + w.y;
            keep *= 1.0 - clamp(1.0 - abs(2.0 * x - 1.0), 0.0, 1.0);
        }
        if (covers(p, bIn, aOut, bOut, w, ccw)) {
            float x = uIn * w.x + w.y + w.z;
            keep *= 1.0 - clamp(1.0 - abs(2.0 * x - 1.0), 0.0, 1.0);
        }
        if (closing) break;
        aIn = bIn;
        aOut = bOut;
    }
    return 1.0 - keep;
}

// Quadrant signs of a local point (0 counts as positive).
vec2 quadrant(vec2 u) {
    return vec2(u.x >= 0.0 ? 1.0 : -1.0, u.y >= 0.0 ? 1.0 : -1.0);
}

// Signed distance to femtovg's rounded rect ±hw × ±hh (corner r) in frame M.
float rrectDist(vec2 p, mat2 M, float hw, float hh, float r) {
    mat2 Mi = inverse(M);
    vec2 q = Mi * p;
    float rx = r < 0.1 ? 0.0 : min(r, hw);
    float ry = r < 0.1 ? 0.0 : min(r, hh);
    vec2 aq = abs(q);
    if (rx > 0.0 && ry > 0.0 && aq.x > hw - rx && aq.y > hh - ry) {
        vec2 sgn = quadrant(q);
        vec2 corner = sgn * vec2(hw - rx, hh - ry);
        return arcDist(p - M * corner, M * mat2(rx, 0.0, 0.0, ry), sgn);
    }
    // Straight edges: distance to the lines q.x = ±hw / q.y = ±hh in screen px.
    float dx = (aq.x - hw) / length(vec2(Mi[0].x, Mi[1].x));
    float dy = (aq.y - hh) / length(vec2(Mi[0].y, Mi[1].y));
    return max(dx, dy);
}

// femtovg round cap: a fan of `ncap` rim points (curve_divisions of the
// half width, tess_tol 0.25) at radius hw + 0.5; the mask falls linearly
// from the centre to each chord, so thin strokes get visibly polygonal caps.
float roundCap(vec2 q, vec2 dir, float hw) {
    float w = hw + 0.5;
    float da = acos(hw / (hw + TESS_TOL)) * 2.0;
    float ncap = max(2.0, ceil(3.14159265 / da));
    float step = 3.14159265 / (ncap - 1.0);
    float along = dot(q, dir);
    float across = cross2(dir, q);
    float phi = atan(across, along) + 1.57079633;
    float i = clamp(floor(phi / step), 0.0, ncap - 2.0);
    float beta = -1.57079633 + (i + 0.5) * step;
    float proj = along * cos(beta) + across * sin(beta);
    float chord = w * cos(step * 0.5);
    return clamp(w * (1.0 - proj / chord), 0.0, 1.0);
}

void main() {
    int kind = int(v_shape.x + 0.5);
    float cov;
    if (kind == 3) {
        // Segment: owned sector between the joint bisectors, round caps/joins.
        vec2 b = v_m.xy;
        if (v_m.z < 90.0 && dot(v_p, vec2(cos(v_m.z), sin(v_m.z))) < 0.0) discard;
        if (v_m.w < 90.0 && dot(v_p - b, vec2(cos(v_m.w), sin(v_m.w))) <= 0.0) discard;
        float l2 = dot(b, b);
        float t = l2 > 0.0 ? clamp(dot(v_p, b) / l2, 0.0, 1.0) : 0.0;
        vec2 dir = l2 > 0.0 ? b / sqrt(l2) : vec2(1.0, 0.0);
        if (t <= 0.0 && v_m.z >= 90.0) {
            cov = roundCap(v_p, -dir, v_hw);
        } else if (t >= 1.0 && v_m.w >= 90.0) {
            cov = roundCap(v_p - b, dir, v_hw);
        } else {
            cov = clamp(v_hw + 0.5 - length(v_p - b * t), 0.0, 1.0);
        }
    } else {
        mat2 M = mat2(v_m.xy, v_m.zw);
        if (kind == 2) {
            cov = clamp(v_hw + 0.5 - abs(rrectDist(v_p, M, v_shape.y, v_shape.z, v_shape.w)), 0.0, 1.0);
        } else if (kind == 0) {
            // femtovg treats a mirrored ellipse (all right turns) as concave:
            // stencil fill of its offset polygon, which then lies outside.
            bool concave = v_shape.y > 0.5 || determinant(M) < 0.0;
            if (v_n > 0) {
                cov = exactFill(v_p, concave);
            } else {
                float d = arcDist(v_p, M, quadrant(inverse(M) * v_p));
                cov = determinant(M) < 0.0 ? (d < 0.5 ? 1.0 : clamp(1.5 - d, 0.0, 1.0)) : clamp(0.5 - d, 0.0, 1.0);
            }
        } else {
            float d = arcDist(v_p, M, quadrant(inverse(M) * v_p));
            cov = clamp(v_hw + 0.5 - abs(d), 0.0, 1.0);
        }
    }
    float a = v_color.a * cov;
    if (a <= 0.0) discard;
    o_color = vec4(v_color.rgb * a, a);
}
"#;

/// Full vertex shader source.
pub fn vertex() -> String {
    format!("{HEADER}#define SMALLP {SMALL_POINTS}\n{COMMON}{VERTEX_BODY}")
}

/// Full fragment shader source.
pub fn fragment() -> String {
    format!("{HEADER}#define SMALLP {SMALL_POINTS}\n{COMMON}{FRAGMENT_BODY}")
}

// ── Widest row-number candidates ──────────────────────────────────────────
//
// The row-number column holds `prefix + 1 … prefix + n`. Instead of feeding
// all n numbers to the widest-text search, this generates the few numbers
// that can be the widest under an additive per-digit width model: `n`
// itself, every number that matches a prefix of `n`, then has a smaller
// digit and continues with the widest digit only, and the widest number
// with one digit less. Kerning is left to the exact measurement of the
// widest-text search.

/** Candidate texts for a `prefix + (1…n)` column; `digitWidth(d)` in px. */
export function indexColumnCandidates(
  n: number,
  digitWidth: (digit: number) => number,
  prefix = '',
): string[] {
  if (!(n >= 1)) return [];
  const digits = String(Math.floor(n));
  const len = digits.length;
  // Widest digit overall and widest non-zero digit (for leading positions).
  let wide = 0;
  let wideLead = 1;
  for (let d = 0; d <= 9; d++) {
    if (digitWidth(d) > digitWidth(wide)) wide = d;
    if (d > 0 && digitWidth(d) > digitWidth(wideLead)) wideLead = d;
  }
  const out = new Set<string>([digits]);
  for (let p = 0; p < len; p++) {
    const limit = Number(digits[p]);
    const rest = String(wide).repeat(len - p - 1);
    for (let c = p === 0 ? 1 : 0; c < limit; c++) out.add(digits.slice(0, p) + c + rest);
  }
  if (len > 1) out.add(String(wideLead) + String(wide).repeat(len - 2));
  return [...out].map((s) => prefix + s);
}

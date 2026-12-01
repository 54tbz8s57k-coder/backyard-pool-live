// mist_core.js: the pure-JS half of the mist module (MIST_SPEC.md sections 4-7, 10). No three.js, no DOM, no GPU:
// node can import and test everything here. mist.js (the three r170 half) builds on it.
//
// Units: metres, seconds, kg; y-up three axes (three (x, y, z) = Blender (x, z, -y)). Light in the pool's klx-scaled
// linear units: an irradiance E in klx gives a white-card radiance E / pi.
// "[RESEARCH x]" and "[SPEC x]" cite renders/pool/rainbow/closeup/RESEARCH.md and SPEC.md; "[MS x]" is MIST_SPEC.md.

export const VERSION = 'mist_core/1';

// ------------------------------------------------------------------ constants
export const NROW = 48, NTH = 1971, NCLASS = 4, NELEV = 9;
export const SEGS = [[0, 10, 0.05, 0], [10, 120, 0.5, 200], [120, 125, 0.05, 420], [125, 145, 0.02, 520], [145, 170, 0.1, 1520], [170, 180, 0.05, 1770]];
export const LUMA = [0.2126, 0.7152, 0.0722];
export const PHYS = { RHO_W: 1000, MU: 1.83e-5, NU: 1.55e-5, RHO_A: 1.18, G: 9.81 };   // [SPEC 3]
export const Q_ROW = Math.pow(1000, 1 / 47), LN_Q = Math.log(Q_ROW);
export const DEG = Math.PI / 180;
export const JET = { TANB: Math.tan(25 * DEG), XREF: 0.3, IT: 0.25, LTURB: 0.15 };   // [SPEC 6.3, RESEARCH 2.5]
export const POOL = { hx: 2.75, hz: 1.5, waterY: -0.12, deckY: 0, copingX: 3.05, copingZ: 1.8 };
export const SITE = { bearing: 131, north: [-0.656, 0, -0.755] };
// fine-drop classes for the parcels (MS 8.1): fixed radius bands, shared by every source
export const CLASS_EDGES_UM = [0, 8, 20, 45, Infinity];
export const CLASS_TABLE_MAX_UM = 200;     // C3's table shape is averaged over 45 um to the fine side's end, at most 200 um (MS 8.1; Review log R6)
export const RIPPLE_UNIT = 5.7e-4;          // kg m/s: one 6 mm splash-crown drop at 5 m/s = strength 1 (MS 6.5)
// MS 9, re-derived in the Review log (R17-R21) from measured costs: ~120-135 ns per particle-tick in node on the i9 after
// the R17 rewrite (a phone is ~3-5x slower), and GPU fill budgets in millions of low-resolution splat fragments
// (fillM), full-resolution glint fragments (glintM) and mirror-pass parcel fragments (mirrorM). tick: the longest sim
// tick (Low runs one 1/30 s tick per phone frame; drops younger than 0.12 s are sub-stepped in halves).
export const BUDGETS = {
  low: { particles: 2048, parcels: 128, volScale: 0.25, lamps: 2, ms: false, cpuMs: 0.6, gpuMs: 1.6, tick: 1 / 30, fillM: 0.25, glintM: 0.35, mirror: 0, mirrorM: 0, glintMaxPx: 48 },
  medium: { particles: 12288, parcels: 384, volScale: 0.25, lamps: 3, ms: true, cpuMs: 1.2, gpuMs: 1.5, tick: 1 / 60, fillM: 2.0, glintM: 2.0, mirror: 2, mirrorM: 0.6, glintMaxPx: 64 },
  high: { particles: 32768, parcels: 768, volScale: 1 / 3, lamps: 3, ms: true, cpuMs: 3.0, gpuMs: 2.5, tick: 1 / 60, fillM: 5.0, glintM: 4.0, mirror: 2, mirrorM: 1.5, glintMaxPx: 64 },
};
export const FLOORS = { particles: 1024, parcels: 48 };

// ------------------------------------------------------------------ small maths
export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const lum = (c) => c[0] * LUMA[0] + c[1] * LUMA[1] + c[2] * LUMA[2];
export function erf(x) {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
export const Phi = (x) => 0.5 * (1 + erf(x * Math.SQRT1_2));
export function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) * 2.3283064365386963e-10; }; }
export function hashSeed(...xs) { let h = 0x811c9dc5 >>> 0; for (const x of xs) { h ^= (x >>> 0) & 0xffffffff; h = Math.imul(h, 0x01000193) >>> 0; h ^= h >>> 15; } return h >>> 0 || 1; }
export const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  mul: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  len: (a) => Math.hypot(a[0], a[1], a[2]),
  norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
  angle: (a, b) => Math.atan2(Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]),
};
const toArr = (v) => (v == null ? v : Array.isArray(v) ? v : (v.isVector3 || ('x' in v && 'y' in v && 'z' in v)) ? [v.x, v.y, v.z] : Array.from(v));
export { toArr };
// orthonormal basis around a unit axis
export function basis(a) {
  const t = Math.abs(a[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const e1 = v3.norm(v3.cross(t, a)), e2 = v3.cross(a, e1);
  return [e1, e2];
}

// ------------------------------------------------------------------ half floats
export const HALF2F = (() => {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
    t[h] = s * (e === 0 ? m * Math.pow(2, -24) : e === 31 ? (m ? NaN : Infinity) : (1 + m / 1024) * Math.pow(2, e - 15));
  }
  return t;
})();
const _f32 = new Float32Array(1), _u32 = new Uint32Array(_f32.buffer);
export function toHalf(v) {
  _f32[0] = v; const x = _u32[0];
  const sign = (x >>> 16) & 0x8000; const e = ((x >>> 23) & 0xff) - 127 + 15; let m = x & 0x7fffff;
  if (((x >>> 23) & 0xff) === 0xff) return sign | 0x7c00 | (m ? 0x200 : 0);
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) { if (e < -10) return sign; m = (m | 0x800000) >>> (1 - e); return sign | ((m + 0x1000) >>> 13); }
  return (sign | (e << 10) | (m >>> 13)) + ((m >>> 12) & 1);
}

// ------------------------------------------------------------------ theta grid [SPEC 4.2]
export function thIdx(th) {
  th = clamp(th, 0, 180);
  return th < 10 ? th / 0.05 : th < 120 ? 200 + (th - 10) / 0.5 : th < 125 ? 420 + (th - 120) / 0.05
    : th < 145 ? 520 + (th - 125) / 0.02 : th < 170 ? 1520 + (th - 145) / 0.1 : 1770 + (th - 170) / 0.05;
}
export function thOf(j) {
  return j < 200 ? j * 0.05 : j < 420 ? 10 + (j - 200) * 0.5 : j < 520 ? 120 + (j - 420) * 0.05
    : j < 1520 ? 125 + (j - 520) * 0.02 : j < 1770 ? 145 + (j - 1520) * 0.1 : 170 + (j - 1770) * 0.05;
}
export const TH = (() => { const t = new Float64Array(NTH); for (let j = 0; j < NTH; j++) t[j] = thOf(j); return t; })();

// ------------------------------------------------------------------ tables (drop_F/1)
// Validation as the close-up demo's loadEmbeddedTables. bin: ArrayBuffer | Uint8Array; json: parsed object.
export function decodeTables(bin, json) {
  const meta = json;
  const fail = (m) => { throw new Error('Mist tables: ' + m); };
  if (!meta || typeof meta !== 'object') fail('the JSON is missing.');
  if (meta.format && meta.format !== 'drop_F/1') fail('unknown format "' + meta.format + '" (expected drop_F/1).');
  if ((meta.n_rows | 0) !== NROW || (meta.n_theta | 0) !== NTH) fail('wrong shape ' + meta.n_rows + ' x ' + meta.n_theta + ' (expected 48 x 1971).');
  for (const k of ['radii_um', 'k', 'Qsca', 'Qext', 'g']) if (!Array.isArray(meta[k]) || meta[k].length !== NROW) fail('key "' + k + '" is missing or not 48 long.');
  meta.radii_um.forEach((r, i) => { const want = Math.pow(1000, i / 47); if (!(Math.abs(r / want - 1) < 1e-3)) fail('radius row ' + i + ' = ' + r + ' um, expected ' + want.toFixed(4) + ' um.'); });
  if (Array.isArray(meta.theta_segments)) meta.theta_segments.forEach((s, i) => {
    const e = SEGS[i];
    if (!e || Math.abs(s[0] - e[0]) > 1e-6 || Math.abs(s[1] - e[1]) > 1e-6 || Math.abs(s[2] - e[2]) > 1e-9 || (s[3] | 0) !== e[3]) fail('theta segment ' + i + ' ' + JSON.stringify(s) + ' does not match SPEC 4.2.');
  });
  let bytes = bin instanceof Uint8Array ? bin : new Uint8Array(bin);
  const n = NROW * NTH * 4;
  if (bytes.byteLength !== n * 2) fail('the binary has ' + bytes.byteLength + ' bytes; expected ' + (n * 2) + '.');
  if (bytes.byteOffset % 2) bytes = bytes.slice();
  // the file is little-endian; every platform three runs on is little-endian, so the raw view is the GPU upload as is
  const half = new Uint16Array(bytes.buffer, bytes.byteOffset, n);
  const rows = []; let bad = 0;
  for (let i = 0; i < NROW; i++) {
    const sc = Math.pow(2, meta.k[i] | 0), row = new Float32Array(NTH * 4);
    for (let j = 0; j < NTH * 4; j++) {
      const v = HALF2F[half[i * NTH * 4 + j]];
      if (!Number.isFinite(v)) bad++;
      row[j] = (j & 3) < 3 ? v * sc : clamp(v, 0, 1);
    }
    rows.push(row);
  }
  if (bad) fail('the binary holds ' + bad + ' NaN or Inf values (check N3).');
  const T = {
    meta, rows, half,
    rUm: meta.radii_um.slice(), r: meta.radii_um.map(x => x * 1e-6), k: meta.k.map(x => x | 0),
    scale: meta.k.map(x => Math.pow(2, x | 0)), Qsca: meta.Qsca.slice(), Qext: meta.Qext.slice(), g: meta.g.slice(),
    QscaRGB: meta.rows && meta.rows.Qsca_rgb ? meta.rows.Qsca_rgb.map(a => a.slice(0, 3)) : null,
  };
  T.Y = rows.map(row => { const y = new Float32Array(NTH); for (let j = 0; j < NTH; j++) y[j] = row[j * 4] * LUMA[0] + row[j * 4 + 1] * LUMA[1] + row[j * 4 + 2] * LUMA[2]; return y; });
  return T;
}
export function sampleRow(row, c, th) {
  const x = clamp(thIdx(th), 0, NTH - 1); const j = Math.min(Math.floor(x), NTH - 2); const f = x - j;
  return row[j * 4 + c] * (1 - f) + row[(j + 1) * 4 + c] * f;
}
// F (RGB) of a drop of radius r (m) at theta (deg): rows interpolated in ln r, as the shaders do
export function dropF(T, r, th) {
  const fi = clamp(Math.log(r / 1e-6) / Math.log(1000) * 47, 0, 47), i0 = Math.min(46, Math.floor(fi)), w = fi - i0;
  return [0, 1, 2].map(c => sampleRow(T.rows[i0], c, th) * (1 - w) + sampleRow(T.rows[i0 + 1], c, th) * w);
}
// peak of a profile on [th0, th1] with parabolic refinement; returns {th, v, j}
export function peakOf(prof, th0, th1) {
  const j0 = Math.round(thIdx(th0)), j1 = Math.round(thIdx(th1));
  let bj = j0, bv = -Infinity;
  for (let j = j0; j <= j1; j++) if (prof[j] > bv) { bv = prof[j]; bj = j; }
  // Half-float storage flattens broad peaks into runs of equal samples (~0.1 deg wide for 9-35 um drops): take the
  // centre of the run rather than its first sample (2026-11-23; T1d was 0.08 deg off on the air-relative tables).
  let bk = bj; while (bk < j1 && prof[bk + 1] === bv) bk++;
  let th = TH[bj];
  if (bk > bj) th = 0.5 * (TH[bj] + TH[bk]);
  else if (bj > j0 && bj < j1) {
    const y0 = prof[bj - 1], y1 = prof[bj], y2 = prof[bj + 1], den = y0 - 2 * y1 + y2;
    if (den < 0) th += clamp(0.5 * (y0 - y2) / den, -0.5, 0.5) * (TH[bj + 1] - TH[bj]);
  }
  return { th, v: bv, j: bj, atEdge: bj === j0 || bj === j1 };
}

// ------------------------------------------------------------------ drop sizes: Rosin-Rammler in volume [SPEC 3]
export function rrCdf(D, dv50, q) { const X = dv50 / Math.pow(Math.LN2, 1 / q); return 1 - Math.exp(-Math.pow(D / X, q)); }
export function spanFromQ(q) { return (Math.pow(Math.log(10), 1 / q) - Math.pow(-Math.log(0.9), 1 / q)) / Math.pow(Math.LN2, 1 / q); }
export function qFromSpan(span) {
  let lo = 0.3, hi = 20;   // span falls as q grows
  for (let it = 0; it < 100; it++) { const mid = 0.5 * (lo + hi); if (spanFromQ(mid) > span) lo = mid; else hi = mid; }
  return 0.5 * (lo + hi);
}
// volume fraction per table row; mass outside 1-1000 um goes to the end rows [SPEC 5.1]
export function rowWeights(T, dv50um, q) {
  const sq = Math.sqrt(Q_ROW), dV = new Float64Array(NROW);
  let s = 0;
  for (let i = 0; i < NROW; i++) {
    const lo = i === 0 ? 0 : rrCdf(2 * T.rUm[i] / sq, dv50um, q), hi = i === NROW - 1 ? 1 : rrCdf(2 * T.rUm[i] * sq, dv50um, q);
    dV[i] = Math.max(0, hi - lo); s += dV[i];
  }
  const a = new Float64Array(NROW), n = new Float64Array(NROW); let sa = 0, sn = 0;
  for (let i = 0; i < NROW; i++) { dV[i] /= s; a[i] = dV[i] / T.r[i]; n[i] = dV[i] / T.r[i] ** 3; sa += a[i]; sn += n[i]; }
  for (let i = 0; i < NROW; i++) { a[i] /= sa; n[i] /= sn; }
  return { dV, a, n };
}
// volume median diameter of the binned DSD (um), interpolated in ln D
export function binnedDv50(T, dV) {
  let c = 0; const sq = Math.sqrt(Q_ROW);
  for (let i = 0; i < NROW; i++) {
    if (c + dV[i] >= 0.5) { const f = (0.5 - c) / dV[i]; return 2 * T.rUm[i] / sq * Math.pow(Q_ROW, f); }
    c += dV[i];
  }
  return 2 * T.rUm[NROW - 1];
}

// ------------------------------------------------------------------ the bow per size distribution (MS 7.6, [SPEC 5.4])
export function dsdProfileY(T, w) {
  const p = new Float64Array(NTH);
  for (let i = 0; i < NROW; i++) { const wi = w[i]; if (!(wi > 0)) continue; const y = T.Y[i]; for (let j = 0; j < NTH; j++) p[j] += wi * y[j]; }
  return p;
}
export function bowRadii(T, w) {
  const prof = dsdProfileY(T, w);
  const pr = peakOf(prof, 125, 145), se = peakOf(prof, 126, 132);
  let jl = pr.j, jh = pr.j;
  const jMin = Math.round(thIdx(120)), jMax = Math.round(thIdx(165));
  while (jl > jMin && prof[jl] > 0.5 * pr.v) jl--;
  while (jh < jMax && prof[jh] > 0.5 * pr.v) jh++;
  const secRatio = se.v / pr.v;
  const res = {
    primary: 180 - pr.th, band: [180 - TH[jh], 180 - TH[jl]], fwhm: TH[jh] - TH[jl],
    secondary: 180 - se.th, secAtEdge: se.atEdge, secRatio, peakY: pr.v,
  };
  // defaults when the DSD has no clear peak (MS 7.3 step 2)
  res.pSigma = Math.max(0.5, (res.band[1] - res.band[0]) / 2.355);
  if (!(res.fwhm > 0) || res.fwhm > 20) { res.primary = 41.5; res.pSigma = (42.7 - 40.3) / 2.355; res.defaultPrimary = true; }
  if (se.atEdge) { res.secondaryUse = 52; res.sSigma = (54 - 50) / 2.355; } else { res.secondaryUse = res.secondary; res.sSigma = 2.0 / 2.355 + 0.6; }
  return res;
}

// ------------------------------------------------------------------ sky gains (MS 8.1): G_up,i(e), G_dn,i(e) in luminance
// The sky patch omega at scattering angle theta around the view direction v (elevation e) lies above the horizon on
// the azimuth fraction f_up(theta, e); the azimuthal integral is done exactly, the theta integral by the trapezoid rule
// on the table's own grid (this replaces the spec's 2048 random directions; the result is the same integral, with no
// sampling noise in the forward peak).
export const ELEV_BINS = (() => { const a = []; for (let k = 0; k < NELEV; k++) a.push(-90 + 180 * k / (NELEV - 1)); return a; })();
export function fUp(th, eDeg) {
  const A = Math.cos(th * DEG) * Math.sin(eDeg * DEG), B = Math.sin(th * DEG) * Math.cos(eDeg * DEG);
  if (B < 1e-9) return A > 0 ? 1 : A < 0 ? 0 : 0.5;
  const c = -A / B;
  return c <= -1 ? 1 : c >= 1 ? 0 : Math.acos(c) / Math.PI;
}
// sin(theta), the grid steps and f_up per elevation bin depend only on the fixed theta grid: computed once (Review log
// R25: this took the load-time integral from ~57 ms to a few ms)
let SKY_PRE = null;
function skyPre() {
  if (SKY_PRE) return SKY_PRE;
  const sinT = new Float64Array(NTH), dth = new Float64Array(NTH), fu = new Float64Array(NELEV * NTH);
  for (let j = 0; j < NTH; j++) { sinT[j] = Math.sin(TH[j] * DEG); dth[j] = j > 0 ? (TH[j] - TH[j - 1]) * DEG : 0; }
  for (let k = 0; k < NELEV; k++) for (let j = 0; j < NTH; j++) fu[k * NTH + j] = fUp(TH[j], ELEV_BINS[k]);
  return (SKY_PRE = { sinT, dth, fu });
}
// gCut: the forward share of the scattering that the renderer treats as background passing straight through. The
// mist dims what is behind it by exp(-(1 - g) tau) [SPEC V6], so the fraction g of the scattered light, taken from
// the forward side, is already in the background; the sky in-scatter integrates only the rest, theta > theta_cut,
// where the cumulative forward integral reaches g (a delta-truncation matched to the (1 - g) alpha; Review log R4).
// gCut 0 integrates every theta (the closure check). Returns up/dn, the cut angle and the full total (= 4 pi Qsca_Y).
export function skyGainOfProfile(y, gCut = 0) {
  const { sinT, dth, fu } = skyPre();
  const s = new Float64Array(NTH);
  let tot = 0;
  for (let j = 0; j < NTH; j++) { s[j] = sinT[j] * y[j]; if (j > 0) tot += 0.5 * (s[j - 1] + s[j]) * dth[j]; }
  // the cut: interval jc (from jc - 1 to jc) holds it, at fraction fc of the interval's integral
  let jc = 1, fc = 0;
  if (gCut > 0) {
    const target = gCut * tot; let c = 0;
    for (let j = 1; j < NTH; j++) {
      const seg = 0.5 * (s[j - 1] + s[j]) * dth[j];
      if (c + seg >= target) { jc = j; fc = seg > 0 ? (target - c) / seg : 0; break; }
      c += seg; jc = j + 1;
    }
  }
  const up = new Float64Array(NELEV), dn = new Float64Array(NELEV);
  for (let k = 0; k < NELEV; k++) {
    const o = k * NTH;
    let su = 0, sd = 0;
    for (let j = jc; j < NTH; j++) {
      const a0 = s[j - 1], a1 = s[j], f0 = fu[o + j - 1], f1 = fu[o + j], w = 0.5 * dth[j] * (j === jc ? 1 - fc : 1);
      su += (a0 * f0 + a1 * f1) * w; sd += (a0 * (1 - f0) + a1 * (1 - f1)) * w;
    }
    up[k] = 2 * Math.PI * su; dn[k] = 2 * Math.PI * sd;
  }
  const thCut = gCut > 0 && jc < NTH ? TH[jc - 1] + fc * (TH[jc] - TH[jc - 1]) : 0;
  return { up, dn, thCut, total: 2 * Math.PI * tot };
}
// opts.cut (default true): truncate each drop row at its own g, and the class rows at opts.classG (the g the parcel
// alpha uses; a number or one per class). closure is always the full integral against 4 pi Qsca (T4).
export function skyGains(T, classY, opts = {}) {
  const cut = opts.cut !== false;
  const nr = NROW + (classY ? classY.length : 0);
  const G = new Float32Array(nr * NELEV * 2), closure = new Float64Array(NROW), retained = new Float64Array(nr), thCut = new Float64Array(nr);
  const put = (row, g) => {
    for (let k = 0; k < NELEV; k++) { G[(row * NELEV + k) * 2] = g.up[k]; G[(row * NELEV + k) * 2 + 1] = g.dn[k]; }
    retained[row] = g.total > 0 ? (g.up[4] + g.dn[4]) / g.total : 0; thCut[row] = g.thCut;
  };
  for (let i = 0; i < NROW; i++) {
    const g = skyGainOfProfile(T.Y[i], cut ? T.g[i] : 0); put(i, g);
    const qY = T.QscaRGB ? lum(T.QscaRGB[i]) : T.Qsca[i];
    closure[i] = g.total / (4 * Math.PI * qY);
  }
  if (classY) classY.forEach((y, k) => {
    const gc = !cut ? 0 : Array.isArray(opts.classG) ? opts.classG[k] : Number.isFinite(opts.classG) ? opts.classG : 0.88;
    put(NROW + k, skyGainOfProfile(y, gc));
  });
  return { G, closure, retained, thCut, rows: nr };
}
export function skyGainAt(G, row, eDeg) {
  const x = clamp((eDeg + 90) / 180 * (NELEV - 1), 0, NELEV - 1), k0 = Math.min(NELEV - 2, Math.floor(x)), f = x - k0;
  const at = (k, c) => G[(row * NELEV + k) * 2 + c];
  return { up: at(k0, 0) * (1 - f) + at(k0 + 1, 0) * f, dn: at(k0, 1) * (1 - f) + at(k0 + 1, 1) * f };
}

// ------------------------------------------------------------------ parcel classes (MS 8.1)
// c3MaxUm: where C3's table average ends. The default is CLASS_TABLE_MAX_UM; MistSim caps it at the largest fine-side
// end in use (1.26 x the largest r_split), so a 45-85 um eave mist is not given the sharper, more saturated bow of
// 200 um drops (Review log R6). At least one row (45.6 um) always stays in the band.
export function classRows(T, c3MaxUm = CLASS_TABLE_MAX_UM) {
  const sets = [];
  for (let k = 0; k < NCLASS; k++) {
    const lo = CLASS_EDGES_UM[k], hi = Math.min(CLASS_EDGES_UM[k + 1], k === NCLASS - 1 ? Math.max(c3MaxUm, CLASS_EDGES_UM[k] + 1) : Infinity);
    const ids = []; for (let i = 0; i < NROW; i++) if (T.rUm[i] >= lo && T.rUm[i] < hi) ids.push(i);
    sets.push(ids);
  }
  const rows = [], Y = [], scales = [], kexp = [], Qext = [], Qsca = [], g = [];
  let bad = 0;
  for (let k = 0; k < NCLASS; k++) {
    const ids = sets[k], acc = new Float64Array(NTH * 4), w = 1 / ids.length;
    let qe = 0, qs = 0, gg = 0;
    for (const i of ids) { const r = T.rows[i]; for (let q = 0; q < NTH * 4; q++) acc[q] += w * r[q]; qe += w * T.Qext[i]; qs += w * T.Qsca[i]; gg += w * T.g[i]; }
    let mx = 0; for (let j = 0; j < NTH; j++) for (let c = 0; c < 3; c++) mx = Math.max(mx, Math.abs(acc[j * 4 + c]));
    const kk = Math.max(0, Math.ceil(Math.log2(Math.max(mx, 1e-30) / 16384)));
    const y = new Float32Array(NTH);
    for (let j = 0; j < NTH; j++) { y[j] = acc[j * 4] * LUMA[0] + acc[j * 4 + 1] * LUMA[1] + acc[j * 4 + 2] * LUMA[2]; for (let c = 0; c < 3; c++) if (!Number.isFinite(acc[j * 4 + c] / 2 ** kk) || Math.abs(acc[j * 4 + c] / 2 ** kk) > 16384) bad++; }
    rows.push(Float32Array.from(acc)); Y.push(y); kexp.push(kk); scales.push(2 ** kk); Qext.push(qe); Qsca.push(qs); g.push(gg);
  }
  const half = new Uint16Array(NCLASS * NTH * 4);
  for (let k = 0; k < NCLASS; k++) for (let j = 0; j < NTH * 4; j++) half[k * NTH * 4 + j] = toHalf((j & 3) < 3 ? rows[k][j] / scales[k] : clamp(rows[k][j], 0, 1));
  return { sets, rows, Y, scales, kexp, Qext, Qsca, g, half, bad, c3MaxUm };
}

// ------------------------------------------------------------------ drop physics [SPEC 6.4, RESEARCH 2.2-2.3]
export function vTerm(r) {
  const vS = PHYS.G * PHYS.RHO_W * 4 * r * r / (18 * PHYS.MU); let v = 0.1;
  for (let k = 0; k < 100; k++) { const vn = vS / (1 + 0.15 * Math.pow(2 * r * v / PHYS.NU, 0.687)); if (Math.abs(vn - v) <= 1e-12 * vn) return vn; v = vn; }
  return v;
}
// log-log table of vTerm for allocate()'s bisection (2026-11-23: 100 fixed iterations per call made every
// addSource / setCaps cost ~39 ms per live source); the exact vTerm stays for deriveSource, populate and the classes
const VT_N = 1024, VT_L0 = Math.log(0.5e-6), VT_L1 = Math.log(5e-3), VT_H = (VT_L1 - VT_L0) / (VT_N - 1);
let VT_TAB = null;
export function vTermFast(r) {
  if (!VT_TAB) { VT_TAB = new Float64Array(VT_N); for (let k = 0; k < VT_N; k++) VT_TAB[k] = Math.log(vTerm(Math.exp(VT_L0 + k * VT_H))); }
  const x = (Math.log(r) - VT_L0) / VT_H;
  if (!(x > 0) || x >= VT_N - 1) return vTerm(r);
  const i = x | 0, f = x - i; return Math.exp(VT_TAB[i] + f * (VT_TAB[i + 1] - VT_TAB[i]));
}
// 256-entry tables (the JS replica of what a GPU path would sample): the Schiller-Naumann factor on a grid uniform in
// Re^(1/4) over Re in [1e-3, 1e4] (two square roots index it; a log index cost more than the rest of the drag step), and
// exp(-x) over x in [0, 20]
// (R17: 1024 entries uniform in sqrt(Re), one square root per lookup instead of two)
export const SN_TABLE = (() => { const n = 1023, t = new Float64Array(n + 2), a = Math.sqrt(1e-3), b = Math.sqrt(1e4); for (let k = 0; k <= n + 1; k++) { const u = a + (b - a) * k / n; t[k] = 1 + 0.15 * Math.pow(u, 2 * 0.687); } return { t, a, b, n, inv: n / (b - a) }; })();
export const EXP_TABLE = (() => { const t = new Float64Array(256); for (let k = 0; k < 256; k++) t[k] = Math.exp(-20 * k / 255); return t; })();
export function snFactor(Re) {
  if (Re <= 1e-3) return 1 + 0.15 * Math.pow(Math.max(Re, 0), 0.687);
  const x = (Math.sqrt(Re) - SN_TABLE.a) * SN_TABLE.inv;
  if (x >= SN_TABLE.n) return 1 + 0.15 * Math.pow(Re, 0.687);
  const k = x | 0, f = x - k; return SN_TABLE.t[k] * (1 - f) + SN_TABLE.t[k + 1] * f;
}
export function expNeg(x) {
  if (!(x > 0)) return 1; if (x >= 20) return 0;
  // below x = 1 a 7-term series: the table's absolute error would swamp 1 - e^-x for slow relaxation (large tau)
  // the [3/3] Pade approximant (relative error < 3e-5 on [0, 1]): one division instead of the old 7-term series'
  // six chained ones, which were ~18 % of the whole simulation (R17)
  if (x < 1) { const x2 = x * x, a = 120 + 12 * x2, b = x * (60 + x2); return (a - b) / (a + b); }
  const y = x * 12.75, k = y | 0, f = y - k; return EXP_TABLE[k] * (1 - f) + EXP_TABLE[k < 255 ? k + 1 : 255] * f;
}
export function evapK(RH) { return 1.14e-10 * (1 - RH) / 0.4; }          // m^2/s on r^2 [RESEARCH 2.3 lifetime law]
export function dropLifetime(Dum, RH) { const r = Dum * 0.5e-6; return r * r / evapK(RH); }
// one exact-relaxation drag step [SPEC 6.4]; pos, vel are 3-arrays modified in place
export function dragStep(pos, vel, uAir, r, dt) {
  const rx = vel[0] - uAir[0], ry = vel[1] - uAir[1], rz = vel[2] - uAir[2];
  const Re = 2 * r * Math.sqrt(rx * rx + ry * ry + rz * rz) / PHYS.NU;
  const tau = PHYS.RHO_W * 4 * r * r / (18 * PHYS.MU) / snFactor(Re);
  const vix = uAir[0], viy = uAir[1] - PHYS.G * tau, viz = uAir[2];
  const e = expNeg(dt / tau), k = tau * (1 - e);
  pos[0] += vix * dt + (vel[0] - vix) * k; pos[1] += viy * dt + (vel[1] - viy) * k; pos[2] += viz * dt + (vel[2] - viz) * k;
  vel[0] = vix + (vel[0] - vix) * e; vel[1] = viy + (vel[1] - viy) * e; vel[2] = viz + (vel[2] - viz) * e;
}
export function dragStepExact(pos, vel, uAir, r, dt) {
  const rx = vel[0] - uAir[0], ry = vel[1] - uAir[1], rz = vel[2] - uAir[2];
  const Re = 2 * r * Math.hypot(rx, ry, rz) / PHYS.NU;
  const tau = PHYS.RHO_W * 4 * r * r / (18 * PHYS.MU) / (1 + 0.15 * Math.pow(Re, 0.687));
  const vi = [uAir[0], uAir[1] - PHYS.G * tau, uAir[2]], e = Math.exp(-dt / tau), k = tau * (1 - e);
  for (let c = 0; c < 3; c++) { pos[c] += vi[c] * dt + (vel[c] - vi[c]) * k; vel[c] = vi[c] + (vel[c] - vi[c]) * e; }
}

// ------------------------------------------------------------------ radiometry [RESEARCH 3.4, SPEC 7.6]
// intensity of one drop toward theta: I = E r^2 F / 4 (cd if E in lx; klx-scaled cd if E in klx)
export const dropIntensity = (E, r, F) => E * r * r * F / 4;
// illuminance at the eye at distance d
export const dropIlluminance = (E, r, F, d) => dropIntensity(E, r, F) / (d * d);
// static pixel radiance as a fraction of a sunlit white card (E / pi), for a pixel of angle alpha (rad), with the whole
// flux in one pixel; times the kernel's peak share for the rendered peak pixel
export const pixelFractionOfCard = (r, F, d, alpha) => (r * r * F / (4 * d * d * alpha * alpha)) * Math.PI;
// the rendered glint kernel [SPEC 7.2, small-footprint branch]: Gaussian sigma (px) across, erf form along a streak of
// length L px from p0 along unit e; value at pixel centre (px, py)
export function glintKernel(px, py, p0x, p0y, ex, ey, L, sig) {
  const dx = px - p0x, dy = py - p0y, a = dx * ex + dy * ey, h = -dx * ey + dy * ex;
  const g = Math.exp(-0.5 * h * h / (sig * sig)) / (sig * Math.sqrt(2 * Math.PI));
  if (L < 1e-3) return g * Math.exp(-0.5 * a * a / (sig * sig)) / (sig * Math.sqrt(2 * Math.PI));
  return g * (Phi(a / sig) - Phi((a - L) / sig)) / L;
}
export const glintPeakShare = (L, sig = 0.7) => L < 1e-3 ? 1 / (2 * Math.PI * sig * sig) : erf(L / (2 * sig * Math.SQRT2)) / (L * sig * Math.sqrt(2 * Math.PI));
export const GLINT_SIGMA_PX = 0.7;

// ------------------------------------------------------------------ site sun (replica of main.js sunDirection / sunIrradiance)
export function sunDirectionSite(hours, bearingOfX = SITE.bearing) {
  const lat = 32.72 * DEG, dec = 23.44 * DEG;
  const ha = 15 * (hours - (12 + 51 / 60)) * DEG;
  const el = Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(ha));
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(lat) - Math.tan(dec) * Math.cos(lat)) + Math.PI;
  const phi = bearingOfX * DEG - az;
  return { dir: [Math.cos(el) * Math.cos(phi), Math.sin(el), -Math.cos(el) * Math.sin(phi)], el };
}
export function sunIrradianceSite(el) {
  const s = Math.max(Math.sin(el), 0);
  const m = 1 / (s + 0.50572 * Math.pow(Math.max(el / DEG, 0) + 6.07995, -1.6364));
  const T = [0.085, 0.255, 0.455].map(t => Math.exp(-t * m));
  const E = el > 0 ? 118 * T[1] : 0;
  return { E, rgb: [E * T[0] / T[1], E, E * T[2] / T[1]] };
}
export const sunAtSite = (bearing = SITE.bearing) => (h) => { const d = sunDirectionSite(h, bearing); return { dir: d.dir, E: sunIrradianceSite(d.el).rgb, el: d.el }; };
export function skyEDefault(sunDir, night) { return night ? 1.8e-4 : 10 * Math.pow(Math.max(sunDir ? sunDir[1] : 1, 0.02), 0.6); }   // main.js updateDayLighting
// compass bearing (deg, clockwise from north) of a breeze FROM there, as a scene vector the air moves along
export function compassToScene(deg, bearing = SITE.bearing) {
  const phi = bearing * DEG - deg * DEG;          // same rotation as sunDirectionSite with az = deg
  const from = [Math.cos(phi), 0, -Math.sin(phi)];
  return [-from[0], 0, -from[2]];
}

// ------------------------------------------------------------------ presets and the control schema (MS 4)
export const LINE_TYPES = ['eaveLine', 'fogLine', 'wallLine'];
export const TYPES = ['eaveLine', 'fogLine', 'wallLine', 'microSpray', 'hose', 'bottle', 'sprinkler'];
export const PRESETS = {
  eaveLine: { type: 'eaveLine', label: 'Patio misters', dropSize: 65, q: 2.5, exitSpeed: 22, flow: 0.09, pressure: 4, cone: 70, pattern: 'hollow', aimTurn: 0, aimTilt: -30, mode: 'continuous', puffLength: 0.25, puffEvery: 3, nozzles: 5, spacing: 0.6, height: 0.3, sweep: 60, sweepPeriod: 15, uRef: 0.8, emitR: 0.7e-3, banks: 1, passive: 0.10 },
  fogLine: { type: 'fogLine', label: 'High-pressure fog line', dropSize: 20, q: 2.7, exitSpeed: 90, flow: 0.108, pressure: 69, cone: 70, pattern: 'hollow', aimTurn: 0, aimTilt: -30, mode: 'continuous', puffLength: 0.25, puffEvery: 3, nozzles: 5, spacing: 0.6, height: 0.3, sweep: 60, sweepPeriod: 15, uRef: 1.8, emitR: 0.7e-3, banks: 1, passive: 0.03, rMin: 25e-6 },
  wallLine: { type: 'wallLine', label: 'Misters on the wall top', dropSize: 65, q: 2.5, exitSpeed: 22, flow: 0.09, pressure: 4, cone: 70, pattern: 'hollow', aimTurn: 0, aimTilt: -20, mode: 'continuous', puffLength: 0.25, puffEvery: 3, nozzles: 4, spacing: 0.6, height: 0.3, sweep: 60, sweepPeriod: 15, uRef: 0.8, emitR: 0.7e-3, banks: 1, passive: 0.10 },
  microSpray: { type: 'microSpray', label: 'Bed micro-spray', dropSize: 135, q: 2.3, exitSpeed: 12, flow: 0.25, pressure: 2, cone: 120, pattern: 'hollow', aimTurn: 0, aimTilt: 90, mode: 'continuous', puffLength: 0.25, puffEvery: 3, nozzles: 1, spacing: 0.6, height: 0.3, sweep: 60, sweepPeriod: 15, uRef: 0.5, emitR: 0.6e-3, banks: 1, passive: 0.05 },
  hose: { type: 'hose', label: 'Hose spritz', dropSize: 350, q: 2.1, exitSpeed: 22, flow: 3, pressure: 3.5, cone: 60, pattern: 'hollow', aimTurn: 0, aimTilt: 10, mode: 'puffs', puffLength: 0.25, puffEvery: 3, nozzles: 1, spacing: 0.6, height: 1.0, sweep: 60, sweepPeriod: 15, uRef: 2.5, emitR: 20e-3, banks: 1, passive: 0.10 },
  bottle: { type: 'bottle', label: 'Spray bottle', dropSize: 270, q: 2.3, exitSpeed: 6, flow: 0.48, pressure: null, cone: 60, pattern: 'hollow', aimTurn: 0, aimTilt: 10, mode: 'puffs', puffLength: 0.1, puffEvery: 2.5, nozzles: 1, spacing: 0.6, height: 1.1, sweep: 60, sweepPeriod: 15, uRef: 0.8, emitR: 1e-3, banks: 2, passive: 0.10 },
  sprinkler: { type: 'sprinkler', label: 'Oscillating sprinkler', dropSize: 600, q: 2.0, exitSpeed: 8, flow: 8, pressure: 2.5, cone: 60, pattern: 'fan', aimTurn: 0, aimTilt: 90, mode: 'continuous', puffLength: 0.25, puffEvery: 3, nozzles: 1, spacing: 0.6, height: 0.1, sweep: 60, sweepPeriod: 15, uRef: 1.0, emitR: 1e-3, banks: 1, passive: 0.10, jets: 17 },
};
for (const k in PRESETS) PRESETS[k].sizeSpread = Math.round(spanFromQ(PRESETS[k].q) * 100) / 100;
const AP_LINES = ['eaveLine', 'fogLine', 'wallLine'];
const AP_HEIGHT = ['microSpray', 'hose', 'bottle', 'sprinkler'];
export const CONTROL_SCHEMA = {
  source: [
    { key: 'enabled', label: 'On', unit: '', kind: 'bool', default: true, perPreset: false, appliesTo: 'all', help: 'Switch this spray on or off.' },
    { key: 'dropSize', label: 'Drop size (middle of the range, by water volume)', unit: 'um', min: 10, max: 1000, step: 1, scale: 'log', kind: 'number', default: 65, perPreset: true, appliesTo: 'all', help: 'Dv50: half the water is in drops smaller than this diameter. Bigger drops give a narrower, more coloured bow.' },
    { key: 'sizeSpread', label: 'How mixed the drop sizes are (span)', unit: '', min: 0.6, max: 2.5, step: 0.05, scale: 'linear', kind: 'number', default: 1.15, perPreset: true, appliesTo: 'all', help: '(D90 - D10) / D50 of the Rosin-Rammler distribution.' },
    { key: 'exitSpeed', label: 'Speed leaving the nozzle', unit: 'm/s', min: 1, max: 100, step: 0.5, scale: 'log', kind: 'number', default: 22, perPreset: true, appliesTo: 'all', help: 'Launch speed of the drops.' },
    { key: 'flow', label: 'Water per nozzle', unit: 'L/min', min: 0.01, max: 15, step: 0.01, scale: 'log', kind: 'number', default: 0.09, perPreset: true, appliesTo: 'all', help: 'While spraying.' },
    { key: 'pressure', label: 'Pump pressure (moves speed, size and flow together)', unit: 'bar', min: 1, max: 83, step: 0.5, scale: 'log', kind: 'number', default: 4, perPreset: true, appliesTo: ['eaveLine', 'fogLine', 'wallLine', 'microSpray', 'hose', 'sprinkler'], help: 'Speed ~ sqrt(P), flow ~ P^0.45, drop size ~ P^-0.29. Editing those directly unlinks them.' },
    { key: 'cone', label: 'Spray cone (full angle)', unit: 'deg', min: 5, max: 180, step: 1, scale: 'linear', kind: 'number', default: 70, perPreset: true, appliesTo: 'all', help: '' },
    { key: 'pattern', label: 'Spray shape', unit: '', kind: 'enum', options: [{ value: 'hollow', label: 'hollow cone' }, { value: 'full', label: 'full cone' }, { value: 'fan', label: 'flat fan' }, { value: 'jet', label: 'jet' }], default: 'hollow', perPreset: true, appliesTo: 'all', help: '' },
    { key: 'aimTurn', label: 'Aim left/right (from the mount\'s outward direction)', unit: 'deg', min: -180, max: 180, step: 1, scale: 'linear', kind: 'number', default: 0, perPreset: false, appliesTo: 'all', help: '' },
    { key: 'aimTilt', label: 'Aim up/down', unit: 'deg', min: -90, max: 90, step: 1, scale: 'linear', kind: 'number', default: -30, perPreset: true, appliesTo: 'all', help: '' },
    { key: 'mode', label: 'Runs', unit: '', kind: 'enum', options: [{ value: 'continuous', label: 'continuous' }, { value: 'puffs', label: 'puffs' }], default: 'continuous', perPreset: true, appliesTo: 'all', help: '' },
    { key: 'puffLength', label: 'Puff length', unit: 's', min: 0.05, max: 2, step: 0.05, scale: 'linear', kind: 'number', default: 0.25, perPreset: true, appliesTo: 'puffs', help: '' },
    { key: 'puffEvery', label: 'Time between puffs', unit: 's', min: 0.5, max: 30, step: 0.5, scale: 'linear', kind: 'number', default: 3, perPreset: true, appliesTo: 'puffs', help: '' },
    { key: 'nozzles', label: 'Nozzles on the line', unit: 'count', min: 1, max: 16, step: 1, scale: 'linear', kind: 'int', default: 5, perPreset: true, appliesTo: AP_LINES, help: '' },
    { key: 'spacing', label: 'Gap between nozzles', unit: 'm', min: 0.2, max: 2, step: 0.05, scale: 'linear', kind: 'number', default: 0.6, perPreset: true, appliesTo: AP_LINES, help: '' },
    { key: 'height', label: 'Nozzle height above the ground', unit: 'm', min: 0.1, max: 3, step: 0.05, scale: 'linear', kind: 'number', default: 0.3, perPreset: true, appliesTo: AP_HEIGHT, help: '' },
    { key: 'sweep', label: 'Sweep angle', unit: 'deg', min: 0, max: 120, step: 5, scale: 'linear', kind: 'number', default: 60, perPreset: false, appliesTo: ['sprinkler'], help: '' },
    { key: 'sweepPeriod', label: 'Time for one sweep', unit: 's', min: 4, max: 40, step: 1, scale: 'linear', kind: 'number', default: 15, perPreset: false, appliesTo: ['sprinkler'], help: '' },
  ],
  global: [
    { key: 'breeze', label: 'Breeze', unit: 'm/s', min: 0, max: 3, step: 0.05, scale: 'linear', kind: 'number', default: 0.2, help: 'Unsourced default [SPEC 3]. Replaced by env.wind when the pool passes it.' },
    { key: 'breezeFrom', label: 'Breeze comes from (compass)', unit: 'deg', min: 0, max: 359, step: 1, scale: 'linear', kind: 'number', default: 270, help: 'West: an afternoon sea breeze (unsourced).' },
    { key: 'humidity', label: 'Air humidity', unit: '%', min: 20, max: 95, step: 1, scale: 'linear', kind: 'number', default: 60, help: 'Fine-drop lifetime scales as 1 / (1 - RH) [RESEARCH 2.3].' },
    { key: 'smear', label: 'Eye smear (streak time of moving drops)', unit: 'ms', min: 0, max: 33, step: 0.5, scale: 'linear', kind: 'number', default: 16.7, help: '0 freezes drops into points, like a phone camera in sun.' },
    { key: 'grain', label: 'Sparkle grain in the fine mist', unit: '', kind: 'bool', default: true, help: '' },
    { key: 'showDrops', label: 'Show single drops', unit: '', kind: 'bool', default: true, help: 'Debug.' },
    { key: 'showMist', label: 'Show fine mist', unit: '', kind: 'bool', default: true, help: 'Debug.' },
  ],
};
export const GLOBAL_DEFAULTS = Object.fromEntries(CONTROL_SCHEMA.global.map(r => [r.key, r.default]));
export function rowApplies(row, type, mode) {
  const ap = row.appliesTo;
  if (ap === 'all') return true;
  if (ap === 'puffs') return mode === 'puffs';
  return Array.isArray(ap) && ap.includes(type);
}
export function defaultsFor(type) {
  const p = PRESETS[type]; if (!p) throw new Error('Unknown spray type "' + type + '".');
  const out = {};
  for (const row of CONTROL_SCHEMA.source) out[row.key] = row.perPreset ? p[row.key] : row.default;
  out.enabled = true;
  return out;
}
const SOURCE_KEYS = CONTROL_SCHEMA.source.map(r => r.key);
// clamp a value against its schema row; returns [value, note|null]
function clampRow(row, v) {
  if (row.kind === 'bool') return [!!v, null];
  if (row.kind === 'enum') { const ok = row.options.some(o => o.value === v); return ok ? [v, null] : [row.default, 'unknown ' + row.key + ' "' + v + '", using ' + row.default]; }
  let x = Number(v);
  if (!Number.isFinite(x)) return [row.default, row.key + ' is not a number, using ' + row.default];
  if (row.kind === 'int') x = Math.round(x);
  if (x < row.min) return [row.min, row.key + ' ' + v + ' clamped to ' + row.min + ' ' + row.unit];
  if (x > row.max) return [row.max, row.key + ' ' + v + ' clamped to ' + row.max + ' ' + row.unit];
  return [x, null];
}
// a full, validated source spec. Geometry fields: position (line centre or nozzle), along (line direction), out (the
// mount's outward horizontal direction), groundY, mount ('eave' | 'wall' | 'bed' | 'deck' | 'free'), bedId.
export function normalizeSpec(spec, notes = []) {
  const type = spec.type || (spec.preset && PRESETS[spec.preset] && PRESETS[spec.preset].type);
  if (!PRESETS[type]) throw new Error('Unknown spray type "' + (spec.type || spec.preset) + '". Types: ' + TYPES.join(', ') + '.');
  const base = defaultsFor(spec.preset && PRESETS[spec.preset] ? spec.preset : type);
  const out = { type, preset: spec.preset || type };
  for (const row of CONTROL_SCHEMA.source) {
    const has = spec[row.key] !== undefined && spec[row.key] !== null;
    if (row.key === 'pressure' && type === 'bottle') { out.pressure = null; continue; }
    if (!has) { out[row.key] = base[row.key]; continue; }
    const [v, note] = clampRow(row, spec[row.key]);
    out[row.key] = v; if (note) notes.push(note);
  }
  if (!LINE_TYPES.includes(type)) out.nozzles = 1;
  out.custom = Object.assign({ exitSpeed: false, flow: false, dropSize: false }, spec.custom || {});
  out.position = toArr(spec.position) || [0, 1, 0];
  out.along = v3.norm(toArr(spec.along) || [1, 0, 0]);
  const o = toArr(spec.out) || [0, 0, 1]; out.out = v3.norm([o[0], 0, o[2]]); if (!(Math.hypot(out.out[0], out.out[2]) > 0.5)) out.out = [0, 0, 1];
  out.groundY = Number.isFinite(spec.groundY) ? spec.groundY : 0;
  out.mount = spec.mount || 'free';
  out.bedId = spec.bedId || null;
  out.seed = (spec.seed >>> 0) || 0;
  out.auto = !!spec.auto;
  out.label = spec.label || PRESETS[type].label;
  if (AP_HEIGHT.includes(type)) out.position = [out.position[0], out.groundY + out.height, out.position[2]];
  if (type === 'sprinkler' && out.mount !== 'bed') throw new Error('An oscillating sprinkler only makes sense watering a bed or lawn.');
  return out;
}
// merge a patch into a spec, applying the pressure link (MS 4.2); returns the merged raw spec (normalise it after)
export function applyPatch(spec, patch) {
  const out = Object.assign({}, spec, patch);
  out.custom = Object.assign({}, spec.custom || {});
  for (const k of ['exitSpeed', 'flow', 'dropSize']) if (patch[k] !== undefined) out.custom[k] = true;
  if (patch.pressure !== undefined && spec.pressure && spec.type !== 'bottle') {
    const P0 = spec.pressure, P1 = patch.pressure, f = P1 / P0;
    if (!out.custom.exitSpeed && patch.exitSpeed === undefined) out.exitSpeed = spec.exitSpeed * Math.sqrt(f);
    if (!out.custom.flow && patch.flow === undefined) out.flow = spec.flow * Math.pow(f, 0.45);
    if (!out.custom.dropSize && patch.dropSize === undefined) out.dropSize = spec.dropSize * Math.pow(f, -0.29);
  }
  return out;
}
export { SOURCE_KEYS };

// ------------------------------------------------------------------ derived per-source quantities (MS 5)
export function pSplit(r, rs, rMin) { if (rMin && r < rMin) return 0; return smoothstep(0, 1, (Math.log(r / rs) + 0.23) / 0.46); }
export function nozzlePositions(spec) {
  const N = spec.nozzles | 0 || 1, out = [];
  for (let k = 0; k < N; k++) out.push(v3.add(spec.position, v3.mul(spec.along, (k - (N - 1) / 2) * spec.spacing)));
  return out;
}
export function aimOf(spec) {
  const o = spec.out, t = spec.aimTurn * DEG, c = Math.cos(t), s = Math.sin(t);
  const h = [o[0] * c + o[2] * s, 0, -o[0] * s + o[2] * c];
  const e = spec.aimTilt * DEG;
  return v3.norm([h[0] * Math.cos(e), Math.sin(e), h[2] * Math.cos(e)]);
}
export function isPuff(spec) { return spec.mode === 'puffs'; }
// everything about a source that does not depend on the shared particle pool
export function deriveSource(T, spec) {
  const P = PRESETS[spec.type];
  const q = qFromSpan(spec.sizeSpread);
  const W = rowWeights(T, spec.dropSize, q);
  const nozzles = nozzlePositions(spec);
  const mdot = spec.flow / 60;                       // kg/s per nozzle while spraying
  // fall height for the residence time: nozzle height, plus ~0.7 m of rise for sprays aimed up (an umbrella or a
  // sprinkler throws its drops up before they fall; unsourced estimate, MS 5.3 "micro-spray, fall 1 m")
  const fall = Math.max(0.05, Math.min(...nozzles.map(n => n[1])) - (spec.groundY || 0)) + (spec.aimTilt > 30 ? 0.7 : 0);
  const path = fall + 0.3;
  const puff = isPuff(spec);
  const Tcap = puff ? spec.puffEvery : 12;
  const vt = T.r.map(vTerm);
  const Tres = vt.map(v => Math.min(Tcap, path / Math.max(v, 0.02)));
  const banks = puff ? (P.banks || 1) : 1;
  // momentum scaling of the induced air [RESEARCH 2.5: U_c ~ sqrt(M)]
  const uRef = P.uRef * Math.sqrt((mdot * spec.exitSpeed) / ((P.flow / 60) * P.exitSpeed));
  // a coherent jet entrains far less air than an atomised spray of the same momentum, and an upward jet's water falls
  // back through its own near field, where the 1/x air profile would lift it again (2026-11-23: a 1.5 m fountain
  // climbed to 6 m). Until a 'fountain' type exists, 'jet' gets a quarter of the spray's induced air.
  const uRefJ = spec.pattern === 'jet' ? 0.25 * uRef : uRef;
  return {
    spec, type: spec.type, q, dV: W.dV, a: W.a, n: W.n, nozzles, nN: nozzles.length, mdot, fall, path, puff, Tcap, Tres, vt, banks,
    rMin: P.rMin || 20e-6, uRef: uRefJ, emitR: P.emitR, passive: P.passive, axis: aimOf(spec),
    bow: bowRadii(T, W.a),
  };
}
// particle-side count rate per nozzle for a given r_split (drops/s)
export function ndotPart(T, D, rs) {
  let s = 0; for (let i = 0; i < NROW; i++) s += D.dV[i] * pSplit(T.r[i], rs, D.rMin) / (4 / 3 * Math.PI * T.r[i] ** 3);
  return D.mdot / PHYS.RHO_W * s;
}
// slots a source needs at r_split rs (MS 5.3)
export function slotsNeeded(T, D, rs) {
  if (D.puff) return ndotPart(T, D, rs) * D.spec.puffLength * D.banks * D.nN;
  let s = 0;
  for (let i = 0; i < NROW; i++) s += D.dV[i] * pSplit(T.r[i], rs, D.rMin) / (4 / 3 * Math.PI * T.r[i] ** 3) * D.Tres[i];
  return D.mdot / PHYS.RHO_W * s * D.nN;
}
// value per slot-second of a drop of radius r for this source: pi r^2 / T_res(r)
function slotValue(D, r) { const vt = vTermFast(r); return Math.PI * r * r / Math.min(D.Tcap, D.path / Math.max(vt, 0.02)); }
function rsForLambda(D, lam) {
  let lo = Math.log(D.rMin), hi = Math.log(5e-3);
  if (slotValue(D, D.rMin) >= lam) return D.rMin;
  for (let it = 0; it < 50; it++) { const m = 0.5 * (lo + hi); if (slotValue(D, Math.exp(m)) >= lam) hi = m; else lo = m; }
  return Math.exp(hi);
}
// the shared allocator: one threshold lambda for every source (MS 5.3); returns r_split per source (m)
export function allocate(T, Ds, Npool) {
  const live = Ds.filter(D => D && D.spec.enabled !== false);
  const total = (lam) => live.reduce((s, D) => s + slotsNeeded(T, D, rsForLambda(D, lam)), 0);
  let lo = Math.log(1e-20), hi = Math.log(1e3);
  if (total(Math.exp(lo)) <= Npool) hi = lo;
  else for (let it = 0; it < 80; it++) { const m = 0.5 * (lo + hi); if (total(Math.exp(m)) <= Npool) hi = m; else lo = m; }
  const lam = Math.exp(hi);
  return { lambda: lam, rs: Ds.map(D => D ? rsForLambda(D, lam) : null), total: total(lam) };
}
// populations for a source at r_split: p_i, particle sampler, parcel classes, area shares (MS 5.1-5.2)
export function populate(T, D, rs) {
  const p = new Float64Array(NROW);
  for (let i = 0; i < NROW; i++) p[i] = pSplit(T.r[i], rs, D.rMin);
  const cdf = new Float64Array(NROW + 1); let cs = 0;
  for (let i = 0; i < NROW; i++) cs += D.n[i] * p[i];
  for (let i = 0; i < NROW; i++) cdf[i + 1] = cdf[i] + (cs > 0 ? D.n[i] * p[i] / cs : 0);
  cdf[NROW] = 1;
  let partArea = 0, fineMass = 0;
  for (let i = 0; i < NROW; i++) { partArea += D.a[i] * p[i]; fineMass += D.dV[i] * (1 - p[i]); }
  // parcel classes: mass share, r32 and beta per class over the fine side
  const m = [0, 0, 0, 0], rv = [0, 0, 0, 0], b4 = [0, 0, 0, 0], b2 = [0, 0, 0, 0], tauC = [0, 0, 0, 0];
  for (let i = 0; i < NROW; i++) {
    const k = classOf(T.rUm[i]), dm = D.dV[i] * (1 - p[i]);
    if (dm <= 0) continue;
    m[k] += dm; rv[k] += dm / T.r[i];
    const nn = dm / T.r[i] ** 3; b4[k] += nn * T.r[i] ** 4; b2[k] += nn * T.r[i] ** 2;
  }
  const cls = { share: m.map(x => fineMass > 0 ? x / fineMass : 0), r32: m.map((x, k) => rv[k] > 0 ? x / rv[k] : 1e-5), beta: b2.map((x, k) => x > 0 ? Math.PI * b4[k] / x : 0) };
  // per-class terminal speeds (a parcel settles at the mass-weighted speed of the classes it still holds, and each
  // class evaporates on its own lifetime: Review log R5); vSettle and kMedian are the birth values, kept for reports
  cls.vT = cls.r32.map(r => vTerm(r));
  let vs = 0; for (let k = 0; k < NCLASS; k++) vs += cls.share[k] * cls.vT[k];
  let c = 0, kmed = 0; for (let k = 0; k < NCLASS; k++) { c += cls.share[k]; if (c >= 0.5) { kmed = k; break; } }
  cls.vSettle = vs; cls.kMedian = kmed; cls.r32Median = cls.r32[kmed];
  return { rs, p, cdf, partArea, fineMass, cls, ndot: ndotPart(T, D, rs) };
}
export function classOf(rUm) { for (let k = 0; k < NCLASS; k++) if (rUm < CLASS_EDGES_UM[k + 1]) return k; return NCLASS - 1; }
// hand-over check (MS 5.2, T7): per row, particle area rate + parcel area rate vs the total the water flux implies
export function handoverError(T, D, pop) {
  const K = 3 * D.mdot / (4 * PHYS.RHO_W);
  let tot = 0, worst = 0;
  for (let i = 0; i < NROW; i++) tot += K * D.dV[i] / T.r[i];
  for (let i = 0; i < NROW; i++) {
    const partA = pop.ndot * (pop.cdf[i + 1] - pop.cdf[i]) * Math.PI * T.r[i] ** 2;
    const volA = K * D.dV[i] * (1 - pop.p[i]) / T.r[i];
    worst = Math.max(worst, Math.abs(partA + volA - K * D.dV[i] / T.r[i]));
  }
  // and the class aggregation the parcels carry: sum_k A_k from (m_k, r32_k) against the rows
  let volRows = 0, volCls = 0;
  for (let i = 0; i < NROW; i++) volRows += K * D.dV[i] * (1 - pop.p[i]) / T.r[i];
  for (let k = 0; k < NCLASS; k++) if (pop.cls.share[k] > 0) volCls += K * pop.fineMass * pop.cls.share[k] / pop.cls.r32[k];
  return { rowErr: tot > 0 ? worst / tot : 0, classErr: tot > 0 ? Math.abs(volCls - volRows) / tot : 0 };
}
export function sampleRadius(T, cdf, u1, u2) {
  let lo = 0, hi = NROW - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m + 1] < u1) lo = m + 1; else hi = m; }
  return T.r[lo] * Math.exp((u2 - 0.5) * LN_Q);
}

// ------------------------------------------------------------------ the v19 scene (MS 7.1), three axes
export const SCENE = {
  eave: { fasciaZ: -3.48, fasciaY: [2.57, 2.80], x: [-8, 2.93], soffitY: 2.76, houseWallZ: -4.0, line: { y: 2.52, z: -3.56, x: [-2.8, 2.3] }, door: { x: [-0.51, 1.71], top: 2.03 } },
  walls: {
    wallN: { x: [2.4, 5.25], z: [-4.2, -4.0], top: 1.85, along: [1, 0, 0], out: [0, 0, 1] },
    wallE: { x: [5.25, 5.45], z: [-4.2, 4.0], top: 1.85, along: [0, 0, 1], out: [-1, 0, 0] },
    wallS: { x: [-6.4, 5.25], z: [3.8, 4.0], top: 1.85, along: [1, 0, 0], out: [0, 0, -1] },
  },
  beds: {
    bedE: { x: [3.75, 5.25], z: [-4.0, 3.8], top: 0.05, label: 'the bed under the palms' },
    bedS: { x: [-6.1, 3.75], z: [3.1, 3.8], top: 0.04, label: 'the hedge bed' },
  },
  deck: { x: [-6, 3.65], z: [-4, 3], y: 0 },
  trunks: [{ x: [3.24, 4.52], z: [-2.11, -1.37], y: [0, 4.9] }, { x: [4.0, 4.93], z: [0.15, 0.67], y: [0, 6.1] }, { x: [3.02, 4.30], z: [1.75, 2.53], y: [0, 4.1] }],
  crowns: [{ c: [3.50, 4.80, -1.59], rh: 2.55, rv: 1.58 }, { c: [4.04, 6.05, 0.34], rh: 3.1, rv: 1.71 }, { c: [3.15, 3.81, 1.80], rh: 2.37, rv: 1.53 }],
};
// analytic occluders for the time-window search (MS 7.1): boxes [min, max]; crowns as ellipsoids with T = 0.5
export const OCCLUDERS = {
  boxes: [
    { name: 'house', min: [-8, -0.3, -10], max: [2.4, 2.75, -4.0] },
    { name: 'roof', min: [-8, 2.57, -7], max: [2.94, 3.95, -3.34] },
    { name: 'wallN', min: [2.4, 0, -4.2], max: [5.25, 1.85, -4.0] },
    { name: 'wallE', min: [5.25, 0, -4.2], max: [5.45, 1.85, 4.0] },
    { name: 'wallS', min: [-6.4, 0, 3.8], max: [5.25, 1.85, 4.0] },
    { name: 'wallW', min: [-6.6, 0, -4.2], max: [-6.4, 1.85, 4.0] },
    { name: 'hedge', min: [-5.9, 0, 2.86], max: [5.2, 1.91, 3.72] },
    ...SCENE.trunks.map((t, i) => ({ name: 'trunk' + i, min: [t.x[0] + 0.25, t.y[0], t.z[0] + 0.15], max: [t.x[1] - 0.25, t.y[1], t.z[1] - 0.15] })),
  ],
  crowns: SCENE.crowns.map(c => ({ c: c.c, rh: c.rh * 0.8, rv: c.rv, T: 0.5 })),
};
function rayBox(o, d, mn, mx) {
  let t0 = 1e-4, t1 = 1e9;
  for (let c = 0; c < 3; c++) {
    if (Math.abs(d[c]) < 1e-12) { if (o[c] < mn[c] || o[c] > mx[c]) return false; continue; }
    let a = (mn[c] - o[c]) / d[c], b = (mx[c] - o[c]) / d[c]; if (a > b) { const t = a; a = b; b = t; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b); if (t0 > t1) return false;
  }
  return true;
}
// does the segment A -> B pass through any analytic box? (the plume path from a nozzle to a sample; Review log R3)
function segBox(o, d, mn, mx) {
  let t0 = 0, t1 = 1;
  for (let c = 0; c < 3; c++) {
    if (Math.abs(d[c]) < 1e-12) { if (o[c] < mn[c] || o[c] > mx[c]) return false; continue; }
    let a = (mn[c] - o[c]) / d[c], b = (mx[c] - o[c]) / d[c]; if (a > b) { const t = a; a = b; b = t; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b); if (t0 > t1) return false;
  }
  return true;
}
export function segmentBlocked(A, B) {
  const d = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
  for (const b of OCCLUDERS.boxes) if (segBox(A, d, b.min, b.max)) return b.name;
  return null;
}
function rayEllipsoid(o, d, c, rh, rv) {
  const oc = [(o[0] - c[0]) / rh, (o[1] - c[1]) / rv, (o[2] - c[2]) / rh], dd = [d[0] / rh, d[1] / rv, d[2] / rh];
  const A = v3.dot(dd, dd), B = 2 * v3.dot(oc, dd), C = v3.dot(oc, oc) - 1, disc = B * B - 4 * A * C;
  if (disc < 0) return false; const t1 = (-B + Math.sqrt(disc)) / (2 * A); return t1 > 1e-4;
}
// sun visibility at X toward the unit direction s from the analytic occluders
export function analyticVis(X, s) {
  if (s[1] <= 0) return 0;
  for (const b of OCCLUDERS.boxes) if (rayBox(X, s, b.min, b.max)) return 0;
  let v = 1; for (const e of OCCLUDERS.crowns) if (rayEllipsoid(X, s, e.c, e.rh, e.rv)) v *= e.T;
  return v;
}

// ------------------------------------------------------------------ camera helpers (column-major 4x4, three's layout)
export function mat4Mul(a, b) {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; }
  return o;
}
export function makeCamera({ position, direction, target, up = [0, 1, 0], fovY = 50, aspect = 16 / 9, near = 0.1, far = 200 }) {
  const pos = toArr(position);
  const fwd = v3.norm(direction ? toArr(direction) : v3.sub(toArr(target), pos));
  const right = v3.norm(v3.cross(fwd, up)), u = v3.cross(right, fwd);
  const view = new Float64Array([right[0], u[0], -fwd[0], 0, right[1], u[1], -fwd[1], 0, right[2], u[2], -fwd[2], 0,
    -v3.dot(right, pos), -v3.dot(u, pos), v3.dot(fwd, pos), 1]);
  const f = 1 / Math.tan(fovY * DEG / 2);
  const proj = new Float64Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
  return { pos, fwd, right, up: u, view, proj, viewProj: mat4Mul(proj, view), near, far, fovY, aspect };
}
// camera descriptor from raw arrays (mist.js passes three's matrices)
export function cameraFromMatrices(pos, viewElems, projElems, near, far) {
  const view = Float64Array.from(viewElems), proj = Float64Array.from(projElems);
  const fwd = v3.norm([-view[2], -view[6], -view[10]]), right = [view[0], view[4], view[8]], up = [view[1], view[5], view[9]];
  const fovY = 2 * Math.atan(1 / proj[5]) / DEG, aspect = proj[5] / proj[0];
  return { pos: toArr(pos), fwd, right, up, view, proj, viewProj: mat4Mul(proj, view), near, far, fovY, aspect };
}
export function projectNDC(cam, X) {
  const m = cam.viewProj, x = X[0], y = X[1], z = X[2];
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const cz = m[2] * x + m[6] * y + m[10] * z + m[14], cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (cw <= 1e-6) return null;
  return [cx / cw, cy / cw, cz / cw, cw];
}

// ------------------------------------------------------------------ fixture classification (MS 7.2)
const PLANT_RE = /^(ENV_hedge_|PALM_|fern_02|calathea_orbifolia_01|anthurium_botany_01|potted_plant_02_(?!pot))/;
const SOIL_RE = /^(ENV_soil|ENV_mulch|planter_pot_clay|potted_plant_02_pot)/;
const DECK_RE = /^(ENV_deck|ENV_coping|ENV_deck_sand|ENV_curb|ENV_dry_leaflet|ENV_tile)/;
const EAVE_RE = /^(ENV_roof|ENV_fascia|ENV_gutter)/;
const NOGO_RE = /(glass|lamp|light|fixture|curtain|interior|room|boat|rcboat|sub|flamingo|float|ball)/i;
export const MSG = {
  nothing: 'Nothing there to mount a spray on.',
  water: 'Mist can\'t run under water: drops that reach the water die and only make ripples. Tap the deck, a bed or the eave.',
  nogo: 'That\'s not somewhere a mister would go. Try the eave, a wall top, a bed or the deck.',
  sprinkler: 'An oscillating sprinkler only makes sense watering a bed or lawn.',
};
export function materialName(hit) {
  if (!hit) return '';
  let n = hit.material != null ? hit.material : (hit.object && hit.object.material ? (Array.isArray(hit.object.material) ? hit.object.material[0] : hit.object.material).name : '');
  if (n && typeof n === 'object') n = n.name || '';
  n = String(n || (hit.object && hit.object.name) || '');
  return n.replace(/__rt$/, '');
}
function inPoolRect(p) { return Math.abs(p[0]) < POOL.hx && Math.abs(p[2]) < POOL.hz; }
export function bedAt(p) {
  const x = p[0], z = p[2];   // SCENE.beds expanded by 5 cm
  if (x >= 3.70 && x <= 5.30 && z >= -4.05 && z <= 3.85) return 'bedE';
  if (x >= -6.15 && x <= 3.80 && z >= 3.05 && z <= 3.85) return 'bedS';
  return null;
}
// classify one hit: returns {kind, ...}; pure (no raycasts)
export function classifyHit(hit) {
  if (!hit) return { kind: 'none', reason: MSG.nothing };
  const p = toArr(hit.point), name = materialName(hit);
  if (p[1] < -0.05 && inPoolRect(p)) return { kind: 'refuse', reason: MSG.water, name };
  if (/water/i.test(name)) return { kind: 'refuse', reason: MSG.water, name };
  if (EAVE_RE.test(name) || (/^ENV_stucco_house/.test(name) && p[1] > 2.2)) return { kind: 'eave', name, p };
  if (/^ENV_wall_cap/.test(name) || (/^ENV_stucco_wall/.test(name) && p[1] > 1.5)) return { kind: 'wall', name, p };
  if (SOIL_RE.test(name)) return { kind: 'bed', name, p, plant: false };
  if (PLANT_RE.test(name)) return { kind: 'bed', name, p, plant: true };
  if (DECK_RE.test(name) && p[1] > -0.05) return { kind: 'deck', name, p };
  return { kind: 'refuse', reason: MSG.nogo, name };
}
// a tap (ray) becomes a snapped source spec; raycast(origin[3], dir[3]) -> {point, normal, material|object} | null.
// At most 6 raycasts.
export function pickFixtureCore(ray, raycast, camPos, opts = {}) {
  const o = toArr(ray.origin), d = v3.norm(toArr(ray.dir));
  const hit = raycast(o, d);
  const c = classifyHit(hit);
  if (c.kind === 'none' || c.kind === 'refuse') return { ok: false, reason: c.reason };
  const p = c.p, nrm = hit.normal ? v3.norm(toArr(hit.normal)) : [0, 1, 0];
  const nh = Math.hypot(nrm[0], nrm[2]) > 0.3 ? v3.norm([nrm[0], 0, nrm[2]]) : null;
  const notes = [];
  if (c.kind === 'eave') {
    const E = SCENE.eave, along = nh ? v3.norm(v3.cross([0, 1, 0], nh)) : [1, 0, 0];
    const out = nh || [0, 0, 1];
    const N = PRESETS.eaveLine.nozzles, sp = PRESETS.eaveLine.spacing, half = (N - 1) / 2 * sp;
    let cx = clamp(p[0], E.x[0] + half + 0.05, E.x[1] - half - 0.05);
    const pos = [cx, E.line.y, nh && Math.abs(nh[2]) > 0.7 ? E.fasciaZ - 0.08 * Math.sign(nh[2]) : p[2] - 0.08 * out[2]];
    let spec = { type: 'eaveLine', position: pos, along: Math.abs(along[0]) > 0.5 ? [Math.sign(along[0]) || 1, 0, 0] : along, out, aimTilt: -30, mount: 'eave', groundY: 0 };
    // each nozzle must have roof or fascia within 0.4 m above it (sampled: at most 4 rays)
    const nz = nozzlePositions(normalizeSpec(spec)); const idx = nz.length <= 4 ? nz.map((_, i) => i) : [0, Math.floor(nz.length / 3), Math.floor(2 * nz.length / 3), nz.length - 1];
    let bad = 0;
    for (const i of idx) { const h = raycast(nz[i], [0, 1, 0]); const ok = h && v3.len(v3.sub(toArr(h.point), nz[i])) <= 0.4 && /^ENV_(roof|fascia|gutter|stucco_house)/.test(materialName(h)); if (!ok) bad++; }
    if (bad) {
      const keep = Math.max(1, N - Math.ceil(bad * N / idx.length));
      spec.nozzles = keep; notes.push(bad + ' of ' + idx.length + ' checked nozzle spots had no eave above them; the line was shortened to ' + keep + ' nozzles.');
    }
    const n = spec.nozzles || N;
    return { ok: true, spec, kind: 'eave', label: 'Misters under the eave (' + n + ' nozzle' + (n > 1 ? 's' : '') + ')', note: notes.join(' ') };
  }
  if (c.kind === 'wall') {
    const out = nh || v3.norm([-p[0], 0, -p[2]]);
    const along = v3.norm(v3.cross([0, 1, 0], out));
    const spec = { type: 'wallLine', position: [p[0], Math.max(p[1], 1.85) + 0.03, p[2]], along, out, aimTilt: -20, mount: 'wall', groundY: 0 };
    return { ok: true, spec, kind: 'wall', label: 'Misters along the wall top (' + PRESETS.wallLine.nozzles + ' nozzles)', note: '' };
  }
  if (c.kind === 'bed') {
    let g = p;
    if (c.plant || p[1] > 0.12) {
      const h2 = raycast([p[0], p[1] + 0.01, p[2]], [0, -1, 0]);
      let gp = h2 ? toArr(h2.point) : [p[0], 0.05, p[2]];
      // a hit on another leaf: step down once more
      if (h2 && PLANT_RE.test(materialName(h2))) { const h3 = raycast([gp[0], gp[1] - 0.01, gp[2]], [0, -1, 0]); if (h3) gp = toArr(h3.point); }
      g = gp;
    }
    const bedId = bedAt(g) || (SOIL_RE.test(c.name) ? 'pot' : null);
    const type = opts.type === 'sprinkler' ? 'sprinkler' : 'microSpray';
    const spec = { type, position: [g[0], g[1] + PRESETS[type].height, g[2]], groundY: g[1], height: PRESETS[type].height, aimTilt: 90, mount: 'bed', bedId, out: v3.norm([-g[0], 0, -g[2]]), along: [0, 0, 1] };
    const where = bedId && SCENE.beds[bedId] ? SCENE.beds[bedId].label : 'the pot';
    return { ok: true, spec, kind: 'bed', label: (type === 'sprinkler' ? 'Oscillating sprinkler in ' : 'Micro-spray stake in ') + where, note: c.plant ? 'Stake placed in the soil under the plant.' : '' };
  }
  // deck: hose held 1.0 m above the hit, aimed away from the viewer (horizontal), tilted 10 deg up
  const cp = camPos ? toArr(camPos) : [p[0] - 1, p[1], p[2]];
  const away = v3.norm([p[0] - cp[0], 0, p[2] - cp[2]]);
  const type = opts.type === 'bottle' ? 'bottle' : 'hose';
  const spec = { type, position: [p[0], p[1] + PRESETS[type].height, p[2]], groundY: p[1], height: PRESETS[type].height, out: away, aimTilt: 10, mount: 'deck', along: [1, 0, 0] };
  return { ok: true, spec, kind: 'deck', label: type === 'hose' ? 'Hose spritz from the deck' : 'Spray bottle from the deck', note: type === 'hose' ? 'Spray bottle instead: pass type "bottle".' : '' };
}

// ------------------------------------------------------------------ intelligent placement (MS 7.3)
export const LABELS = {
  eaveLine: 'Misters under the eave', fogLine: 'Fog misters under the eave', wallLine: 'Misters on the wall top',
  microSpray: 'Micro-sprays', hose: 'A hose spritz from the deck', bottle: 'A spray bottle from the deck', sprinkler: 'An oscillating sprinkler',
};
function placeLabel(type, mount, bedId, wallId) {
  if (type === 'microSpray') return 'Micro-sprays in ' + (SCENE.beds[bedId] ? SCENE.beds[bedId].label : 'the bed');
  if (type === 'sprinkler') return 'An oscillating sprinkler in ' + (SCENE.beds[bedId] ? SCENE.beds[bedId].label : 'the bed');
  if (type === 'wallLine') return 'Misters on the ' + ({ wallN: 'north', wallE: 'east', wallS: 'south' })[wallId] + ' wall top';
  return LABELS[type];
}
function inTrunk(x, z) { return SCENE.trunks.some(t => x > t.x[0] - 0.1 && x < t.x[1] + 0.1 && z > t.z[0] - 0.1 && z < t.z[1] + 0.1); }
// autoSpawn searches fixed installations by default; a hose or bottle needs a person holding it, so they are searched
// only when asked for (opts.types or opts.handheld)
export const FIXED_TYPES = ['eaveLine', 'wallLine', 'microSpray', 'sprinkler'];
export const LINE_S = [0.15, 0.35, 0.6, 0.9, 1.4];   // m along the aim (MS 7.3, plus 1.4 m: the drifting fine plume)
// candidates with their plume sample points; types filters; cam used for the deck aims
export function makeCandidates(cam, opts = {}) {
  const types = opts.types || (opts.handheld ? TYPES.filter(t => t !== 'fogLine') : FIXED_TYPES);
  const want = (t) => types.includes(t);
  const C = [];
  // geo and wSum start valid, so scoring a candidate set that skipped the geometry pass (lamps off) cannot throw (R2)
  const push = (type, spec, samples, extra) => {
    if (!samples.length) return;
    C.push(Object.assign({ id: C.length, type, preset: type, spec: Object.assign({ type }, spec), samples, geo: [], wSum: samples.reduce((s, x) => s + x.w, 0) }, extra));
  };
  // a line's plume sample counts only if the spray can reach it: the path from its nozzle must clear the analytic
  // occluders (the hedge, the walls, the trunks; R3)
  const lineSamples = (spec) => {
    const s = normalizeSpec(spec), a = aimOf(s), out = [];
    for (const N of nozzlePositions(s)) for (const d of LINE_S) {
      const X = [N[0] + a[0] * d, N[1] + a[1] * d - 0.15 * d, N[2] + a[2] * d];
      if (!segmentBlocked(N, X)) out.push({ X, w: 1 / (1 + d) });
    }
    return out;
  };
  if (want('eaveLine') || want('fogLine')) {
    const E = SCENE.eave.line;
    for (let k = 0; k < 5; k++) {
      const cx = E.x[0] + 1.2 + (E.x[1] - E.x[0] - 2.4) * k / 4;   // 5 windows of 5 nozzles over the stretch facing the pool
      for (const type of ['eaveLine', 'fogLine']) if (want(type)) {
        const spec = { position: [cx, E.y, E.z], along: [1, 0, 0], out: [0, 0, 1], aimTilt: -30, mount: 'eave', groundY: 0 };
        push(type, spec, lineSamples(Object.assign({ type }, spec)), { label: LABELS[type], family: 'eave' });
      }
    }
  }
  if (want('wallLine')) {
    // no south-wall spots: the hedge (top 1.91 m) stands in front of the whole south wall (cap 1.85 m), so a mister
    // there sprays into the hedge (R3). A tap on the south wall still places one by hand.
    const W = SCENE.walls, defs = [['wallN', [3.8, -3.98]], ['wallE', [5.23, -2.6]], ['wallE', [5.23, -0.2]], ['wallE', [5.23, 2.2]]];   // nozzles at the cap's outer edge
    for (const [id, xz] of defs) {
      const w = W[id], spec = { position: [xz[0], w.top + 0.03, xz[1]], along: w.along, out: w.out, aimTilt: -20, mount: 'wall', groundY: 0 };
      push('wallLine', spec, lineSamples(Object.assign({ type: 'wallLine' }, spec)), { label: placeLabel('wallLine', 'wall', null, id), family: id });
    }
  }
  const stakeSamples = (head) => {
    const out = [];
    for (const h of [0.2, 0.5, 0.8]) {
      out.push({ X: [head[0], head[1] + h, head[2]], w: 1 });
      const rr = 0.25 + 0.35 * (h - 0.2) / 0.6;
      for (let k = 0; k < 4; k++) { const a = k * Math.PI / 2 + Math.PI / 4; out.push({ X: [head[0] + rr * Math.cos(a), head[1] + h * 0.8, head[2] + rr * Math.sin(a)], w: 1 }); }
    }
    return out;
  };
  if (want('microSpray')) {
    const B = SCENE.beds;
    for (const x of [4.0, 4.5, 5.0]) for (let z = -3.5; z <= 3.5 + 1e-9; z += 0.5) {
      if (inTrunk(x, z)) continue;
      const g = B.bedE.top, spec = { position: [x, g + 0.3, z], groundY: g, height: 0.3, aimTilt: 90, mount: 'bed', bedId: 'bedE', out: [-1, 0, 0] };
      push('microSpray', spec, stakeSamples([x, g + 0.3, z]), { label: placeLabel('microSpray', 'bed', 'bedE'), family: 'bedE' });
    }
    for (let x = -5.85; x <= 3.2; x += 0.75) {
      const g = B.bedS.top, z = 3.3, spec = { position: [x, g + 0.3, z], groundY: g, height: 0.3, aimTilt: 90, mount: 'bed', bedId: 'bedS', out: [0, 0, -1] };
      push('microSpray', spec, stakeSamples([x, g + 0.3, z]), { label: placeLabel('microSpray', 'bed', 'bedS'), family: 'bedS' });
    }
  }
  if (want('hose') || want('bottle')) {
    const ring = [];
    const X0 = POOL.copingX + 0.4, Z0 = POOL.copingZ + 0.4, per = 4 * (X0 + Z0);
    for (let s = 0.375; s < per; s += 0.75) {
      let t = s, p;
      if (t < 2 * X0) p = [-X0 + t, -Z0]; else if ((t -= 2 * X0) < 2 * Z0) p = [X0, -Z0 + t]; else if ((t -= 2 * Z0) < 2 * X0) p = [X0 - t, Z0]; else { t -= 2 * X0; p = [-X0, Z0 - t]; }
      ring.push(p);
    }
    const cp = cam ? cam.pos : [0, 1.5, 6];
    for (const [x, z] of ring) {
      const away = v3.norm([x - cp[0], 0, z - cp[2]]), left = [away[2], 0, -away[0]], right = [-away[2], 0, away[0]];
      for (const [aimName, out] of [['away', away], ['left', left], ['right', right]]) for (const type of ['hose', 'bottle']) {
        if (!want(type)) continue;
        const h = PRESETS[type].height, spec = { position: [x, h, z], groundY: 0, height: h, aimTilt: 10, out, mount: 'deck', along: [1, 0, 0] };
        const a = aimOf(normalizeSpec(Object.assign({ type }, spec))), N = [x, h, z], smp = [];
        if (type === 'hose') for (const d of [0.3, 0.6, 1.0, 1.5]) smp.push({ X: [N[0] + a[0] * d, N[1] + a[1] * d - 0.5 * 9.81 * (d / 15) ** 2, N[2] + a[2] * d], w: 1 });
        else {
          for (const d of [0.2, 0.4]) smp.push({ X: v3.add(N, v3.mul(a, d)), w: 1 });
          for (const dy of [0, 0.2, 0.4]) smp.push({ X: [N[0] + a[0] * 0.55, N[1] + a[1] * 0.55 - dy, N[2] + a[2] * 0.55], w: 1 });
        }
        push(type, spec, smp, { label: LABELS[type], family: 'deck', aimName });
      }
    }
  }
  if (want('sprinkler')) {
    for (const z0 of [-3.0, -0.6, 3.2]) {
      const g = SCENE.beds.bedE.top, x0 = 4.5, spec = { position: [x0, g + 0.1, z0], groundY: g, height: 0.1, aimTilt: 90, mount: 'bed', bedId: 'bedE', along: [0, 0, 1], out: [-1, 0, 0] };
      const smp = [];
      for (const dz of [-1.5, -0.75, 0, 0.75, 1.5]) for (const hy of [0.6, 1.2]) for (const dx of [-0.4, 0.4]) smp.push({ X: [x0 + dx * hy, g + hy, z0 + dz], w: 1 });
      push('sprinkler', spec, smp, { label: placeLabel('sprinkler', 'bed', 'bedE'), family: 'bedE' });
    }
  }
  return C;
}
// bow parameters per preset, computed once per table set
export function presetBows(T) {
  const out = {};
  for (const t of TYPES) { const P = PRESETS[t]; out[t] = bowRadii(T, rowWeights(T, P.dropSize, P.q).a); }
  return out;
}
const gauss = (x, m, s) => Math.exp(-0.5 * ((x - m) / s) ** 2);
// light = {kind: 'sun', s} | {kind: 'lamps', lamps: [{pos, dir, cosOuter, cosInner, I}]}
// step 2 (CPU geometry): per sample bow weights, frustum flag and distance weight; keeps samples with weight >= 0.05
export function geometryPass(cands, cam, light, bows, opts = {}) {
  const kept = [];
  for (const c of cands) {
    const bow = bows[c.type];
    c.geo = []; c.wSum = 0;
    for (const smp of c.samples) c.wSum += smp.w;
    for (let j = 0; j < c.samples.length; j++) {
      const X = c.samples[j].X, rel = v3.sub(X, cam.pos), d = v3.len(rel), v = v3.mul(rel, 1 / d);
      const wd = smoothstep(0.6, 1.0, d) * (1 - smoothstep(4, 8, d));
      if (wd <= 0) continue;
      const ndc = projectNDC(cam, X);
      const f = ndc && Math.abs(ndc[0]) <= 0.95 && Math.abs(ndc[1]) <= 0.95 ? 1 : 0;
      let bp = 0, bs = 0, lampE = 1, lampIdx = -1, rho;
      if (light.kind === 'sun') {
        rho = 180 - Math.acos(clamp(v3.dot(light.s, v), -1, 1)) / DEG;
        bp = gauss(rho, bow.primary, bow.pSigma); bs = gauss(rho, bow.secondaryUse, bow.sSigma);
      } else {
        let best = 0;
        light.lamps.forEach((L, li) => {
          const lp = toArr(L.pos), dl = v3.sub(X, lp), dist = v3.len(dl), kin = v3.mul(dl, 1 / dist);
          const sp = smoothstep(L.cosOuter, L.cosInner, v3.dot(v3.norm(toArr(L.dir)), kin));
          const I = Array.isArray(L.I) ? lum(L.I) : (L.I && L.I.r != null ? lum([L.I.r, L.I.g, L.I.b]) : +L.I || 0);
          const E = I * sp / (dist * dist);
          const kout = v3.mul(v, -1), th = Math.acos(clamp(v3.dot(kin, kout), -1, 1)) / DEG, rr = 180 - th;
          // the lamp bow is broader: theta drifts along the view ray [RESEARCH 3.1]
          const w = gauss(rr, bow.primary, bow.pSigma + 1.5) * clamp(E / 2e-4, 0, 1);   // 0.2 lx reference: unsourced
          if (w > best) { best = w; lampIdx = li; rho = rr; lampE = E; }
        });
        bp = best;
      }
      const b = Math.max(bp, 0.15 * bs);
      const inBand = Math.max(bp, bs);
      const g = { j, X, v, d, rho, bp, bs, f, wd, lampIdx, lampE, inBand };
      if (inBand >= 0.05) c.anyInBand = true;
      if (inBand * wd >= 0.05 && !f) c.anyInBandOut = true;
      if (inBand * f * wd < 0.05) continue;
      g.kIdx = kept.length; kept.push({ cand: c.id, j, X, v, d });
      c.geo.push(g);
    }
  }
  return kept;
}
// step 4: score and rank. vis(k) -> {V, kappa, hidden, Vbg, sky} for kept sample k (probe or analytic)
export function scoreCandidates(cands, vis, opts = {}) {
  const thr = opts.threshold != null ? opts.threshold : 0.05;
  for (const c of cands) {
    let sp = 0, ss = 0, best = null, bestW = 0, shadedInBand = 0, litInBand = 0;
    for (const g of c.geo || []) {
      const r = vis(g.kIdx, g); if (!r || r.hidden) continue;
      const w = c.samples[g.j].w, base = w * g.f * g.wd * r.V * r.kappa;
      if (r.V > 0.05) litInBand++; else shadedInBand++;
      sp += base * g.bp; ss += base * g.bs;
      const bw = w * g.f * g.wd * r.V * Math.max(g.bp, 0.15 * g.bs);
      if (bw > bestW) { bestW = bw; best = Object.assign({}, g, r); }
    }
    c.scoreP = c.wSum > 0 ? sp / c.wSum : 0; c.scoreS = c.wSum > 0 ? ss / c.wSum : 0;
    c.score = Math.max(c.scoreP, 0.15 * c.scoreS);
    c.bow = c.scoreP >= 0.15 * c.scoreS ? 'primary' : 'secondary';
    c.survives = c.scoreP >= thr || c.scoreS >= thr;
    c.best = best; c.shadedInBand = shadedInBand; c.litInBand = litInBand;
  }
  let S = cands.filter(c => c.survives);
  S.sort((a, b) => b.score - a.score);
  // merge duplicates: same type within 1.0 m, keep the best
  const out = [];
  for (const c of S) {
    const p = c.spec.position;
    if (out.some(o => o.type === c.type && Math.hypot(o.spec.position[0] - p[0], o.spec.position[2] - p[2]) < 1.0)) continue;
    out.push(c);
  }
  return out;
}
export function fmtHM(h) { const m = Math.round(h * 60); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); }
const BG_NAMES = [[/^ENV_stucco_house/, 'house wall'], [/^ENV_door_glass/, 'glass door'], [/^ENV_stucco_wall|^ENV_wall_cap/, 'garden wall'], [/^ENV_hedge_/, 'hedge'], [/^PALM_/, 'palm fronds'], [/^(fern_02|calathea|anthurium|potted_plant)/, 'bed plants'], [/^ENV_roof|^ENV_fascia|^ENV_gutter/, 'eave'], [/^ENV_deck|^ENV_coping|^ENV_tile/, 'deck']];
export function backgroundName(matName) {
  if (matName == null) return 'open sky';
  for (const [re, n] of BG_NAMES) if (re.test(matName)) return n;
  return matName ? 'scene behind it' : 'open sky';
}
export function reasonText(sug) {
  const d = sug.distance_m.toFixed(1);
  if (sug.bow === 'lamp') return sug.label + ': ' + (sug.lampName || 'the pool light') + ' makes a small coloured ring in the spray ' + d + ' m away.';
  const what = sug.type === 'bottle' || sug.type === 'hose' ? 'the bow cuts the falling drops' : 'the ' + sug.bow + ' bow crosses the ' + (LINE_TYPES.includes(sug.type) ? 'mist' : 'spray');
  const bg = sug.background || 'scene behind it';
  const low = /open sky|sunlit/.test(bg) ? ' (lower contrast)' : '';
  return sug.label + ': ' + what + ' ' + d + ' m away, against ' + (/^open sky/.test(bg) ? '' : 'the ') + bg + low + '.';
}
export function suggestionOf(c, rank, bgName) {
  const g = c.best || {};
  const sug = {
    rank, score: +c.score.toFixed(4), type: c.type, preset: c.preset, label: c.label, spec: Object.assign({}, c.spec, { auto: true }),
    bow: g.lampIdx >= 0 && c.lampMode ? 'lamp' : c.bow, distance_m: g.d || 0, background: bgName || 'scene behind it', samplePoint: g.X, viewDir: g.v,
  };
  sug.reason = reasonText(sug);
  return sug;
}
// why nothing glints (MS 7.5)
// bows (optional): the presetBows table; the outer half-maximum edge of the searched types' primary band sets the sun
// height above which the whole cone is below the horizon (about 42 deg; R8)
export function noneMessage(cands, cam, light, windows, bows) {
  let msg;
  if (light.kind === 'sun') {
    const el = Math.asin(clamp(light.s[1], -1, 1)) / DEG;
    const anyBand = cands.some(c => c.anyInBand), anyOut = cands.some(c => c.anyInBandOut), anyGeo = cands.some(c => c.geo && c.geo.length);
    const shaded = cands.filter(c => c.geo && c.geo.length && c.litInBand === 0 && c.shadedInBand > 0);
    let edge = 42.1;
    if (bows) { const ts = [...new Set(cands.map(c => c.type))].filter(t => bows[t] && bows[t].band); if (ts.length) edge = Math.max(...ts.map(t => bows[t].band[1])); }
    if (el <= 0) msg = 'The sun is down. Mist glints at night only in the pool lights\' beams.';
    else if (!anyBand && el > edge) msg = 'The sun is ' + Math.round(el) + ' deg high. The rainbow cone (42 deg around the point opposite the sun) points below the horizon here and misses every spot this camera can see a spray.';
    else if (!anyBand && el > 40) msg = 'The sun is ' + el.toFixed(1) + ' deg high. Only the top edge of the rainbow cone (42 deg around the point opposite the sun) still clears the horizon, and it misses every spot this camera can see a spray.';
    else if (!anyGeo && (anyOut || v3.dot(v3.mul(light.s, -1), cam.fwd) < 0)) msg = 'The bow lies behind you or outside this view. Turn toward your shadow.';
    else if (!anyGeo) msg = 'The rainbow cone (42 deg around the point opposite the sun) misses every spot this camera can see a spray right now.';
    else if (shaded.length) { const fam = shaded[0].family === 'eave' ? 'at the eave' : shaded[0].family && shaded[0].family.startsWith('bed') ? 'over the beds' : 'there'; msg = 'The bow crosses only shaded air ' + fam + ' right now.'; }
    else msg = 'The bow only grazes the spots where a spray could stand; nothing would glint clearly from this camera right now.';
  } else if (!(light.lamps && light.lamps.length)) msg = 'It is dark and no pool light is on, so nothing can glint. Switch a pool light on: mist then glints in its beam.';
  else msg = 'No pool light lights a spray at the bow angle for this camera.';
  if (windows && windows.length) {
    const parts = windows.map(w => w.from + '-' + w.to + ' (' + (w.type === 'microSpray' ? 'micro-sprays in ' + (w.family === 'bedS' ? 'the hedge bed' : 'the bed under the palms') : LABELS[w.type].toLowerCase()) + ', ' + w.bow + ')');
    msg += ' From this camera it would work ' + parts.join(', ') + '.';
  } else if (windows === null) {
    msg += ' For the main camera on 21 June the offline sweep found: eave misters 16:50-18:30 (secondary) and 18:05-19:45 (primary), micro-sprays in the bed under the palms 16:25-18:30, nothing before ~16:25. That holds only for that camera.';
  }
  return msg;
}
// time windows (MS 7.5): sunAt(hours) -> {dir, E}; analytic occluders; returns [{type, family, bow, from, to, best}]
// timeWindows runs the search to the end; timeWindowsAsync yields to the event loop every few sun positions so the
// 88-step search never blocks a frame for long (R22). Both run the same generator.
export function timeWindows(cam, sunAt, bows, opts = {}) {
  const g = windowsGen(cam, sunAt, bows, opts);
  let r = g.next(); while (!r.done) r = g.next();
  return r.value;
}
export async function timeWindowsAsync(cam, sunAt, bows, opts = {}, yieldEvery = 4, yieldFn = defaultYield) {
  const g = windowsGen(cam, sunAt, bows, opts);
  let r = g.next(), n = 0;
  while (!r.done) { if (++n % yieldEvery === 0) await yieldFn(); r = g.next(); }
  return r.value;
}
function defaultYield() {
  const s = typeof globalThis !== 'undefined' ? globalThis.scheduler : null;
  if (s && typeof s.yield === 'function') return s.yield();
  return new Promise(res => setTimeout(res, 0));
}
function* windowsGen(cam, sunAt, bows, opts) {
  const h0 = opts.from != null ? opts.from : 6, h1 = opts.to != null ? opts.to : 20.5, step = (opts.stepMin || 10) / 60;
  const cands = makeCandidates(cam, opts);
  const series = new Map();   // key type|family|bow -> [{h, score}]
  for (let h = h0; h <= h1 + 1e-9; h += step) {
    yield h;
    const sun = sunAt(h); const s = v3.norm(toArr(sun.dir));
    const E = Array.isArray(sun.E) ? lum(sun.E) : +sun.E;
    if (!(s[1] > 0.005) || !(E > 0)) continue;
    const light = { kind: 'sun', s };
    for (const c of cands) { c.geo = null; }
    const kept = geometryPass(cands, cam, light, bows);
    const visCache = new Map();
    scoreCandidates(cands, (k, g) => { let V = visCache.get(k); if (V === undefined) { V = analyticVis(kept[k].X, s); visCache.set(k, V); } return { V, kappa: 1 }; });
    for (const c of cands) {
      for (const [bow, sc] of [['primary', c.scoreP], ['secondary', c.scoreS]]) {
        if (!(sc >= 0.05)) continue;
        const key = c.type + '|' + (c.type === 'microSpray' || c.type === 'wallLine' ? c.family : '') + '|' + bow;
        if (!series.has(key)) series.set(key, new Map());
        const m = series.get(key); const prev = m.get(h) || 0; if (sc > prev) m.set(h, sc);
      }
    }
  }
  const out = [];
  for (const [key, m] of series) {
    const [type, family, bow] = key.split('|');
    const hs = [...m.keys()].sort((a, b) => a - b);
    let start = null, last = null, best = null, bestV = -1, cnt = 0;
    // a lone sample that only grazes the threshold is not a window ("16:40-16:40"; 2026-11-23)
    const flush = () => { if (start != null && (cnt > 1 || bestV >= 0.1)) out.push({ type, family: family || null, bow, from: fmtHM(start), to: fmtHM(last), best: fmtHM(best), fromH: start, toH: last, bestScore: +bestV.toFixed(3) }); };
    for (const h of hs) {
      if (last != null && h - last > step * 1.5) { flush(); start = null; bestV = -1; cnt = 0; }
      if (start == null) start = h;
      last = h; cnt++; const v = m.get(h); if (v > bestV) { bestV = v; best = h; }
    }
    flush();
  }
  out.sort((a, b) => a.fromH - b.fromH);
  return out;
}
// the whole CPU side of autoSpawn for tests and for the no-GPU fallback
export function autoSpawnCPU(cam, light, bows, opts = {}) {
  const cands = makeCandidates(cam, opts);
  const kept = geometryPass(cands, cam, light, bows);
  const vis = opts.vis || ((k) => ({ V: light.kind === 'sun' ? analyticVis(kept[k].X, light.s) : 1, kappa: 1 }));
  const ranked = scoreCandidates(cands, vis, opts);
  return { cands, kept, ranked };
}

// ------------------------------------------------------------------ the CPU simulation (MS 6)
// Particles and parcels for every source; pure JS so node can check determinism and physics.
export class MistSim {
  constructor(T, opts = {}) {
    // every field is created here, in a fixed order, so the object keeps one hidden class (Review log R17)
    this.T = T; this.seed = (opts.seed >>> 0) || 1;
    this.cap = opts.particles || 4096; this.parcelCap = opts.parcels || 128;
    this.n = 0; this.nq = 0;
    this.P = null; this.V = null; this.U = null; this.R = null; this.AGE = null; this.SRC = null; this.GT = null; this.AD = null; this.W = null; this.inst = null;
    this.QP = null; this.QV = null; this.QU = null; this.QS = null; this.QM = null; this.QAGE = null; this.QSRC = null; this.QN = null; this.QC = null; this.qinst = null;
    this.sources = []; this.time = 0; this.notes = [];
    this.global = Object.assign({}, GLOBAL_DEFAULTS, opts.global || {});
    this.ripples = new Map(); this.rippleT = 0; this.rippleOut = [];
    this.births = 0; this.birthLog = opts.logBirths ? [] : null;
    this.wind = null;
    this.Tcls = opts.classes || null;
    this.c3MaxUm = this.Tcls && this.Tcls.c3MaxUm ? this.Tcls.c3MaxUm : CLASS_TABLE_MAX_UM;
    this.autoC3 = opts.autoC3 !== false;   // rebuild the class table when the largest fine-side end moves (R6)
    this.clsVersion = 0;
    this.maxTick = opts.maxTick || 1 / 60;
    this.dropped = 0; this.droppedQ = 0; this.alloc_ = null;
    this._br = [0, 0, 0]; this._bm = 0;
    this._uq = [0, 0, 0]; this._dir = [0, 0, 0];
    this.alloc(this.cap, this.parcelCap);
  }
  alloc(N, M) {
    const keep = this.P ? { n: Math.min(this.n, N) } : null;
    const old = keep ? { P: this.P, V: this.V, U: this.U, R: this.R, AGE: this.AGE, SRC: this.SRC, GT: this.GT, AD: this.AD, W: this.W } : null;
    this.P = new Float64Array(N * 3); this.V = new Float64Array(N * 3); this.U = new Float64Array(N * 3);
    this.R = new Float64Array(N); this.AGE = new Float64Array(N); this.SRC = new Int16Array(N); this.GT = new Float32Array(N); this.AD = new Float32Array(N); this.W = new Float32Array(N);
    this.inst = new Float32Array(N * 8);
    this.n = 0;
    if (old) { this.n = keep.n; for (const k in old) this[k].set(old[k].subarray(0, this[k].length)); }
    this.cap = N;
    const oldQ = this.QP ? { nq: Math.min(this.nq, M), QP: this.QP, QV: this.QV, QU: this.QU, QS: this.QS, QM: this.QM, QAGE: this.QAGE, QSRC: this.QSRC, QN: this.QN, QC: this.QC } : null;
    this.QP = new Float32Array(M * 3); this.QV = new Float32Array(M * 3); this.QU = new Float32Array(M * 3);
    this.QS = new Float32Array(M * 3);        // sigma_perp^2, sigma_par extra, x_a
    this.QM = new Float32Array(M * 2);        // current mass, birth mass
    this.QC = new Float32Array(M * 4);        // the share of each class's birth mass still left (per-class evaporation, R5)
    this.QAGE = new Float32Array(M); this.QSRC = new Int16Array(M); this.QN = new Float32Array(M * 3);
    this.qinst = new Float32Array(M * 20);
    this.nq = 0;
    if (oldQ) { this.nq = oldQ.nq; for (const k of ['QP', 'QV', 'QU', 'QS', 'QM', 'QAGE', 'QSRC', 'QN', 'QC']) this[k].set(oldQ[k].subarray(0, this[k].length)); }
    this.parcelCap = M;
  }
  setCaps(N, M) { if (N !== this.cap || M !== this.parcelCap) this.alloc(N, M); this.reallocate(); }
  // -------------------------------------------------- sources
  addSource(spec, extra = {}) {
    const notes = [];
    const s = normalizeSpec(spec, notes);
    const id = extra.id || ('m' + (++MistSim._ids));
    const slot = this.sources.length;
    // all per-source state up front (one hidden class for every source; R17)
    const src = { id, slot, spec: s, gen: 0, D: null, pop: null, planes: extra.planes || [], openness: extra.openness != null ? extra.openness : 1, fade: 1, removing: false, fadeT: 0, notes,
      acc: 0, accQ: 0, nozzleRR: 0, nozzleRRQ: 0, puffSeq: -1, puffStart: -1e9, puffBank: -1, rng: null, sweepPhase: 0,
      parcelPerNozzle: 6, parcelLife: 6, dtEmitQ: 1, Sev: 1, sSum: 0, mSum: 0, tk: null };
    this.sources.push(src);
    this.rederive(src);
    this.reallocate();
    return src;
  }
  rederive(src) {
    src.D = deriveSource(this.T, src.spec);
    src.rng = mulberry32(hashSeed(this.seed, src.spec.seed || 0, src.slot, src.gen));
    src.tk = makeTick(src.D);
    this.tickConsts(src, this.time, evapK(this.global.humidity / 100), this.global.humidity / 100);
  }
  updateSource(id, patch, extra = {}) {
    const src = this.sources.find(s => s.id === id && !s.removing); if (!src) return null;
    const notes = [];
    const raw = applyPatch(src.spec, patch);
    src.spec = normalizeSpec(raw, notes); src.notes = notes; src.gen++;
    if (extra.planes) src.planes = extra.planes; if (extra.openness != null) src.openness = extra.openness;
    this.rederive(src); this.reallocate();
    return src;
  }
  removeSource(id) { const src = this.sources.find(s => s.id === id && !s.removing); if (!src) return false; src.removing = true; src.fadeT = 0; this.reallocate(); return true; }
  liveSources() { return this.sources.filter(s => !s.removing && s.spec.enabled !== false); }
  reallocate() {
    const live = this.liveSources();
    const A = allocate(this.T, live.map(s => s.D), this.cap);
    live.forEach((s, k) => { s.pop = populate(this.T, s.D, A.rs[k]); });
    this.alloc_ = A;
    // parcel budget per nozzle in proportion to the fine-side water rate, at least 6 each (MS 6.6)
    let wsum = 0; for (const s of live) wsum += s.D.mdot * s.pop.fineMass * s.D.nN * (s.D.puff ? s.spec.puffLength / s.spec.puffEvery : 1);
    for (const s of live) {
      const w = s.D.mdot * s.pop.fineMass * (s.D.puff ? s.spec.puffLength / s.spec.puffEvery : 1);
      s.parcelPerNozzle = Math.max(6, Math.floor(this.parcelCap * (wsum > 0 ? w / wsum : 1 / Math.max(1, live.length * s.D.nN))));
      s.parcelLife = s.D.puff ? Math.max(3, Math.min(8, s.spec.puffEvery * 2)) : 6;
      s.dtEmitQ = s.D.puff ? s.spec.puffLength / Math.max(4, Math.round(s.parcelPerNozzle * Math.min(1, s.spec.puffEvery / s.parcelLife))) : s.parcelLife / s.parcelPerNozzle;
      this.tickConsts(s, this.time, evapK(this.global.humidity / 100), this.global.humidity / 100);
    }
    // C3's table band ends where the widest fine side in use ends (R6)
    if (this.Tcls && this.autoC3 && live.length) {
      const end = clamp(Math.max(...live.map(s => s.pop.rs)) * 1e6 * Math.exp(0.23), 50, CLASS_TABLE_MAX_UM);
      if (Math.abs(Math.log(end / this.c3MaxUm)) > 0.1) { this.Tcls = classRows(this.T, end); this.c3MaxUm = end; this.clsVersion++; }
    }
  }
  // -------------------------------------------------- air
  breezeVec() {
    if (this.wind) return this.wind;
    return v3.mul(compassToScene(this.global.breezeFrom), this.global.breeze);
  }
  burstEnv(src, t) {
    if (!src.D.puff) return 1;
    const tb = t - src.puffStart;
    if (tb < 0) return 0;
    return tb <= src.spec.puffLength ? 1 : Math.exp(-(tb - src.spec.puffLength) / 0.5);
  }
  // per-source constants for one tick: the jet speed (puff envelope at the tick start), the breeze across the axis,
  // the evaporation rate with the source's mist sub-saturation, the class lifetimes, the age limit
  tickConsts(src, t, kEv0, RH) {
    const tk = src.tk, D = src.D, br = this._br;
    tk.U = D.uRef * this.burstEnv(src, t);
    tk.bendK = 1 / (2 * Math.max(tk.U, 0.05) * JET.XREF);
    const bdot = br[0] * tk.ax + br[1] * tk.ay + br[2] * tk.az;
    tk.bpx = br[0] - tk.ax * bdot; tk.bpy = br[1] - tk.ay * bdot; tk.bpz = br[2] - tk.az * bdot;
    tk.kEv = kEv0 * src.Sev;
    tk.maxAge = D.Tcap * (D.puff ? D.banks : 1);
    const cls = src.pop ? src.pop.cls : null;
    for (let k = 0; k < NCLASS; k++) tk.tauInv[k] = cls && cls.share[k] > 0 ? 1 / Math.max(dropLifetime(2 * cls.r32[k] * 1e6, RH), 1e-3) : 0;
  }
  // induced jet of the nearest nozzle [SPEC 6.3]; out = jet velocity, returns its speed
  jetAt(src, X, t, out) { return jetSpeed(src.tk, X[0], X[1], X[2], out); }
  // -------------------------------------------------- emission
  // the launch direction into out (no allocation)
  launchDir(src, rng, t, out) {
    const sp = src.spec, tk = src.tk, half = sp.cone * 0.5 * DEG;
    const ax = tk.ax, ay = tk.ay, az = tk.az, e1 = tk.e1, e2 = tk.e2;
    if (sp.type === 'sprinkler') {
      // 17 jets in a vertical fan along the bar, the fan tilted by the sweep about the bar axis
      const J = PRESETS.sprinkler.jets, j = Math.floor(rng() * J), fan = (-half + 2 * half * (j + 0.5) / J) + (rng() - 0.5) * 4 * DEG;
      const sw = 0.5 * sp.sweep * DEG * Math.sin(2 * Math.PI * t / sp.sweepPeriod);
      const al = sp.along, side = v3.norm(v3.cross(al, [0, 1, 0]));
      const ux = side[0] * Math.sin(sw), uy = Math.cos(sw), uz = side[2] * Math.sin(sw), cf = Math.cos(fan), sf = Math.sin(fan);
      const x = ux * cf + al[0] * sf, y = uy * cf + al[1] * sf, z = uz * cf + al[2] * sf, l = Math.hypot(x, y, z) || 1;
      out[0] = x / l; out[1] = y / l; out[2] = z / l; return out;
    }
    let th; const ph = 2 * Math.PI * rng();
    if (sp.pattern === 'hollow') th = clamp(half + (rng() * 2 - 1) * 5 * DEG, 0, Math.PI);
    else if (sp.pattern === 'full') th = Math.acos(1 - rng() * (1 - Math.cos(half)));
    else if (sp.pattern === 'jet') th = Math.sqrt(rng()) * 2 * DEG;
    else { // flat fan: across e1 (horizontal), +-5 deg thickness
      const f = (rng() * 2 - 1) * half, tkn = (rng() * 2 - 1) * 5 * DEG, c = Math.cos(f) * Math.cos(tkn), s1 = Math.sin(f), s2 = Math.sin(tkn);
      const x = ax * c + e1[0] * s1 + e2[0] * s2, y = ay * c + e1[1] * s1 + e2[1] * s2, z = az * c + e1[2] * s1 + e2[2] * s2, l = Math.hypot(x, y, z) || 1;
      out[0] = x / l; out[1] = y / l; out[2] = z / l; return out;
    }
    const st = Math.sin(th), ct = Math.cos(th), cp = Math.cos(ph), sp2 = Math.sin(ph);
    out[0] = ax * ct + st * (cp * e1[0] + sp2 * e2[0]); out[1] = ay * ct + st * (cp * e1[1] + sp2 * e2[1]); out[2] = az * ct + st * (cp * e1[2] + sp2 * e2[2]);
    return out;
  }
  birth(src, tBirth, tEnd) {
    if (this.n >= this.cap) { this.dropped++; return; }
    const rng = src.rng, D = src.D, tk = src.tk, i = this.n++;
    const r = sampleRadius(this.T, src.pop.cdf, rng(), rng());
    const N = D.nozzles[src.nozzleRR++ % D.nN];
    const e1 = tk.e1, e2 = tk.e2, ra = D.emitR * Math.sqrt(rng()), pa = 2 * Math.PI * rng(), ca = Math.cos(pa) * ra, sa = Math.sin(pa) * ra;
    const dir = this.launchDir(src, rng, tBirth, this._dir);
    const sp = src.spec.exitSpeed * (1 + 0.1 * (rng() * 2 - 1));
    const i3 = i * 3, P = this.P, V = this.V;
    P[i3] = N[0] + ca * e1[0] + sa * e2[0]; P[i3 + 1] = N[1] + ca * e1[1] + sa * e2[1]; P[i3 + 2] = N[2] + ca * e1[2] + sa * e2[2];
    V[i3] = dir[0] * sp; V[i3 + 1] = dir[1] * sp; V[i3 + 2] = dir[2] * sp;
    this.R[i] = r; this.AGE[i] = 0; this.SRC[i] = src.slot; this.GT[i] = -1; this.AD[i] = 0;
    this.U[i3] = this.U[i3 + 1] = this.U[i3 + 2] = 0;
    if (this.birthLog && this.birthLog.length < 5000) this.birthLog.push([src.slot, r, P[i3], P[i3 + 1], P[i3 + 2], V[i3], V[i3 + 1], V[i3 + 2]]);
    // integrate from the exact birth time to the end of the tick [SPEC 6.2]
    const dtr = tEnd - tBirth;
    if (dtr > 0) this.stepParticle(i, src, dtr, rng);
    this.births++;
  }
  emit(src, t0, dt) {
    const D = src.D, pop = src.pop; if (!pop) return;
    const t1 = t0 + dt;
    if (D.puff) {
      // new puff?
      const k = Math.floor(t1 / src.spec.puffEvery);
      if (k > src.puffSeq && (t1 - k * src.spec.puffEvery) < src.spec.puffLength + dt) {
        src.puffSeq = k; src.puffStart = k * src.spec.puffEvery; src.puffBank = (src.puffBank + 1) % D.banks;
        src.tk.U = D.uRef * this.burstEnv(src, t1); src.tk.bendK = 1 / (2 * Math.max(src.tk.U, 0.05) * JET.XREF);
      }
      const a = Math.max(t0, src.puffStart), b = Math.min(t1, src.puffStart + src.spec.puffLength);
      if (b > a) {
        const rate = pop.ndot * D.nN;
        src.acc += rate * (b - a);
        while (src.acc >= 1) { src.acc -= 1; const tb = b - src.acc / rate; this.birth(src, clamp(tb, a, b), t1); }
        this.emitParcels(src, a, b, t1);
      }
      return;
    }
    const rate = pop.ndot * D.nN;
    src.acc += rate * dt;
    while (src.acc >= 1) { src.acc -= 1; const tb = t1 - src.acc / rate; this.birth(src, clamp(tb, t0, t1), t1); }
    this.emitParcels(src, t0, t1, t1);
  }
  emitParcels(src, a, b, tEnd) {
    if (!(src.pop.fineMass > 1e-6)) return;
    // dtEmitQ is the per-nozzle interval (reallocate); parcels go round-robin over the nN nozzles, so the source emits
    // nN per dtEmitQ (2026-11-23: was 1, which gave line sources 1/nN of their fine-mist water)
    src.accQ += (b - a) * src.D.nN / src.dtEmitQ;
    while (src.accQ >= 1) {
      src.accQ -= 1;
      if (this.nq >= this.parcelCap) { this.droppedQ++; continue; }
      const D = src.D, rng = src.rng, k = this.nq++;
      const N = D.nozzles[(src.nozzleRRQ = src.nozzleRRQ + 1) % D.nN];
      const x0 = D.passive, a = D.axis;
      this.QP[k * 3] = N[0] + a[0] * x0; this.QP[k * 3 + 1] = N[1] + a[1] * x0; this.QP[k * 3 + 2] = N[2] + a[2] * x0;
      this.QN[k * 3] = N[0]; this.QN[k * 3 + 1] = N[1]; this.QN[k * 3 + 2] = N[2];
      const b0 = 0.01 + JET.TANB * x0;
      this.QS[k * 3] = b0 * b0 / 2; this.QS[k * 3 + 1] = 0; this.QS[k * 3 + 2] = x0;
      const m = D.mdot * src.pop.fineMass * src.dtEmitQ;
      this.QM[k * 2] = m; this.QM[k * 2 + 1] = m;
      this.QC[k * 4] = this.QC[k * 4 + 1] = this.QC[k * 4 + 2] = this.QC[k * 4 + 3] = 1;
      this.QAGE[k] = 0; this.QSRC[k] = src.slot;
      this.QU[k * 3] = this.QU[k * 3 + 1] = this.QU[k * 3 + 2] = 0; this.QV[k * 3] = this.QV[k * 3 + 1] = this.QV[k * 3 + 2] = 0;
      rng();
    }
  }
  // -------------------------------------------------- motion
  // one drop over dt: jet + breeze + OU turbulence, evaporation below 60 um, exact-relaxation drag, collisions.
  // Returns 0 (alive) or a death code: 1 evaporated, 2 water, 3 ground, 4 a collider plane, 5 out of the box.
  // Scalar code with the source's per-tick constants (R17); the same physics as dragStep and the old jetAt.
  stepParticle(i, src, dt, rng) {
    const P = this.P, V = this.V, U = this.U, tk = src.tk, i3 = i * 3;
    const xo = P[i3], yo = P[i3 + 1], zo = P[i3 + 2];
    let vx = V[i3], vy = V[i3 + 1], vz = V[i3 + 2];
    const uj = this._uq, ujm = jetSpeed(tk, xo, yo, zo, uj), br = this._br;
    const up = JET.IT * (ujm + this._bm), e = expNeg(dt * (up > 0.02 ? up : 0.02) * INV_LTURB), e2 = 1 - e * e, s = up * Math.sqrt(e2 > 0 ? e2 : 0);
    const tx = U[i3] * e + s * gaussRand(rng), ty = U[i3 + 1] * e + s * gaussRand(rng), tz = U[i3 + 2] * e + s * gaussRand(rng);
    U[i3] = tx; U[i3 + 1] = ty; U[i3 + 2] = tz;
    const uax = uj[0] + br[0] + tx, uay = uj[1] + br[1] + ty, uaz = uj[2] + br[2] + tz;
    let r = this.R[i];
    if (r < 60e-6) { const r2 = r * r - tk.kEv * dt; r = r2 > 0 ? Math.sqrt(r2) : 0; this.R[i] = r; }
    let x = xo, y = yo, z = zo;
    if (r >= 5e-6) {
      const rx = vx - uax, ry = vy - uay, rz = vz - uaz;
      const Re = 2 * r * Math.sqrt(rx * rx + ry * ry + rz * rz) * INV_NU;
      const tau0 = DRAG_K * r * r, sn = snFactor(Re), tau = tau0 / sn;   // dt / tau below needs no second division
      const viy = uay - PHYS.G * tau, ee = expNeg(dt * sn / tau0), kk = tau * (1 - ee);
      x += uax * dt + (vx - uax) * kk; y += viy * dt + (vy - viy) * kk; z += uaz * dt + (vz - uaz) * kk;
      vx = uax + (vx - uax) * ee; vy = viy + (vy - viy) * ee; vz = uaz + (vz - uaz) * ee;
    }
    P[i3] = x; P[i3 + 1] = y; P[i3 + 2] = z; V[i3] = vx; V[i3 + 1] = vy; V[i3 + 2] = vz;
    this.AGE[i] += dt;
    if (r < 5e-6) return 1;
    // water, then ground / bed, then the source's planes, then the box
    const inPool = x > -POOL.hx && x < POOL.hx && z > -POOL.hz && z < POOL.hz;
    if (inPool) { if (y < POOL.waterY) { this.ripple(x, z, RIPPLE_M * r * r * r * Math.sqrt(vx * vx + vy * vy + vz * vz)); return 2; } }
    else if (y < 0.06) { const bed = bedAt3(x, z), gy = bed === 1 ? BED_E_TOP : bed === 2 ? BED_S_TOP : 0; if (y < gy) return 3; }
    const pls = src.planes;
    for (let q = 0; q < pls.length; q++) {
      const pl = pls[q], p = pl.p, n = pl.n;
      const so = (xo - p[0]) * n[0] + (yo - p[1]) * n[1] + (zo - p[2]) * n[2];
      const sn = (x - p[0]) * n[0] + (y - p[1]) * n[1] + (z - p[2]) * n[2];
      if (so > 0 && sn <= 0) { const f = so / (so - sn), cx = xo + (x - xo) * f - p[0], cy = yo + (y - yo) * f - p[1], cz = zo + (z - zo) * f - p[2]; if (cx * cx + cy * cy + cz * cz < 2.25) return 4; }
    }
    if (Math.abs(x - tk.n0x) > 12 || Math.abs(y - tk.n0y) > 12 || Math.abs(z - tk.n0z) > 12) return 5;
    return 0;
  }
  ripple(x, z, mom) {
    const key = Math.round(x * 10) + ',' + Math.round(z * 10);
    const c = this.ripples.get(key);
    if (c) { c[0] += mom; c[1] += mom * x; c[2] += mom * z; } else this.ripples.set(key, [mom, mom * x, mom * z]);
  }
  // every 0.1 s: 10 cm cells over strength 0.2 make a ripple; what is left is pooled into 40 cm cells, so a spray that
  // spreads its drops thinly still dimples the water (momentum is kept, not dropped); at most maxCalls per flush (MS 6.5)
  flushRipples(addRipple, maxCalls = 6) {
    const out = [], coarse = new Map();
    for (const c of this.ripples.values()) {
      const s = c[0] / RIPPLE_UNIT, x = c[1] / c[0], z = c[2] / c[0];
      if (s >= 0.2) { out.push([x, z, s]); continue; }
      const k = Math.round(x / 0.4) + ',' + Math.round(z / 0.4), q = coarse.get(k);
      if (q) { q[0] += c[0]; q[1] += c[1]; q[2] += c[2]; } else coarse.set(k, [c[0], c[1], c[2]]);
    }
    for (const c of coarse.values()) { const s = c[0] / RIPPLE_UNIT; if (s >= 0.2) out.push([c[1] / c[0], c[2] / c[0], s]); }
    this.ripples.clear();
    out.sort((a, b) => b[2] - a[2]);
    const sel = out.slice(0, maxCalls);
    if (addRipple) for (const [x, z, s] of sel) addRipple(x, z, s);
    return sel;
  }
  kill(i) { killDrop(this, i); }
  killQ(k) { killParcel(this, k); }
  // one fixed tick of all sources (dt <= maxTick)
  tick(dt) {
    const t0 = this.time, Tsh = this.global.smear / 1000, RH = this.global.humidity / 100, kEv0 = evapK(RH);
    const b = this.breezeVec(); this._br[0] = b[0]; this._br[1] = b[1]; this._br[2] = b[2]; this._bm = Math.sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2]);
    const srcs = this.sources;
    for (let q = 0; q < srcs.length; q++) this.tickConsts(srcs[q], t0, kEv0, RH);
    // particles; with a long tick (Low: 1/30 s), drops younger than 0.12 s (fast, near the nozzle) take two half steps
    const GT = this.GT, AGE = this.AGE, SRC = this.SRC, half = dt > 0.0175;
    for (let i = 0; i < this.n; i++) {
      const src = srcs[SRC[i]];
      if (GT[i] >= 0) { GT[i] += dt; if (GT[i] >= Tsh) { killDrop(this, i); i--; } continue; }
      let why;
      if (half && AGE[i] < 0.12) { why = this.stepParticle(i, src, dt * 0.5, src.rng); if (!why) why = this.stepParticle(i, src, dt * 0.5, src.rng); }
      else why = this.stepParticle(i, src, dt, src.rng);
      const fading = src.removing && src.fadeT > 0.3;
      if (why || AGE[i] > src.tk.maxAge || fading) {
        if (Tsh > 0 && why !== 1 && !fading) { GT[i] = 0; this.AD[i] = AGE[i]; }
        else { killDrop(this, i); i--; }
      }
    }
    // parcels (and each source's mass-weighted mist sub-saturation, which slows its small drawn drops' evaporation)
    this.stepParcels(t0, dt, RH);
    // emission
    for (let q = 0; q < srcs.length; q++) {
      const src = srcs[q];
      if (src.removing) { src.fadeT += dt; continue; }
      if (src.spec.enabled === false) continue;
      this.emit(src, t0, dt);
    }
    for (let q = 0; q < srcs.length; q++) { const s = srcs[q]; s.fade = s.removing ? clamp(1 - s.fadeT / 0.3, 0, 1) : 1; }
    this.time = t0 + dt;
    this.rippleT += dt;
  }
  // (the parcel loop is its own method: inside tick, its rarely taken kill call deoptimised tick ~240 times in 1,000
  // ticks; R17)
  stepParcels(t0, dt, RH) {
    const srcs = this.sources;
    for (let q = 0; q < srcs.length; q++) { srcs[q].sSum = 0; srcs[q].mSum = 0; }
    for (let k = 0; k < this.nq; k++) {
      const src = srcs[this.QSRC[k]];
      if (this.stepParcel(k, src, t0, dt, RH) || (src.removing && src.fadeT > 0.3)) {
        // the swap-remove written out: as a call, its rarely seen feedback kept deoptimising tick (R17)
        const j = --this.nq;
        if (k !== j) {
          const k3 = k * 3, j3 = j * 3, QP = this.QP, QV = this.QV, QU = this.QU, QS = this.QS, QN = this.QN, QM = this.QM, QC = this.QC;
          QP[k3] = QP[j3]; QP[k3 + 1] = QP[j3 + 1]; QP[k3 + 2] = QP[j3 + 2]; QV[k3] = QV[j3]; QV[k3 + 1] = QV[j3 + 1]; QV[k3 + 2] = QV[j3 + 2];
          QU[k3] = QU[j3]; QU[k3 + 1] = QU[j3 + 1]; QU[k3 + 2] = QU[j3 + 2]; QS[k3] = QS[j3]; QS[k3 + 1] = QS[j3 + 1]; QS[k3 + 2] = QS[j3 + 2];
          QN[k3] = QN[j3]; QN[k3 + 1] = QN[j3 + 1]; QN[k3 + 2] = QN[j3 + 2]; QM[k * 2] = QM[j * 2]; QM[k * 2 + 1] = QM[j * 2 + 1];
          QC[k * 4] = QC[j * 4]; QC[k * 4 + 1] = QC[j * 4 + 1]; QC[k * 4 + 2] = QC[j * 4 + 2]; QC[k * 4 + 3] = QC[j * 4 + 3];
          this.QAGE[k] = this.QAGE[j]; this.QSRC[k] = this.QSRC[j];
        }
        k--;
      }
    }
    for (let q = 0; q < srcs.length; q++) { const s = srcs[q]; s.Sev = s.mSum > 0 ? s.sSum / s.mSum : 1; }
  }
  stepParcel(k, src, t, dt, RH) {
    const k3 = k * 3, QP = this.QP, xo = QP[k3], yo = QP[k3 + 1], zo = QP[k3 + 2];
    const uj = this._uq, tk = src.tk;
    const ujm = jetSpeed(tk, xo, yo, zo, uj), br = this._br, bm = this._bm;
    const up = JET.IT * (ujm + bm), tl = JET.LTURB / Math.max(up, 0.02), e = expNeg(dt / tl), s = up * Math.sqrt(Math.max(0, 1 - e * e));
    for (let c = 0; c < 3; c++) this.QU[k3 + c] = this.QU[k3 + c] * e + s * gaussRand(src.rng);
    // classes still held: settling at their mass-weighted terminal speed; per-class mass left
    const cls = src.pop ? src.pop.cls : null, QC = this.QC, k4 = k * 4;
    let mf = 0, vsum = 0;
    if (cls) for (let c = 0; c < NCLASS; c++) { const w = cls.share[c] * QC[k4 + c]; mf += w; vsum += w * cls.vT[c]; }
    const vs = cls && mf > 0 ? vsum / mf : 0.01;
    const ux = uj[0] + br[0] + this.QU[k3], uy = uj[1] + br[1] + this.QU[k3 + 1] - vs, uz = uj[2] + br[2] + this.QU[k3 + 2];
    const x = xo + ux * dt, y = yo + uy * dt, z = zo + uz * dt;
    QP[k3] = x; QP[k3 + 1] = y; QP[k3 + 2] = z; this.QV[k3] = ux; this.QV[k3 + 1] = uy; this.QV[k3 + 2] = uz;
    // width: the jet width out to 1 m, turbulent diffusion beyond (MS 6.6)
    const a = src.D.axis, QN = this.QN, xa = Math.max(0, (x - QN[k3]) * a[0] + (y - QN[k3 + 1]) * a[1] + (z - QN[k3 + 2]) * a[2]);
    this.QS[k3 + 2] = xa;
    if (xa < 1) { const b = 0.01 + JET.TANB * xa; this.QS[k3] = Math.max(this.QS[k3], b * b / 2); }
    else this.QS[k3] += 2 * Math.max(up, 0.02) * JET.LTURB * dt;
    const sp2 = this.QS[k3], spd = Math.sqrt(ux * ux + uy * uy + uz * uz);
    const sPar = Math.sqrt(sp2 + (spd * src.dtEmitQ) ** 2 / 4);
    this.QS[k3 + 1] = sPar;
    // mass loss with sub-saturation S (vapour-puff effect) [RESEARCH 2.3]; each class on its own lifetime (R5). The
    // vapour capacity is 2.6 g/m^3 at 24 C and 60 % RH, scaled with the deficit (1 - RH) / 0.4.
    const m0 = this.QM[k * 2 + 1], m = m0 * (cls ? mf : 1), Wgm3 = m * 1000 / (Math.pow(2 * Math.PI, 1.5) * sp2 * sPar);
    const cap = Math.max(2.6 * (1 - RH) / 0.4, 1e-3), S = clamp(1 - Wgm3 / cap, 0, 1);
    src.sSum += S * m; src.mSum += m;
    let mf2 = 0;
    if (cls) for (let c = 0; c < NCLASS; c++) { const q = QC[k4 + c] * Math.exp(-S * dt * tk.tauInv[c]); QC[k4 + c] = q; mf2 += cls.share[c] * q; }
    else mf2 = 1;
    this.QM[k * 2] = m0 * mf2;
    this.QAGE[k] += dt;
    if (this.QM[k * 2] < 0.02 * m0 || this.QAGE[k] > src.parcelLife) return true;
    const inPool = Math.abs(x) < POOL.hx && Math.abs(z) < POOL.hz;
    let gy = POOL.waterY;
    if (!inPool) { const bed = bedAt3(x, z); gy = bed === 1 ? BED_E_TOP : bed === 2 ? BED_S_TOP : 0; }
    if (y < gy) {
      // At contact only the coarse class C3 (0.4-0.9 m/s) lands; the fog classes C0-C2 stay and drift along the
      // surface at their own, much slower settling speed (R5; 2026-11-23: the whole parcel used to die here)
      if (!cls) return true;
      QC[k4 + 3] = 0;
      let left = 0; for (let c = 0; c < NCLASS; c++) left += cls.share[c] * QC[k4 + c];
      if (left < 0.02) return true;
      this.QM[k * 2] = m0 * left;
      QP[k3 + 1] = gy; if (this.QV[k3 + 1] < 0) this.QV[k3 + 1] = 0;
    }
    for (const pl of src.planes) { const sn = (x - pl.p[0]) * pl.n[0] + (y - pl.p[1]) * pl.n[1] + (z - pl.p[2]) * pl.n[2]; const so = (xo - pl.p[0]) * pl.n[0] + (yo - pl.p[1]) * pl.n[1] + (zo - pl.p[2]) * pl.n[2]; if (so > 0 && sn <= 0 && Math.hypot(x - pl.p[0], y - pl.p[1], z - pl.p[2]) < 1.5) return true; }
    return false;
  }
  // advance by dt in fixed ticks of at most maxTick (1/60 s; 1/30 s on Low), at most 4 per frame (MS 3.2)
  step(dt) {
    const maxTick = this.maxTick || 1 / 60;
    let nt = Math.ceil(dt / maxTick - 1e-9); let slowed = false;
    if (nt > 4) { nt = 4; slowed = true; }
    const h = nt > 0 ? Math.min(maxTick, dt / nt) : 0;
    for (let k = 0; k < nt; k++) this.tick(h);
    return { ticks: nt, slowed };
  }
  // pack the per-instance arrays for the GPU (glints: 8 floats; parcels: 20 floats). Returns counts.
  pack() {
    const Tsh = this.global.smear / 1000, I = this.inst, P = this.P, V = this.V, R = this.R, GT = this.GT, AD = this.AD, AGE = this.AGE, SRC = this.SRC, srcs = this.sources;
    for (let i = 0; i < this.n; i++) {
      const src = srcs[SRC[i]];
      let w;
      if (GT[i] >= 0) w = Tsh > 0 ? clamp(Math.min(AD[i], Tsh - GT[i]), 0, Tsh) / Tsh : 0;
      else w = Tsh > 0 ? Math.min(AGE[i], Tsh) / Tsh : 1;
      w *= src.fade;
      const o = i * 8, i3 = i * 3;
      I[o] = P[i3]; I[o + 1] = P[i3 + 1]; I[o + 2] = P[i3 + 2]; I[o + 3] = R[i];
      I[o + 4] = V[i3]; I[o + 5] = V[i3 + 1]; I[o + 6] = V[i3 + 2];
      I[o + 7] = Math.floor(clamp(src.openness, 0, 1) * 1000) + clamp(w, 0, 1) * 0.999;   // openness and lit weight packed
    }
    const Q = this.qinst, C = this.Tcls, QC = this.QC;
    for (let k = 0; k < this.nq; k++) {
      const src = srcs[this.QSRC[k]], cls = src.pop ? src.pop.cls : null, o = k * 20, k3 = k * 3;
      const sp2 = this.QS[k3], sPar = this.QS[k3 + 1], ux = this.QV[k3], uy = this.QV[k3 + 1], uz = this.QV[k3 + 2], ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
      Q[o] = this.QP[k3]; Q[o + 1] = this.QP[k3 + 1]; Q[o + 2] = this.QP[k3 + 2]; Q[o + 3] = Math.sqrt(sp2);
      Q[o + 4] = ux / ul; Q[o + 5] = uy / ul; Q[o + 6] = uz / ul; Q[o + 7] = sPar;
      const m0 = this.QM[k * 2 + 1] * src.fade;
      let tau = 0;
      for (let c = 0; c < NCLASS; c++) {
        const A = cls && cls.share[c] > 0 ? 3 * m0 * cls.share[c] * QC[k * 4 + c] / (4 * PHYS.RHO_W * cls.r32[c]) : 0;
        Q[o + 8 + c] = A; Q[o + 12 + c] = cls ? cls.beta[c] : 0;
        tau += (C ? C.Qext[c] : 2) * A / (2 * Math.PI * sp2);
      }
      Q[o + 16] = src.openness; Q[o + 17] = tau > 1e-4 ? (1 - Math.exp(-2 * tau)) / (2 * tau) : 1; Q[o + 18] = (src.spec.seed || src.slot) % 4096; Q[o + 19] = ul;
    }
    return { particles: this.n, parcels: this.nq };
  }
}
// swap-remove one drop / one parcel (module functions, called from the hot loops: see stepParcels)
function killDrop(sim, i) {
  const j = --sim.n;
  if (i !== j) {
    const i3 = i * 3, j3 = j * 3, P = sim.P, V = sim.V, U = sim.U;
    P[i3] = P[j3]; P[i3 + 1] = P[j3 + 1]; P[i3 + 2] = P[j3 + 2]; V[i3] = V[j3]; V[i3 + 1] = V[j3 + 1]; V[i3 + 2] = V[j3 + 2]; U[i3] = U[j3]; U[i3 + 1] = U[j3 + 1]; U[i3 + 2] = U[j3 + 2];
    sim.R[i] = sim.R[j]; sim.AGE[i] = sim.AGE[j]; sim.SRC[i] = sim.SRC[j]; sim.GT[i] = sim.GT[j]; sim.AD[i] = sim.AD[j];
  }
}
function killParcel(sim, k) {
  const j = --sim.nq;
  if (k !== j) {
    const k3 = k * 3, j3 = j * 3;
    for (const A of [sim.QP, sim.QV, sim.QU, sim.QS, sim.QN]) { A[k3] = A[j3]; A[k3 + 1] = A[j3 + 1]; A[k3 + 2] = A[j3 + 2]; }
    sim.QM[k * 2] = sim.QM[j * 2]; sim.QM[k * 2 + 1] = sim.QM[j * 2 + 1];
    for (let c = 0; c < 4; c++) sim.QC[k * 4 + c] = sim.QC[j * 4 + c];
    sim.QAGE[k] = sim.QAGE[j]; sim.QSRC[k] = sim.QSRC[j];
  }
}
// per-source tick constants, one fixed shape (R17)
function makeTick(D) {
  const [e1, e2] = basis(D.axis), nz = new Float64Array(D.nN * 3);
  D.nozzles.forEach((N, k) => { nz[k * 3] = N[0]; nz[k * 3 + 1] = N[1]; nz[k * 3 + 2] = N[2]; });
  return {
    U: 0, bendK: 1, ax: D.axis[0], ay: D.axis[1], az: D.axis[2], bpx: 0, bpy: 0, bpz: 0,
    nN: D.nN, nz, n0x: nz[0], n0y: nz[1], n0z: nz[2], alx: D.spec.along[0], aly: D.spec.along[1], alz: D.spec.along[2], spacing: D.spec.spacing || 1, invSp: 1 / (D.spec.spacing || 1),
    kEv: 0, maxAge: 12, tauInv: new Float64Array(NCLASS), e1, e2,
  };
}
// the induced jet of the nearest nozzle at (x, y, z) [SPEC 6.3]: the nozzles are evenly spaced on one line, so the
// nearest one is the rounded projection onto it; out = the jet velocity; returns its speed
function jetSpeed(tk, x, y, z, out) {
  out[0] = out[1] = out[2] = 0;
  const U = tk.U; if (U <= 0) return 0;
  let b = 0;
  // Math.floor(v + 0.5), not Math.round: round cost ~15 ns per call in this loop on V8 (R17)
  if (tk.nN > 1) { b = Math.floor(((x - tk.n0x) * tk.alx + (y - tk.n0y) * tk.aly + (z - tk.n0z) * tk.alz) * tk.invSp + 0.5); b = b < 0 ? 0 : b >= tk.nN ? tk.nN - 1 : b; }
  const nz = tk.nz, d0 = x - nz[b * 3], d1 = y - nz[b * 3 + 1], d2 = z - nz[b * 3 + 2], ax = tk.ax, ay = tk.ay, az = tk.az;
  const xa = d0 * ax + d1 * ay + d2 * az;
  if (xa <= -0.02) return 0;
  const xc = xa > 0 ? xa : 0, bend = xc * xc * tk.bendK;
  let ox = d0 - ax * xc - tk.bpx * bend, oy = d1 - ay * xc - tk.bpy * bend, oz = d2 - az * xc - tk.bpz * bend;
  const od = ox * ax + oy * ay + oz * az; ox -= ax * od; oy -= ay * od; oz -= az * od;
  // one division for both q = o^2 / b^2 and U XREF / max(xa, 0.05)
  const bw = 0.01 + JET.TANB * xc, b2 = bw * bw, xr = xa > 0.05 ? xa : 0.05, inv = 1 / (b2 * xr), q = (ox * ox + oy * oy + oz * oz) * xr * inv;
  if (q > 20) return 0;
  const u = U * JET.XREF * b2 * inv * expNeg(q);
  out[0] = ax * u; out[1] = ay * u; out[2] = az * u;
  return u;
}
const DRAG_K = PHYS.RHO_W * 4 / (18 * PHYS.MU), INV_NU = 1 / PHYS.NU, INV_LTURB = 1 / JET.LTURB, RIPPLE_M = PHYS.RHO_W * 4 / 3 * Math.PI;
const BED_E_TOP = 0.05, BED_S_TOP = 0.04;   // SCENE.beds tops
// bedAt as a code (1 bedE, 2 bedS, 0 none) without allocation
function bedAt3(x, z) {
  if (x >= 3.70 && x <= 5.30 && z >= -4.05 && z <= 3.85) return 1;
  if (x >= -6.15 && x <= 3.80 && z >= 3.05 && z <= 3.85) return 2;
  return 0;
}
MistSim._ids = 0;
// unit normals by table lookup (4096 inverse-CDF values, one rng call each): the turbulence needs ~3 per drop per tick,
// and Box-Muller there cost more than the whole drag step. Each source's stream stays its own (determinism, T14).
const NORM_TABLE = (() => {
  const n = 4096, t = new Float64Array(n);
  // Acklam's rational approximation of the normal quantile (|error| < 1.2e-9)
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  for (let k = 0; k < n; k++) {
    const p = (k + 0.5) / n; let x;
    if (p < 0.02425) { const q = Math.sqrt(-2 * Math.log(p)); x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
    else if (p > 1 - 0.02425) { const q = Math.sqrt(-2 * Math.log(1 - p)); x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
    else { const q = p - 0.5, r = q * q; x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1); }
    t[k] = x;
  }
  let m2 = 0; for (let k = 0; k < n; k++) m2 += t[k] * t[k];
  const sc = 1 / Math.sqrt(m2 / n); for (let k = 0; k < n; k++) t[k] *= sc;   // exact unit variance
  return t;
})();
function gaussRand(rng) { return NORM_TABLE[(rng() * 4096) | 0]; }

// mist.js: garden sprays with a physical rainbow glimmer for the real-time pool (three r170). MIST_SPEC.md.
// The pure maths (tables, populations, placement, the CPU simulation) lives in mist_core.js; this file is the GPU
// side: table textures, the glint streaks, the fine-mist splat and composite, the mirror-pass parcels, the autoSpawn
// probe and the fixture hardware. Everything is drawn through three (renderer.render on three render targets).
//
//   import { Mist } from './mist/mist.js';
//   const mist = new Mist({ THREE, renderer });  await mist.ready;  scene.add(mist.group);
//   per frame: mist.update(dt, env); ... inside renderView: mist.renderVolume(renderer, cam, env) before layer 2.
//
// Light: linear radiance in the pool's klx-scaled units, toneMapped false. Glints and parcels are on layer 2.
// "R<n>" cites the Review log at the end of MIST_SPEC.md.
import * as THREE_IMPORT from 'three';
import * as core from './mist_core.js';

export { CONTROL_SCHEMA, PRESETS, TYPES, FIXED_TYPES, BUDGETS, defaultsFor, GLOBAL_DEFAULTS } from './mist_core.js';

const { NROW, NTH, NCLASS, NELEV, DEG, v3, clamp, lum, POOL } = core;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const vec3Of = (x, d = [0, 0, 0]) => {
  if (x == null) return d;
  if (typeof x === 'number') return [x, x, x];
  if (Array.isArray(x) || ArrayBuffer.isView(x)) return [x[0], x[1], x[2]];
  if (x.isColor) return [x.r, x.g, x.b];
  if ('x' in x) return [x.x, x.y, x.z];
  return d;
};
// the per-fragment radiance cap. Glints and mirror parcels add ONE/ONE (or premultiplied) into a HalfFloat target
// (max 65504), so the cap must leave room for overlap: 2000 lets 32 capped fragments stack before +Inf (R12). It does
// not bound the sum; the host's post pass should still scrub non-finite values.
const RAD_CAP = '2000.0';
// scale the whole colour down when its largest channel passes the cap, so a capped fragment keeps its hue (a
// per-channel min turned the sun-side forward peak neutral white; 2026-11-23 retest)
const CAP_GLSL = `vec3 capRad(vec3 c) { float m = max(max(c.r, c.g), c.b); return m > ${RAD_CAP} ? c * (${RAD_CAP} / m) : c; }`;
// the parcel quad is +-2.5 sigma and fragments outside the inscribed circle are discarded; the Gaussian is
// renormalised by the mass inside that circle, 1 - exp(-2.5^2 / 2) (R18)
const QUAD_SIG = 2.5, QUAD_MASS = 1 - Math.exp(-QUAD_SIG * QUAD_SIG / 2);

// ------------------------------------------------------------------ GLSL
const GLSL_COMMON = /* glsl */`
#define PI 3.14159265358979
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
float thIdx(float th) {
  th = clamp(th, 0.0, 180.0);
  return th < 10.0 ? th / 0.05 : th < 120.0 ? 200.0 + (th - 10.0) / 0.5 : th < 125.0 ? 420.0 + (th - 120.0) / 0.05
    : th < 145.0 ? 520.0 + (th - 125.0) / 0.02 : th < 170.0 ? 1520.0 + (th - 145.0) / 0.1 : 1770.0 + (th - 170.0) / 0.05;
}
float thetaDeg(float c) { return degrees(acos(clamp(c, -1.0, 1.0))); }
// one table row (row centre in v) at theta; the caller multiplies by the row's 2^k
vec3 rowAt(sampler2D tab, float rows, float i, float th) {
  return textureLod(tab, vec2((thIdx(th) + 0.5) / ${NTH}.0, (i + 0.5) / rows), 0.0).rgb;
}
float rtShadowSample(sampler2D tex, mat4 m, vec3 p, float bias, vec2 texel) {
  vec4 c = m * vec4(p, 1.0); vec3 s = c.xyz / c.w * 0.5 + 0.5;
  if (s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0 || s.z > 1.0) return 1.0;
  vec2 o = texel * 1.25;
  float sum = step(s.z - bias, textureLod(tex, s.xy, 0.0).r);
  sum += step(s.z - bias, textureLod(tex, s.xy + vec2( o.x,  o.y * 0.3), 0.0).r);
  sum += step(s.z - bias, textureLod(tex, s.xy + vec2(-o.x * 0.3,  o.y), 0.0).r);
  sum += step(s.z - bias, textureLod(tex, s.xy + vec2(-o.x, -o.y * 0.3), 0.0).r);
  sum += step(s.z - bias, textureLod(tex, s.xy + vec2( o.x * 0.3, -o.y), 0.0).r);
  return sum * 0.2;
}
// sky gains (luminance) for table row r (0..47 drops, 48..51 classes) at view elevation e (deg)
vec2 skyGain(sampler2D tab, float r, float e) {
  float u = (clamp((e + 90.0) / 180.0, 0.0, 1.0) * ${NELEV - 1}.0 + 0.5) / ${NELEV}.0;
  return textureLod(tab, vec2(u, (r + 0.5) / ${NROW + NCLASS}.0), 0.0).rg;
}
float linDepth(float d, float n, float f) { float z = d * 2.0 - 1.0; return 2.0 * n * f / (f + n - z * (f - n)); }
float erfA(float x) {
  float z = abs(x); float t = 1.0 / (1.0 + 0.3275911 * z);
  float y = 1.0 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * exp(-z * z);
  return x >= 0.0 ? y : -y;
}
float PhiN(float x) { return 0.5 * (1.0 + erfA(x * 0.70710678)); }
`;
const LAMP_UNIFORMS = /* glsl */`
uniform int uNLamps;
uniform vec3 uLampPos[3];
uniform vec3 uLampDir[3];
uniform vec2 uLampCone[3];
uniform vec3 uLampI[3];
vec3 lampE(int k, vec3 X) {
  vec3 d = X - uLampPos[k]; float r2 = max(dot(d, d), 1e-4);
  float sp = smoothstep(uLampCone[k].x, uLampCone[k].y, dot(uLampDir[k], d * inversesqrt(r2)));
  return uLampI[k] * sp / r2;
}
`;

// glint streaks (MS 8.2)
const VS_GLINT = /* glsl */`
${GLSL_COMMON}
${LAMP_UNIFORMS}
#include <clipping_planes_pars_vertex>
in vec4 iPR;
in vec4 iVW;
uniform vec4 uViewport;
uniform float uTsh;
uniform float uMaxL;
uniform float uScale[${NROW}];
uniform sampler2D uTabSky;
uniform sampler2D uShadowTex;
uniform mat4 uShadowMat;
uniform vec2 uShadowTexel;
uniform float uShadowOn;
uniform float uSkyL;
uniform float uGndL;
uniform float uOn;
flat out vec4 vA;
flat out vec4 vB;
flat out vec4 vXo;
flat out vec4 vXc;
flat out vec4 vRow;
flat out vec3 vSky;
flat out vec3 vL0;
flat out vec3 vL1;
flat out vec3 vL2;
void main() {
  vA = vec4(0.0); vB = vec4(0.0); vXo = vec4(0.0); vXc = vec4(0.0); vRow = vec4(0.0); vSky = vec3(0.0);
  vL0 = vec3(0.0); vL1 = vec3(0.0); vL2 = vec3(0.0);
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  vec4 mvPosition = vec4(0.0, 0.0, -1.0, 1.0);
  #include <clipping_planes_vertex>
  if (uOn < 0.5) return;
  float open = floor(iVW.w) / 1000.0;
  float wl = fract(iVW.w) / 0.999;
  if (wl <= 0.0) return;
  vec3 Xc = iPR.xyz; float r = iPR.w;
  vec3 Xo = Xc - iVW.xyz * (uTsh * wl);
  vec3 Xm = 0.5 * (Xc + Xo);
  vec4 mvm = viewMatrix * vec4(Xm, 1.0);
  float d = length(mvm.xyz);
  if (-mvm.z < 0.1 || d < 0.1 || d > 12.0) return;
  vec4 c0 = projectionMatrix * viewMatrix * vec4(Xo, 1.0);
  vec4 c1 = projectionMatrix * viewMatrix * vec4(Xc, 1.0);
  if (c0.w < 0.05 || c1.w < 0.05) return;
  vec2 p0 = (c0.xy / c0.w * 0.5 + 0.5) * uViewport.zw;
  vec2 p1 = (c1.xy / c1.w * 0.5 + 0.5) * uViewport.zw;
  vec2 dp = p1 - p0; float L = length(dp);
  // streak length cap (R21): keep the newest uMaxL pixels; the kernel still integrates to 1, so the drop's flux is
  // kept and only its smear is shortened (a hose spritz 1 m from a phone camera made 240 px streaks)
  if (L > uMaxL) { float f = uMaxL / L; p0 = p1 - dp * f; Xo = Xc + (Xo - Xc) * f; dp = p1 - p0; L = uMaxL; }
  vec2 e = L > 1e-6 ? dp / L : vec2(1.0, 0.0);
  vec2 n = vec2(-e.y, e.x);
  float sig = 0.7;
  float pad = 3.0 * sig + 1.0;
  vec2 lo = min(p0, p1) - pad, hi = max(p0, p1) + pad;
  if (hi.x < 0.0 || hi.y < 0.0 || lo.x > uViewport.z || lo.y > uViewport.w) return;
  float qa = position.x > 0.5 ? L + pad : -pad;
  float qh = position.y > 0.5 ? pad : -pad;
  vec2 pp = p0 + e * qa + n * qh;
  vec4 cm = projectionMatrix * mvm;
  gl_Position = vec4(pp / uViewport.zw * 2.0 - 1.0, clamp(cm.z / cm.w, -1.0, 1.0), 1.0);
  mvPosition = mvm;
  #include <clipping_planes_vertex>
  // pixel solid angle from the projection: alpha_px = 2 / (P11 H); Omega = alpha^2 cos^3(off-axis)
  float apx = 2.0 / (projectionMatrix[1][1] * uViewport.w);
  float cosA = max(-mvm.z / d, 0.05);
  float om = apx * apx * cosA * cosA * cosA;
  float fac = r * r / (4.0 * d * d * om) * wl;
  float fi = clamp(47.0 * log(r / 1e-6) / log(1000.0), 0.0, 47.0);
  float i0 = floor(fi); float i1 = min(i0 + 1.0, 47.0); float w = fi - i0;
  vRow = vec4(i0, i1, w, 0.0);
  float V = uShadowOn > 0.5 ? rtShadowSample(uShadowTex, uShadowMat, Xm, 0.0005, uShadowTexel) : 1.0;
  vec3 vdir = (Xm - cameraPosition) / max(length(Xm - cameraPosition), 1e-4);
  float el = degrees(asin(clamp(vdir.y, -1.0, 1.0)));
  // the sky gains skip the forward share g that stays in the background (R4)
  vec2 g = mix(skyGain(uTabSky, i0, el), skyGain(uTabSky, i1, el), w);
  vSky = vec3((uSkyL * g.x + uGndL * g.y) * open * fac);
  vA = vec4(p0, e);
  vB = vec4(L, sig, fac, V);
  vXo = vec4(Xo, uScale[int(i0)]);
  vXc = vec4(Xc, uScale[int(i1)]);
  if (uNLamps > 0) vL0 = lampE(0, Xm) * fac;
  if (uNLamps > 1) vL1 = lampE(1, Xm) * fac;
  if (uNLamps > 2) vL2 = lampE(2, Xm) * fac;
}`;
const FS_GLINT = /* glsl */`
${GLSL_COMMON}
${LAMP_UNIFORMS}
#include <clipping_planes_pars_fragment>
uniform sampler2D uTabF;
uniform vec4 uViewport;
uniform vec3 uSunDir;
uniform vec3 uSunE;
flat in vec4 vA;
flat in vec4 vB;
flat in vec4 vXo;
flat in vec4 vXc;
flat in vec4 vRow;
flat in vec3 vSky;
flat in vec3 vL0;
flat in vec3 vL1;
flat in vec3 vL2;
layout(location = 0) out highp vec4 outColor;
vec3 Fat(float th) { return mix(vXo.w * rowAt(uTabF, ${NROW}.0, vRow.x, th), vXc.w * rowAt(uTabF, ${NROW}.0, vRow.y, th), vRow.z); }
${CAP_GLSL}
void main() {
  #include <clipping_planes_fragment>
  vec2 p = gl_FragCoord.xy - uViewport.xy;
  vec2 p0 = vA.xy, e = vA.zw, n = vec2(-e.y, e.x);
  float L = vB.x, sig = vB.y;
  vec2 dq = p - p0; float a = dot(dq, e), h = dot(dq, n);
  float gy = exp(-0.5 * h * h / (sig * sig)) / (sig * 2.50662827);
  float K = L < 1e-3 ? gy * exp(-0.5 * a * a / (sig * sig)) / (sig * 2.50662827) : gy * (PhiN(a / sig) - PhiN((a - L) / sig)) / L;
  if (K < 1e-4) discard;
  float t = L > 1e-3 ? clamp(a / L, 0.0, 1.0) : 1.0;
  vec3 X = mix(vXo.xyz, vXc.xyz, t);
  vec3 kout = normalize(cameraPosition - X);
  vec3 col = uSunE * Fat(thetaDeg(dot(-uSunDir, kout))) * (vB.w * vB.z) + vSky;
  if (uNLamps > 0) col += vL0 * Fat(thetaDeg(dot(normalize(X - uLampPos[0]), kout)));
  if (uNLamps > 1) col += vL1 * Fat(thetaDeg(dot(normalize(X - uLampPos[1]), kout)));
  if (uNLamps > 2) col += vL2 * Fat(thetaDeg(dot(normalize(X - uLampPos[2]), kout)));
  outColor = vec4(capRad(max(col, vec3(0.0)) * K), 0.0);
}`;

// parcels: shared vertex code (splat into the low-resolution MRT, or drawn directly in the mirror pass)
const VS_PARCEL = /* glsl */`
${GLSL_COMMON}
${LAMP_UNIFORMS}
#include <clipping_planes_pars_vertex>
in vec4 iP0;
in vec4 iP1;
in vec4 iA;
in vec4 iB;
in vec4 iX;
uniform sampler2D uTabSky;
uniform sampler2D uTabC;
uniform vec4 uClsScale;
uniform vec4 uQext;
uniform sampler2D uShadowTex;
uniform mat4 uShadowMat;
uniform vec2 uShadowTexel;
uniform float uShadowOn;
uniform float uSkyL;
uniform float uGndL;
uniform float uFullH;
uniform float uActive;
uniform float uStride;     // draw every uStride-th parcel with its mass x uStride (fill bound, R18 / R19)
uniform vec4 uClipBox;     // NDC box the parcel must overlap (the pool opening in the mirror pass, R19)
uniform float uClipOn;
out vec2 vQ;
out vec3 vW;
flat out vec4 vCol;     // V x A_k / (2 pi s1 s2 m_in)
flat out vec4 vBeta;    // beta_k
flat out vec4 vGeo;     // zc, s_ray, distance, Omega_full
flat out vec4 vSum;     // tau per unit, sky per unit, V_sun x slab, open
flat out vec3 vLamp;
void main() {
  vQ = vec2(0.0); vW = vec3(0.0); vCol = vec4(0.0); vBeta = vec4(0.0); vGeo = vec4(0.0); vSum = vec4(0.0); vLamp = vec3(0.0);
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  vec4 mvPosition = vec4(0.0, 0.0, -1.0, 1.0);
  #include <clipping_planes_vertex>
  if (uActive < 0.5) return;
  if (uStride > 1.5 && mod(float(gl_InstanceID), uStride) > 0.5) return;
  vec3 c = iP0.xyz; float sp = max(iP0.w, 1e-3), sl = max(iP1.w, sp);
  vec3 u = iP1.xyz;
  vec3 vd = c - cameraPosition; float dist = length(vd); vd /= max(dist, 1e-4);
  vec4 mvc = viewMatrix * vec4(c, 1.0);
  if (-mvc.z < 0.05) return;
  if (uClipOn > 0.5) {
    vec4 cc = projectionMatrix * mvc; vec2 nc = cc.xy / cc.w;
    float rn = ${QUAD_SIG.toFixed(1)} * sl * max(projectionMatrix[0][0], projectionMatrix[1][1]) / -mvc.z;
    if (nc.x + rn < uClipBox.x || nc.x - rn > uClipBox.z || nc.y + rn < uClipBox.y || nc.y - rn > uClipBox.w) return;
  }
  float cp = dot(u, vd), s2p = max(0.0, 1.0 - cp * cp);
  vec3 e1 = u - cp * vd; float le = length(e1);
  e1 = le > 1e-4 ? e1 / le : normalize(cross(vd, abs(vd.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  vec3 e2 = cross(vd, e1);
  float s1 = sqrt(sp * sp + (sl * sl - sp * sp) * s2p), s2 = sp;
  vec2 q = (position.xy * 2.0 - 1.0) * ${QUAD_SIG.toFixed(1)};
  vec3 W = c + e1 * (q.x * s1) + e2 * (q.y * s2);
  vec4 mv = viewMatrix * vec4(W, 1.0);
  gl_Position = projectionMatrix * mv;
  mvPosition = mv;
  #include <clipping_planes_vertex>
  vQ = q; vW = W;
  float V = (uShadowOn > 0.5 ? rtShadowSample(uShadowTex, uShadowMat, c, 0.0005, uShadowTexel) : 1.0) * iX.y;
  float g = max(uStride, 1.0) / (2.0 * PI * s1 * s2 * ${QUAD_MASS.toFixed(6)});
  vCol = iA * (V * g);
  vBeta = iB;
  float apx = 2.0 / (projectionMatrix[1][1] * uFullH);
  float cosA = max(-mvc.z / dist, 0.05);
  vGeo = vec4(-mvc.z, sqrt(sp * sp + (sl * sl - sp * sp) * cp * cp), dist, apx * apx * cosA * cosA * cosA);
  float el = degrees(asin(clamp(vd.y, -1.0, 1.0)));
  float sky = 0.0;
  for (int k = 0; k < 4; k++) { vec2 gk = skyGain(uTabSky, float(${NROW} + k), el); sky += iA[k] * (uSkyL * gk.x + uGndL * gk.y); }
  vSum = vec4(dot(uQext, iA) * g, sky * iX.x * g, V, iX.x);
  // lamp light (night), coloured here at the parcel centre: theta at the ray's closest approach (MS 8.3)
  vec3 lampC = vec3(0.0);
  for (int k = 0; k < 3; k++) {
    if (k >= uNLamps) break;
    vec3 E = lampE(k, c);
    float th = thetaDeg(dot(normalize(c - uLampPos[k]), -vd));
    vec3 F = vec3(0.0);
    for (int j = 0; j < 4; j++) F += iA[j] * uClsScale[j] * rowAt(uTabC, 4.0, float(j), th);
    lampC += E * F;
  }
  vLamp = lampC * g / (4.0 * PI);
}`;
// pass A: splat into the low-resolution MRT (additive). NMRT selects the layout (R24):
//   4: col_k | var_k | (tau, sky, s col, ms) | (lamp rgb, 0)     lamps on
//   3: col_k | var_k | (tau, sky, s col, ms)                     no lamps
//   2: col_k | (tau, sky, s col, var total)                      no lamps, no ms (Low by day: 128 bits per pixel)
// sum_k col_k is read back from target 0 in the composite, so no channel carries it.
const MRT_OUT = /* glsl */`
#if NMRT == 2
layout(location = 0) out highp vec4 o0;
layout(location = 1) out highp vec4 o1;
#elif NMRT == 3
layout(location = 0) out highp vec4 o0;
layout(location = 1) out highp vec4 o1;
layout(location = 2) out highp vec4 o2;
#else
layout(location = 0) out highp vec4 o0;
layout(location = 1) out highp vec4 o1;
layout(location = 2) out highp vec4 o2;
layout(location = 3) out highp vec4 o3;
#endif
`;
const FS_SPLAT = /* glsl */`
${GLSL_COMMON}
#include <clipping_planes_pars_fragment>
uniform sampler2D uDepth;
uniform float uDepthOn;
uniform vec2 uLoSize;
uniform float uNear;
uniform float uFar;
uniform float uMsOn;
uniform float uGms;
in vec2 vQ;
in vec3 vW;
flat in vec4 vCol;
flat in vec4 vBeta;
flat in vec4 vGeo;
flat in vec4 vSum;
flat in vec3 vLamp;
${MRT_OUT}
void main() {
  #include <clipping_planes_fragment>
  float q2 = dot(vQ, vQ);
  if (q2 > ${(QUAD_SIG * QUAD_SIG).toFixed(2)}) discard;
  float G = exp(-0.5 * q2);
  float occ = 1.0;
  if (uDepthOn > 0.5) {
    float zs = linDepth(textureLod(uDepth, gl_FragCoord.xy / uLoSize, 0.0).r, uNear, uFar);
    occ = PhiN((zs - vGeo.x) / max(vGeo.y, 1e-3));
  }
  float f = G * occ;
  vec4 col = vCol * f;
  // Poisson variance of the class column per full-resolution pixel: V^2 beta col / (s^2 Omega) [SPEC 7.3 / R20]
  vec4 var4 = 1e3 * vSum.z * vBeta * col / max(vGeo.z * vGeo.z * vGeo.w, 1e-30);
  float tau = vSum.x * f;
  float sc = col.x + col.y + col.z + col.w;
#if NMRT == 2
  o0 = col;
  o1 = vec4(tau, vSum.y * f, vGeo.z * sc, var4.x + var4.y + var4.z + var4.w);
#else
  float a = 1.0 - uGms;
  float ms = uMsOn > 0.5 ? 0.25 * a * ((1.0 - exp(-a * tau)) / a - (1.0 - exp(-(1.0 + a) * tau)) / (1.0 + a)) : 0.0;
  o0 = col;
  o1 = var4;
  o2 = vec4(tau, vSum.y * f, vGeo.z * sc, ms * vSum.z);   // the diffuse source is fed by the sun that reaches the parcel
#if NMRT == 4
  o3 = vec4(vLamp * f, 0.0);
#endif
#endif
}`;
// mirror pass / fallback: parcels drawn directly in colour (no grain, no depth occlusion beyond the depth test)
const FS_DIRECT = /* glsl */`
${GLSL_COMMON}
#include <clipping_planes_pars_fragment>
uniform sampler2D uTabC;
uniform vec4 uClsScale;
uniform vec3 uSunDir;
uniform vec3 uSunE;
uniform float uGms;
in vec2 vQ;
in vec3 vW;
flat in vec4 vCol;
flat in vec4 vBeta;
flat in vec4 vGeo;
flat in vec4 vSum;
flat in vec3 vLamp;
layout(location = 0) out highp vec4 outColor;
${CAP_GLSL}
void main() {
  #include <clipping_planes_fragment>
  float q2 = dot(vQ, vQ);
  if (q2 > ${(QUAD_SIG * QUAD_SIG).toFixed(2)}) discard;
  float G = exp(-0.5 * q2);
  vec3 kout = normalize(cameraPosition - vW);
  float th = thetaDeg(dot(-uSunDir, kout));
  vec3 L = vec3(0.0);
  for (int k = 0; k < 4; k++) L += uClsScale[k] * rowAt(uTabC, 4.0, float(k), th) * vCol[k];
  L = (uSunE * L + vec3(vSum.y)) * (G / (4.0 * PI)) + vLamp * G;
  float tau = vSum.x * G;
  float al = 1.0 - exp(-(1.0 - uGms) * tau);
  outColor = vec4(capRad(max(L, vec3(0.0))), al);
}`;
// pass B: composite at full resolution over the parcels' screen box (premultiplied)
const VS_RECT = /* glsl */`
uniform vec4 uRect;
out vec2 vUv;
void main() { vec2 p = mix(uRect.xy, uRect.zw, position.xy); vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
const FS_COMP = /* glsl */`
${GLSL_COMMON}
uniform sampler2D uT0;
uniform sampler2D uT1;
uniform sampler2D uT2;
uniform sampler2D uT3;
uniform sampler2D uTabC;
uniform sampler2D uDepth;
uniform float uDepthOn;
uniform vec4 uClsScale;
uniform vec4 uBetaRef;
uniform vec4 uViewport;
uniform vec2 uLoSize;
uniform mat4 uInvProjView;
uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform vec3 uSunE;
uniform float uNear;
uniform float uFar;
uniform float uGms;
uniform float uGrain;
uniform float uTime;
uniform float uTsh;
uniform float uEps;
uniform float uMistSpeed;
uniform float uSeed;
uniform float uPixAng;
in vec2 vUv;
layout(location = 0) out highp vec4 outColor;
#if NMRT == 2
#define TAU_TEX uT1
#else
#define TAU_TEX uT2
#endif
uint pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float h01(uvec4 k) { uint h = pcg(k.x ^ pcg(k.y ^ pcg(k.z ^ pcg(k.w)))); return (float(h) + 0.5) / 4294967296.0; }
float gaussH(uvec4 k) { float u1 = h01(k); float u2 = h01(k ^ uvec4(0x9e3779b9u, 0x85ebca6bu, 0xc2b2ae35u, 0x27d4eb2fu)); return sqrt(-2.0 * log(u1)) * cos(6.2831853 * u2); }
${CAP_GLSL}
void main() {
  vec2 fc = gl_FragCoord.xy - uViewport.xy;
  vec2 uvF = fc / uViewport.zw;
  vec2 tc = uvF * uLoSize - 0.5; vec2 b = floor(tc); vec2 fr = tc - b;
  // early out (R23): the 4 neighbours' optical depth, one target, before any depth or other fetch. Every quantity
  // the splat writes carries the same Gaussian x occlusion factor as tau, so tau = 0 means nothing at all.
  float tmax = 0.0;
  for (int j = 0; j < 4; j++) { vec2 o = vec2(float(j & 1), float(j >> 1)); tmax = max(tmax, textureLod(TAU_TEX, (b + o + 0.5) / uLoSize, 0.0).x); }
  if (tmax < 1e-6) discard;
  // depth-aware upsample of the 4 low-resolution neighbours
  float zp = uDepthOn > 0.5 ? linDepth(textureLod(uDepth, uvF, 0.0).r, uNear, uFar) : 1.0;
  vec4 a0 = vec4(0.0), a1 = vec4(0.0), a2 = vec4(0.0), a3 = vec4(0.0); float ws = 0.0;
  for (int j = 0; j < 4; j++) {
    vec2 o = vec2(float(j & 1), float(j >> 1));
    vec2 uv = (b + o + 0.5) / uLoSize;
    float wb = (o.x > 0.5 ? fr.x : 1.0 - fr.x) * (o.y > 0.5 ? fr.y : 1.0 - fr.y);
    float zn = uDepthOn > 0.5 ? linDepth(textureLod(uDepth, uv, 0.0).r, uNear, uFar) : 1.0;
    float w = wb * exp(-abs(zp - zn) / (0.05 * zp)) + 1e-6 * wb;
    a0 += w * textureLod(uT0, uv, 0.0);
#if NMRT == 2
    a2 += w * textureLod(uT1, uv, 0.0);
#else
    a1 += w * textureLod(uT1, uv, 0.0); a2 += w * textureLod(uT2, uv, 0.0);
#if NMRT == 4
    a3 += w * textureLod(uT3, uv, 0.0);
#endif
#endif
    ws += w;
  }
  a0 /= ws; a1 /= ws; a2 /= ws; a3 /= ws;
  float tau = a2.x;
  vec4 ndc = vec4(uvF * 2.0 - 1.0, 1.0, 1.0);
  vec4 pw = uInvProjView * ndc; vec3 ray = normalize(pw.xyz / pw.w - uCamPos);
  float th = thetaDeg(dot(uSunDir, ray));
  vec4 col = max(a0, vec4(0.0));
  float sumC = col.x + col.y + col.z + col.w;
#if NMRT == 2
  // one variance channel: split over the classes by beta_k col_k with class-typical beta (R24)
  vec4 bw = uBetaRef * col; float bs = bw.x + bw.y + bw.z + bw.w;
  vec4 vr = (bs > 0.0 ? max(a2.w, 0.0) * bw / bs : vec4(0.0)) * 1e-3;
  float ms = 0.0;
#else
  vec4 vr = max(a1, vec4(0.0)) * 1e-3;
  float ms = a2.w;
#endif
  float sbar = a2.z / max(sumC, 1e-12);
  // grain [SPEC 7.4]: lognormal per class, cell l = sbar alpha_px, blended between epochs of tau_cell
  vec4 M = vec4(1.0);
  if (uGrain > 0.5 && sbar > 0.0) {
    float l = max(sbar * uPixAng, 1e-4);
    float tc2 = l / max(pow(uEps * l, 1.0 / 3.0), 0.02);
    float smearPx = uMistSpeed * uTsh / max(l, 1e-6);
    vec3 P = uCamPos + sbar * ray;
    uvec3 cell = uvec3(ivec3(floor(P / l)) + ivec3(1 << 20));
    float ep = uTime / max(tc2, 1e-3); float e0 = floor(ep); float ph = (ep - e0) * 1.5707963;
    for (int k = 0; k < 4; k++) {
      float c = col[k]; if (c <= 0.0) continue;
      float ve = vr[k] * min(1.0, tc2 / max(uTsh, 1e-3)) / max(1.0, smearPx);
      float s2 = log(1.0 + ve / max(c * c, 1e-30));
      uvec4 ka = uvec4(cell.x, cell.y ^ (uint(k) * 0x68e31da4u), cell.z ^ uint(uSeed), uint(int(e0)));
      uvec4 kb = uvec4(cell.x, cell.y ^ (uint(k) * 0x68e31da4u), cell.z ^ uint(uSeed), uint(int(e0) + 1));
      float xi = cos(ph) * gaussH(ka) + sin(ph) * gaussH(kb);
      M[k] = exp(sqrt(s2) * xi - 0.5 * s2);
    }
  }
  vec3 Fs = vec3(0.0);
  for (int k = 0; k < 4; k++) Fs += uClsScale[k] * rowAt(uTabC, 4.0, float(k), th) * (M[k] * col[k]);
#if NMRT == 4
  vec3 lampC = a3.rgb;
#else
  vec3 lampC = vec3(0.0);
#endif
  vec3 L = uSunE * Fs / (4.0 * PI) + vec3(a2.y / (4.0 * PI)) + lampC + vec3(ms * dot(uSunE, LUMA) / PI);
  float al = 1.0 - exp(-(1.0 - uGms) * tau);
  outColor = vec4(capRad(max(L, vec3(0.0))), clamp(al, 0.0, 1.0));
}`;
// the autoSpawn probe (MS 7.3 step 3): 64 x 64 sample points -> RGBA8
const FS_PROBE = /* glsl */`
${GLSL_COMMON}
uniform sampler2D uPts;
uniform sampler2D uShadowTex;
uniform mat4 uShadowMat;
uniform vec2 uShadowTexel;
uniform float uShadowOn;
uniform sampler2D uDepth;
uniform float uDepthOn;
uniform sampler2D uColor;
uniform float uColorOn;
uniform mat4 uViewProj;
uniform mat4 uInvProjView;
uniform float uNear;
uniform float uFar;
in vec2 vUv;
layout(location = 0) out highp vec4 outColor;
void main() {
  vec4 P = texelFetch(uPts, ivec2(gl_FragCoord.xy), 0);
  if (P.w < 0.5) { outColor = vec4(0.0); return; }
  float Vx = uShadowOn > 0.5 ? rtShadowSample(uShadowTex, uShadowMat, P.xyz, 0.0005, uShadowTexel) : 1.0;
  vec4 c = uViewProj * vec4(P.xyz, 1.0); vec2 uv = c.xy / c.w * 0.5 + 0.5;
  float d = uDepthOn > 0.5 ? textureLod(uDepth, uv, 0.0).r : 1.0;
  float zb = d >= 0.99999 ? 1e4 : linDepth(d, uNear, uFar);
  float G = clamp((log2(max(zb, 0.3)) - log2(0.3)) / (log2(60.0) - log2(0.3)), 0.0, 1.0);
  vec4 wp = uInvProjView * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0); vec3 Xb = wp.xyz / wp.w;
  float Vb = (uShadowOn > 0.5 && d < 0.99999) ? rtShadowSample(uShadowTex, uShadowMat, Xb, 0.002, uShadowTexel) : 1.0;
  float A = 1.0;
  if (uColorOn > 0.5) { float Lb = dot(textureLod(uColor, uv, 0.0).rgb, LUMA); A = clamp((log(max(Lb, 1e-6)) / log(10.0) + 6.0) / 8.0, 0.0, 1.0); }
  outColor = vec4(Vx, G, Vb, A);
}`;
// fixture hardware (MS 8.8): diffuse plus a little sun specular, lit by the same sun, shadow map, sky and lamps as
// the mist, in the same klx radiance (R16: plain MeshStandardMaterial got the full sun with no shadow)
const VS_HW = /* glsl */`
#include <clipping_planes_pars_vertex>
out vec3 vN;
out vec3 vWp;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWp = wp.xyz; vN = normalize(mat3(modelMatrix) * normal);
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  #include <clipping_planes_vertex>
}`;
const FS_HW = /* glsl */`
${GLSL_COMMON}
${LAMP_UNIFORMS}
#include <clipping_planes_pars_fragment>
uniform vec3 uSunDir;
uniform vec3 uSunE;
uniform sampler2D uShadowTex;
uniform mat4 uShadowMat;
uniform vec2 uShadowTexel;
uniform float uShadowOn;
uniform float uSkyL;
uniform float uGndL;
uniform vec3 uAlbedo;
uniform float uSpec;
uniform float uOpen;
in vec3 vN;
in vec3 vWp;
layout(location = 0) out highp vec4 outColor;
${CAP_GLSL}
void main() {
  #include <clipping_planes_fragment>
  vec3 n = normalize(vN);
  vec3 v = normalize(cameraPosition - vWp);
  if (dot(n, v) < 0.0) n = -n;
  float V = uShadowOn > 0.5 ? rtShadowSample(uShadowTex, uShadowMat, vWp + n * 0.01, 0.002, uShadowTexel) : 1.0;
  float ns = max(dot(n, uSunDir), 0.0);
  vec3 h = normalize(uSunDir + v);
  vec3 E = uSunE * ns * V;
  // sky (radiance uSkyL, times this fixture's sky openness) over the upper hemisphere, ground below
  float Esky = PI * (uSkyL * uOpen * (0.5 + 0.5 * n.y) + uGndL * (0.5 - 0.5 * n.y));
  vec3 L = uAlbedo / PI * (E + vec3(Esky)) + uSunE * V * ns * uSpec * pow(max(dot(n, h), 0.0), 40.0) * (48.0 / (8.0 * PI));
  for (int k = 0; k < 3; k++) {
    if (k >= uNLamps) break;
    vec3 Lk = normalize(uLampPos[k] - vWp);
    L += uAlbedo / PI * lampE(k, vWp) * max(dot(n, Lk), 0.0);
  }
  outColor = vec4(capRad(max(L, vec3(0.0))), 1.0);
}`;

// ------------------------------------------------------------------ the module
export class Mist {
  constructor(opts = {}) {
    const THREE = this.THREE = opts.THREE || THREE_IMPORT;
    this.renderer = opts.renderer || null;
    this.opts = Object.assign({ seed: 1, quality: 'medium', showHardware: true, fallbackParcels: false, patchMaterial: null }, opts);
    this.quality = BUDGETS_SAFE(this.opts.quality);
    this.global = Object.assign({}, core.GLOBAL_DEFAULTS);
    this.group = new THREE.Group(); this.group.name = 'mist';
    this.stats = { cpuMs: 0, cpuMsPerTick: 0, ticks: 0, particles: 0, particleCap: 0, parcels: 0, parcelCap: 0, rSplitUm: {}, particleAreaShare: {}, notes: [], gpuLoad: 0, fill: { splatM: 0, glintM: 0, mirrorM: 0 } };
    this._notes = []; this._env = null; this._hw = new Map(); this._validated = false; this._dropFamilies = new Set();
    this._ema = { cpu: 0, gpu: 0, load: 0, over: 0, under: 0, lastStep: 0, backoff: 10 };
    this._tier = tierOf(this.quality);
    this._rippleT = 0; this._time = 0; this._disposed = false; this._isReady = false;
    this._statsDirty = true; this._statsSig = ''; this._clsVer = 0;
    this._frame = { splat: 0, glint: 0, mirror: 0 };       // fill counted during the current frame (R20)
    this._fillEma = { splat: 0, glint: 0, mirror: 0 };
    this._probeQ = Promise.resolve();
    this._windowsCache = null;
    this._layout = 0;
    this.ready = this._init(opts.tables).then(() => this);
    this.ready.catch(() => { });
  }
  // ------------------------------------------------ loading
  async _init(tables) {
    let bin, json;
    if (tables && typeof tables.then === 'function') tables = await tables;   // tables may be a promise of {bin, json}
    if (tables && tables.bin && tables.json) { bin = tables.bin; json = tables.json; }
    else {
      const base = tables && tables.baseUrl ? new URL(tables.baseUrl, typeof location !== 'undefined' ? location.href : undefined) : new URL('./', import.meta.url);
      const get = async (name, kind) => { const r = await fetch(new URL(name, base)); if (!r.ok) throw new Error(name + ': HTTP ' + r.status); return kind === 'json' ? r.json() : r.arrayBuffer(); };
      json = await get('drop_F.json', 'json');
      try { bin = await get('drop_F.bin', 'bin'); }
      catch (e) { bin = await get('drop_F.bin.wasm', 'bin'); this._note('drop_F.bin was not served; loaded drop_F.bin.wasm (same bytes).'); }
    }
    // disposed while the tables loaded: build nothing (R13)
    if (this._disposed) return;
    const T = this.T = core.decodeTables(bin, json);
    this.cls = core.classRows(T);
    if (this.cls.bad) this._note('FAIL: class table N3 check found ' + this.cls.bad + ' bad values.');
    this.sky = core.skyGains(T, this.cls.Y, { classG: this.cls.g[1] });
    const worst = Math.max(...Array.from(this.sky.closure, c => Math.abs(c - 1)));
    if (worst > 0.01) this._note('Sky-gain closure off by ' + (worst * 100).toFixed(2) + ' %.');
    this.bows = core.presetBows(T);
    this.sim = new core.MistSim(T, { seed: this.opts.seed, particles: this.quality.particles, parcels: this.quality.parcels, classes: this.cls, maxTick: this.quality.tick });
    this.sim.global = this.global;
    this._tier = tierOf(this.quality);
    this._clsVer = this.sim.clsVersion;
    this._buildGPU();
    this._isReady = true;
  }
  _note(s) { this._notes.push(s); if (this._notes.length > 40) this._notes.shift(); this._statsDirty = true; }
  _buildGPU() {
    const THREE = this.THREE, T = this.T;
    const tex = (data, w, h) => {
      const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
      t.minFilter = t.magFilter = THREE.LinearFilter; t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      t.colorSpace = THREE.NoColorSpace; t.generateMipmaps = false; t.flipY = false; t.unpackAlignment = 1; t.needsUpdate = true; return t;
    };
    this.tabF = tex(new Uint16Array(T.half), NTH, NROW);
    this.tabC = tex(new Uint16Array(this.cls.half), NTH, NCLASS);
    const nr = this.sky.rows, skyHalf = new Uint16Array(NELEV * nr * 4);
    this._skyHalf = skyHalf;
    for (let r = 0; r < nr; r++) this._putSkyRow(r, this.sky.G, r);
    this.tabSky = tex(skyHalf, NELEV, nr);
    const V3 = () => new THREE.Vector3();
    const lampU = () => ({ uNLamps: { value: 0 }, uLampPos: { value: [V3(), V3(), V3()] }, uLampDir: { value: [V3(), V3(), V3()] }, uLampCone: { value: [new THREE.Vector2(), new THREE.Vector2(), new THREE.Vector2()] }, uLampI: { value: [V3(), V3(), V3()] } });
    // shared uniforms (objects shared by reference between materials)
    this.U = Object.assign({
      uTabF: { value: this.tabF }, uTabC: { value: this.tabC }, uTabSky: { value: this.tabSky },
      uScale: { value: T.scale.slice() }, uClsScale: { value: new THREE.Vector4(...this.cls.scales) }, uQext: { value: new THREE.Vector4(...this.cls.Qext) },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunE: { value: new THREE.Vector3() },
      uShadowTex: { value: null }, uShadowMat: { value: new THREE.Matrix4() }, uShadowTexel: { value: new THREE.Vector2(1 / 2048, 1 / 2048) }, uShadowOn: { value: 0 },
      uSkyL: { value: 0 }, uGndL: { value: 0 }, uTsh: { value: 0.0167 }, uGms: { value: this.cls.g[1] || 0.88 },
    }, lampU());
    const mk = (vs, fs, extra, blend, defines) => {
      const m = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3, vertexShader: vs, fragmentShader: fs, uniforms: Object.assign({}, this.U, extra), defines: defines || {},
        toneMapped: false, depthWrite: false, depthTest: true, transparent: true, clipping: true, side: THREE.DoubleSide,
      });
      // one draw per object: r170 draws transparent DoubleSide materials twice (back, then front) unless this is set,
      // which ran the heavy vertex shaders twice and compiled two programs per material (R10)
      m.forceSinglePass = true;
      m.blending = THREE.CustomBlending; m.blendEquation = THREE.AddEquation;
      if (blend === 'add') { m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneFactor; m.blendSrcAlpha = THREE.OneFactor; m.blendDstAlpha = THREE.OneFactor; }
      else { m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneMinusSrcAlphaFactor; m.blendSrcAlpha = THREE.OneFactor; m.blendDstAlpha = THREE.OneMinusSrcAlphaFactor; }
      return m;
    };
    // glints
    this.glintMat = mk(VS_GLINT, FS_GLINT, { uViewport: { value: new THREE.Vector4(0, 0, 1, 1) }, uOn: { value: 1 }, uMaxL: { value: this._tier.glintMaxPx } }, 'add');
    this.glintMat.name = 'mist_glints';
    // parcels: splat (MRT), direct (mirror / fallback)
    const pU = () => ({ uFullH: { value: 1080 }, uActive: { value: 1 }, uStride: { value: 1 }, uClipBox: { value: new THREE.Vector4(-1, -1, 1, 1) }, uClipOn: { value: 0 } });
    this.splatMat = mk(VS_PARCEL, FS_SPLAT, Object.assign(pU(), { uDepth: { value: null }, uDepthOn: { value: 0 }, uLoSize: { value: new THREE.Vector2(1, 1) }, uNear: { value: 0.1 }, uFar: { value: 200 }, uMsOn: { value: 1 } }), 'add', { NMRT: 4 });
    this.splatMat.depthTest = false; this.splatMat.name = 'mist_splat';
    this.directMat = mk(VS_PARCEL, FS_DIRECT, pU(), 'premul'); this.directMat.name = 'mist_parcels_direct';
    this.compMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VS_RECT, fragmentShader: FS_COMP, toneMapped: false, depthWrite: false, depthTest: false, transparent: true, defines: { NMRT: 4 },
      uniforms: Object.assign({}, this.U, {
        uRect: { value: new THREE.Vector4(-1, -1, 1, 1) }, uT0: { value: null }, uT1: { value: null }, uT2: { value: null }, uT3: { value: null },
        uDepth: { value: null }, uDepthOn: { value: 0 }, uViewport: { value: new THREE.Vector4(0, 0, 1, 1) }, uLoSize: { value: new THREE.Vector2(1, 1) },
        uInvProjView: { value: new THREE.Matrix4() }, uCamPos: { value: new THREE.Vector3() }, uNear: { value: 0.1 }, uFar: { value: 200 }, uGrain: { value: 1 },
        uTime: { value: 0 }, uEps: { value: 0.05 }, uMistSpeed: { value: 0.3 }, uSeed: { value: this.opts.seed >>> 0 }, uPixAng: { value: 1e-3 },
        uBetaRef: { value: new THREE.Vector4(1e-10, 6e-10, 3e-9, 9e-9) },
      }),
    });
    this.compMat.forceSinglePass = true;
    this.compMat.blending = THREE.CustomBlending; this.compMat.blendSrc = THREE.OneFactor; this.compMat.blendDst = THREE.OneMinusSrcAlphaFactor;
    this.compMat.blendSrcAlpha = THREE.OneFactor; this.compMat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor; this.compMat.name = 'mist_composite';
    this.probeMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VS_RECT, fragmentShader: FS_PROBE, toneMapped: false, depthWrite: false, depthTest: false, blending: THREE.NoBlending,
      uniforms: { uRect: { value: new THREE.Vector4(-1, -1, 1, 1) }, uPts: { value: null }, uShadowTex: { value: null }, uShadowMat: { value: new THREE.Matrix4() }, uShadowTexel: { value: new THREE.Vector2(1 / 2048, 1 / 2048) }, uShadowOn: { value: 0 }, uDepth: { value: null }, uDepthOn: { value: 0 }, uColor: { value: null }, uColorOn: { value: 0 }, uViewProj: { value: new THREE.Matrix4() }, uInvProjView: { value: new THREE.Matrix4() }, uNear: { value: 0.1 }, uFar: { value: 200 } },
    });
    // base quad
    this._quad = () => { const g = new THREE.InstancedBufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], 3)); g.setIndex([0, 1, 2, 2, 1, 3]); g.instanceCount = 0; return g; };
    this.glintMesh = new THREE.Mesh(this._quad(), this.glintMat);
    this.directMesh = new THREE.Mesh(this._quad(), this.directMat);
    this.splatMesh = new THREE.Mesh(this._quad(), this.splatMat);
    for (const m of [this.glintMesh, this.directMesh]) { m.layers.set(2); m.frustumCulled = false; m.renderOrder = 3; m.castShadow = false; m.receiveShadow = false; this.group.add(m); }
    this.glintMesh.name = 'mist_glints'; this.directMesh.name = 'mist_parcels_mirror';
    this.splatMesh.frustumCulled = false; this.splatMesh.layers.enableAll();
    this._tmpV4 = new THREE.Vector4(); this._tmpM4 = new THREE.Matrix4();
    // The layer-2 hooks. three passes scene.overrideMaterial as `material` (the host's depth-only pass under water),
    // so the uniforms are always this.glintMat's / this.directMat's, and under any other material, or when a pass
    // must not show them, the instance count drops to 0 for that draw and comes back in onAfterRender (R9, R11).
    this.glintMesh.onBeforeRender = (renderer, scene, camera, geometry, material) => {
      const u = this.glintMat.uniforms, env = this._env || {};
      if (material !== this.glintMat || !this._passAllowed(renderer, camera, env)) { this._hideDraw(geometry); return; }
      renderer.getCurrentViewport(u.uViewport.value);
      u.uOn.value = this.global.showDrops ? 1 : 0; u.uMaxL.value = this._tier.glintMaxPx;
      this.glintMat.uniformsNeedUpdate = true;
      this._countGlintFill(camera, u.uViewport.value, env);
    };
    this.directMesh.onBeforeRender = (renderer, scene, camera, geometry, material) => {
      const u = this.directMat.uniforms, env = this._env || {};
      const isMirror = !!(env.mirrorCam && camera === env.mirrorCam);
      const on = this.global.showMist && (this.opts.fallbackParcels || isMirror) && !(isMirror && this._tier.mirror === 0);
      if (material !== this.directMat || !on || !this._passAllowed(renderer, camera, env)) { this._hideDraw(geometry); return; }
      u.uActive.value = 1;
      const vp = renderer.getCurrentViewport(this._tmpV4);
      u.uFullH.value = vp.w;
      // mirror pass: every k-th parcel (mass x k), culled to the pool opening's screen box (R19)
      u.uStride.value = isMirror ? this._tier.mirror : 1;
      u.uClipOn.value = isMirror && this._poolBox(camera, u.uClipBox.value) ? 1 : 0;
      this.directMat.uniformsNeedUpdate = true;
      if (isMirror) this._countMirrorFill(camera, vp, u);
    };
    const restore = (renderer, scene, camera, geometry) => { if (geometry.userData.mistHidden != null) { geometry.instanceCount = geometry.userData.mistHidden; geometry.userData.mistHidden = null; } };
    this.glintMesh.onAfterRender = restore; this.directMesh.onAfterRender = restore;
    this.splatScene = new THREE.Scene(); this.splatScene.add(this.splatMesh);
    const rectGeo = new THREE.BufferGeometry(); rectGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], 3)); rectGeo.setIndex([0, 1, 2, 2, 1, 3]);
    this._rectGeo = rectGeo;
    this.compMesh = new THREE.Mesh(rectGeo, this.compMat); this.compMesh.frustumCulled = false; this.compMesh.layers.enableAll();
    this.compScene = new THREE.Scene(); this.compScene.add(this.compMesh);
    this.probeMesh = new THREE.Mesh(rectGeo, this.probeMat); this.probeMesh.frustumCulled = false; this.probeMesh.layers.enableAll();
    this.probeScene = new THREE.Scene(); this.probeScene.add(this.probeMesh);
    this.probeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1); this.probeCam.layers.enableAll();
    this._bindInstanceBuffers();
    this.rtLo = null;
    // scratch objects for the per-frame paths (R15)
    this._s = { cc: new THREE.Color(), vp: new THREE.Vector4(), sc: new THREE.Vector4(), cur: new THREE.Vector4(), db: new THREE.Vector2(), ipv: new THREE.Matrix4(), vpm: new THREE.Matrix4(), e: new Float64Array(16) };
    // fixture hardware materials (R16): the host's patch when given (opts.patchMaterial), else the mist's own shading
    const hwDef = { pvc: [[0.04, 0.04, 0.04], 0.04], brass: [[0.35, 0.25, 0.1], 0.5], plastic: [[0.55, 0.6, 0.62], 0.04], green: [[0.03, 0.08, 0.03], 0.03] };
    this.hwMat = {};
    for (const k in hwDef) {
      const [a, spec] = hwDef[k];
      if (typeof this.opts.patchMaterial === 'function') {
        this.hwMat[k] = this.opts.patchMaterial(new THREE.MeshStandardMaterial({ color: new THREE.Color(a[0], a[1], a[2]), roughness: k === 'brass' ? 0.4 : 0.55, metalness: k === 'brass' ? 0.8 : 0 }), k);
      } else {
        const m = new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: VS_HW, fragmentShader: FS_HW, toneMapped: false, clipping: true,
          uniforms: Object.assign({}, this.U, { uAlbedo: { value: new THREE.Vector3(a[0], a[1], a[2]) }, uSpec: { value: spec }, uOpen: { value: 1 } }) });
        m.name = 'mist_hw_' + k; this.hwMat[k] = m;
      }
    }
  }
  _putSkyRow(dstRow, G, srcRow) {
    const sh = this._skyHalf;
    for (let k = 0; k < NELEV; k++) { const o = (dstRow * NELEV + k) * 4, s = (srcRow * NELEV + k) * 2; sh[o] = core.toHalf(G[s]); sh[o + 1] = core.toHalf(G[s + 1]); }
  }
  // the class table moved (the C3 band follows the widest fine side in use, R6): re-upload it and its sky rows
  _syncClasses() {
    if (!this.sim || this.sim.clsVersion === this._clsVer) return;
    this._clsVer = this.sim.clsVersion;
    const cls = this.cls = this.sim.Tcls;
    this.tabC.image.data.set(cls.half); this.tabC.needsUpdate = true;
    this.U.uClsScale.value.set(...cls.scales); this.U.uQext.value.set(...cls.Qext); this.U.uGms.value = cls.g[1] || 0.88;
    cls.Y.forEach((y, k) => {
      const g = core.skyGainOfProfile(y, cls.g[1] || 0.88);
      for (let e = 0; e < NELEV; e++) { this.sky.G[((NROW + k) * NELEV + e) * 2] = g.up[e]; this.sky.G[((NROW + k) * NELEV + e) * 2 + 1] = g.dn[e]; }
      this._putSkyRow(NROW + k, this.sky.G, NROW + k);
    });
    this.tabSky.needsUpdate = true;
    this._note('Class table rebuilt: C3 now averages 45-' + cls.c3MaxUm.toFixed(0) + ' um (the widest fine side in use).');
  }
  // is this layer-2 pass one the mist should draw in? Under water (the camera below the surface) the airborne mist
  // is seen only through the surface: the glints go only into env.refractTarget (the host's rtMain refraction
  // render), never into the composite after the surface (R11). The mirror pass is always allowed (its clip plane).
  _passAllowed(renderer, camera, env) {
    if (env.mirrorCam && camera === env.mirrorCam) return true;
    const below = env.below != null ? !!env.below : camera.matrixWorld.elements[13] < POOL.waterY;
    if (!below) return true;
    return !!(env.refractTarget && renderer.getRenderTarget() === env.refractTarget);
  }
  _hideDraw(geometry) {
    if (geometry.userData.mistHidden == null) geometry.userData.mistHidden = geometry.instanceCount;
    geometry.instanceCount = 0;
  }
  // the pool opening (the water rectangle) in this camera's NDC, plus a margin for the wave distortion; false when
  // a corner is behind the camera (then no culling)
  _poolBox(camera, out) {
    const m = this._tmpM4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    let x0 = 2, y0 = 2, x1 = -2, y1 = -2;
    for (const [x, z] of [[-POOL.hx, -POOL.hz], [POOL.hx, -POOL.hz], [-POOL.hx, POOL.hz], [POOL.hx, POOL.hz]]) {
      const y = POOL.waterY, w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (w <= 0.05) return false;
      const px = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w, py = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
      x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
    }
    out.set(x0 - 0.15, y0 - 0.15, x1 + 0.15, y1 + 0.15);
    return true;
  }
  // GPU fill proxies (R20): glint streak pixels from a strided sample of the packed drops, projected on the CPU
  _countGlintFill(camera, vp, env) {
    const n = this.glintMesh.geometry.instanceCount; if (!n || !this.global.showDrops) return;
    const I = this.sim.inst, m = this._tmpM4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const stride = Math.max(1, Math.ceil(n / 512)), Tsh = this.global.smear / 1000, W = vp.z, H = vp.w, Lmax = this._tier.glintMaxPx, pad = 3.1;
    let s = 0;
    for (let i = 0; i < n; i += stride) {
      const o = i * 8, wl = (I[o + 7] % 1) / 0.999; if (wl <= 0) continue;
      const x1 = I[o], y1 = I[o + 1], z1 = I[o + 2], k = Tsh * wl, x0 = x1 - I[o + 4] * k, y0 = y1 - I[o + 5] * k, z0 = z1 - I[o + 6] * k;
      const w1 = m[3] * x1 + m[7] * y1 + m[11] * z1 + m[15], w0 = m[3] * x0 + m[7] * y0 + m[11] * z0 + m[15];
      if (w1 < 0.1 || w0 < 0.1) continue;
      const ax = (m[0] * x1 + m[4] * y1 + m[8] * z1 + m[12]) / w1, ay = (m[1] * x1 + m[5] * y1 + m[9] * z1 + m[13]) / w1;
      if (ax < -1.05 || ax > 1.05 || ay < -1.05 || ay > 1.05) continue;
      const bx = (m[0] * x0 + m[4] * y0 + m[8] * z0 + m[12]) / w0, by = (m[1] * x0 + m[5] * y0 + m[9] * z0 + m[13]) / w0;
      const L = Math.min(Lmax, Math.hypot((ax - bx) * W * 0.5, (ay - by) * H * 0.5));
      s += (L + 2 * pad) * 2 * pad;
    }
    const fill = s * stride / 1e6;
    // glints drawn in the mirror pass are still the particles' cost: only the particle cap and the streak length move
    // them, so they count as glint fill. mirrorM is the mirror-PARCEL fill, the one the mirror knob controls (R36; the
    // v21 recheck saw a glint-driven 'mirror' term keep cutting parcels after the mirror parcels were already off)
    this._frame.glint += fill;
  }
  // mirror-pass parcel fill (after the stride and the pool-box cull)
  _countMirrorFill(camera, vp, u) {
    const nq = this.directMesh.geometry.instanceCount; if (!nq) return;
    const Q = this.sim.qinst, m = this._tmpM4.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements, P00 = camera.projectionMatrix.elements[0], P11 = camera.projectionMatrix.elements[5];
    const k = Math.max(1, u.uStride.value | 0), box = u.uClipOn.value > 0.5 ? u.uClipBox.value : null;
    let s = 0;
    for (let q = 0; q < nq; q += k) {
      const o = q * 20, x = Q[o], y = Q[o + 1], z = Q[o + 2], r = QUAD_SIG * Math.max(Q[o + 3], Q[o + 7]);
      const w = m[3] * x + m[7] * y + m[11] * z + m[15]; if (w < 0.05) continue;
      const cx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w, cy = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w, rx = r * P00 / w, ry = r * P11 / w;
      if (box && (cx + rx < box.x || cx - rx > box.z || cy + ry < box.y || cy - ry > box.w)) continue;
      s += Math.min(Math.PI * rx * ry * vp.z * vp.w * 0.25, vp.z * vp.w);
    }
    this._frame.mirror += s / 1e6;
  }
  _bindInstanceBuffers() {
    const THREE = this.THREE, sim = this.sim;
    this.glintIB = new THREE.InstancedInterleavedBuffer(sim.inst, 8, 1); this.glintIB.setUsage(THREE.DynamicDrawUsage);
    const g = this.glintMesh.geometry;
    g.setAttribute('iPR', new THREE.InterleavedBufferAttribute(this.glintIB, 4, 0));
    g.setAttribute('iVW', new THREE.InterleavedBufferAttribute(this.glintIB, 4, 4));
    this.parcelIB = new THREE.InstancedInterleavedBuffer(sim.qinst, 20, 1); this.parcelIB.setUsage(THREE.DynamicDrawUsage);
    for (const m of [this.directMesh, this.splatMesh]) {
      const pg = m.geometry;
      ['iP0', 'iP1', 'iA', 'iB', 'iX'].forEach((n, k) => pg.setAttribute(n, new THREE.InterleavedBufferAttribute(this.parcelIB, 4, k * 4)));
    }
    this._boundInst = sim.inst; this._boundQinst = sim.qinst;
  }
  _rebindIfNeeded() {
    if (this._boundInst === this.sim.inst && this._boundQinst === this.sim.qinst) return;
    const old = [this.glintMesh.geometry, this.directMesh.geometry, this.splatMesh.geometry];
    this.glintMesh.geometry = this._quad(); this.directMesh.geometry = this._quad(); this.splatMesh.geometry = this._quad();
    old.forEach(g => g.dispose());
    this._bindInstanceBuffers();
  }
  // ------------------------------------------------ raycasts through env.raycast (origin, dir as THREE.Vector3)
  _raycaster(env) {
    if (!env || typeof env.raycast !== 'function') return null;
    const THREE = this.THREE, o = new THREE.Vector3(), d = new THREE.Vector3();
    let n = 0;
    const rc = (origin, dir) => {
      n++; o.set(origin[0], origin[1], origin[2]); d.set(dir[0], dir[1], dir[2]).normalize();
      const h = env.raycast(o.clone(), d.clone());
      if (!h) return null;
      const mat = h.object && h.object.material ? (Array.isArray(h.object.material) ? h.object.material[0] : h.object.material) : null;
      return { point: core.toArr(h.point), normal: h.normal ? core.toArr(h.normal) : null, material: (mat && mat.name) || (h.object && h.object.name) || '', object: h.object };
    };
    rc.count = () => n;
    return rc;
  }
  // colliders (4 rays) and sky openness (4 rays) at addSource (MS 6.5)
  _probeSource(spec, rc) {
    if (!rc) return { planes: [], openness: 1 };
    const s = core.normalizeSpec(spec), D = core.nozzlePositions(s), N = D[Math.floor(D.length / 2)], a = core.aimOf(s);
    const half = s.cone * 0.5 * DEG, side = v3.norm(v3.cross(a, Math.abs(a[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0]));
    const rot = (v, ang) => { const c = Math.cos(ang), sn = Math.sin(ang), k = side, kv = v3.cross(k, v), kd = v3.dot(k, v); return v3.add(v3.add(v3.mul(v, c), v3.mul(kv, sn)), v3.mul(k, kd * (1 - c))); };
    const reach = 2 + Math.min(6, s.exitSpeed * 0.05);
    const planes = [];
    for (const dir of [a, rot(a, half), rot(a, -half), [0, -1, 0]]) {
      const h = rc(N, dir); if (!h) continue;
      const p = h.point, dist = v3.len(v3.sub(p, N)); if (dist > reach) continue;
      let n = h.normal ? v3.norm(h.normal) : v3.mul(v3.norm(dir), -1);
      if (v3.dot(n, v3.sub(N, p)) < 0) n = v3.mul(n, -1);
      planes.push({ p, n });
    }
    let open = 0;
    const up = [[0, 1, 0]]; for (let k = 0; k < 3; k++) { const az = k * 2 * Math.PI / 3; up.push([Math.cos(az) * Math.SQRT1_2, Math.SQRT1_2, Math.sin(az) * Math.SQRT1_2]); }
    for (const d of up) { const h = rc(v3.add(N, v3.mul(d, 0.05)), d); if (!h || v3.len(v3.sub(h.point, N)) > 30) open++; }
    return { planes, openness: open / up.length };
  }
  // ------------------------------------------------ sources
  addSource(spec) {
    if (!this._isReady) throw new Error('Mist is not ready yet: await mist.ready first.');
    const probe = this._probeSource(spec, this._raycaster(this._env));
    const src = this.sim.addSource(spec, probe);
    for (const n of src.notes) this._note(n);
    this._buildHardware(src);
    this._statsDirty = true;
    return src.id;
  }
  updateSource(id, patch) {
    if (!this._isReady) return false;
    const src0 = this.sim.sources.find(s => s.id === id && !s.removing); if (!src0) return false;
    const moved = ['position', 'along', 'out', 'aimTurn', 'aimTilt', 'cone', 'nozzles', 'spacing', 'height'].some(k => patch[k] !== undefined);
    const extra = moved ? this._probeSource(core.normalizeSpec(core.applyPatch(src0.spec, patch)), this._raycaster(this._env)) : {};
    const src = this.sim.updateSource(id, patch, extra);
    if (!src) return false;
    for (const n of src.notes) this._note(n);
    if (moved || patch.type) this._buildHardware(src);
    this._statsDirty = true;
    return true;
  }
  removeSource(id) {
    if (!this._isReady) return false;
    const ok = this.sim.removeSource(id);
    if (ok && this._tier) this._tier._ceil = 0;   // a lighter scene may climb again
    if (ok) { const hw = this._hw.get(id); if (hw) { setTimeout(() => this._dropHardware(id), 300); } }
    this._statsDirty = true;
    return ok;
  }
  listSources() {
    if (!this._isReady) return [];
    return this.sim.sources.filter(s => !s.removing).map(s => {
      const { custom, ...spec } = s.spec;
      return Object.assign({ id: s.id }, spec, { custom: Object.assign({}, custom), derived: {
        rSplitUm: s.pop ? +(s.pop.rs * 1e6).toFixed(1) : null, particleAreaShare: s.pop ? +s.pop.partArea.toFixed(4) : null,
        dropsPerSecondDrawn: s.pop ? +(s.pop.ndot * s.D.nN).toFixed(1) : 0, label: s.spec.label, auto: !!s.spec.auto, openness: s.openness, colliders: s.planes.length,
      } });
    });
  }
  setGlobal(patch) {
    for (const row of core.CONTROL_SCHEMA.global) if (patch[row.key] !== undefined) {
      let v = patch[row.key];
      if (row.kind === 'number') { v = +v; if (!Number.isFinite(v)) continue; const c = clamp(v, row.min, row.max); if (c !== v) this._note(row.key + ' clamped to ' + c); v = c; }
      else v = !!v;
      this.global[row.key] = v;
    }
    if (this.sim) this.sim.global = this.global;
  }
  // ------------------------------------------------ quality (MS 9, re-derived in R17-R21)
  setQuality(q) {
    const B = BUDGETS_SAFE(q);
    this.quality = B; this._tier = tierOf(B);
    this._ema.over = this._ema.under = 0;
    if (this._isReady) { this.sim.maxTick = B.tick || 1 / 60; this._applyTier('quality ' + q); }
  }
  _applyTier(why) {
    const before = this.sim.sources.filter(s => !s.removing && s.pop).map(s => s.spec.label + ' ' + (s.pop.rs * 1e6).toFixed(0) + ' um');
    this.sim.setCaps(this._tier.particles, this._tier.parcels);
    this._rebindIfNeeded();
    const after = this.sim.sources.filter(s => !s.removing && s.pop).map(s => s.spec.label + ' ' + (s.pop.rs * 1e6).toFixed(0) + ' um');
    const T = this._tier;
    this._note(why + ': ' + T.particles + ' particles, ' + T.parcels + ' parcels, mist buffer 1/' + Math.round(1 / T.volScale) + ', streaks <= ' + T.glintMaxPx + ' px, mirror ' + (T.mirror ? '1 in ' + T.mirror + ' parcels' : 'parcels off') + (after.length ? '; r_split ' + after.join(', ') + (before.join() !== after.join() ? ' (was ' + before.join(', ') + ')' : '') : '') + '.');
  }
  // Step-down and step-up (MS 9). The CPU side is the measured step time. The GPU side is env.mistGpuMs when the
  // host passes it, and always the fill proxy: splat, glint and mirror fragments, each against its tier budget
  // (R20). The knob stepped is the one that costs.
  _budgetStep(dtWall) {
    const B = this.quality, budget = B.cpuMs + B.gpuMs, e = this._ema;
    const k = 1 - Math.exp(-dtWall / 2);
    e.cpu += (this.stats.cpuMsPerTick - e.cpu) * k;
    const gpu = this._env && Number.isFinite(this._env.mistGpuMs) ? this._env.mistGpuMs : null;
    if (gpu != null) e.gpu += (gpu - e.gpu) * k;
    const F = this._fillEma, part = { splat: F.splat / B.fillM, glint: F.glint / B.glintM, mirror: B.mirrorM > 0 ? F.mirror / B.mirrorM : 0 };
    const load = part.splat + part.glint + part.mirror;
    e.load += (load - e.load) * k;
    this.stats.gpuLoad = +e.load.toFixed(3);
    const tot = e.cpu + (gpu != null ? e.gpu : e.load * B.gpuMs);
    const cpuOver = e.cpu > B.cpuMs, gpuOver = (gpu != null && e.gpu > B.gpuMs) || e.load > 1;
    if (tot > budget || cpuOver || gpuOver) { e.over += dtWall; e.under = 0; } else if (tot < 0.7 * budget && e.load < 0.7) { e.under += dtWall; e.over = 0; } else { e.over = 0; e.under = 0; }
    const t = this._time, T = this._tier;
    if (e.over >= 2 && t - e.lastStep >= 2) {
      const msg = ' (cpu ' + e.cpu.toFixed(2) + ' ms' + (gpu != null ? ', gpu ' + e.gpu.toFixed(2) + ' ms' : '') + ', fill load ' + e.load.toFixed(2) + ')';
      const worst = part.mirror >= part.splat && part.mirror >= part.glint ? 'mirror' : part.glint >= part.splat ? 'glint' : 'splat';
      // cut the side that is further over its own budget: when the CPU is (or the GPU is fine), halve the particles,
      // which are the CPU load, rather than the fine mist (2026-11-23 retest: High cut parcels 768 -> 89 while 27k
      // particles held the CPU at 5.5 ms per tick)
      // stop cutting parcels once a cut no longer lowers the load (less than 10 % since the last parcel cut)
      if (!T._pDone && T._pLoad != null && e.load > 0.9 * T._pLoad) T._pDone = true;
      const cpuR = e.cpu / B.cpuMs, gpuR = gpu != null ? Math.max(e.gpu / B.gpuMs, e.load) : e.load;
      if (cpuOver && (!gpuOver || cpuR >= gpuR) && T.particles * 0.5 >= core.FLOORS.particles) { T._ceil = T.particles; T.particles = Math.floor(T.particles * 0.5); this._applyTier('CPU over budget' + msg + ', particle cap halved (r_split rises)'); }
      else if (gpuOver && worst === 'mirror' && T.mirror > 0) { T.mirror = T.mirror >= 4 ? 0 : T.mirror * 2; this._applyTier('mirror pass over budget' + msg + ', fewer parcels in the reflection'); }
      else if (gpuOver && worst === 'glint' && T.glintMaxPx > 24) { T.glintMaxPx = Math.max(24, T.glintMaxPx / 2); this._applyTier('glint fill over budget' + msg + ', streaks shortened'); }
      // glint fill is the particles' cost: once the streaks are at their floor, halve the particles, not the fine mist
      // (2026-11-23 recheck: High cut parcels 768 -> 58 while the glint fill held the GPU load at 1.7)
      else if (gpuOver && worst === 'glint' && T.particles * 0.5 >= core.FLOORS.particles) { T._ceil = T.particles; T.particles = Math.floor(T.particles * 0.5); this._applyTier('glint fill over budget' + msg + ', particle cap halved (r_split rises)'); }
      else if (T.parcels * 0.7 >= core.FLOORS.parcels && !(T._pDone)) { T._pLoad = e.load; T.parcels = Math.max(core.FLOORS.parcels, Math.floor(T.parcels * 0.7)); T._pDone = T.parcels <= core.FLOORS.parcels / 0.7; this._applyTier('over budget' + msg + ', parcel cap down'); }
      else if (T.volScale > 0.26) { T.volScale = T.volScale > 0.4 ? 1 / 3 : 0.25; this._applyTier('over budget' + msg + ', mist buffer down'); }
      else if (T.particles * 0.5 >= core.FLOORS.particles) { T._ceil = T.particles; T.particles = Math.floor(T.particles * 0.5); this._applyTier('over budget' + msg + ', particle cap halved (r_split rises)'); }
      e.lastStep = t; e.over = 0; e.backoff = Math.min(60, e.backoff * 1.5);
    } else if (e.under >= e.backoff) {
      const D = tierOf(B);
      let why = null;
      // doubling the cap roughly doubles the step cost: step up only if that still fits, and never back to a cap that
      // was halved for being over budget (cleared by setQuality and removeSource)
      if (T.particles < D.particles && e.cpu * 2 < 0.9 * B.cpuMs && !(T._ceil && T.particles * 2 >= T._ceil)) { T.particles = Math.min(D.particles, T.particles * 2); why = 'particles'; }
      else if (T.volScale < D.volScale) { T.volScale = T.volScale < 0.3 ? 1 / 3 : D.volScale; why = 'buffer'; }
      else if (T.parcels < D.parcels) { T.parcels = Math.min(D.parcels, Math.ceil(T.parcels / 0.7)); why = 'parcels'; }
      else if (T.glintMaxPx < D.glintMaxPx) { T.glintMaxPx = Math.min(D.glintMaxPx, T.glintMaxPx * 2); why = 'streaks'; }
      else if (T.mirror !== D.mirror) { T.mirror = T.mirror === 0 ? 4 : Math.max(D.mirror, T.mirror / 2); why = 'mirror'; }
      if (why) { T._pDone = false; T._pLoad = null; this._applyTier('under budget, stepping back up'); e.lastStep = t; }
      e.under = 0;
    }
  }
  // ------------------------------------------------ per frame
  update(dt, env = {}) {
    if (!this._isReady || this._disposed) return;
    this._env = env;
    const t0 = now();
    dt = clamp(+dt || 0, 0, 0.25);
    this._time += dt;
    // last frame's fill counts into the averages, then the counters restart
    { const F = this._fillEma, fr = this._frame, a = 1 - Math.exp(-dt / 0.5); F.splat += (fr.splat - F.splat) * a; F.glint += (fr.glint - F.glint) * a; F.mirror += (fr.mirror - F.mirror) * a; fr.splat = fr.glint = fr.mirror = 0; }
    this.sim.wind = env.wind ? vec3Of(env.wind) : null;
    const tS = now();
    const st = this.sim.step(dt);
    const simMs = now() - tS;
    if (st.slowed && !this._slowNoted) { this._note('A frame gap longer than 4 ticks: the mist clock slowed for it.'); this._slowNoted = true; }
    this._syncClasses();
    this._rippleT += dt;
    if (this._rippleT >= 0.1) { this._rippleT = 0; this.sim.flushRipples(typeof env.addRipple === 'function' ? env.addRipple : null, 6); }
    const cnt = this.sim.pack();
    this._rebindIfNeeded();
    const ib = this.glintIB, pb = this.parcelIB;
    ib.clearUpdateRanges(); if (cnt.particles) { ib.addUpdateRange(0, cnt.particles * 8); ib.needsUpdate = true; }
    pb.clearUpdateRanges(); if (cnt.parcels) { pb.addUpdateRange(0, cnt.parcels * 20); pb.needsUpdate = true; }
    this.glintMesh.geometry.instanceCount = this.global.showDrops ? cnt.particles : 0;
    this.directMesh.geometry.instanceCount = this.global.showMist ? cnt.parcels : 0;
    this.splatMesh.geometry.instanceCount = cnt.parcels;
    this.glintMesh.geometry.userData.mistHidden = null; this.directMesh.geometry.userData.mistHidden = null;
    this._uniformsFromEnv(env);
    // stats: numbers every frame; the per-source tables and notes only when something changed (R15)
    const S = this.stats;
    S.particles = cnt.particles; S.parcels = cnt.parcels; S.particleCap = this.sim.cap; S.parcelCap = this.sim.parcelCap;
    S.fill.splatM = +this._fillEma.splat.toFixed(3); S.fill.glintM = +this._fillEma.glint.toFixed(3); S.fill.mirrorM = +this._fillEma.mirror.toFixed(3);
    const mirrorNote = !env.mirrorCam && !this.opts.fallbackParcels && cnt.parcels > 0;
    if (this._statsDirty || mirrorNote !== this._mirrorNote) {
      this._statsDirty = false; this._mirrorNote = mirrorNote;
      S.rSplitUm = {}; S.particleAreaShare = {};
      const notes = [];
      for (const s of this.sim.sources) if (!s.removing && s.pop) {
        S.rSplitUm[s.id] = +(s.pop.rs * 1e6).toFixed(1); S.particleAreaShare[s.id] = +s.pop.partArea.toFixed(4);
        notes.push('fine-mist share of ' + s.spec.label.toLowerCase() + ' drawn as volume: ' + ((1 - s.pop.partArea) * 100).toFixed(1) + ' %');
      }
      if (mirrorNote) notes.push('env.mirrorCam not passed: the fine mist is missing from the pool reflection.');
      S.notes = notes.concat(this._notes);
    }
    S.cpuMs = now() - t0;
    // the budget compares a 60 Hz-frame equivalent: one sim tick plus this frame's once-per-frame costs. At low frame
    // rates step() runs up to 4 ticks, and comparing that with a per-tick budget collapsed High to 2048 particles
    // (2026-11-23, first browser test)
    S.ticks = st.ticks || 1;
    S.cpuMsPerTick = simMs / Math.max(1, S.ticks) + (S.cpuMs - simMs);
    this._budgetStep(dt);
  }
  _uniformsFromEnv(env) {
    const U = this.U;
    const s = v3.norm(vec3Of(env.sunDir, [0, 1, 0]));
    const E = vec3Of(env.sunE, [0, 0, 0]);
    U.uSunDir.value.set(s[0], s[1], s[2]); U.uSunE.value.set(E[0], E[1], E[2]);
    const skyE = Number.isFinite(env.skyE) ? env.skyE : core.skyEDefault(s, env.night || !(lum(E) > 0));
    U.uSkyL.value = skyE / Math.PI;
    U.uGndL.value = 0.2 * (lum(E) * Math.max(s[1], 0) * 0.5 + skyE) / Math.PI;
    U.uTsh.value = this.global.smear / 1000;
    if (env.shadowTex && env.shadowMat) {
      U.uShadowTex.value = env.shadowTex; U.uShadowMat.value.copy(env.shadowMat); U.uShadowOn.value = 1;
      if (env.shadowTexel) { const t = env.shadowTexel; U.uShadowTexel.value.set(t.x != null ? t.x : t[0], t.y != null ? t.y : t[1]); }
    } else U.uShadowOn.value = 0;
    let nl = 0;
    if (Array.isArray(env.lights)) for (const L of env.lights) {
      if (nl >= this.quality.lamps) break;
      const I = vec3Of(L.I); if (!(lum(I) > 0)) continue;   // a lamp switched off lights nothing
      const p = vec3Of(L.pos), d = v3.norm(vec3Of(L.dir, [0, 1, 0]));
      U.uLampPos.value[nl].set(p[0], p[1], p[2]); U.uLampDir.value[nl].set(d[0], d[1], d[2]);
      U.uLampCone.value[nl].set(L.cosOuter != null ? L.cosOuter : 0.5, L.cosInner != null ? L.cosInner : 0.8); U.uLampI.value[nl].set(I[0], I[1], I[2]);
      nl++;
    }
    U.uNLamps.value = nl;
    this.splatMat.uniforms.uMsOn.value = this.quality.ms ? 1 : 0;
    const cu = this.compMat.uniforms;
    cu.uGrain.value = this.global.grain ? 1 : 0;
    cu.uTime.value = this._time;
    // the brightest source on screen sets the grain's eddy rate: eps = 0.015 U_c^3 / b at 1 m [RESEARCH 2.5];
    // class-typical beta (mass-weighted over the sources) for the one-channel variance layout
    let eps = 0.002, spd = 0.2; const bref = [0, 0, 0, 0]; let bw = 0;
    for (const src of this.sim.sources) if (!src.removing && src.D) {
      const Uc = src.D.uRef * 0.3, b = 0.01 + core.JET.TANB; eps = Math.max(eps, 0.015 * Uc ** 3 / b); spd = Math.max(spd, Uc);
      if (src.pop) { const w = src.D.mdot * src.pop.fineMass * src.D.nN; for (let k = 0; k < 4; k++) bref[k] += w * src.pop.cls.beta[k]; bw += w; }
    }
    cu.uEps.value = eps; cu.uMistSpeed.value = spd;
    if (bw > 0) cu.uBetaRef.value.set(bref[0] / bw, bref[1] / bw, bref[2] / bw, bref[3] / bw);
  }
  // ------------------------------------------------ the fine mist (MS 8.3)
  renderVolume(renderer, cam, env = this._env || {}) {
    if (!this._isReady || this._disposed || !this.global.showMist || !this.sim.nq) return;
    // a camera under the water sees airborne mist only through the surface; the module does not refract the fine
    // mist, so nothing is composited over the underwater image (R11)
    cam.updateMatrixWorld();
    if (env.below === true || (env.below == null && cam.matrixWorld.elements[13] < POOL.waterY)) return;
    const THREE = this.THREE, S = this._s;
    const prevRT = renderer.getRenderTarget();
    let W, H;
    if (prevRT) { W = prevRT.width; H = prevRT.height; } else { renderer.getDrawingBufferSize(S.db); W = S.db.x; H = S.db.y; }
    const lw = Math.max(1, Math.round(W * this._tier.volScale)), lh = Math.max(1, Math.round(H * this._tier.volScale));
    // the parcels' screen box and their splat fill in low-resolution pixels (CPU, R18)
    const vp = S.vpm.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const e = vp.elements, Q = this.sim.qinst, P11 = cam.projectionMatrix.elements[5], P00 = cam.projectionMatrix.elements[0];
    let x0 = 2, y0 = 2, x1 = -2, y1 = -2, full = false, fill = 0;
    const loArea = lw * lh;
    for (let k = 0; k < this.sim.nq; k++) {
      const o = k * 20, x = Q[o], y = Q[o + 1], z = Q[o + 2], s = QUAD_SIG * Math.max(Q[o + 3], Q[o + 7]);
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (w < -s) continue;
      const ww = Math.max(w, 0.05), cx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / ww, cy = (e[1] * x + e[5] * y + e[9] * z + e[13]) / ww;
      const rx = s * P00 / ww, ry = s * P11 / ww;
      if (w < s) { full = true; fill += loArea; continue; }
      if (cx + rx < -1 || cx - rx > 1 || cy + ry < -1 || cy - ry > 1) continue;
      x0 = Math.min(x0, cx - rx); x1 = Math.max(x1, cx + rx); y0 = Math.min(y0, cy - ry); y1 = Math.max(y1, cy + ry);
      fill += Math.min(Math.PI * rx * ry * loArea * 0.25, loArea);
    }
    if (full) { x0 = -1; y0 = -1; x1 = 1; y1 = 1; }
    x0 = Math.max(x0, -1); y0 = Math.max(y0, -1); x1 = Math.min(x1, 1); y1 = Math.min(y1, 1);
    if (!(x1 > x0 && y1 > y0)) return;
    // hard per-frame bound: over 1.5x the tier's fill budget, splat every k-th parcel with its mass x k (k <= 4)
    const budgetFrag = this.quality.fillM * 1e6, stride = fill > 1.5 * budgetFrag ? Math.min(4, Math.ceil(fill / (1.5 * budgetFrag))) : 1;
    const boxPx = (x1 - x0) * (y1 - y0) * 0.25 * W * H;
    this._frame.splat += (fill / stride + 0.1 * boxPx) / 1e6;
    // the MRT layout: lamps need target 3; no lamps and no ms fits in two targets (R24)
    const layout = this.U.uNLamps.value > 0 ? 4 : this.quality.ms ? 3 : 2;
    if (layout !== this._layout) {
      this._layout = layout;
      this.splatMat.defines.NMRT = layout; this.splatMat.needsUpdate = true;
      this.compMat.defines.NMRT = layout; this.compMat.needsUpdate = true;
    }
    // save state
    const cc = renderer.getClearColor(S.cc), cr = cc.r, cg = cc.g, cb = cc.b, ca = renderer.getClearAlpha(), ac = renderer.autoClear;
    const vpS = renderer.getViewport(S.vp), scS = renderer.getScissor(S.sc), stS = renderer.getScissorTest();
    const cur = renderer.getCurrentViewport(S.cur);
    if (!this.rtLo || this.rtLo.width !== lw || this.rtLo.height !== lh || this.rtLo.textures.length !== layout) {
      if (this.rtLo) this.rtLo.dispose();
      this.rtLo = new THREE.WebGLRenderTarget(lw, lh, { count: layout, type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false, stencilBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
    }
    const near = env.near != null ? env.near : cam.near, far = env.far != null ? env.far : cam.far;
    const su = this.splatMat.uniforms;
    su.uDepth.value = env.depthTex || null; su.uDepthOn.value = env.depthTex ? 1 : 0; su.uLoSize.value.set(lw, lh); su.uNear.value = near; su.uFar.value = far; su.uFullH.value = H; su.uActive.value = 1;
    su.uStride.value = stride; su.uClipOn.value = 0;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.rtLo);
    renderer.setClearColor(0x000000, 0); renderer.clear(true, false, false);
    renderer.render(this.splatScene, cam);
    // composite into the bound target, inside its viewport (and scissor, restored by setRenderTarget)
    renderer.setRenderTarget(prevRT);
    if (!prevRT) { renderer.setViewport(vpS); renderer.setScissor(scS); renderer.setScissorTest(stS); }
    const cu = this.compMat.uniforms, tx = this.rtLo.textures;
    cu.uT0.value = tx[0]; cu.uT1.value = tx[1]; cu.uT2.value = tx[2] || tx[1]; cu.uT3.value = tx[3] || tx[1];
    cu.uDepth.value = env.depthTex || null; cu.uDepthOn.value = env.depthTex ? 1 : 0; cu.uLoSize.value.set(lw, lh); cu.uNear.value = near; cu.uFar.value = far;
    cu.uViewport.value.copy(cur);
    const ipv = env.invProjView ? env.invProjView : S.ipv.multiplyMatrices(cam.matrixWorld, cam.projectionMatrixInverse);
    cu.uInvProjView.value.copy(ipv); cu.uCamPos.value.setFromMatrixPosition(cam.matrixWorld);
    cu.uPixAng.value = 2 / (P11 * cur.w);
    const pad = 4 / Math.max(cur.z, 1);
    cu.uRect.value.set(Math.max(-1, x0 - pad), Math.max(-1, y0 - pad), Math.min(1, x1 + pad), Math.min(1, y1 + pad));
    renderer.render(this.compScene, cam);
    // restore
    cc.setRGB(cr, cg, cb); renderer.setClearColor(cc, ca); renderer.autoClear = ac;
  }
  // ------------------------------------------------ tap to place (MS 7.2)
  pickFixture(screenOrRay, env = this._env || {}, opts = {}) {
    if (!this._isReady) return { ok: false, reason: 'Mist is still loading.' };
    const rc = this._raycaster(env);
    if (!rc) return { ok: false, reason: 'No scene raycast was passed (env.raycast).' };
    let ray, camPos = null;
    if (screenOrRay && screenOrRay.ndc && screenOrRay.camera) {
      const THREE = this.THREE, c = screenOrRay.camera;
      c.updateMatrixWorld();
      const o = new THREE.Vector3().setFromMatrixPosition(c.matrixWorld);
      const p = new THREE.Vector3(screenOrRay.ndc[0], screenOrRay.ndc[1], 0.5).unproject(c);
      ray = { origin: [o.x, o.y, o.z], dir: v3.norm([p.x - o.x, p.y - o.y, p.z - o.z]) }; camPos = ray.origin;
    } else ray = { origin: core.toArr(screenOrRay.origin), dir: core.toArr(screenOrRay.dir) };
    if (!camPos) camPos = env.cameraPosition ? vec3Of(env.cameraPosition) : ray.origin;
    return core.pickFixtureCore(ray, rc, camPos, opts);
  }
  // ------------------------------------------------ intelligent placement (MS 7.3-7.5)
  autoSpawn(cam, env = this._env || {}, opts = {}) {
    const key = JSON.stringify([opts.place, opts.types, opts.bows, opts.max, opts.handheld, opts.replaceAuto]);
    const t = now();
    if (this._lastAuto && t - this._lastAuto.t < 2000 && this._lastAuto.key === key && this._lastAuto.cam === cam) return this._lastAuto.promise;
    const promise = this.ready.then(() => this._autoSpawn(cam, env, opts));
    this._lastAuto = { t, key, cam, promise };
    return promise;
  }
  async _autoSpawn(cam, env, opts) {
    const gone = { suggestions: [], message: 'The mist module was disposed.', windows: [] };
    if (this._disposed || !this._isReady) return gone;
    const THREE = this.THREE;
    cam.updateMatrixWorld();
    const pos = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
    const camD = core.cameraFromMatrices([pos.x, pos.y, pos.z], cam.matrixWorldInverse.elements, cam.projectionMatrix.elements, cam.near, cam.far);
    const rc = this._raycaster(env);
    if (!this._validated) this._validateScene(rc);
    const E = vec3Of(env.sunE, [0, 0, 0]), s = v3.norm(vec3Of(env.sunDir, [0, 1, 0]));
    const lampMode = !!env.night || !(lum(E) > 0.05) || s[1] <= 0;
    // lamps that are switched off (I = 0) light nothing (R2)
    const lamps = Array.isArray(env.lights) ? env.lights.map((L, idx) => ({ pos: vec3Of(L.pos), dir: vec3Of(L.dir, [0, 1, 0]), cosOuter: L.cosOuter, cosInner: L.cosInner, I: vec3Of(L.I), name: L.name, idx })).filter(L => lum(L.I) > 0) : [];
    const light = lampMode ? { kind: 'lamps', lamps } : { kind: 'sun', s };
    let types = opts.types || (opts.handheld ? core.TYPES.filter(x => x !== 'fogLine') : core.FIXED_TYPES);
    types = types.filter(x => !this._dropFamilies.has(x));
    const cands = core.makeCandidates(camD, { types });
    const kept = lampMode && !lamps.length ? [] : core.geometryPass(cands, camD, light, this.bows);
    if (opts.bows) for (const c of cands) if (!opts.bows.includes('secondary')) for (const g of c.geo || []) g.bs = 0;
    // GPU probe when the scene buffers are there, else the analytic occluders
    let probe = null;
    if (kept.length && this.renderer && (env.shadowTex || env.depthTex)) {
      try { probe = await this._runProbe(kept, camD, env); } catch (e) { if (this._disposed) return gone; this._note('autoSpawn probe failed (' + (e && e.message) + '); using the analytic occluders.'); }
    }
    if (this._disposed) return gone;
    const EY = lum(E);
    const vis = (k, g) => {
      // sun visibility: the probe's shadow-map lookup when the shadow map was there, else the analytic occluders (R7)
      const Va = () => (lampMode ? 1 : core.analyticVis(kept[k].X, s));
      if (!probe) return { V: Va(), kappa: 1 };
      const o = k * 4, Vx = probe.px[o] / 255, Gc = probe.px[o + 1] / 255, Vb = probe.px[o + 2] / 255, Ac = probe.px[o + 3] / 255;
      const zb = Gc >= 0.999 ? Infinity : Math.pow(2, Math.log2(0.3) + Gc * (Math.log2(60) - Math.log2(0.3)));
      const zx = v3.dot(v3.sub(kept[k].X, camD.pos), camD.fwd);
      if (zb < zx - 0.1) return { hidden: true };
      const sky = !Number.isFinite(zb);
      let kappa;
      if (probe.colorOn) {
        // background contrast against 5 % of the light that reaches the sample: the sun by day, the lamp at night (R1)
        const Lref = 0.05 * (lampMode ? (g && g.lampE > 0 ? g.lampE : 0) : EY) / Math.PI;
        const Lb = Math.pow(10, Ac * 8 - 6); kappa = Lref > 0 ? 1 / (1 + Lb / Lref) : 0;
      }
      else kappa = sky ? 0.6 : (Vb < 0.5 ? 1.0 : 0.35);
      return { V: lampMode ? 1 : probe.shadowOn ? Vx : Va(), kappa, Vbg: probe.shadowOn ? Vb : null, sky };
    };
    const ranked = core.scoreCandidates(cands, vis, opts);
    const max = opts.max || 5;
    const top = ranked.slice(0, max);
    const suggestions = top.map((c, i) => {
      let bg = null;
      if (i < 3 && c.best && rc) {
        const X = c.best.X, v = c.best.v, h = rc(v3.add(X, v3.mul(v, 0.05)), v);
        const name = h ? core.backgroundName(h.material) : 'open sky';
        const lit = h ? (c.best.Vbg != null ? c.best.Vbg >= 0.5 : (!lampMode && core.analyticVis(h.point, s) > 0.5)) : false;
        bg = h ? (lampMode ? 'dark ' : lit ? 'sunlit ' : 'shaded ') + name : 'open sky';
      }
      if (lampMode) c.lampMode = true;
      const sg = core.suggestionOf(c, i + 1, bg || 'scene behind it');
      if (lampMode && c.best && c.best.lampIdx >= 0) { const Lm = lamps[c.best.lampIdx]; sg.bow = 'lamp'; sg.lampName = (Lm && Lm.name) || 'the pool light'; sg.reason = core.reasonText(sg); }
      return sg;
    });
    let message = '', windows = [];
    if (!suggestions.length) {
      if (!lampMode && typeof env.sunAt === 'function') {
        windows = await this._windows(camD, env, types);
        if (this._disposed) return gone;
        message = core.noneMessage(cands, camD, light, windows.length ? windows : [], this.bows);
        if (!windows.length) message += ' No time of day works from this camera.';
      } else message = core.noneMessage(cands, camD, light, lampMode ? undefined : null, this.bows);
    } else message = suggestions[0].reason;
    if (opts.place) {
      if (opts.replaceAuto !== false) for (const s2 of this.sim.sources.filter(x => !x.removing && x.spec.auto)) this.removeSource(s2.id);
      const n = opts.place === 'best' || opts.place === true ? 1 : Math.max(1, opts.place | 0);
      const picked = [], usedTypes = new Set();
      for (const sg of suggestions) { if (picked.length >= n) break; if (usedTypes.has(sg.type) && suggestions.some(x => !usedTypes.has(x.type) && !picked.includes(x))) continue; picked.push(sg); usedTypes.add(sg.type); }
      for (const sg of picked) { try { sg.id = this.addSource(Object.assign({}, sg.spec, { auto: true, label: sg.label })); } catch (e) { sg.error = e.message; } }
    }
    return { suggestions, message, windows };
  }
  // the time-window search, spread over frames (it yields after every sun position) and cached per camera pose and sun
  // path for 60 s (R22)
  async _windows(camD, env, types) {
    const sunAt = (h) => { const r = env.sunAt(h); return { dir: vec3Of(r.dir), E: vec3Of(r.E) }; };
    const r2 = (x) => Math.round(x * 20) / 20, s12 = sunAt(12), s17 = sunAt(17);
    const key = JSON.stringify([camD.pos.map(r2), camD.fwd.map(x => Math.round(x * 100)), Math.round(camD.fovY), types, s12.dir.map(x => Math.round(x * 1000)), s17.dir.map(x => Math.round(x * 1000))]);
    const c = this._windowsCache, t = now();
    if (c && c.key === key && t - c.t < 60000) return c.promise;
    const promise = core.timeWindowsAsync(camD, sunAt, this.bows, { types }, 1);
    this._windowsCache = { key, t, promise };
    promise.catch(() => { if (this._windowsCache && this._windowsCache.promise === promise) this._windowsCache = null; });
    return promise;
  }
  _validateScene(rc) {
    this._validated = true;
    if (!rc) { this._note('No env.raycast: the fixture catalogue could not be checked against the scene.'); return; }
    const E = core.SCENE.eave.line;
    const h = rc([0, E.y, E.z], [0, 1, 0]);
    if (!(h && h.point[1] - E.y <= 0.4 && /^ENV_(roof|fascia|gutter|stucco_house)/.test(core.materialName(h)))) { this._dropFamilies.add('eaveLine'); this._dropFamilies.add('fogLine'); this._note('Eave check failed (no roof within 0.4 m above the misting line): eave misters are not suggested. The scene may have been re-exported.'); }
    const w = rc([3.8, 2.6, -4.1], [0, -1, 0]);
    if (!(w && Math.abs(w.point[1] - 1.85) < 0.25)) { this._dropFamilies.add('wallLine'); this._note('Wall-top check failed: wall-top lines are not suggested.'); }
    const b = rc([4.8, 0.8, -3.3], [0, -1, 0]);
    if (!(b && b.point[1] < 0.7)) { this._dropFamilies.add('microSpray'); this._dropFamilies.add('sprinkler'); this._note('Bed check failed: bed sprays are not suggested.'); }
  }
  // probes run one at a time: they share one point texture and one target, and the readback is asynchronous (R14)
  _runProbe(kept, camD, env) {
    const run = () => { if (this._disposed) throw new Error('disposed'); return this._runProbeNow(kept, camD, env); };
    const p = this._probeQ.then(run, run);
    this._probeQ = p.catch(() => { });
    return p;
  }
  async _runProbeNow(kept, camD, env) {
    const THREE = this.THREE, renderer = this.renderer, N = 64;
    const n = Math.min(kept.length, N * N);
    const data = new Float32Array(N * N * 4);
    for (let k = 0; k < n; k++) { const X = kept[k].X; data[k * 4] = X[0]; data[k * 4 + 1] = X[1]; data[k * 4 + 2] = X[2]; data[k * 4 + 3] = 1; }
    if (!this.probePts) { this.probePts = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.FloatType); this.probePts.minFilter = this.probePts.magFilter = THREE.NearestFilter; this.probePts.generateMipmaps = false; }
    else this.probePts.image.data.set(data);
    this.probePts.needsUpdate = true;
    if (!this.probeRT) this.probeRT = new THREE.WebGLRenderTarget(N, N, { type: THREE.UnsignedByteType, format: THREE.RGBAFormat, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const u = this.probeMat.uniforms;
    u.uPts.value = this.probePts;
    const shadowOn = !!(env.shadowTex && env.shadowMat);
    if (shadowOn) { u.uShadowTex.value = env.shadowTex; u.uShadowMat.value.copy(env.shadowMat); u.uShadowOn.value = 1; if (env.shadowTexel) { const t = env.shadowTexel; u.uShadowTexel.value.set(t.x != null ? t.x : t[0], t.y != null ? t.y : t[1]); } } else u.uShadowOn.value = 0;
    u.uDepth.value = env.depthTex || null; u.uDepthOn.value = env.depthTex ? 1 : 0;
    u.uColor.value = env.colorTex || null; u.uColorOn.value = env.colorTex ? 1 : 0;
    u.uViewProj.value.fromArray(Array.from(camD.viewProj));
    if (env.invProjView) u.uInvProjView.value.copy(env.invProjView); else u.uInvProjView.value.copy(u.uViewProj.value).invert();
    u.uNear.value = env.near != null ? env.near : camD.near; u.uFar.value = env.far != null ? env.far : camD.far;
    const prev = renderer.getRenderTarget(), cc = renderer.getClearColor(new THREE.Color()), ca = renderer.getClearAlpha(), ac = renderer.autoClear;
    const vpS = renderer.getViewport(new THREE.Vector4()), scS = renderer.getScissor(new THREE.Vector4()), stS = renderer.getScissorTest();
    renderer.autoClear = false;
    renderer.setRenderTarget(this.probeRT); renderer.setClearColor(0x000000, 0); renderer.clear(true, false, false);
    renderer.render(this.probeScene, this.probeCam);
    renderer.setRenderTarget(prev);
    if (!prev) { renderer.setViewport(vpS); renderer.setScissor(scS); renderer.setScissorTest(stS); }
    renderer.setClearColor(cc, ca); renderer.autoClear = ac;
    const px = new Uint8Array(N * N * 4);
    if (typeof renderer.readRenderTargetPixelsAsync === 'function') {
      // r170 issues readPixels into its pack buffer synchronously and leaves PIXEL_PACK_BUFFER bound while it awaits the
      // fence; any synchronous readPixels in that window (the host's exposure meter) then fails. Unbind at once; three
      // binds its buffer again itself before getBufferSubData (2026-11-23).
      const p = renderer.readRenderTargetPixelsAsync(this.probeRT, 0, 0, N, N, px);
      const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
      if (gl && gl.PIXEL_PACK_BUFFER !== undefined) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      await p;
    }
    else renderer.readRenderTargetPixels(this.probeRT, 0, 0, N, N, px);
    return { px, n, shadowOn, colorOn: !!env.colorTex };
  }
  // ------------------------------------------------ fixture hardware (MS 8.8), layer 0
  _buildHardware(src) {
    this._dropHardware(src.id);
    if (!this.opts.showHardware) return;
    const THREE = this.THREE, s = src.spec, a = core.aimOf(s);
    const parts = { pvc: [], brass: [], plastic: [], green: [] };
    const cyl = (p0, p1, r, mat) => {
      const d = v3.sub(p1, p0), L = v3.len(d); if (L < 1e-4) return;
      const g = new THREE.CylinderGeometry(r, r, L, 8, 1);
      const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(d[0] / L, d[1] / L, d[2] / L));
      g.applyQuaternion(q); g.translate((p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2);
      parts[mat].push(g);
    };
    const nz = core.nozzlePositions(s);
    if (core.LINE_TYPES.includes(s.type)) {
      const ext = 0.3, A = v3.sub(nz[0], v3.mul(s.along, ext)), B = v3.add(nz[nz.length - 1], v3.mul(s.along, ext));
      const back = v3.mul(a, -0.012);
      cyl(v3.add(A, back), v3.add(B, back), 0.004, 'pvc');
      for (const N of nz) cyl(v3.add(N, back), N, 0.006, 'brass');
    } else if (s.type === 'microSpray') {
      const g = [nz[0][0], s.groundY, nz[0][2]];
      cyl(g, nz[0], 0.003, 'green'); cyl(v3.sub(nz[0], [0, 0.0075, 0]), v3.add(nz[0], [0, 0.0075, 0]), 0.0075, 'pvc');
    } else if (s.type === 'hose') {
      const N = nz[0]; cyl(v3.sub(N, v3.mul(a, 0.15)), N, 0.012, 'green'); cyl(v3.sub(N, v3.mul(a, 0.1)), v3.sub(N, [0, 0.12, 0]), 0.01, 'pvc');
    } else if (s.type === 'bottle') {
      const N = nz[0], body = v3.sub(N, v3.mul(a, 0.04)); cyl(v3.sub(body, [0, 0.25, 0]), v3.sub(body, [0, 0.05, 0]), 0.04, 'plastic'); cyl(v3.sub(body, [0, 0.05, 0]), N, 0.012, 'plastic');
    } else if (s.type === 'sprinkler') {
      const N = nz[0]; cyl(v3.sub(N, v3.mul(s.along, 0.2)), v3.add(N, v3.mul(s.along, 0.2)), 0.008, 'plastic');
      cyl([N[0], s.groundY, N[2]], N, 0.01, 'pvc');
    }
    const grp = new THREE.Group(); grp.name = 'mist_hw_' + src.id;
    const own = !(typeof this.opts.patchMaterial === 'function');
    for (const k in parts) if (parts[k].length) {
      const mat = this.hwMat[k], m = new THREE.Mesh(mergeGeometries(THREE, parts[k]), mat);
      m.layers.set(0); m.castShadow = false; m.receiveShadow = false; grp.add(m);
      // the source's sky openness (eave misters sit under the roof) for the mist's own hardware shading
      if (own) m.onBeforeRender = (renderer, scene, camera, geometry, material) => { if (material === mat) { mat.uniforms.uOpen.value = src.openness; mat.uniformsNeedUpdate = true; } };
      parts[k].forEach(g => g.dispose());
    }
    this.group.add(grp); this._hw.set(src.id, grp);
  }
  _dropHardware(id) {
    const g = this._hw.get(id); if (!g) return;
    g.parent && g.parent.remove(g); g.traverse(o => { if (o.geometry) o.geometry.dispose(); });
    this._hw.delete(id);
  }
  // ------------------------------------------------ cleanup
  dispose() {
    this._disposed = true;   // a load still in flight builds nothing (R13)
    if (this.group.parent) this.group.parent.remove(this.group);
    for (const id of [...this._hw.keys()]) this._dropHardware(id);
    if (!this._isReady) return;
    for (const m of [this.glintMesh, this.directMesh, this.splatMesh]) m.geometry.dispose();
    if (this._rectGeo) this._rectGeo.dispose();
    for (const m of [this.glintMat, this.directMat, this.splatMat, this.compMat, this.probeMat, ...Object.values(this.hwMat)]) m.dispose();
    for (const t of [this.tabF, this.tabC, this.tabSky, this.probePts]) if (t) t.dispose();
    if (this.rtLo) this.rtLo.dispose(); if (this.probeRT) this.probeRT.dispose();
    this._isReady = false;
  }
}

function BUDGETS_SAFE(q) { return Object.assign({}, core.BUDGETS[q] || core.BUDGETS.medium); }
// the knobs the step-down moves, at their tier values
function tierOf(B) { return { particles: B.particles, parcels: B.parcels, volScale: B.volScale, glintMaxPx: B.glintMaxPx || 64, mirror: B.mirror != null ? B.mirror : 1, _pDone: false }; }
// merge non-indexed position/normal geometries into one (fixture hardware: one mesh per material per source)
function mergeGeometries(THREE, geoms) {
  const pos = [], nrm = [];
  for (let g of geoms) {
    if (g.index) g = g.toNonIndexed();
    pos.push(g.attributes.position.array); nrm.push(g.attributes.normal.array);
  }
  const cat = (arrs) => { const n = arrs.reduce((s, a) => s + a.length, 0), out = new Float32Array(n); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(cat(pos), 3)); g.setAttribute('normal', new THREE.BufferAttribute(cat(nrm), 3));
  return g;
}

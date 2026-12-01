// Materials: three.js MeshStandard/MeshPhysical with shader patches for
//  - water-aware lighting (sun/moon through the rippled surface = caustic map + refracted shadow lookup;
//    underwater lamps light only underwater surfaces; escaping-lamp light = angular caustic maps),
//  - Beer-Lambert absorption along the camera ray inside the pool water,
//  - procedural mosaic tiles, triplanar CC0 textures at true scale, leaf translucency, palm wind sway.
// Base values come from the measured materials library records (renders/pool/research/materials_map.json).
import * as THREE from 'three';
import { POOL, SIGMA_A, BOUNCE_H } from './water.js';

// Spot light order as three.js sorts it (shadow casters first, otherwise scene order); main.js sets it before
// anything compiles, so each unrolled light gets only its own gate (keeps the shaders small for D3D/ANGLE).
let SPOT_CODES = null;
export function setSpotCodes(c) { SPOT_CODES = c; }
function spotGateGLSL() {
  if (!SPOT_CODES) return 'directLight.color *= rtSpotGate( spotLight.decay, spotLight.position, geometryPosition );';
  let s = '';
  SPOT_CODES.forEach((c, i) => {
    s += (i === 0 ? '#if' : '#elif') + ` UNROLLED_LOOP_INDEX == ${i}\n`;
    if (c <= 0) s += ' directLight.color *= rtAirGate();\n';
    else if (c === 1) s += ' directLight.color *= rtWaterGate( spotLight.position, geometryPosition );\n';
    else s += ` directLight.color *= rtEscGate( ${c - 2}, rtEscPos[ ${c - 2} ], rtEscCol[ ${c - 2} ] );\n`;
  });
  return s + '#else\n directLight.color *= rtSpotGate( spotLight.decay, spotLight.position, geometryPosition );\n#endif\n';
}

// Shared uniforms (one object, referenced by every patched material)
export const U = {
  rtTime: { value: 0 }, rtWaterY: { value: POOL.waterY }, rtFloorY: { value: POOL.floorY },
  rtPoolHalf: { value: new THREE.Vector2(POOL.hx, POOL.hz) },
  rtSigmaA: { value: SIGMA_A.clone() }, rtSigmaS: { value: 0 }, rtPathMode: { value: 1 },
  rtSunRefr: { value: new THREE.Vector3(0, -1, 0) },
  rtCaustic: { value: null }, rtCausticRegion: { value: new THREE.Vector4() }, rtCausticOn: { value: 1 },
  rtShadow: { value: null }, rtShadowMat: { value: new THREE.Matrix4() }, rtShadowOn: { value: 0 },
  rtShadowTexel: { value: new THREE.Vector2(1 / 2048, 1 / 2048) },
  rtUwShadow: { value: null }, rtUwShadowMat: { value: new THREE.Matrix4() }, rtUwShadowOn: { value: 0 },
  rtSunTint: { value: null }, // sun transmittance through translucent vinyl (rgb) + nearest vinyl depth (a), sun light space
  rtEscape: { value: null }, rtEscPos: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
  rtEscCol: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
  rtUwAmbient: { value: 0.75 }, rtWind: { value: 1 }, rtNight: { value: 0 },
  // water-bounce light (atlas from Water.renderBounce): mean reflected direction, sun irradiance (0 = off), slices
  rtBounce: { value: null }, rtBounceRegion: { value: new THREE.Vector4() }, rtBounceDir: { value: new THREE.Vector3(0, 1, 0) },
  rtBounceCol: { value: new THREE.Vector3() },
  // the glass of water on the deck: centre x, z, radius, on; base and rim height; caustic map basis (atlas tile 4)
  rtSunW: { value: new THREE.Vector3(0, 1, 0) },
  rtGlass: { value: new THREE.Vector4(0, 0, 0.037, 0) }, rtGlassY: { value: new THREE.Vector2(0, 0.13) },
  rtGlassA: { value: new THREE.Vector4(1, 0, -0.25, 1 / 1.4) }, rtGlassB: { value: new THREE.Vector4(0, 1, -0.4375, 1 / 0.875) },
};

// soft neck of the inflatable flamingo: world-space offset at the head, fading to zero at the ring (set per frame)
export const FLEX = { rtFlexBase: { value: new THREE.Vector3() }, rtFlexUp: { value: new THREE.Vector3(0, 1, 0) },
  rtFlexOff: { value: new THREE.Vector3() }, rtFltInv: { value: new THREE.Matrix4() } };

// Welded PVC details of the float, procedural in the ring's local frame (Gemini spec, 2026-11-20): 4 mm RF-weld
// tracks on the outer and inner equators and four radial panel welds (a 0.4 normal ridge, double-thickness vinyl),
// compression pleats near the inner equator (24 mm, decay 45 mm) and tension puckers along the outer one
// (17 mm, decay 25 mm). Ring (measured): centreline semi-axes 0.55 x 0.412 m, tube 0.40 x 0.272 m, centre 0.119 m.
export const VINYL_GLSL = /* glsl */`
uniform mat4 rtFltInv;
vec3 rtRingLocal(vec3 wp){ return (rtFltInv * vec4(wp, 1.0)).xyz; }
void rtRing(vec3 l, out float s, out float h, out float u, out float L){
  vec2 q = l.xz / vec2(0.55, 0.412); float r = max(length(q), 1e-3); L = length(l.xz);
  s = (r - 1.0) * L / r; h = l.y - 0.119; u = atan(q.y, q.x);
}
float rtInTube(vec3 wp){ float s, h, u, L; rtRing(rtRingLocal(wp), s, h, u, L); return (s / 0.20) * (s / 0.20) + (h / 0.136) * (h / 0.136); }
float rtSeam(vec3 l, out float across, out float radial){
  float s, h, u, L; rtRing(l, s, h, u, L);
  float uq = u - 1.5707963 * floor(u / 1.5707963 + 0.5); float dr = abs(uq) * L;
  radial = dr < abs(h) ? 1.0 : 0.0; across = radial > 0.5 ? uq * L : h;
  return 1.0 - smoothstep(0.0015, 0.0025, min(abs(h), dr));
}
vec3 rtVinylNormal(vec3 wp, vec3 nW){
  vec3 l = rtRingLocal(wp); float s, h, u, L; rtRing(l, s, h, u, L);
  float across, radial; float sm = rtSeam(l, across, radial);
  vec3 tang = normalize(vec3(-l.z, 0.0, l.x) + vec3(1e-5, 0.0, 0.0));
  vec3 acrossDir = radial > 0.5 ? tang : vec3(0.0, 1.0, 0.0);
  vec3 d = acrossDir * (0.4 * sin(clamp(across / 0.002, -1.0, 1.0) * 3.14159) * sm);
  float arc = u * L;
  d += tang * (0.18 * smoothstep(0.0, -0.08, s) * exp(-abs(h) / 0.045) * sin(6.2832 * arc / 0.024));
  d += tang * (0.10 * smoothstep(0.0, 0.08, s) * exp(-abs(h) / 0.025) * sin(6.2832 * arc / 0.017));
  vec3 dW = transpose(mat3(rtFltInv)) * d;
  return normalize(nW + dW - nW * dot(nW, dW));
}`;
const RING_NORMAL = /* glsl */`
      { vec3 nw = normalize((vec4(normal, 0.0) * viewMatrix).xyz); nw = rtVinylNormal(vRtW, nw);
        normal = normalize((viewMatrix * vec4(nw, 0.0)).xyz); }`;
const RING_ALBEDO = /* glsl */`
      { float a, rd; float sm = rtSeam(rtRingLocal(vRtW), a, rd); diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.88 + 0.04, sm); }`;
const NECK_CUT = /* glsl */`
      if (rtInTube(vRtW) < 0.97) discard; // the neck/tail base inside the inflated ring is not seen through the vinyl`;

const COMMON_FRAG = /* glsl */`
varying vec3 vRtW; varying vec3 vRtWN;
uniform float rtTime, rtWaterY, rtFloorY, rtSigmaS, rtCausticOn, rtShadowOn, rtUwShadowOn, rtUwAmbient, rtNight;
uniform vec2 rtPoolHalf, rtShadowTexel; uniform vec3 rtSigmaA, rtSunRefr; uniform int rtPathMode;
uniform sampler2D rtCaustic, rtShadow, rtUwShadow, rtEscape, rtSunTint; uniform vec4 rtCausticRegion;
uniform mat4 rtShadowMat, rtUwShadowMat; uniform vec3 rtEscPos[3]; uniform vec3 rtEscCol[3];
uniform sampler2D rtBounce; uniform vec4 rtBounceRegion, rtGlass, rtGlassA, rtGlassB; uniform vec3 rtBounceDir, rtBounceCol, rtSunW;
uniform vec2 rtGlassY;
bool rtUnder(vec3 p){ return p.y < rtWaterY + 0.003 && abs(p.x) < rtPoolHalf.x + 0.012 && abs(p.z) < rtPoolHalf.y + 0.012; }
// sunlight reflected off the water (relative to the sun's irradiance, beam-normal along rtBounceDir)
vec3 rtBounceTile(float k, vec2 t){ return texture2D(rtBounce, (vec2(mod(k, 3.0), floor(k / 3.0)) + clamp(t, 0.002, 0.998)) / vec2(3.0, 2.0)).rgb; }
vec3 rtBounceAt(vec3 p){
  float h = p.y - rtWaterY;
  vec2 s = p.xz - rtBounceDir.xz * (h / max(rtBounceDir.y, 0.03));
  vec2 t = (s - rtBounceRegion.xy) * rtBounceRegion.zw;
  if (t.x <= 0.0 || t.y <= 0.0 || t.x >= 1.0 || t.y >= 1.0) return vec3(0.0);
  // slices at ${BOUNCE_H.join(', ')} m: the pair around h (slice 1 is just above the deck, so nothing above the deck
  // reads slice 0, which still holds the rays that hit the pool wall below the coping)
  float k = 0.0, f = 0.0;
  ${BOUNCE_H.slice(0, -1).map((v, i) => `if (h >= ${v.toFixed(3)}) { k = ${i}.0; f = clamp((h - ${v.toFixed(3)}) / ${(BOUNCE_H[i + 1] - v).toFixed(3)}, 0.0, 1.0); }`).join('\n  ')}
  return mix(rtBounceTile(k, t), rtBounceTile(k + 1.0, t), f) * (1.0 - smoothstep(7.0, 10.0, h));
}
// the glass of water: does the sun ray from p pass through it (its geometric shadow)? and what it refracts onto the deck
float rtGlassBlock(vec3 p, vec3 L){
  vec2 o = p.xz - rtGlass.xy, d = L.xz;
  float A = dot(d, d), B = dot(o, d), C = dot(o, o) - rtGlass.z * rtGlass.z;
  if (A < 1e-8) return C < 0.0 ? 1.0 : 0.0;
  float disc = B * B - A * C; if (disc < 0.0) return 0.0;
  float sq = sqrt(disc), t0 = max((-B - sq) / A, 0.0), t1 = (-B + sq) / A;
  if (t1 <= 0.0) return 0.0;
  float y0 = p.y + L.y * t0, y1 = p.y + L.y * t1;
  return (max(y0, y1) > rtGlassY.x && min(y0, y1) < rtGlassY.y) ? 1.0 : 0.0;
}
vec3 rtGlassCaustic(vec2 xz){
  vec2 rel = xz - rtGlass.xy;
  vec2 m = vec2((dot(rel, rtGlassA.xy) - rtGlassA.z) * rtGlassA.w, (dot(rel, rtGlassB.xy) - rtGlassB.z) * rtGlassB.w);
  if (m.x < 0.003 || m.y < 0.003 || m.x > 0.997 || m.y > 0.997) return vec3(0.0);
  return texture2D(rtBounce, (vec2(2.0, 1.0) + m) / vec2(3.0, 2.0)).rgb;
}
float rtShadowSample(sampler2D tex, mat4 m, vec3 p, float bias){
  vec4 c = m * vec4(p, 1.0); vec3 s = c.xyz / c.w * 0.5 + 0.5;
  if (s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0 || s.z > 1.0) return 1.0;
  vec2 o = rtShadowTexel * 1.25;
  float sum = step(s.z - bias, texture2D(tex, s.xy).r);
  sum += step(s.z - bias, texture2D(tex, s.xy + vec2( o.x,  o.y * 0.3)).r);
  sum += step(s.z - bias, texture2D(tex, s.xy + vec2(-o.x * 0.3,  o.y)).r);
  sum += step(s.z - bias, texture2D(tex, s.xy + vec2(-o.x, -o.y * 0.3)).r);
  sum += step(s.z - bias, texture2D(tex, s.xy + vec2( o.x * 0.3, -o.y)).r);
  return sum / 5.0;
}
// sunlight that passed through the pink vinyl float: transmittance where this point lies behind the nearest vinyl
vec3 rtTintAt(vec3 p){
  vec4 c = rtShadowMat * vec4(p, 1.0); vec3 s = c.xyz / c.w * 0.5 + 0.5;
  if (s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0 || s.z > 1.0) return vec3(1.0);
  vec4 t = texture2D(rtSunTint, s.xy);
  return s.z > t.a + 0.0006 ? t.rgb : vec3(1.0);
}
void rtSunApply(inout IncidentLight L){
  if (rtUnder(vRtW)) {
    float t = (rtWaterY - vRtW.y) / max(-rtSunRefr.y, 0.05);
    vec3 s = vRtW - rtSunRefr * t;
    vec2 uv = (s.xz - rtCausticRegion.xy) * rtCausticRegion.zw;
    vec3 c = (uv.x > 0.0 && uv.y > 0.0 && uv.x < 1.0 && uv.y < 1.0) ? texture2D(rtCaustic, uv).rgb : vec3(0.0);
    c = mix(vec3(0.85), c, rtCausticOn);
    // floating/above-water occluders are already in the caustic map (masked at each refracted ray's entry point)
    float sh2 = rtUwShadowOn > 0.5 ? rtShadowSample(rtUwShadow, rtUwShadowMat, vRtW + vRtWN * 0.01, 0.0015) : 1.0;
    L.color *= c * sh2;
    L.direction = normalize((viewMatrix * vec4(-rtSunRefr, 0.0)).xyz);
  } else {
    float sh = rtShadowOn > 0.5 ? rtShadowSample(rtShadow, rtShadowMat, vRtW + vRtWN * 0.03, 0.0005) : 1.0;
    #ifdef RT_NOTINT
    L.color *= sh; // the vinyl itself: its own translucency is the RT_TRANSL term, not the light-space tint map
    #else
    L.color *= sh * (rtShadowOn > 0.5 ? rtTintAt(vRtW + vRtWN * 0.01) : vec3(1.0));
    #endif
    if (rtGlass.w > 0.5) { // the glass of water: its shadow, refilled by what it refracts onto the deck
      bool rtDeck = abs(vRtW.y - rtGlassY.x) < 0.012 && vRtWN.y > 0.8;
      vec3 g = vec3(1.0 - rtGlassBlock(rtDeck ? vec3(vRtW.x, rtGlassY.x, vRtW.z) : vRtW + vRtWN * 0.002, rtSunW));
      if (rtDeck) g += rtGlassCaustic(vRtW.xz);
      L.color *= g;
    }
  }
}
// spot lights carry a code in their decay (2 + code/1000): 0 air, 1 underwater lamp, 2..4 escaping-light gobos
vec3 rtSpotGate(float decay, vec3 lposView, vec3 geoPosView){
  int code = int(floor((decay - 2.0) * 1000.0 + 0.5));
  bool uw = rtUnder(vRtW);
  if (code <= 0) return uw ? vec3(0.8) : vec3(1.0);
  if (code == 1) {
    if (!uw) return vec3(0.0);
    return exp(-(rtSigmaA + rtSigmaS) * length(lposView - geoPosView));
  }
  if (uw) return vec3(0.0);
  int k = code - 2;
  vec3 E = k == 0 ? rtEscPos[0] : (k == 1 ? rtEscPos[1] : rtEscPos[2]);
  vec3 col = k == 0 ? rtEscCol[0] : (k == 1 ? rtEscCol[1] : rtEscCol[2]);
  vec3 d = normalize(vRtW - E);
  if (d.y <= 0.0) return vec3(0.0);
  vec2 q = d.xz * sqrt(2.0 / (1.0 + d.y)) * (0.5 / 1.41421356) + 0.5;
  return texture2D(rtEscape, vec2((float(k) + clamp(q.x, 0.002, 0.998)) / 3.0, q.y)).rgb * col;
}
vec3 rtAirGate(){ return rtUnder(vRtW) ? vec3(0.8) : vec3(1.0); }
vec3 rtWaterGate(vec3 lposView, vec3 geoPosView){
  return rtUnder(vRtW) ? exp(-(rtSigmaA + rtSigmaS) * length(lposView - geoPosView)) : vec3(0.0);
}
vec3 rtEscGate(int k, vec3 E, vec3 col){
  if (rtUnder(vRtW)) return vec3(0.0);
  vec3 d = normalize(vRtW - E);
  if (d.y <= 0.0) return vec3(0.0);
  vec2 q = d.xz * sqrt(2.0 / (1.0 + d.y)) * (0.5 / 1.41421356) + 0.5;
  return texture2D(rtEscape, vec2((float(k) + clamp(q.x, 0.002, 0.998)) / 3.0, q.y)).rgb * col;
}
void rtClip(float o, float d, float lo, float hi, inout float t0, inout float t1){
  if (abs(d) < 1e-7) { if (o < lo || o > hi) { t0 = 1.0; t1 = 0.0; } return; }
  float a = (lo - o) / d, b = (hi - o) / d; t0 = max(t0, min(a, b)); t1 = min(t1, max(a, b));
}
float rtWaterLen(vec3 o, vec3 p){
  vec3 d = p - o; float t0 = 0.0, t1 = 1.0;
  rtClip(o.y, d.y, rtFloorY - 0.01, rtWaterY, t0, t1);
  rtClip(o.x, d.x, -rtPoolHalf.x - 0.01, rtPoolHalf.x + 0.01, t0, t1);
  rtClip(o.z, d.z, -rtPoolHalf.y - 0.01, rtPoolHalf.y + 0.01, t0, t1);
  return max(t1 - t0, 0.0) * length(d);
}
vec3 rtHash3(vec3 p){ p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yxz + 33.33); return fract((p.xxy + p.yxx) * p.zyx); }
vec3 rtW3(vec3 n){ vec3 w = pow(abs(n), vec3(4.0)); return w / (w.x + w.y + w.z); }
vec4 rtTri(sampler2D t, vec3 p, vec3 n, float s){
  vec3 w = rtW3(n);
  return texture2D(t, p.zy * s) * w.x + texture2D(t, p.xz * s) * w.y + texture2D(t, p.xy * s) * w.z;
}
vec3 rtTriN(sampler2D t, vec3 p, vec3 n, float s, float k){
  vec3 w = rtW3(n);
  vec3 tx = texture2D(t, p.zy * s).xyz * 2.0 - 1.0, ty = texture2D(t, p.xz * s).xyz * 2.0 - 1.0, tz = texture2D(t, p.xy * s).xyz * 2.0 - 1.0;
  tx.xy *= k; ty.xy *= k; tz.xy *= k;
  tx = vec3(tx.xy + n.zy, abs(tx.z) * n.x);
  ty = vec3(ty.xy + n.xz, abs(ty.z) * n.y);
  tz = vec3(tz.xy + n.xy, abs(tz.z) * n.z);
  return normalize(tx.zyx * w.x + ty.xzy * w.y + tz.xyz * w.z);
}
`;

const TILE_FRAG = /* glsl */`
// 25 mm glass mosaic, 2 mm grout (DESIGN 2.1); per-tile colour from the 3-colour blend, floor uses the 2 lighter
vec2 rtTileUV(vec3 p, vec3 n, out float face){
  if (abs(n.y) > 0.7) { face = 0.0; return p.xz; }
  if (abs(n.x) > abs(n.z)) { face = 1.0 + step(0.0, n.x); return vec2(p.z, p.y); }
  face = 3.0 + step(0.0, n.z); return vec2(p.x, p.y);
}
float rtTileMask; vec3 rtTileH;
vec3 rtTileColor(vec3 p, vec3 n){
  float face; vec2 uv = rtTileUV(p, n, face) / 0.027;
  vec2 cell = floor(uv); vec2 f = fract(uv);
  vec2 e = min(f, 1.0 - f);
  vec2 w = fwidth(uv);
  float gw = 1.0 / 27.0;
  float m = smoothstep(gw - w.x, gw + w.x, e.x) * smoothstep(gw - w.y, gw + w.y, e.y);
  m = mix(m, 1.0 - 2.0 * gw, smoothstep(0.25, 0.6, max(w.x, w.y)));
  rtTileMask = m;
  rtTileH = rtHash3(vec3(cell, face * 17.0 + 3.0));
#ifdef RT_BAND
  vec3 c = vec3(0.018, 0.075, 0.30) * (0.85 + 0.3 * rtTileH.y);
#else
  vec3 c0 = vec3(0.30, 0.55, 0.64), c1 = vec3(0.42, 0.66, 0.72), c2 = vec3(0.62, 0.74, 0.76);
  vec3 c = face < 0.5 ? (rtTileH.x < 0.6 ? c1 : c2) : (rtTileH.x < 0.6 ? c0 : (rtTileH.x < 0.9 ? c1 : c2));
  c *= 0.92 + 0.16 * rtTileH.y;
#endif
  vec3 grout = vec3(0.42, 0.43, 0.41);
  return mix(grout, c, m);
}
`;

const VERT_HEAD = /* glsl */`
varying vec3 vRtW; varying vec3 vRtWN; uniform float rtTime, rtWind;
#ifdef RT_FLEX
uniform vec3 rtFlexBase, rtFlexUp, rtFlexOff;
#endif
vec3 rtWindOffset(vec3 p){
  float a = smoothstep(2.6, 6.0, p.y) * 0.045 * rtWind;
  float ph = p.x * 0.6 + p.z * 0.35;
  vec3 o = a * vec3(sin(rtTime * 1.1 + ph) + 0.4 * sin(rtTime * 2.3 + ph * 1.7), 0.0,
                    0.7 * cos(rtTime * 0.9 + ph * 1.3));
  float f = smoothstep(3.5, 6.5, p.y) * 0.012 * rtWind;
  o += f * vec3(sin(rtTime * 6.0 + p.x * 9.0 + p.z * 7.0), sin(rtTime * 5.0 + p.z * 11.0), cos(rtTime * 7.0 + p.x * 8.0));
  return o;
}
`;

function patchShader(shader, opts) {
  Object.assign(shader.uniforms, U);
  if (opts.extraUniforms) Object.assign(shader.uniforms, opts.extraUniforms);
  let defs = '';
  for (const d of opts.defines || []) defs += `#define ${d}\n`;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\n' + defs + VERT_HEAD)
    .replace('#include <project_vertex>', /* glsl */`
      vec4 rtWp = modelMatrix * vec4(transformed, 1.0);
      #ifdef RT_WIND
      rtWp.xyz += rtWindOffset(rtWp.xyz);
      #endif
      #ifdef RT_FLEX
      { float hh = dot(rtWp.xyz - rtFlexBase, rtFlexUp); float k = smoothstep(0.15, 1.1, hh); rtWp.xyz += rtFlexOff * (k * k); }
      #endif
      vRtW = rtWp.xyz;
      vRtWN = normalize(mat3(modelMatrix) * objectNormal);
      vec4 mvPosition = viewMatrix * rtWp;
      gl_Position = projectionMatrix * mvPosition;`);

  const lights = THREE.ShaderChunk.lights_fragment_begin
    .replace('getSpotLightInfo( spotLight, geometryPosition, directLight );',
      'getSpotLightInfo( spotLight, geometryPosition, directLight );\n' + spotGateGLSL())
    .replace('getDirectionalLightInfo( directionalLight, directLight );',
      'getDirectionalLightInfo( directionalLight, directLight );\n rtSunApply( directLight );')
    .replace('getPointLightInfo( pointLight, geometryPosition, directLight );',
      'getPointLightInfo( pointLight, geometryPosition, directLight );\n directLight.color *= rtUnder( vRtW ) ? 0.0 : 1.0;')
    .replaceAll('RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );',
      `RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
       #ifdef RT_TRANSL
       reflectedLight.directDiffuse += rtTransl * directLight.color * max( 0.0, -dot( geometryNormal, directLight.direction ) ) * RECIPROCAL_PI;
       #endif`);
  if (!lights.includes('Gate') || !lights.includes('rtSunApply')) console.warn('light patch failed');

  let fs = shader.fragmentShader
    .replace('#include <common>', '#include <common>\n' + defs + COMMON_FRAG + (opts.tile ? TILE_FRAG : '') +
      (opts.fragHead || ''))
    .replace('#include <lights_fragment_begin>', lights)
    .replace('#include <lights_fragment_end>', /* glsl */`#include <lights_fragment_end>
      if (rtBounceCol.g > 0.0 && vRtW.y > rtWaterY && !rtUnder(vRtW)) {
        // sunlight bounced off the rippling water (walls, trunks, the undersides of fronds and of the float)
        vec3 rtLb = normalize((viewMatrix * vec4(-rtBounceDir, 0.0)).xyz);
        float rtNb = dot(geometryNormal, rtLb);
        vec3 rtEb = rtBounceAt(vRtW) * rtBounceCol;
        reflectedLight.directDiffuse += rtEb * max(rtNb, 0.0) * BRDF_Lambert(material.diffuseColor);
        #ifdef RT_TRANSL
        reflectedLight.directDiffuse += rtTransl * rtEb * max(-rtNb, 0.0) * RECIPROCAL_PI;
        #endif
      }
      if (rtUnder(vRtW)) {
        vec3 tt = exp(-rtSigmaA * max(rtWaterY - vRtW.y, 0.0) * 1.4) * rtUwAmbient;
        reflectedLight.indirectDiffuse *= tt; reflectedLight.indirectSpecular *= tt;
      }`)
    .replace('#include <lights_physical_fragment>', /* glsl */`#include <lights_physical_fragment>
      if (rtUnder(vRtW)) {
        // glaze/paint against water instead of air: F0 drops ~10x for dielectrics (relative IOR)
        material.specularColor *= mix(0.12, 1.0, metalnessFactor);
        #ifdef USE_CLEARCOAT
        material.clearcoatF0 = vec3(0.004);
        #endif
      }
      #ifdef RT_TILE_ROUGH
        roughnessFactor = mix(0.85, roughnessFactor, rtTileMask);
        material.roughness = max(roughnessFactor, 0.0525);
        #ifdef USE_CLEARCOAT
        material.clearcoat *= rtTileMask;
        #endif
      #endif`)
    .replace('#include <opaque_fragment>', /* glsl */`
      if (rtPathMode == 1) {
        float rtL = rtWaterLen(cameraPosition, vRtW);
        outgoingLight *= exp(-(rtSigmaA + rtSigmaS) * rtL);
      }
      #ifdef RT_BACKT
      if (!gl_FrontFacing) outgoingLight *= rtBackT; // a far wall seen through the near vinyl wall
      #endif
      #include <opaque_fragment>`);
  if (opts.mapCode) fs = fs.replace('#include <map_fragment>', '#include <map_fragment>\n' + opts.mapCode);
  if (opts.colorCode) fs = fs.replace('#include <color_fragment>', opts.colorCode);
  if (opts.normalCode) fs = fs.replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + opts.normalCode);
  if (opts.emissiveCode) fs = fs.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n' + opts.emissiveCode);
  shader.fragmentShader = fs;
}

export function patch(mat, opts = {}) {
  mat.onBeforeCompile = (shader) => patchShader(shader, opts);
  const key = JSON.stringify({ d: opts.defines || [], t: !!opts.tile, m: opts.mapCode || '', c: opts.colorCode || '',
    n: opts.normalCode || '', e: opts.emissiveCode || '', h: opts.fragHead || '' });
  mat.customProgramCacheKey = () => key;
  mat.userData.rt = opts;
  return mat;
}

// ---------------------------------------------------------------- textures
const texCache = {};
let texLoader = null;
export function tex(name, srgb) {
  if (!texLoader) texLoader = new THREE.TextureLoader();
  if (texCache[name]) return texCache[name];
  const t = texLoader.load('assets/tex/' + name);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 4;
  texCache[name] = t;
  return t;
}
// linear mean albedo of each CC0 diffuse map (computed offline, tools/tex_means.py) so tint = library colour / mean
export let TEXMEAN = {};
export function setTexMeans(m) { TEXMEAN = m; }

function triplanar(diff, nor, scale, target, norStr = 1.0) {
  const extra = { rtTexA: { value: diff ? tex(diff, true) : null }, rtTexN: { value: nor ? tex(nor, false) : null },
    rtTexScale: { value: scale }, rtNorStr: { value: norStr }, rtTint: { value: new THREE.Vector3(1, 1, 1) } };
  if (diff) {
    const m = TEXMEAN[diff] || [0.5, 0.5, 0.5];
    extra.rtTint.value.set(target[0] / m[0], target[1] / m[1], target[2] / m[2]);
  }
  return {
    extraUniforms: extra,
    fragHead: 'uniform sampler2D rtTexA, rtTexN; uniform float rtTexScale, rtNorStr; uniform vec3 rtTint;',
    mapCode: diff ? 'diffuseColor.rgb *= rtTri(rtTexA, vRtW, normalize(vRtWN), rtTexScale).rgb * rtTint;' : '',
    normalCode: nor ? `{ vec3 nw = rtTriN(rtTexN, vRtW, normalize(vRtWN), rtTexScale, rtNorStr);
        normal = normalize((viewMatrix * vec4(nw, 0.0)).xyz);
        #ifdef DOUBLE_SIDED
        normal *= faceDirection;
        #endif
      }` : '',
  };
}

// ---------------------------------------------------------------- material table
// colours are linear Rec.709; 'lib' notes the library record or that the value is chosen.
const C = (r, g, b) => new THREE.Color(r, g, b);
export const VINYL_T = new THREE.Vector3(0.45, 0.08, 0.18); // per wall: pigmented pink PVC (Gemini critique 2026-11-20; energy-checked with the albedo)
export const TRANSPARENT = new Set(['ENV_door_glass', 'ENV_lamp_lens_outer', 'ENV_fixture_lens', 'boat_windshield',
  'sub_dome_outer', 'sub_headlight_lens', 'sub_camera_lens']);

export function buildMaterial(name, glbMat) {
  const n = name.replace(/__rt$/, '');
  const std = (p) => new THREE.MeshStandardMaterial(p);
  const phys = (p) => new THREE.MeshPhysicalMaterial(p);
  let m, o = {};
  switch (n) {
    case 'ENV_tile':
    case 'ENV_band': {
      m = phys({ color: 0xffffff, roughness: 0.45, clearcoat: 1, clearcoatRoughness: 0.02, ior: 1.5 });
      o = { tile: true, defines: n === 'ENV_band' ? ['RT_BAND', 'RT_TILE_ROUGH'] : ['RT_TILE_ROUGH'],
        mapCode: 'diffuseColor.rgb = rtTileColor(vRtW, normalize(vRtWN));',
        normalCode: `{ vec3 nw = normalize(vRtWN);
            vec3 tilt = (rtTileH - 0.5) * 0.05 * rtTileMask; nw = normalize(nw + tilt - nw * dot(tilt, nw));
            normal = normalize((viewMatrix * vec4(nw, 0.0)).xyz); }` };
      break;
    }
    case 'ENV_mortar': m = std({ color: C(0.42, 0.42, 0.40), roughness: 0.85 }); break;
    case 'ENV_deck': m = std({ roughness: 0.8 }); o = triplanar('concrete_diff.jpg', 'concrete_nor.jpg', 1 / 1.8, [0.30, 0.29, 0.27], 0.9); break;
    case 'ENV_coping': case 'ENV_curb': case 'ENV_wall_cap':
      m = std({ roughness: 0.7 }); o = triplanar('concrete_diff.jpg', 'concrete_nor.jpg', 1 / 1.8, [0.46, 0.43, 0.38], 0.8); break;
    case 'ENV_stucco_wall': case 'ENV_stucco_house':
      m = std({ roughness: 0.88 }); o = triplanar('stucco_diff.jpg', 'stucco_nor.jpg', 1 / 1.8, [0.64, 0.615, 0.58], 1.0); break;
    case 'ENV_mulch': m = std({ roughness: 0.88 }); o = triplanar('mulch_diff.jpg', null, 1 / 2.0, [0.20, 0.13, 0.07]); break;
    case 'ENV_soil': m = std({ color: C(0.06, 0.045, 0.03), roughness: 0.95 }); break;
    case 'ENV_deck_sand': m = std({ color: C(0.475, 0.423, 0.358), roughness: 0.8 }); break;
    case 'ENV_dry_leaflet': m = std({ color: C(0.205, 0.138, 0.06), roughness: 0.6, side: THREE.DoubleSide }); o = { defines: ['RT_TRANSL'], extraUniforms: { rtTransl: { value: new THREE.Vector3(0.1, 0.07, 0.03) } }, fragHead: 'uniform vec3 rtTransl;' }; break;
    case 'ENV_abs_white': case 'ENV_abs_white_uw': case 'ENV_lamp_board':
      m = phys({ color: C(0.78, 0.77, 0.74), roughness: 0.3, clearcoat: 0.25, clearcoatRoughness: 0.05 }); break;
    case 'ENV_sump_dark': case 'ENV_rubber': case 'boat_rubber': case 'flamingo_valve_rubber': case 'sub_camera_rubber':
      m = std({ color: C(0.018, 0.018, 0.02), roughness: 0.5 }); break;
    case 'ENV_ladder_rail': case 'ENV_lamp_ring':
      m = std({ color: C(0.548, 0.530, 0.508), metalness: 1, roughness: 0.08 }); break;
    case 'ENV_lamp_reflector': m = std({ color: C(0.907, 0.916, 0.922), metalness: 1, roughness: 0.05 }); break;
    case 'ENV_lamp_housing': case 'ENV_fixture_housing': case 'ENV_gutter': case 'ENV_door_frame': case 'boat_deck':
    case 'sub_bulkhead': case 'flamingo_vinyl_black':
      m = std({ color: C(0.032, 0.037, 0.042), roughness: n === 'ENV_door_frame' ? 0.35 : 0.4 }); break;
    case 'ENV_fascia': m = std({ color: C(0.80, 0.77, 0.70), roughness: 0.35 }); break;
    case 'ENV_roof': m = std({ color: C(0.058, 0.054, 0.048), roughness: 0.8 }); break;
    case 'ENV_room_paint': m = std({ color: C(0.72, 0.70, 0.66), roughness: 0.6 }); break;
    case 'ENV_room_floor': m = std({ color: C(0.40, 0.25, 0.11), roughness: 0.6 }); break;
    case 'ENV_curtain': m = std({ color: C(0.62, 0.60, 0.56), roughness: 0.9, side: THREE.DoubleSide }); break;
    case 'ENV_hedge_twig': m = std({ color: C(0.10, 0.075, 0.05), roughness: 0.7 }); break;
    case 'ENV_hedge_core': m = std({ color: C(0.016, 0.018, 0.008), roughness: 0.9 }); break;
    case 'ENV_bollard_diffuser':
      m = std({ color: C(0.9, 0.9, 0.9), roughness: 0.4, emissive: C(1, 0.62, 0.33), emissiveIntensity: 0 }); m.userData.glow = 'path'; break;
    case 'ENV_hedge_leaf':
    case 'PALM_leaf': case 'PALM_dead': {
      const dead = n === 'PALM_dead';
      const base = n === 'ENV_hedge_leaf' ? [0.070, 0.105, 0.030] : dead ? [0.30, 0.22, 0.12] : [0.075, 0.115, 0.034];
      m = std({ color: C(...base), roughness: dead ? 0.6 : 0.45, side: THREE.DoubleSide, vertexColors: true });
      o = { defines: ['RT_TRANSL'].concat(n.startsWith('PALM') ? ['RT_WIND'] : []),
        extraUniforms: { rtTransl: { value: dead ? new THREE.Vector3(0.10, 0.07, 0.03) : new THREE.Vector3(0.067, 0.087, 0.026) } },
        fragHead: 'uniform vec3 rtTransl;',
        colorCode: /* glsl */`
          #if defined( USE_COLOR_ALPHA ) || defined( USE_COLOR )
          { vec3 vc = vColor.rgb;
            float val = 0.88 + 0.24 * vc.r; float hue = (vc.g - 0.5) * 0.12;
            vec3 c = diffuseColor.rgb * val; c.r *= 1.0 + hue * 1.5; c.b *= 1.0 - hue;
            ${n === 'PALM_leaf' ? 'c = mix(c, vec3(0.30, 0.22, 0.12) * val, vc.b * 0.85);' : ''}
            diffuseColor.rgb = c; }
          #endif` };
      break;
    }
    case 'PALM_rachis': m = std({ color: C(0.155, 0.124, 0.049), roughness: 0.6 }); o = { defines: ['RT_WIND'] }; break;
    case 'PALM_trunk': m = std({ roughness: 0.85 }); o = triplanar('bark_diff.jpg', 'bark_nor.jpg', 2.0, [0.42, 0.40, 0.36], 1.0); o.defines = ['RT_WIND']; break;
    case 'PALM_sheath': m = std({ roughness: 0.93 }); o = triplanar('bark_diff.jpg', 'bark_nor.jpg', 3.0, [0.22, 0.16, 0.10], 1.0); o.defines = ['RT_WIND']; break;
    case 'flamingo_vinyl': case 'flamingo_vinyl_neck':
      // the part below the waterline (seen through the water): drawn with the opaque pass, clipped at the waterline
      m = phys({ color: C(0.70, 0.14, 0.27), roughness: 0.2, clearcoat: 0.25, clearcoatRoughness: 0.04, ior: 1.5, side: THREE.DoubleSide });
      o = { defines: ['RT_TRANSL', 'RT_NOTINT'], extraUniforms: { rtTransl: { value: new THREE.Vector3(0.45, 0.10, 0.20) } }, fragHead: 'uniform vec3 rtTransl;' + VINYL_GLSL };
      if (n === 'flamingo_vinyl') { o.normalCode = RING_NORMAL; o.mapCode = RING_ALBEDO; } else o.mapCode = NECK_CUT;
      break;
    case 'flamingo_vinyl_clear': case 'flamingo_vinyl_neck_clear':
      // translucent pink PVC above the water, drawn in two passes that need no sorting: the scene behind is first
      // multiplied by the vinyl's transmittance (main.js, one factor per wall crossed), then this adds what the
      // vinyl itself sends to the eye: its glossy reflection of the live probe (yard, house, water) and the light
      // scattered in the dyed film (diffuse albedo below; chosen, ~0.25 mm dyed vinyl), plus a backlit glow
      m = phys({ color: C(0.45, 0.09, 0.18), roughness: 0.25, clearcoat: 0.7, clearcoatRoughness: 0.075, ior: 1.54,
        specularIntensity: 1.0, transparent: true, opacity: 1.0, blending: THREE.AdditiveBlending, depthWrite: false,
        side: THREE.DoubleSide });
      o = { defines: ['RT_TRANSL', 'RT_BACKT', 'RT_NOTINT'], extraUniforms: { rtTransl: { value: new THREE.Vector3(0.35, 0.06, 0.14) }, rtBackT: { value: VINYL_T } },
        fragHead: 'uniform vec3 rtTransl, rtBackT;' + VINYL_GLSL };
      if (n === 'flamingo_vinyl_clear') { o.normalCode = RING_NORMAL; o.mapCode = RING_ALBEDO; } else o.mapCode = NECK_CUT;
      break;
    case 'flamingo_vinyl_white': m = phys({ color: C(0.78, 0.77, 0.74), roughness: 0.2, clearcoat: 0.25, clearcoatRoughness: 0.04 }); break;
    case 'boat_hull_paint':
      m = phys({ color: C(0.55, 0.02, 0.015), roughness: 0.19, clearcoat: 1, clearcoatRoughness: 0.025 });
      o = { extraUniforms: { rtPropInv: { value: new THREE.Matrix4() } }, fragHead: 'uniform mat4 rtPropInv;',
        // 25 mm white stripe (chosen colour 0.70), object-space mask from build_props.add_stripe
        mapCode: /* glsl */`{ vec3 lp = (rtPropInv * vec4(vRtW, 1.0)).xyz; vec3 ln = normalize(mat3(rtPropInv) * normalize(vRtWN));
          float zc = 0.017 + 0.012 * (lp.x + 0.305) / 0.61;
          float band = clamp((0.0127 - abs(lp.y - zc)) / 0.0004, 0.0, 1.0);
          float side = clamp((abs(ln.z) - 0.70) * 10.0, 0.0, 1.0);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.70, 0.70, 0.68), band * side); }` };
      m.userData.propInv = 'rcboat';
      break;
    case 'boat_chrome': case 'sub_chrome': case 'sub_screw_steel': case 'sub_led_reflector':
      m = std({ color: C(0.551, 0.556, 0.553), metalness: 1, roughness: 0.04 }); break;
    case 'boat_prop_brass': case 'sub_prop_brass': m = std({ color: C(0.91, 0.78, 0.42), metalness: 1, roughness: 0.12 }); break;
    case 'sub_hull_paint': m = phys({ color: C(0.88, 0.50, 0.03), roughness: 0.07, clearcoat: 1, clearcoatRoughness: 0.06 }); break;
    case 'ENV_door_glass':
      m = phys({ color: C(0.02, 0.02, 0.02), roughness: 0.0, transparent: true, opacity: 0.55, depthWrite: false }); break;
    case 'ENV_lamp_lens_outer': case 'ENV_fixture_lens': case 'sub_headlight_lens': case 'sub_camera_lens':
      m = std({ color: C(0.9, 0.9, 0.9), roughness: 0.02, transparent: true, opacity: 0.35, depthWrite: false,
        emissive: C(1, 1, 1), emissiveIntensity: 0 });
      m.userData.baseOpacity = 0.35;
      m.userData.glow = n === 'ENV_lamp_lens_outer' ? 'pool' : n === 'ENV_fixture_lens' ? 'uplight' : n === 'sub_headlight_lens' ? 'sub' : null;
      break;
    case 'boat_windshield': case 'sub_dome_outer':
      m = phys({ color: C(0.95, 0.95, 0.95), roughness: 0.0, transparent: true, opacity: 0.18, depthWrite: false }); break;
    default:
      if (glbMat && glbMat.map) {
        // Poly Haven plant models keep their own CC0 textures
        m = glbMat;
        m.roughness = Math.max(m.roughness ?? 0.6, 0.35);
        if (m.transparent || m.alphaTest > 0 || (m.alphaMap)) { m.alphaTest = 0.5; m.transparent = false; }
        m.side = THREE.DoubleSide;
        o = { defines: ['RT_TRANSL'], extraUniforms: { rtTransl: { value: new THREE.Vector3(0.05, 0.07, 0.02) } }, fragHead: 'uniform vec3 rtTransl;' };
      } else {
        m = std({ color: glbMat && glbMat.color ? glbMat.color : C(0.5, 0.5, 0.5), roughness: 0.6 });
        console.warn('material fallback', n);
      }
  }
  m.name = n;
  if (n.startsWith('flamingo')) {
    o.defines = (o.defines || []).concat(['RT_FLEX']);
    o.extraUniforms = Object.assign({}, o.extraUniforms || {}, FLEX);
  }
  patch(m, o);
  return m;
}

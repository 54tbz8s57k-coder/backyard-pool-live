// Water: height-field simulation + analytic wind chop, sun caustics (light-space photon splat through the
// simulated surface), escaping-light angular maps for the underwater lamps, surface shading, volumetric beams.
// Three.js world: x = Blender x, y = Blender z (up), z = -Blender y. Pool interior x in [-2.75, 2.75],
// z in [-1.5, 1.5], floor y = -1.45, still water y = -0.12.
import * as THREE from 'three';

export const POOL = { hx: 2.75, hz: 1.5, floorY: -1.45, waterY: -0.12, sx: 5.51, sz: 3.01 };
export const N_WATER = 1.3334;
// measured pure-water absorption (DESIGN 3.2), 1/m, Rec.709 channels
export const SIGMA_A = new THREE.Vector3(0.310, 0.0472, 0.00023);

const FS_VERT = /* glsl */`varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
export const MAXSRC = 48; // ripple sources per frame (jets, float, boat, ball, pebbles, touch, rain, spray)
// water-bounce atlas: 3 x 2 tiles; tiles 0-4 = reflected-sun slices above the water, tile 5 = the glass's caustic
// slice 1 sits just above the deck (water 0.12 m below it): from there up only rays leaving the pool opening count
export const BOUNCE_H = [0.06, 0.125, 0.7, 2.0, 4.5];
// sun visibility at a point (depth shadow, 3x3) and its tint through translucent vinyl, in the sun's light space
const SUNVIS = /* glsl */`
        vec3 sunTint(vec3 p){
          if (shadowOn < 0.5) return vec3(1.0);
          vec4 c = shadowMat * vec4(p, 1.0); vec3 q = c.xyz / c.w * 0.5 + 0.5;
          if (q.x < 0.0 || q.y < 0.0 || q.x > 1.0 || q.y > 1.0 || q.z > 1.0) return vec3(1.0);
          vec4 t = texture2D(tTint, q.xy); return q.z > t.a + 0.0006 ? t.rgb : vec3(1.0);
        }
        float sunVis(vec3 p){
          if (shadowOn < 0.5) return 1.0;
          vec4 c = shadowMat * vec4(p, 1.0); vec3 q = c.xyz / c.w * 0.5 + 0.5;
          if (q.x < 0.0 || q.y < 0.0 || q.x > 1.0 || q.y > 1.0 || q.z > 1.0) return 1.0;
          float v = 0.0;
          for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++)
            v += step(q.z - 0.0006, texture2D(tShadow, q.xy + vec2(float(i), float(j)) * shadowTexel * 1.2).r);
          return v / 9.0;
        }`;

function rt(w, h, opts = {}) {
  return new THREE.WebGLRenderTarget(w, h, Object.assign({
    type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping }, opts));
}

function gridGeometry(nx, nz) {
  const g = new THREE.BufferGeometry();
  const pos = new Float32Array(nx * nz * 3);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = (j * nx + i) * 3; pos[k] = i / (nx - 1); pos[k + 1] = j / (nz - 1); pos[k + 2] = 0;
  }
  const idx = new Uint32Array((nx - 1) * (nz - 1) * 6);
  let t = 0;
  for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
    idx[t++] = a; idx[t++] = c; idx[t++] = b; idx[t++] = b; idx[t++] = c; idx[t++] = d;
  }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 1e4);
  return g;
}

// ---------------------------------------------------------------- wind chop spectrum (r1 design: log-normal band
// around 0.17 m, 1.6 mm rms, plus a capillary tail; total rms slope ~0.07). Deterministic seed.
function makeWaves(n, seed = 7) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const waves = [];
  const wind = -0.35; // wind direction (rad, three x-z plane)
  for (let i = 0; i < n; i++) {
    const chop = i < n * 0.6;
    const lam = chop ? Math.exp(Math.log(0.17) + 0.45 * (rnd() * 2 - 1) * 1.6) : 0.035 + 0.06 * rnd();
    const k = 2 * Math.PI / lam;
    const omega = Math.sqrt(9.81 * k + 7.28e-5 * k * k * k);
    const dir = wind + (rnd() * 2 - 1) * (chop ? 0.9 : 1.6);
    waves.push({ kx: k * Math.cos(dir), kz: k * Math.sin(dir), k, omega, phase: rnd() * 6.283, chop, a: 1,
      mod: 0.05 + 0.1 * rnd(), modPh: rnd() * 6.283 });
  }
  // normalise: chop band 1.6 mm rms height; tail brings rms slope to 0.07
  const chopW = waves.filter(w => w.chop), tail = waves.filter(w => !w.chop);
  const aChop = 0.0016 * Math.sqrt(2 / chopW.length);
  chopW.forEach(w => (w.a = aChop));
  const s2chop = chopW.reduce((acc, w) => acc + (w.a * w.k) ** 2 / 2, 0);
  const s2tail = Math.max(0.07 ** 2 - s2chop, 0.0004);
  const aTailK = Math.sqrt(2 * s2tail / tail.length);
  tail.forEach(w => (w.a = aTailK / w.k));
  return waves;
}

export class Water {
  constructor(renderer, q, U) {
    this.r = renderer; this.q = q; this.U = U;
    this.time = 0; this.acc = 0;
    this.fsScene = new THREE.Scene();
    this.fsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.fsQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    this.fsQuad.frustumCulled = false;
    this.fsScene.add(this.fsQuad);
    this.waves = makeWaves(q.waves);
    this.sources = []; this.pending = [];
    this.build();
  }

  build() {
    const q = this.q;
    const nx = q.sim, nz = Math.round(q.sim * POOL.sz / POOL.sx);
    this.simSize = [nx, nz];
    const nearest = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
    this.simA = rt(nx, nz, nearest); this.simB = rt(nx, nz, nearest);
    this.height = rt(nx, nz);
    this.heightSim = rt(nx, nz);
    for (const t of [this.simA, this.simB]) { this.r.setRenderTarget(t); this.r.setClearColor(0x000000, 0); this.r.clear(); }
    this.r.setRenderTarget(null);

    this.simMat = new THREE.ShaderMaterial({
      vertexShader: FS_VERT,
      uniforms: { tPrev: { value: null }, texel: { value: new THREE.Vector2(1 / nx, 1 / nz) }, c2: { value: 0.2 },
        damp: { value: 0.996 }, size: { value: new THREE.Vector2(POOL.sx, POOL.sz) },
        src: { value: Array.from({ length: MAXSRC }, () => new THREE.Vector4()) }, nsrc: { value: 0 } },
      defines: { MAXSRC },
      fragmentShader: /* glsl */`
        uniform sampler2D tPrev; uniform vec2 texel; uniform float c2, damp; uniform vec2 size;
        uniform vec4 src[MAXSRC]; uniform int nsrc; varying vec2 vUv;
        void main(){
          vec2 s = texture2D(tPrev, vUv).rg;
          float hl = texture2D(tPrev, vUv - vec2(texel.x, 0.)).r, hr = texture2D(tPrev, vUv + vec2(texel.x, 0.)).r;
          float hd = texture2D(tPrev, vUv - vec2(0., texel.y)).r, hu = texture2D(tPrev, vUv + vec2(0., texel.y)).r;
          // reflecting walls: mirror the missing neighbour
          if (vUv.x - texel.x < 0.) hl = s.r; if (vUv.x + texel.x > 1.) hr = s.r;
          if (vUv.y - texel.y < 0.) hd = s.r; if (vUv.y + texel.y > 1.) hu = s.r;
          float lap = hl + hr + hd + hu - 4.0 * s.r;
          float hn = s.r + (s.r - s.g) * damp + c2 * lap;
          hn *= 0.9997;
          vec2 p = (vUv - 0.5) * size;
          for (int i = 0; i < MAXSRC; i++) { if (i >= nsrc) break;
            vec2 d = p - src[i].xy; hn += src[i].w * exp(-dot(d, d) / (src[i].z * src[i].z)); }
          gl_FragColor = vec4(hn, s.r, 0., 1.);
        }` });

    const NW = this.waves.length;
    this.composeMat = new THREE.ShaderMaterial({
      vertexShader: FS_VERT,
      defines: { NW },
      uniforms: { tSim: { value: null }, texel: { value: new THREE.Vector2(1 / nx, 1 / nz) },
        size: { value: new THREE.Vector2(POOL.sx, POOL.sz) }, time: { value: 0 }, gain: { value: 1 }, ambOn: { value: 1 },
        flt: { value: new THREE.Vector4(0, 0, 0, 0) },
        wk: { value: this.waves.map(w => new THREE.Vector4(w.kx, w.kz, w.omega, w.a)) },
        wp: { value: this.waves.map(w => new THREE.Vector4(w.phase, w.mod, w.modPh, 0)) } },
      fragmentShader: /* glsl */`
        uniform sampler2D tSim; uniform vec2 texel, size; uniform float time, gain, ambOn; uniform vec4 wk[NW]; uniform vec4 wp[NW];
        uniform vec4 flt; // floating ring: centre x, z, yaw, on
        varying vec2 vUv;
        // The float's weight on the water (measured ring: centreline semi-axes 0.55 x 0.41 m, tube 0.40 m wide x 0.27 m
        // tall, 1.7 cm draft). Under the tube the light enters the water through the tube's curved bottom (a weak
        // lens, edge slope ~0.4); around it the surface is pulled down into a shallow depression (2 mm, widened to
        // the grid: the real capillary meniscus is ~3 mm wide). full = 0: the visible surface (tube bottom hidden).
        float fltH(vec2 p, float full){
          if (flt.w < 0.5) return 0.0;
          vec2 d = p - flt.xy; float c = cos(flt.z), s = sin(flt.z);
          vec2 l = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
          float r = length(l / vec2(0.55, 0.412)), L = length(l);
          if (r < 0.3) return 0.0; // the open hole
          float a = abs((r - 1.0) * L / max(r, 1e-3));
          const float se = 0.097;
          if (a < se) { float q = a / 0.20; return full > 0.5 ? 0.119 - 0.136 * sqrt(max(1.0 - q * q, 0.0)) - 0.002 : -0.002; }
          return -0.002 * exp(-(a - se) / 0.018);
        }
        void main(){
          vec2 p = (vUv - 0.5) * size;
          float h = texture2D(tSim, vUv).r;
          float hx = (texture2D(tSim, vUv + vec2(texel.x, 0.)).r - texture2D(tSim, vUv - vec2(texel.x, 0.)).r) / (2.0 * texel.x * size.x);
          float hz = (texture2D(tSim, vUv + vec2(0., texel.y)).r - texture2D(tSim, vUv - vec2(0., texel.y)).r) / (2.0 * texel.y * size.y);
          for (int i = 0; i < NW; i++) { if (ambOn < 0.5) break;
            vec4 w = wk[i]; vec4 q = wp[i];
            float amp = w.w * gain * (1.0 + 0.35 * sin(q.y * time + q.z + 0.4 * dot(p, vec2(0.7, -0.5))));
            float a = dot(w.xy, p) - w.z * time + q.x;
            float sa = sin(a), ca = cos(a);
            h += amp * sa; hx += amp * w.x * ca; hz += amp * w.y * ca;
          }
          if (flt.w > 0.5) {
            float full = 1.0 - ambOn, e = 0.004;
            h += fltH(p, full);
            hx += (fltH(p + vec2(e, 0.0), full) - fltH(p - vec2(e, 0.0), full)) / (2.0 * e);
            hz += (fltH(p + vec2(0.0, e), full) - fltH(p - vec2(0.0, e), full)) / (2.0 * e);
          }
          gl_FragColor = vec4(h, hx, hz, 1.0);
        }` });

    // ---------------- caustics (sun or moon)
    const cx = q.causticRes, cz = Math.round(q.causticRes * 0.75);
    this.caustic = rt(cx, cz);
    const mx = 1.7, mz = 1.7; // margins: back-projected wall points land up to ~1.5 m outside the pool at low sun
    this.causticRegion = new THREE.Vector4(-POOL.hx - mx, -POOL.hz - mz, 1 / (2 * (POOL.hx + mx)), 1 / (2 * (POOL.hz + mz)));
    const gnx = q.causticGrid, gnz = Math.round(q.causticGrid * POOL.sz / POOL.sx);
    this.grid = gridGeometry(gnx, gnz);
    const cu = this.composeMat.uniforms;
    const common = {
      wk: cu.wk, wp: cu.wp, time: cu.time, gain: cu.gain,
      tH: { value: this.heightSim.texture }, size: { value: new THREE.Vector2(POOL.sx, POOL.sz) },
      waterY: { value: POOL.waterY }, sigA: { value: SIGMA_A.clone() }, sigS: { value: 0 } };
    const AMB = /* glsl */`
      uniform vec4 wk[${NW}]; uniform vec4 wp[${NW}]; uniform float time, gain;
      // exact wind-chop height and slopes (same sum as the compose pass): smooth normals for the caustic splats
      vec3 ambient(vec2 p){
        vec3 r = vec3(0.0);
        for (int i = 0; i < ${NW}; i++) {
          vec4 w = wk[i]; vec4 q = wp[i];
          float amp = w.w * gain * (1.0 + 0.35 * sin(q.y * time + q.z + 0.4 * dot(p, vec2(0.7, -0.5))));
          float a = dot(w.xy, p) - w.z * time + q.x;
          float ca = cos(a);
          r += vec3(amp * sin(a), amp * w.x * ca, amp * w.y * ca);
        }
        return r;
      }`;
    const HITBOX = AMB + /* glsl */`
      float hitBox(vec3 P, vec3 r){
        float t = 1e3;
        if (r.y < 0.) t = min(t, (${POOL.floorY.toFixed(3)} - P.y) / r.y);
        if (r.x > 0.) t = min(t, (${POOL.hx.toFixed(3)} - P.x) / r.x); if (r.x < 0.) t = min(t, (${(-POOL.hx).toFixed(3)} - P.x) / r.x);
        if (r.z > 0.) t = min(t, (${POOL.hz.toFixed(3)} - P.z) / r.z); if (r.z < 0.) t = min(t, (${(-POOL.hz).toFixed(3)} - P.z) / r.z);
        return max(t, 0.);
      }
      float fresnelT(float ci, float n1, float n2){
        float eta = n1 / n2; float st2 = eta * eta * (1.0 - ci * ci); if (st2 >= 1.0) return 0.0;
        float ct = sqrt(1.0 - st2);
        float rs = (n1 * ci - n2 * ct) / (n1 * ci + n2 * ct); float rp = (n1 * ct - n2 * ci) / (n1 * ct + n2 * ci);
        return 1.0 - 0.5 * (rs * rs + rp * rp);
      }`;
    this.causticMat = new THREE.ShaderMaterial({
      uniforms: Object.assign({}, common, { sunDir: { value: new THREE.Vector3(0, 1, 0) },
        r0: { value: new THREE.Vector3(0, -1, 0) }, region: { value: this.causticRegion },
        tShadow: this.U.rtShadow, shadowMat: this.U.rtShadowMat, shadowOn: this.U.rtShadowOn, shadowTexel: this.U.rtShadowTexel, tTint: this.U.rtSunTint }),
      side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false,
      vertexShader: /* glsl */`
        uniform sampler2D tH; uniform vec2 size; uniform float waterY; uniform vec3 sunDir, r0, sigA; uniform float sigS; uniform vec4 region;
        uniform sampler2D tShadow, tTint; uniform mat4 shadowMat; uniform float shadowOn; uniform vec2 shadowTexel;
        varying vec2 vOld, vNew; varying vec3 vVal;
        ${SUNVIS}
        ${HITBOX}
        void main(){
          vec2 uv = position.xy;
          vec4 H = texture2D(tH, uv);
          vec2 xz = vec2((uv.x - 0.5) * size.x, (uv.y - 0.5) * size.y);
          H.rgb += ambient(xz);
          vec3 P = vec3(xz.x, waterY + H.r, xz.y);
          vec3 N = normalize(vec3(-H.g, 1.0, -H.b));
          vec3 r = refract(-sunDir, N, 1.0 / ${N_WATER.toFixed(4)});
          float T = fresnelT(max(dot(sunDir, N), 0.0), 1.0, ${N_WATER.toFixed(4)});
          float t = hitBox(P, r);
          vec3 q = P + r * t;
          vec3 s = q + r0 * ((waterY - q.y) / r0.y);
          vOld = P.xz; vNew = s.xz;
          // flux through the tilted facet, re-expressed as beam-normal irradiance along r0 at the receiver
          float flux = max(dot(sunDir, N), 0.0) / max(N.y * -r0.y, 1e-3);
          vVal = T * flux * exp(-(sigA + sigS) * t) * sunVis(vec3(P.x, waterY + 0.01, P.z)) * sunTint(vec3(P.x, waterY + 0.01, P.z));
          gl_Position = vec4((s.xz - region.xy) * region.zw * 2.0 - 1.0, 0.0, 1.0);
        }`,
      fragmentShader: /* glsl */`
        varying vec2 vOld, vNew; varying vec3 vVal;
        void main(){
          vec2 ox = dFdx(vOld), oy = dFdy(vOld), nx = dFdx(vNew), ny = dFdy(vNew);
          float a0 = abs(ox.x * oy.y - ox.y * oy.x), a1 = abs(nx.x * ny.y - nx.y * ny.x);
          gl_FragColor = vec4(vVal * min(a0 / max(a1, 1e-14), 60.0), 1.0);
        }` });
    this.causticMesh = new THREE.Mesh(this.grid, this.causticMat);
    this.causticMesh.frustumCulled = false;
    this.causticScene = new THREE.Scene(); this.causticScene.add(this.causticMesh);

    // ---------------- water-bounce light: the sun reflected by the rippled surface onto the walls, trunks and fronds.
    // Five horizontal slices above the water (BOUNCE_H). For each, every surface facet's reflected beam is splatted
    // where it crosses that height, indexed by the crossing point back-projected along the mean reflected direction
    // onto the water plane, so a receiver at any height looks it up with one back-projection and interpolates
    // between the two slices around it. Value: beam-normal irradiance relative to the sun (Fresnel R, flux, the
    // sun's shadow and the vinyl tint on the water). Rays that hit the pool wall below the deck are dropped above it.
    const bx = q.causticRes <= 512 ? 256 : 384, bz = Math.round(bx * 0.625);
    this.bounce = rt(bx * 3, bz * 2); this.bounceTmp = rt(bx * 3, bz * 2);
    const bm = 0.9;
    this.bounceRegion = new THREE.Vector4(-POOL.hx - bm, -POOL.hz - bm, 1 / (2 * (POOL.hx + bm)), 1 / (2 * (POOL.hz + bm)));
    this.bounceMat = new THREE.ShaderMaterial({
      uniforms: { tH: { value: this.height.texture }, size: common.size, waterY: common.waterY,
        sunDir: { value: new THREE.Vector3(0, 1, 0) }, rb: { value: new THREE.Vector3(0, 1, 0) }, region: { value: this.bounceRegion },
        Hs: { value: 0 }, tile: { value: 0 }, deckY: { value: 0 }, flt: cu.flt,
        tShadow: this.U.rtShadow, shadowMat: this.U.rtShadowMat, shadowOn: this.U.rtShadowOn, shadowTexel: this.U.rtShadowTexel, tTint: this.U.rtSunTint },
      side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false,
      vertexShader: /* glsl */`
        uniform sampler2D tH, tShadow, tTint; uniform vec2 size, shadowTexel; uniform float waterY, Hs, tile, deckY, shadowOn;
        uniform vec3 sunDir, rb; uniform vec4 region, flt; uniform mat4 shadowMat;
        varying vec2 vOld, vNew, vT; varying vec3 vVal; varying float vBad;
        ${SUNVIS}
        float fresnelR(float ci, float n1, float n2){
          float eta = n1 / n2; float st2 = eta * eta * (1.0 - ci * ci); if (st2 >= 1.0) return 1.0;
          float ct = sqrt(1.0 - st2);
          float rs = (n1 * ci - n2 * ct) / (n1 * ci + n2 * ct); float rp = (n1 * ct - n2 * ci) / (n1 * ct + n2 * ci);
          return 0.5 * (rs * rs + rp * rp);
        }
        void main(){
          vec2 uv = position.xy;
          vec4 H = texture2D(tH, uv);
          vec2 xz = (uv - 0.5) * size;
          vec3 P = vec3(xz.x, waterY + H.r, xz.y);
          vec3 N = normalize(vec3(-H.g, 1.0, -H.b));
          float ci = dot(sunDir, N);
          vec3 r = reflect(-sunDir, N);
          vBad = (ci <= 0.0 || r.y < 0.03) ? 1.0 : 0.0;
          // above the deck, a ray must leave through the pool's opening (else it lit the wall above the water)
          if (Hs > deckY - waterY) { vec3 e = P + r * ((deckY - P.y) / max(r.y, 0.03));
            if (abs(e.x) > ${POOL.hx.toFixed(3)} || abs(e.z) > ${POOL.hz.toFixed(3)}) vBad = 1.0; }
          if (flt.w > 0.5) { // no free surface under the float's tube
            vec2 d = P.xz - flt.xy; float c = cos(flt.z), s = sin(flt.z);
            vec2 l = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
            float rr = max(length(l / vec2(0.55, 0.412)), 1e-3);
            if (rr > 0.3 && abs((rr - 1.0) * length(l) / rr) < 0.10) vBad = 1.0;
          }
          vec3 q = P + r * ((waterY + Hs - P.y) / max(r.y, 0.03));
          vec2 s = q.xz - rb.xz * (Hs / rb.y);
          vOld = P.xz; vNew = s;
          float R = fresnelR(max(ci, 1e-3), 1.0, ${N_WATER.toFixed(4)});
          vec3 Pv = vec3(P.x, waterY + 0.01, P.z);
          vVal = R * max(ci, 0.0) / max(N.y * rb.y, 1e-3) * sunVis(Pv) * sunTint(Pv);
          vT = (s - region.xy) * region.zw;
          vec2 o = vec2(mod(tile, 3.0), floor(tile / 3.0));
          gl_Position = vec4(((o + vT) / vec2(3.0, 2.0)) * 2.0 - 1.0, 0.0, 1.0);
        }`,
      fragmentShader: /* glsl */`
        varying vec2 vOld, vNew, vT; varying vec3 vVal; varying float vBad;
        void main(){
          vec2 ox = dFdx(vOld), oy = dFdy(vOld), nx = dFdx(vNew), ny = dFdy(vNew); // before any discard
          if (vBad > 0.001 || vT.x < 0.0 || vT.y < 0.0 || vT.x > 1.0 || vT.y > 1.0) discard;
          float a0 = abs(ox.x * oy.y - ox.y * oy.x), a1 = abs(nx.x * ny.y - nx.y * ny.x);
          gl_FragColor = vec4(vVal * min(a0 / max(a1, 1e-14), 40.0), 1.0);
        }` });
    this.bounceMesh = new THREE.Mesh(this.grid, this.bounceMat);
    this.bounceMesh.frustumCulled = false;
    this.bounceScene = new THREE.Scene(); this.bounceScene.add(this.bounceMesh);

    // ---------------- escaping light: angular intensity maps (atlas of 3 tiles) for underwater lamps
    const es = q.escapeRes;
    this.escape = rt(es * 3, es);
    this.escapeTmp = rt(es * 3, es);
    // separable Gaussian (sigma ~1.2 texel) against rasterisation aliasing of thin caustic triangles
    this.blurMat = new THREE.ShaderMaterial({
      vertexShader: FS_VERT,
      uniforms: { tSrc: { value: null }, dir: { value: new THREE.Vector2() } },
      fragmentShader: /* glsl */`uniform sampler2D tSrc; uniform vec2 dir; varying vec2 vUv;
        void main(){
          vec3 c = texture2D(tSrc, vUv).rgb * 0.3263;
          c += (texture2D(tSrc, vUv + dir * 1.3846).rgb + texture2D(tSrc, vUv - dir * 1.3846).rgb) * 0.3159;
          c += (texture2D(tSrc, vUv + dir * 3.2308).rgb + texture2D(tSrc, vUv - dir * 3.2308).rgb) * 0.0209;
          gl_FragColor = vec4(c, 1.0);
        }` });
    // wide Gaussian per atlas tile (clamped to its tile): the lamp lens is an extended source, so the escaped
    // pattern is blurred by the angle the lens subtends from the surface (sigma per tile, in tile uv units)
    this.wideBlurMat = new THREE.ShaderMaterial({
      vertexShader: FS_VERT,
      uniforms: { tSrc: { value: null }, dir: { value: new THREE.Vector2() }, tileSig: { value: new THREE.Vector3() }, texel: { value: new THREE.Vector2() } },
      fragmentShader: /* glsl */`uniform sampler2D tSrc; uniform vec2 dir; uniform vec3 tileSig; uniform vec2 texel; varying vec2 vUv;
        void main(){
          float tile = floor(vUv.x * 3.0);
          float sig = tile < 0.5 ? tileSig.x : (tile < 1.5 ? tileSig.y : tileSig.z);
          float lo = tile / 3.0 + texel.x, hi = (tile + 1.0) / 3.0 - texel.x;
          vec2 st = dir * sig * 0.5; // 2 taps per sigma, +-3 sigma (bilinear taps, stride <= sigma/2)
          vec3 c = vec3(0.0); float w = 0.0;
          for (int i = -6; i <= 6; i++) {
            float k = exp(-float(i * i) / 8.0);
            vec2 uv = vUv + st * float(i); uv.x = clamp(uv.x, lo, hi);
            c += texture2D(tSrc, uv).rgb * k; w += k;
          }
          gl_FragColor = vec4(c / w, 1.0);
        }` });
    // the same small Gaussian for the 3 x 2 bounce atlas, every tap clamped to its own tile
    this.atlasBlurMat = new THREE.ShaderMaterial({
      vertexShader: FS_VERT,
      uniforms: { tSrc: { value: null }, dir: { value: new THREE.Vector2() }, texel: { value: new THREE.Vector2() } },
      fragmentShader: /* glsl */`uniform sampler2D tSrc; uniform vec2 dir, texel; varying vec2 vUv;
        void main(){
          vec2 t = floor(vUv * vec2(3.0, 2.0)); vec2 lo = t / vec2(3.0, 2.0) + texel * 0.5, hi = (t + 1.0) / vec2(3.0, 2.0) - texel * 0.5;
          vec3 c = texture2D(tSrc, vUv).rgb * 0.3263;
          c += (texture2D(tSrc, clamp(vUv + dir * 1.3846, lo, hi)).rgb + texture2D(tSrc, clamp(vUv - dir * 1.3846, lo, hi)).rgb) * 0.3159;
          c += (texture2D(tSrc, clamp(vUv + dir * 3.2308, lo, hi)).rgb + texture2D(tSrc, clamp(vUv - dir * 3.2308, lo, hi)).rgb) * 0.0209;
          gl_FragColor = vec4(c, 1.0);
        }` });
    this.escapeMat = new THREE.ShaderMaterial({
      uniforms: Object.assign({}, common, { L: { value: new THREE.Vector3() }, axis: { value: new THREE.Vector3(1, 0, 0) },
        cone: { value: new THREE.Vector2(0.2, 0.4) }, I0: { value: 1 }, tile: { value: 0 },
        win: { value: new THREE.Vector4(0, 0, 1, 1) } }),
      side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false,
      vertexShader: /* glsl */`
        uniform sampler2D tH; uniform vec2 size; uniform float waterY; uniform vec3 L, axis, sigA; uniform float sigS;
        uniform vec2 cone; uniform float I0, tile; uniform vec4 win;
        varying vec2 vSrc, vDst; varying vec3 vVal; varying float vTir;
        ${HITBOX}
        void main(){
          // dense local window (centre win.xy, size win.zw) around the lamp's exit cone
          vec2 xz = win.xy + (position.xy - 0.5) * win.zw;
          vec2 uv = xz / size + 0.5;
          vec4 H = texture2D(tH, clamp(uv, 0.0, 1.0));
          H.rgb += ambient(xz);
          vec3 P = vec3(xz.x, waterY + H.r, xz.y);
          vec3 N = normalize(vec3(-H.g, 1.0, -H.b));
          vec3 dl = P - L; float dist = length(dl); vec3 din = dl / dist;
          vec3 t = refract(din, -N, ${N_WATER.toFixed(4)});
          vTir = (dot(t, t) < 1e-6 || din.y <= 0.0 || uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) ? 1.0 : 0.0;
          float T = fresnelT(max(dot(din, N), 0.0), ${N_WATER.toFixed(4)}, 1.0);
          float c = smoothstep(cone.x, cone.y, dot(din, axis));
          vVal = I0 * c * T * exp(-(sigA + sigS) * dist);
          vSrc = din.xz * sqrt(2.0 / (1.0 + max(din.y, 1e-3)));
          vec3 to = normalize(t + vec3(0.0, 1e-4, 0.0));
          vDst = to.xz * sqrt(2.0 / (1.0 + max(to.y, 1e-3)));
          vec2 m = vDst * (0.5 / 1.41421356) + 0.5;
          gl_Position = vec4(((tile + m.x) / 3.0) * 2.0 - 1.0, m.y * 2.0 - 1.0, 0.0, 1.0);
          if (vTir > 0.5) gl_Position = vec4(9.0, 9.0, 0.0, 1.0);
        }`,
      fragmentShader: /* glsl */`
        varying vec2 vSrc, vDst; varying vec3 vVal; varying float vTir;
        void main(){
          vec2 ox = dFdx(vSrc), oy = dFdy(vSrc), nx = dFdx(vDst), ny = dFdy(vDst); // before the discard
          if (vTir > 0.001) discard;
          float a0 = abs(ox.x * oy.y - ox.y * oy.x), a1 = abs(nx.x * ny.y - nx.y * ny.x);
          gl_FragColor = vec4(vVal * min(a0 / max(a1, 1e-14), 25.0), 1.0);
        }` });
    this.escGrid = gridGeometry(q.escapeGrid, q.escapeGrid);
    this.escapeMesh = new THREE.Mesh(this.escGrid, this.escapeMat);
    this.escapeMesh.frustumCulled = false;
    this.escapeScene = new THREE.Scene(); this.escapeScene.add(this.escapeMesh);
  }

  dispose() {
    [this.simA, this.simB, this.height, this.heightSim, this.caustic, this.escape, this.escapeTmp, this.bounce, this.bounceTmp].forEach(t => t.dispose());
    this.grid.dispose(); this.escGrid.dispose();
    [this.simMat, this.composeMat, this.causticMat, this.escapeMat, this.blurMat, this.wideBlurMat, this.bounceMat, this.atlasBlurMat].forEach(m => m.dispose());
  }

  fs(mat, target) {
    this.fsQuad.material = mat;
    this.r.setRenderTarget(target);
    this.r.render(this.fsScene, this.fsCam);
  }

  // dt seconds; sources: [{x, z, r, a}] (a = metres added per simulation step)
  update(dt, sources) {
    this.time += dt;
    const nx = this.simSize[0];
    const dx = POOL.sx / nx;
    const c = 0.32; // m/s: phase speed of ~6-10 cm ripples
    const step = 1 / 120;
    this.acc = Math.min(this.acc + dt, 0.1);
    const C2 = Math.min((c * step / dx) ** 2, 0.45);
    this.simMat.uniforms.c2.value = C2;
    let first = true;
    if (this.acc < step) { // no step this frame: keep the one-shot sources for the next one
      this.pending = this.pending.concat(sources.filter(s => !s.persist)).slice(-MAXSRC); }
    while (this.acc >= step) {
      this.acc -= step;
      const u = this.simMat.uniforms;
      const src = first ? this.pending.concat(sources).slice(0, MAXSRC) : sources.filter(s => s.persist);
      u.nsrc.value = Math.min(src.length, MAXSRC);
      for (let i = 0; i < u.nsrc.value; i++) u.src.value[i].set(src[i].x, src[i].z, src[i].r, src[i].a);
      u.tPrev.value = this.simA.texture;
      this.fs(this.simMat, this.simB);
      [this.simA, this.simB] = [this.simB, this.simA];
      first = false; this.pending = [];
    }
    const cu = this.composeMat.uniforms;
    cu.tSim.value = this.simA.texture; cu.time.value = this.time;
    cu.ambOn.value = 1; this.fs(this.composeMat, this.height);
    cu.ambOn.value = 0; this.fs(this.composeMat, this.heightSim);
  }

  // analytic wind-chop height and slope at (x, z) for floating props (CPU)
  ambientAt(x, z) {
    let h = 0, hx = 0, hz = 0;
    const t = this.time;
    for (const w of this.waves) {
      const amp = w.a * this.composeMat.uniforms.gain.value * (1 + 0.35 * Math.sin(w.mod * t + w.modPh + 0.4 * (0.7 * x - 0.5 * z)));
      const a = w.kx * x + w.kz * z - w.omega * t + w.phase;
      h += amp * Math.sin(a); hx += amp * w.kx * Math.cos(a); hz += amp * w.kz * Math.cos(a);
    }
    return [h, hx, hz];
  }

  renderCaustics(sunDir, sigS) {
    // sunDir: unit vector toward the sun (world)
    const r0 = new THREE.Vector3().copy(sunDir).negate();
    const n = 1 / N_WATER;
    const ci = sunDir.y;
    const k = 1 - n * n * (1 - ci * ci);
    r0.multiplyScalar(n).add(new THREE.Vector3(0, 1, 0).multiplyScalar(n * ci - Math.sqrt(Math.max(k, 0)))).normalize();
    const u = this.causticMat.uniforms;
    u.sunDir.value.copy(sunDir); u.r0.value.copy(r0); u.sigS.value = sigS;
    this.r.setRenderTarget(this.caustic);
    this.r.setClearColor(0x000000, 0); this.r.clear();
    this.r.render(this.causticScene, this.fsCam);
    return r0;
  }

  // water-bounce atlas: slices (if `slices`), then `extra(renderer)` draws into tile 4 (the glass caustic); both are
  // blurred lightly against rasterisation aliasing. Returns the mean reflected direction (up, away from the sun).
  renderBounce(sunDir, slices, deckY, extra) {
    const u = this.bounceMat.uniforms;
    u.sunDir.value.copy(sunDir); u.rb.value.set(-sunDir.x, Math.max(sunDir.y, 0.03), -sunDir.z).normalize();
    u.deckY.value = deckY;
    this.r.setRenderTarget(this.bounce);
    this.r.setClearColor(0x000000, 0); this.r.clear();
    if (slices) for (let k = 0; k < BOUNCE_H.length; k++) {
      u.Hs.value = BOUNCE_H[k]; u.tile.value = k;
      this.r.render(this.bounceScene, this.fsCam);
    }
    if (extra) { this.r.setRenderTarget(this.bounce); extra(this.r); }
    const bu = this.atlasBlurMat.uniforms, w = this.bounce.width, h = this.bounce.height;
    bu.texel.value.set(1 / w, 1 / h);
    bu.tSrc.value = this.bounce.texture; bu.dir.value.set(0.6 / w, 0); this.fs(this.atlasBlurMat, this.bounceTmp);
    bu.tSrc.value = this.bounceTmp.texture; bu.dir.value.set(0, 0.6 / h); this.fs(this.atlasBlurMat, this.bounce);
    return u.rb.value;
  }

  // lamps: [{pos, axis, cosOuter, cosInner, I0}] (max 3)
  renderEscape(lamps, sigS) {
    this.r.setRenderTarget(this.escape);
    this.r.setClearColor(0x000000, 0); this.r.clear();
    const u = this.escapeMat.uniforms;
    u.sigS.value = sigS;
    lamps.forEach((l, i) => {
      if (!l || !l.on) return;
      u.L.value.copy(l.pos); u.axis.value.copy(l.axis); u.cone.value.set(l.cosOuter, l.cosInner);
      u.I0.value = l.I0; u.tile.value = i;
      // exit cone radius on a flat surface: depth * tan(critical angle) (48.6 deg)
      const depth = Math.max(POOL.waterY - l.pos.y, 0.05), rad = depth * 1.134 + 0.12;
      u.win.value.set(l.pos.x + l.axis.x * rad * 0.35, l.pos.z + l.axis.z * rad * 0.35, 2 * rad, 2 * rad);
      this.r.render(this.escapeScene, this.fsCam);
    });
    const bu = this.blurMat.uniforms, w = this.escape.width, h = this.escape.height;
    bu.tSrc.value = this.escape.texture; bu.dir.value.set(0.6 / w, 0); this.fs(this.blurMat, this.escapeTmp);
    bu.tSrc.value = this.escapeTmp.texture; bu.dir.value.set(0, 0.6 / h); this.fs(this.blurMat, this.escape);
    // extended-source blur: sigma (radians in air) -> equal-area map units (~0.354 per radian near the zenith);
    // three Gaussian passes whose variances add up (0.25^2 + 0.5^2 + 0.83^2 = 1), so the tap stride stays fine
    const wu = this.wideBlurMat.uniforms;
    wu.texel.value.set(1 / w, 1 / h);
    wu.tileSig.value.set(...[0, 1, 2].map(i => (lamps[i] && lamps[i].on ? (lamps[i].blur || 0) : 0) * 0.3536));
    if (wu.tileSig.value.x + wu.tileSig.value.y + wu.tileSig.value.z === 0) return;
    // Low: two passes (0.45^2 + 0.89^2 = 1); otherwise three for a finer tap stride
    for (const f of (this.q.escapeRes <= 256 ? [0.45, 0.89] : [0.25, 0.5, 0.83])) {
      wu.tSrc.value = this.escape.texture; wu.dir.value.set(f / 3, 0); this.fs(this.wideBlurMat, this.escapeTmp);
      wu.tSrc.value = this.escapeTmp.texture; wu.dir.value.set(0, f); this.fs(this.wideBlurMat, this.escape);
    }
  }
}

// Exit centroid of light escaping a flat surface from an underwater lamp (Monte Carlo, CPU).
export function escapeCentroid(pos, axis, cosOuter, cosInner, nSamples = 256, seed = 1) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const sinC = 1 / N_WATER;
  let wx = 0, wz = 0, wsum = 0;
  const depth = POOL.waterY - pos.y;
  if (depth <= 0.01) return new THREE.Vector3(pos.x, POOL.waterY, pos.z);
  for (let i = 0; i < nSamples; i++) {
    // uniform direction on the upper hemisphere
    const u = rnd(), v = rnd();
    const y = u, r = Math.sqrt(1 - y * y), ph = 6.2832 * v;
    const d = new THREE.Vector3(r * Math.cos(ph), y, r * Math.sin(ph));
    if (r > sinC) continue; // beyond the critical angle: totally reflected
    const c = d.dot(axis);
    const w = THREE.MathUtils.smoothstep(c, cosOuter, cosInner);
    if (w <= 0) continue;
    const t = depth / y;
    const x = pos.x + d.x * t, z = pos.z + d.z * t;
    if (Math.abs(x) > POOL.hx || Math.abs(z) > POOL.hz) continue;
    wx += w * x; wz += w * z; wsum += w;
  }
  if (wsum <= 0) return null;
  return new THREE.Vector3(wx / wsum, POOL.waterY + 0.03, wz / wsum);
}

// ---------------------------------------------------------------- water surface material
export function makeSurfaceMaterial(water, U) {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      tH: { value: water.height.texture }, size: { value: new THREE.Vector2(POOL.sx, POOL.sz) }, waterY: { value: POOL.waterY },
      tScene: { value: null }, tDepth: { value: null }, tRefl: { value: null }, reflMat: { value: new THREE.Matrix4() }, projView: { value: new THREE.Matrix4() }, vband: { value: new THREE.Vector2(0, 1) },
      sky: { value: null }, skyGain: { value: 1 }, resolution: { value: new THREE.Vector2(1, 1) },
      camNear: { value: 0.05 }, camFar: { value: 200 }, sunDir: { value: new THREE.Vector3(0, 1, 0) },
      sunCol: { value: new THREE.Vector3(0, 0, 0) }, sigA: { value: SIGMA_A.clone() }, sigS: { value: 0 },
      glow: { value: new THREE.Vector3() }, flt: water.composeMat.uniforms.flt, tProbe: { value: null }, probeOn: { value: 0 } },
    vertexShader: /* glsl */`
      uniform sampler2D tH; uniform vec2 size; uniform float waterY;
      varying vec3 vW; varying vec2 vUv;
      void main(){
        vUv = position.xy;
        vec4 H = texture2D(tH, vUv);
        vec3 P = vec3((vUv.x - 0.5) * size.x, waterY + H.r, (vUv.y - 0.5) * size.y);
        vW = P;
        gl_Position = projectionMatrix * viewMatrix * vec4(P, 1.0);
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D tH, tScene, tDepth, tRefl; uniform samplerCube sky; uniform float skyGain;
      uniform mat4 reflMat, projView; uniform vec2 resolution, vband; uniform float camNear, camFar, waterY;
      uniform vec3 sunDir, sunCol, sigA, glow; uniform float sigS, probeOn; uniform vec4 flt; uniform samplerCube tProbe;
      varying vec3 vW; varying vec2 vUv;
      float linZ(float d){ float z = d * 2.0 - 1.0; return 2.0 * camNear * camFar / (camFar + camNear - z * (camFar - camNear)); }
      float fresnelR(float ci, float n1, float n2){
        float eta = n1 / n2; float st2 = eta * eta * (1.0 - ci * ci); if (st2 >= 1.0) return 1.0;
        float ct = sqrt(1.0 - st2);
        float rs = (n1 * ci - n2 * ct) / (n1 * ci + n2 * ct); float rp = (n1 * ct - n2 * ci) / (n1 * ct + n2 * ci);
        return 0.5 * (rs * rs + rp * rp);
      }
      float ggx(float nh, float a){ float a2 = a * a; float d = nh * nh * (a2 - 1.0) + 1.0; return a2 / (3.14159 * d * d); }
      void main(){
        if (flt.w > 0.5) { // no free surface where the float's tube sits in the water (it would show inside the vinyl)
          vec2 d = vW.xz - flt.xy; float c = cos(flt.z), s = sin(flt.z);
          vec2 l = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
          float r = max(length(l / vec2(0.55, 0.412)), 1e-3);
          if (abs((r - 1.0) * length(l) / r) < 0.09) discard;
        }
        vec4 H = texture2D(tH, vUv);
        vec3 N = normalize(vec3(-H.g, 1.0, -H.b));
        vec3 V = normalize(cameraPosition - vW);
        vec2 suv = gl_FragCoord.xy / resolution;
        float zw = linZ(gl_FragCoord.z);
        vec3 Nv = (viewMatrix * vec4(N, 0.0)).xyz;
        vec4 rc = reflMat * vec4(vW, 1.0);
        vec2 ruv = rc.xy / rc.w;
        vec3 col;
        if (cameraPosition.y >= vW.y) {
          float ci = max(dot(N, V), 1e-3);
          float F = fresnelR(ci, 1.0, ${N_WATER.toFixed(4)});
          // reflection: follow the reflected ray ~4 m and look it up in the mirror image
          vec3 Rr = reflect(-V, N); Rr.y = max(Rr.y, 0.02);
          vec4 rq = reflMat * vec4(vW + Rr * 4.0, 1.0);
          vec2 rqu = rq.w > 0.0 ? clamp(rq.xy / rq.w, 0.001, 0.999) : ruv;
          vec3 refl = texture2D(tRefl, rqu).rgb;
          // refraction: bend the view ray at the surface, march it the opaque depth, re-project
          float zs = linZ(texture2D(tDepth, suv).r);
          float thick = clamp(zs - zw, 0.0, 3.0);
          vec3 Tr = refract(-V, N, 1.0 / ${N_WATER.toFixed(4)});
          // straight-through point plus the ripple deviation; the flat-surface bend is left out because 'thick'
          // is a camera-depth difference, not a path length (using it along Tr overshoots at grazing angles)
          vec3 Tf = refract(-V, vec3(0.0, 1.0, 0.0), 1.0 / ${N_WATER.toFixed(4)});
          vec4 tq = projView * vec4(vW + (Tr - Tf) * thick * 0.9 + (-V) * thick, 1.0);
          vec2 tuv = tq.xy / tq.w * 0.5 + 0.5;
          tuv.y = clamp(tuv.y, vband.x, vband.y);
          float z2 = linZ(texture2D(tDepth, tuv).r);
          if (z2 < zw + 0.01 || any(lessThan(tuv, vec2(0.0))) || any(greaterThan(tuv, vec2(1.0)))) tuv = suv;
          vec3 refr = texture2D(tScene, tuv).rgb;
          col = refr * (1.0 - F) + refl * F;
          // sun glint (GGX, smooth water)
          vec3 Hh = normalize(sunDir + V);
          float spec = ggx(max(dot(N, Hh), 0.0), 0.06) * fresnelR(max(dot(V, Hh), 0.0), 1.0, ${N_WATER.toFixed(4)}) / max(4.0 * ci, 0.05);
          col += sunCol * spec * max(sunDir.y, 0.0);
        } else {
          vec3 Nb = -N;
          float ci = max(dot(Nb, V), 1e-3);
          vec3 T = refract(-V, Nb, ${N_WATER.toFixed(4)});
          float F = dot(T, T) < 1e-6 ? 1.0 : fresnelR(ci, ${N_WATER.toFixed(4)}, 1.0);
          float dcam = length(cameraPosition - vW);
          vec3 att = exp(-(sigA + sigS) * dcam);
          vec3 Rr = reflect(-V, Nb); Rr.y = min(Rr.y, -0.02);
          vec4 rq = reflMat * vec4(vW + Rr * 3.0, 1.0);
          vec2 rqu = rq.w > 0.0 ? clamp(rq.xy / rq.w, 0.001, 0.999) : ruv;
          vec3 refl = texture2D(tRefl, rqu).rgb * att;
          vec3 trans = vec3(0.0);
          if (F < 0.999) {
            // Snell's window: the whole world above the water, from the live 360-degree probe captured just above
            // the pool (the screen holds only a small part of what the window shows), plus the sun itself; things
            // right at the surface (the float, the ball) come from this view's own image, where they are exact
            vec3 far = probeOn > 0.5 ? textureCube(tProbe, T).rgb : textureCube(sky, T).rgb * skyGain;
            far += sunCol * (3001.0 / 6.2832) * pow(max(dot(T, sunDir), 0.0), 3000.0) * step(0.0, sunDir.y);
            trans = far * att;
            // near the surface (the float's neck and head, the ball, the coping): march the refracted ray 1.6 m in
            // this view's own depth image and take the first thing above the water it passes behind
            for (int k = 0; k < 6; k++) {
              float tk = k == 0 ? 0.08 : (k == 1 ? 0.2 : (k == 2 ? 0.4 : (k == 3 ? 0.7 : (k == 4 ? 1.1 : 1.6))));
              vec3 P = vW + T * tk;
              vec4 cp = projView * vec4(P, 1.0);
              if (cp.w <= 0.0) break;
              vec2 tuv = cp.xy / cp.w * 0.5 + 0.5;
              if (tuv.x < 0.002 || tuv.x > 0.998 || tuv.y < vband.x || tuv.y > vband.y) break; // off this view: the probe
              float dz = texture2D(tDepth, tuv).r;
              if (dz >= 0.99999) continue;
              float zs = linZ(dz), zp = cp.w; // scene depth there, and the march point's (view depth)
              if (zs < zp && zs > zp - (0.15 + 0.3 * tk)) {
                vec3 Hp = cameraPosition + (P - cameraPosition) * (zs / zp); // what was hit, roughly
                if (Hp.y > waterY - 0.01) { trans = texture2D(tScene, tuv).rgb; break; }
              }
            }
          }
          col = trans * (1.0 - F) + refl * F + glow * (1.0 - exp(-sigS * dcam));
        }
        gl_FragColor = vec4(col, 1.0);
      }` });
}

// ---------------------------------------------------------------- in-water single scattering (night turbidity)
export function makeVolumeMaterial() {
  return new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending, transparent: true,
    uniforms: { tDepth: { value: null }, invProjView: { value: new THREE.Matrix4() }, camPos: { value: new THREE.Vector3() },
      sigA: { value: SIGMA_A.clone() }, sigS: { value: 0.12 }, g: { value: 0.8 }, steps: { value: 12 }, time: { value: 0 },
      lp: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
      ld: { value: [new THREE.Vector3(1, 0, 0), new THREE.Vector3(1, 0, 0), new THREE.Vector3(1, 0, 0)] },
      lc: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
      lcone: { value: [new THREE.Vector2(0, 1), new THREE.Vector2(0, 1), new THREE.Vector2(0, 1)] },
      camNear: { value: 0.05 }, camFar: { value: 200 },
      // sun shafts (day): sunlight scattered toward the eye along the view ray, lit by the caustic pattern
      sunOn: { value: 0 }, sunE: { value: new THREE.Vector3() }, sunR: { value: new THREE.Vector3(0, -1, 0) },
      shaftS: { value: 0.025 }, shaftG: { value: 0.85 }, tC: { value: null }, cReg: { value: new THREE.Vector4() },
      tUw: { value: null }, uwMat: { value: new THREE.Matrix4() }, uwOn: { value: 0 } },
    vertexShader: FS_VERT,
    fragmentShader: /* glsl */`
      uniform sampler2D tDepth, tC, tUw; uniform mat4 invProjView, uwMat; uniform vec3 camPos, sigA, sunE, sunR; uniform float sigS, g, time;
      uniform float sunOn, shaftS, shaftG, uwOn; uniform vec4 cReg;
      uniform int steps; uniform vec3 lp[3], ld[3], lc[3]; uniform vec2 lcone[3];
      varying vec2 vUv;
      vec3 causticAt(vec2 s){
        vec2 uv = (s - cReg.xy) * cReg.zw;
        return (uv.x > 0.0 && uv.y > 0.0 && uv.x < 1.0 && uv.y < 1.0) ? texture2D(tC, uv).rgb : vec3(0.0);
      }
      float uwVis(vec3 p){
        if (uwOn < 0.5) return 1.0;
        vec4 c = uwMat * vec4(p, 1.0); vec3 q = c.xyz / c.w * 0.5 + 0.5;
        if (q.x < 0.0 || q.y < 0.0 || q.x > 1.0 || q.y > 1.0 || q.z > 1.0) return 1.0;
        return step(q.z - 0.002, texture2D(tUw, q.xy).r);
      }
      // distance along the refracted sun ray from the surface to the pool box (the caustic map is stored there)
      float boxT(vec3 P, vec3 r){
        float t = 1e3;
        if (r.y < 0.) t = min(t, (${POOL.floorY.toFixed(3)} - P.y) / r.y);
        if (r.x > 0.) t = min(t, (${POOL.hx.toFixed(3)} - P.x) / r.x); if (r.x < 0.) t = min(t, (${(-POOL.hx).toFixed(3)} - P.x) / r.x);
        if (r.z > 0.) t = min(t, (${POOL.hz.toFixed(3)} - P.z) / r.z); if (r.z < 0.) t = min(t, (${(-POOL.hz).toFixed(3)} - P.z) / r.z);
        return max(t, 0.);
      }
      void clip1(float o, float d, float lo, float hi, inout float t0, inout float t1){
        if (abs(d) < 1e-7) { if (o < lo || o > hi) { t0 = 1.0; t1 = 0.0; } return; }
        float a = (lo - o) / d, b = (hi - o) / d; t0 = max(t0, min(a, b)); t1 = min(t1, max(a, b));
      }
      float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233)) + time) * 43758.5453); }
      void main(){
        float d = texture2D(tDepth, vUv).r;
        vec4 wp = invProjView * vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0); wp /= wp.w;
        vec3 o = camPos, dir = wp.xyz - camPos;
        float t0 = 0.0, t1 = 1.0;
        clip1(o.y, dir.y, ${POOL.floorY.toFixed(3)}, ${POOL.waterY.toFixed(3)}, t0, t1);
        clip1(o.x, dir.x, ${(-POOL.hx).toFixed(3)}, ${POOL.hx.toFixed(3)}, t0, t1);
        clip1(o.z, dir.z, ${(-POOL.hz).toFixed(3)}, ${POOL.hz.toFixed(3)}, t0, t1);
        if (t1 <= t0) { gl_FragColor = vec4(0.0); return; }
        float len = length(dir);
        vec3 rd = dir / len;
        float a = t0 * len, b = t1 * len;
        vec3 sum = vec3(0.0);
        vec3 sigT = sigA + sigS;
        // Equiangular sampling per light (Kulla & Fajardo 2012): samples are spread in the angle seen from the light,
        // so their density follows the 1/r^2 falloff and the glow next to a lamp is smooth instead of speckled.
        // Stratified, with a fixed per-pixel offset (interleaved gradient noise): no sparkle from frame to frame.
        float j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        vec3 sunSum = vec3(0.0);
        if (sunOn > 0.5) {
          // Sun shafts: single scattering of the refracted sunlight (Henyey-Greenstein, forward-peaked like the fine
          // particles in pool water). The light at a point is the floor's caustic pattern back-projected along the
          // refracted ray, with the map's absorption to the floor taken out again, and blended toward its local mean
          // near the surface, where the ripples have not focused it yet. Stratified with a fixed per-pixel offset.
          int ns = steps < 8 ? 16 : 24;
          float ds = (b - a) / float(ns);
          float ct = dot(sunR, -rd);
          float ph = (1.0 - shaftG * shaftG) / (12.566 * pow(max(1.0 + shaftG * shaftG - 2.0 * shaftG * ct, 1e-4), 1.5));
          vec3 acc = vec3(0.0);
          for (int i = 0; i < 24; i++) { if (i >= ns) break;
            float s = a + (float(i) + j) * ds;
            vec3 p = o + rd * s;
            float dep = max(${POOL.waterY.toFixed(3)} - p.y, 0.0);
            float tp = dep / max(-sunR.y, 0.05);
            vec3 P0 = p - sunR * tp;
            vec3 c = 0.5 * (causticAt(P0.xz + vec2(0.035, 0.02)) + causticAt(P0.xz - vec2(0.035, 0.02)));
            if (dep < 0.7) {
              vec3 m = 0.5 * (causticAt(P0.xz + vec2(0.12, 0.05)) + causticAt(P0.xz - vec2(0.05, 0.12)));
              c = mix(m, c, smoothstep(0.05, 0.7, dep));
            }
            float tf = boxT(vec3(P0.x, ${POOL.waterY.toFixed(3)}, P0.z), sunR);
            c *= exp(sigA * clamp(tf - tp, 0.0, 6.0)) * exp(-shaftS * tp);
            acc += c * uwVis(p) * exp(-(sigT + shaftS) * s);
          }
          sunSum = sunE * acc * (ph * ds * shaftS);
        }
        for (int k = 0; k < 3; k++) {
          if (dot(lc[k], lc[k]) <= 0.0 || sigS <= 0.0) continue;
          float delta = dot(lp[k] - o, rd);
          float D = max(length(o + rd * delta - lp[k]), 0.01);
          float thA = atan((a - delta) / D), thB = atan((b - delta) / D);
          float w = (thB - thA) / (D * float(steps)); // 1 / (pdf * N), times r^2 which cancels the 1/r^2 below
          for (int i = 0; i < 24; i++) { if (i >= steps) break;
            float th = mix(thA, thB, (float(i) + j) / float(steps));
            float s = delta + D * tan(th);
            vec3 p = o + rd * s;
            vec3 v = p - lp[k]; float r = length(v); vec3 l = v / max(r, 1e-4);
            float cone = smoothstep(lcone[k].x, lcone[k].y, dot(l, ld[k]));
            float ct = dot(l, -rd);
            float ph = (1.0 - g * g) / (12.566 * pow(max(1.0 + g * g - 2.0 * g * ct, 1e-4), 1.5));
            sum += lc[k] * cone * exp(-sigT * (r + s)) * ph * w;
          }
        }
        gl_FragColor = vec4(sum * sigS + sunSum, 1.0);
      }` });
}

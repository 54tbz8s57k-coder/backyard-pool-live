// Show-off props and weather: a glass of water on the deck (analytic refraction + its dispersed caustic), a clear
// beach ball (translucent coloured vinyl, drifts, splashes), splash spray and rain. Three.js world as water.js.
import * as THREE from 'three';
import { POOL } from './water.js';
import { patch } from './materials.js';

const N_R = 1.3314, N_G = 1.3347, N_B = 1.3403; // water at 650 / 550 / 450 nm (dispersion makes the coloured fringes)

function unitGrid(n) {
  const g = new THREE.BufferGeometry();
  const pos = new Float32Array(n * n * 3);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const k = (j * n + i) * 3; pos[k] = i / (n - 1); pos[k + 1] = j / (n - 1); }
  const idx = new Uint32Array((n - 1) * (n - 1) * 6); let t = 0;
  for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
    const a = j * n + i; idx[t++] = a; idx[t++] = a + n; idx[t++] = a + 1; idx[t++] = a + 1; idx[t++] = a + n; idx[t++] = a + n + 1;
  }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);
  return g;
}

const GLSL_COMMON = /* glsl */`
  float fR(float ci, float n1, float n2){ // unpolarised Fresnel reflectance
    float eta = n1 / n2; float st2 = eta * eta * (1.0 - ci * ci); if (st2 >= 1.0) return 1.0;
    float ct = sqrt(1.0 - st2);
    float rs = (n1 * ci - n2 * ct) / (n1 * ci + n2 * ct); float rp = (n1 * ct - n2 * ci) / (n1 * ct + n2 * ci);
    return 0.5 * (rs * rs + rp * rp);
  }
  bool cyl(vec3 o, vec3 d, float R, out float t0, out float t1){ // vertical cylinder through the local origin
    float A = dot(d.xz, d.xz), B = dot(o.xz, d.xz), C = dot(o.xz, o.xz) - R * R;
    float disc = B * B - A * C; t0 = 0.0; t1 = 0.0;
    if (A < 1e-9) { if (C < 0.0) { t0 = -1e9; t1 = 1e9; return true; } return false; } // vertical ray
    if (disc < 0.0) return false;
    float s = sqrt(disc); t0 = (-B - s) / A; t1 = (-B + s) / A; return true;
  }`;

// ------------------------------------------------------------------ glass of water
// A 74 mm tumbler, 130 mm tall, filled to 95 mm (thin walls; the 2 mm glass is left out of the refraction, which
// for parallel walls only shifts the ray slightly). Drawn with analytic ray tracing against its exact cylinder;
// its caustic is traced the same way from the sun onto the deck, once per colour, into the bounce atlas tile 4.
export class Glass {
  constructor(U, lowQ) {
    this.U = U; this.R = 0.037; this.hF = 0.095; this.hR = 0.13;
    this.C = new THREE.Vector3(); this.on = false; this.sunKey = '';
    const proxy = new THREE.CylinderGeometry(this.R + 0.004, this.R + 0.004, this.hR + 0.004, 40, 1, false);
    proxy.translate(0, this.hR / 2, 0);
    this.mat = new THREE.ShaderMaterial({
      uniforms: { C: { value: this.C }, R: { value: this.R }, hF: { value: this.hF }, hR: { value: this.hR },
        tScene: { value: null }, projView: { value: new THREE.Matrix4() }, sky: { value: null }, skyGain: { value: 1 },
        sunDir: { value: new THREE.Vector3(0, 1, 0) }, sunCol: { value: new THREE.Vector3() }, vband: { value: new THREE.Vector2(0, 1) } },
      depthWrite: false, toneMapped: false,
      vertexShader: 'varying vec3 vW; void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
      fragmentShader: /* glsl */`
        uniform vec3 C, sunDir, sunCol; uniform float R, hF, hR, skyGain; uniform sampler2D tScene; uniform samplerCube sky;
        uniform mat4 projView; uniform vec2 vband; varying vec3 vW;
        ${GLSL_COMMON}
        vec3 env(vec3 d){ return textureCube(sky, d).rgb * skyGain; }
        float ggx(float nh, float a){ float a2 = a * a; float d = nh * nh * (a2 - 1.0) + 1.0; return a2 / (3.14159 * d * d); }
        vec3 glint(vec3 n, vec3 d){
          vec3 h = normalize(sunDir - d);
          return sunCol * ggx(max(dot(n, h), 0.0), 0.02) * max(dot(n, sunDir), 0.0) / max(4.0 * max(-dot(d, n), 0.05), 0.05);
        }
        vec3 bg(vec3 X, vec3 d){ // what lies behind, from the opaque pass (the deck under the glass, the yard)
          vec3 P = d.y < -0.05 ? X + d * min((C.y - X.y) / d.y, 2.0) : X + d * 1.5;
          vec4 c = projView * vec4(P, 1.0); vec2 uv = c.xy / c.w * 0.5 + 0.5;
          if (c.w <= 0.0 || uv.x < 0.0 || uv.y < vband.x || uv.x > 1.0 || uv.y > vband.y) return env(d);
          return texture2D(tScene, uv).rgb;
        }
        void main(){
          vec3 ro = cameraPosition - C, rd = normalize(vW - cameraPosition);
          float t0, t1; bool hc = cyl(ro, rd, R, t0, t1);
          float ys = ro.y + rd.y * t0;
          vec3 q = vec3(0.0), n = vec3(0.0, 1.0, 0.0); int med = -1;
          if (hc && t0 > 0.0 && ys >= 0.0 && ys <= hR) { q = ro + rd * t0; n = vec3(q.x, 0.0, q.z) / R; med = ys < hF ? 2 : 1; }
          else if (rd.y < 0.0) { float tt = (hR - ro.y) / rd.y; vec3 qq = ro + rd * tt;
            if (tt > 0.0 && dot(qq.xz, qq.xz) < R * R) { q = qq; med = 3; } }
          if (med < 0) discard;
          vec3 col = vec3(0.0), T = vec3(1.0), d = rd;
          if (med != 3) { // the outer wall: reflection (sky + sun glint), then into the water or the empty glass
            float ci = max(-dot(d, n), 1e-3), F = fR(ci, 1.0, 1.52);
            col += F * (env(reflect(d, n)) + glint(n, d));
            T *= (1.0 - F) * vec3(0.97, 0.985, 0.975); // soda-lime: a faint green
            T *= mix(vec3(0.35, 0.42, 0.38), vec3(1.0), smoothstep(0.06, 0.4, ci)); // the wall seen edge-on
            if (med == 2) d = refract(d, n, 1.0 / 1.333);
          } else if (length(q.xz) > R - 0.0022) { // the rim's top edge
            col += 0.25 * env(reflect(d, vec3(0.0, 1.0, 0.0))); T *= 0.55;
          }
          if (med == 1 || med == 3) { // inside the empty upper part: onto the water, or out through the far wall
            float a0, a1; cyl(q, d, R, a0, a1);
            float tw = d.y < 0.0 ? (hF - q.y) / d.y : 1e9;
            if (tw > 0.0 && tw < a1) {
              q += d * tw; float F = fR(max(-d.y, 1e-3), 1.0, 1.333);
              col += T * F * (env(reflect(d, vec3(0.0, 1.0, 0.0))) + glint(vec3(0.0, 1.0, 0.0), d));
              T *= 1.0 - F; d = refract(d, vec3(0.0, 1.0, 0.0), 1.0 / 1.333); med = 2;
            } else {
              float tr = d.y > 0.0 ? (hR - q.y) / d.y : 1e9;
              if (tr < a1) q += d * tr; else { q += d * a1; T *= 0.92 * vec3(0.97, 0.985, 0.975); }
              med = 0;
            }
          }
          if (med == 2) { // in the water: out through the wall, the base, or (looking up) the surface
            float a0, a1; cyl(q, d, R, a0, a1);
            float tb = d.y < 0.0 ? -q.y / d.y : 1e9, tt = d.y > 0.0 ? (hF - q.y) / d.y : 1e9;
            if (tb < a1 && tb < tt) { q += d * tb; T *= 0.9; }
            else if (tt < a1) {
              q += d * tt; vec3 dn = refract(d, vec3(0.0, -1.0, 0.0), 1.333);
              if (dot(dn, dn) < 1e-6) { col += T * 0.9 * env(reflect(d, vec3(0.0, -1.0, 0.0))); T = vec3(0.0); } // silvery TIR
              else { T *= 1.0 - fR(max(d.y, 1e-3), 1.333, 1.0); d = dn; }
            } else {
              q += d * a1; vec3 n2 = vec3(q.x, 0.0, q.z) / R; vec3 dn = refract(d, -n2, 1.333);
              if (dot(dn, dn) < 1e-6) { col += T * 0.85 * env(reflect(d, -n2)); T = vec3(0.0); }
              else { T *= (1.0 - fR(max(dot(d, n2), 1e-3), 1.333, 1.0)) * vec3(0.97, 0.985, 0.975); d = dn; }
            }
          }
          col += T * bg(q + C, d);
          gl_FragColor = vec4(col, 1.0);
        }` });
    this.mesh = new THREE.Mesh(proxy, this.mat);
    this.mesh.layers.set(3); this.mesh.frustumCulled = false; this.mesh.renderOrder = 4;

    // ---- the caustic: photons from the sun through the glass onto the deck plane (local y = 0)
    this.grid = unitGrid(lowQ ? 128 : 170);
    const U_ = U;
    this.cMat = new THREE.ShaderMaterial({
      uniforms: { D: { value: new THREE.Vector3(0, -1, 0) }, E1: { value: new THREE.Vector3(1, 0, 0) }, E2: { value: new THREE.Vector3(0, 0, 1) },
        rect: { value: new THREE.Vector4(-0.05, 0.05, -0.05, 0.05) }, R: { value: this.R }, hF: { value: this.hF }, hR: { value: this.hR },
        nW: { value: N_G }, mask: { value: new THREE.Vector3(0, 1, 0) }, mA: U_.rtGlassA, mB: U_.rtGlassB },
      blending: THREE.AdditiveBlending, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
      vertexShader: /* glsl */`
        uniform vec3 D, E1, E2; uniform vec4 rect, mA, mB; uniform float R, hF, hR, nW;
        varying vec2 vOld, vNew, vM; varying float vT, vBad;
        ${GLSL_COMMON}
        void main(){
          vec3 p = E1 * mix(rect.x, rect.y, position.x) + E2 * mix(rect.z, rect.w, position.y) - D * 1.0;
          vec3 d = D; float T = 1.0; bool bad = false; int med = -1;
          vec3 l0 = p + d * (-p.y / d.y); // where it lands without the glass
          float t0, t1; bool hc = cyl(p, d, R, t0, t1);
          float ys = p.y + d.y * t0; vec3 q = p;
          if (hc && ys >= 0.0 && ys <= hR) {
            q = p + d * t0; vec3 n = vec3(q.x, 0.0, q.z) / R;
            float ci = max(-dot(d, n), 1e-3);
            if (ys < hF) { T *= 1.0 - fR(ci, 1.0, 1.52); d = refract(d, n, 1.0 / nW); med = 2; }
            else { T *= 1.0 - fR(ci, 1.0, 1.52); med = 1; }
          } else { float tt = (hR - p.y) / d.y; vec3 qq = p + d * tt;
            if (dot(qq.xz, qq.xz) < R * R) { q = qq; med = 1; } else bad = true; }
          if (!bad && med == 1) {
            float a0, a1; cyl(q, d, R, a0, a1);
            float tw = (hF - q.y) / d.y;
            if (tw > 0.0 && tw < a1) { q += d * tw; T *= 1.0 - fR(max(-d.y, 1e-3), 1.0, nW); d = refract(d, vec3(0.0, 1.0, 0.0), 1.0 / nW); med = 2; }
            else { q += d * a1; T *= 0.92; med = 0; }
          }
          if (!bad && med == 2) {
            float a0, a1; cyl(q, d, R, a0, a1);
            float tb = d.y < 0.0 ? -q.y / d.y : 1e9;
            if (tb < a1) { q += d * tb; T *= 0.92; }
            else {
              q += d * a1; vec3 n2 = vec3(q.x, 0.0, q.z) / R; vec3 dn = refract(d, -n2, nW);
              if (dot(dn, dn) < 1e-6 || q.y > hF) bad = true; else { T *= 1.0 - fR(max(dot(d, n2), 1e-3), nW, 1.0); d = dn; }
            }
          }
          if (!bad && q.y > 1e-5) { if (d.y > -1e-3) bad = true; else q += d * (-q.y / d.y); }
          vBad = bad ? 1.0 : 0.0; vT = T; vOld = l0.xz; vNew = q.xz;
          vM = vec2((dot(q.xz, mA.xy) - mA.z) * mA.w, (dot(q.xz, mB.xy) - mB.z) * mB.w);
          gl_Position = vec4(((vec2(2.0, 1.0) + vM) / vec2(3.0, 2.0)) * 2.0 - 1.0, 0.0, 1.0);
        }`,
      fragmentShader: /* glsl */`
        uniform vec3 mask; varying vec2 vOld, vNew, vM; varying float vT, vBad;
        void main(){
          vec2 ox = dFdx(vOld), oy = dFdy(vOld), nx = dFdx(vNew), ny = dFdy(vNew); // before the discard
          if (vBad > 0.001 || vM.x < 0.0 || vM.y < 0.0 || vM.x > 1.0 || vM.y > 1.0) discard;
          float a0 = abs(ox.x * oy.y - ox.y * oy.x), a1 = abs(nx.x * ny.y - nx.y * ny.x);
          gl_FragColor = vec4(mask * vT * min(a0 / max(a1, 1e-14), 80.0), 1.0);
        }` });
    this.cMesh = new THREE.Mesh(this.grid, this.cMat); this.cMesh.frustumCulled = false;
    this.cScene = new THREE.Scene(); this.cScene.add(this.cMesh);
    this.cCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  }
  place(x, y, z) { this.C.set(x, y, z); this.mesh.position.set(x, y, z); this.U.rtGlass.value.set(x, z, this.R, this.on ? 1 : 0); this.U.rtGlassY.value.set(y, y + this.hR); }
  setOn(on) { this.on = on; this.mesh.visible = on; this.U.rtGlass.value.w = on ? 1 : 0; }
  // set up the photon grid for this sun direction (cheap; the caustic itself is drawn by drawCaustic)
  aim(sunDir) {
    const D = sunDir.clone().negate();
    const up = new THREE.Vector3(0, 1, 0);
    const E1 = new THREE.Vector3().crossVectors(D, up); if (E1.lengthSq() < 1e-6) E1.set(1, 0, 0); E1.normalize();
    const E2 = new THREE.Vector3().crossVectors(E1, D).normalize();
    let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9; const p = new THREE.Vector3();
    for (const y of [0, this.hR]) for (let i = 0; i < 48; i++) {
      const a = i / 48 * Math.PI * 2; p.set(this.R * Math.cos(a), y, this.R * Math.sin(a));
      const u = p.dot(E1), v = p.dot(E2); u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const m = 0.002, u = this.cMat.uniforms;
    u.D.value.copy(D); u.E1.value.copy(E1); u.E2.value.copy(E2); u.rect.value.set(u0 - m, u1 + m, v0 - m, v1 + m);
    // caustic map basis: long axis along the shadow (away from the sun), >= 1.4 m x 0.875 m
    const a = new THREE.Vector2(D.x, D.z); if (a.lengthSq() < 1e-8) a.set(1, 0); a.normalize();
    const el = Math.asin(THREE.MathUtils.clamp(sunDir.y, 0.02, 1));
    const ulen = THREE.MathUtils.clamp(this.hR / Math.tan(el) + 2 * this.R + 0.35, 1.4, 6.0);
    this.U.rtGlassA.value.set(a.x, a.y, -0.25, 1 / ulen); this.U.rtGlassB.value.set(-a.y, a.x, -0.4375, 1 / 0.875);
  }
  drawCaustic(r) { // into the currently bound bounce atlas
    const u = this.cMat.uniforms;
    for (const [n, m] of [[N_R, [1, 0, 0]], [N_G, [0, 1, 0]], [N_B, [0, 0, 1]]]) { u.nW.value = n; u.mask.value.set(...m); r.render(this.cScene, this.cCam); }
  }
  dispose() { this.mesh.geometry.dispose(); this.mat.dispose(); this.grid.dispose(); this.cMat.dispose(); }
}

// ------------------------------------------------------------------ clear beach ball
// A 40 cm inflatable ball: six gores of thin vinyl (clear, red, clear, yellow, clear, blue; transmittance per wall
// and the light scattered in the dyed film, energy-checked: T + albedo <= 1) with opaque white end caps and 4 mm
// welded seams (double vinyl). Weight ~100 g: it floats 1.3 cm deep and the breeze pushes it around.
export const BALL_GLSL = /* glsl */`
  vec3 ballGore(vec3 l, out vec3 alb){
    vec3 u = normalize(l + vec3(0.0, 1e-6, 0.0));
    if (abs(u.y) > 0.93) { alb = vec3(0.80, 0.79, 0.76); return vec3(0.0); }
    float a = atan(u.z, u.x) + 3.14159265; float g = a / 1.04719755; float k = mod(floor(g), 6.0);
    vec3 T;
    if (mod(k, 2.0) < 0.5) { T = vec3(0.90, 0.90, 0.89); alb = vec3(0.018); }
    else if (k < 2.0) { T = vec3(0.80, 0.10, 0.12); alb = vec3(0.13, 0.012, 0.016); }
    else if (k < 4.0) { T = vec3(0.86, 0.72, 0.10); alb = vec3(0.12, 0.10, 0.012); }
    else { T = vec3(0.10, 0.34, 0.86); alb = vec3(0.012, 0.04, 0.13); }
    float rho = 0.2 * sqrt(max(1.0 - u.y * u.y, 0.0)); float fg = fract(g);
    if (min(fg, 1.0 - fg) * 1.04719755 * rho < 0.002 || abs(abs(u.y) - 0.93) < 0.012) { T *= T; alb = alb * 0.9 + 0.03; }
    return T;
  }`;
export const BALL_R = 0.2;
export class BeachBall {
  constructor(tintMat) {
    const geo = new THREE.SphereGeometry(BALL_R, 48, 32);
    this.mul = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true, toneMapped: false,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.ZeroFactor, blendDst: THREE.SrcColorFactor,
      blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
      vertexShader: 'varying vec3 vL; void main(){ vL = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `varying vec3 vL; ${BALL_GLSL} void main(){ vec3 alb; gl_FragColor = vec4(ballGore(vL, alb), 1.0); }` });
    this.inv = { value: new THREE.Matrix4() };
    const shade = new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.18, clearcoat: 0.6, clearcoatRoughness: 0.05, ior: 1.54,
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
    shade.name = 'beachball_vinyl';
    patch(shade, { defines: ['RT_TRANSL', 'RT_BACKT', 'RT_NOTINT'], extraUniforms: { rtBallInv: this.inv },
      fragHead: BALL_GLSL + 'uniform mat4 rtBallInv; vec3 rtTransl; vec3 rtBackT;',
      mapCode: `{ vec3 l = (rtBallInv * vec4(vRtW, 1.0)).xyz; vec3 alb; vec3 T = ballGore(l, alb);
        diffuseColor.rgb = alb; rtTransl = alb * 0.9; rtBackT = vec3(0.74, 0.64, 0.63); }` });
    this.shadeMat = shade;
    this.group = new THREE.Group();
    this.mulMesh = new THREE.Mesh(geo, this.mul); this.shadeMesh = new THREE.Mesh(geo, shade);
    for (const m of [this.mulMesh, this.shadeMesh]) { m.layers.set(2); m.renderOrder = 1; m.frustumCulled = false; m.castShadow = false; m.receiveShadow = true; this.group.add(m); }
    // the tint pass (sun transmittance in light space) draws the multiply mesh with the override tint material;
    // switch it to the gore colours for this object
    this.mulMesh.layers.enable(5);
    this.mulMesh.onBeforeRender = (r, s, c, g, mat) => { if (mat === tintMat) { mat.uniforms.mode.value = 1; mat.uniformsNeedUpdate = true; } };
    this.mulMesh.onAfterRender = (r, s, c, g, mat) => { if (mat === tintMat) { mat.uniforms.mode.value = 0; mat.uniformsNeedUpdate = true; } };
    this.pos = new THREE.Vector3(-1.1, POOL.waterY + BALL_R - 0.013, 0.55); this.vel = new THREE.Vector3();
    this.q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, 0.3, 0.2));
    this.mode = 'float'; this.y = 0; this.vy = 0; this.lastY = this.pos.y; this.wander = Math.random() * 10;
    this.group.position.copy(this.pos);
  }
  drop(avoid, prefer) { // lift it ~1.8 m over a free spot of the pool (near `prefer`: where you are looking) and let go
    for (let i = 0; i < 40; i++) {
      const j = prefer && i < 30 ? 0.12 * i : 99;
      let x = prefer && i < 30 ? prefer.x + (Math.random() * 2 - 1) * j : (Math.random() * 2 - 1) * (POOL.hx - 0.5);
      let z = prefer && i < 30 ? prefer.z + (Math.random() * 2 - 1) * j : (Math.random() * 2 - 1) * (POOL.hz - 0.45);
      x = THREE.MathUtils.clamp(x, -POOL.hx + 0.5, POOL.hx - 0.5); z = THREE.MathUtils.clamp(z, -POOL.hz + 0.45, POOL.hz - 0.45);
      if (!avoid || Math.hypot(x - avoid.x, z - avoid.z) > 1.1) { this.pos.set(x, POOL.waterY + 1.8, z); break; }
    }
    this.vel.set(0, 0.6, 0); this.mode = 'fall';
  }
  // ctx: { water, flt: {x, z, yaw} | null, boat: Vector3 | null, wind: m/s^2 push, paused }; returns an impact or null
  update(dt, ctx, sources) {
    let impact = null;
    const R = BALL_R, wY = POOL.waterY;
    const surf = ctx.water.ambientAt(this.pos.x, this.pos.z)[0];
    if (this.mode === 'fall') {
      this.vel.y -= 9.81 * dt; this.pos.addScaledVector(this.vel, dt);
      if (this.pos.y - R < wY + surf) {
        impact = { x: this.pos.x, z: this.pos.z, v: Math.abs(this.vel.y) };
        this.mode = 'float'; this.y = this.pos.y - (wY + R - 0.013); this.vy = -Math.min(Math.abs(this.vel.y) * 0.25, 1.6); this.vel.set(0, 0, 0);
      }
    } else if (!ctx.paused) {
      // drift: the breeze (big windage, little mass), the filter current, a slow wander; water drag
      this.wander += dt * 0.07;
      const ax = ctx.wind * Math.cos(-0.35) - 0.004 + 0.006 * Math.sin(this.wander * 2.3);
      const az = ctx.wind * Math.sin(-0.35) + 0.006 * Math.cos(this.wander * 1.7);
      this.vel.x += ax * dt; this.vel.z += az * dt; this.vel.multiplyScalar(Math.exp(-dt * 0.55));
      this.pos.x += this.vel.x * dt; this.pos.z += this.vel.z * dt;
      // the float (an ellipse 0.75 x 0.61 m, grown by the ball's radius) and the boat push it away
      if (ctx.flt) {
        const dx = this.pos.x - ctx.flt.x, dz = this.pos.z - ctx.flt.z, c = Math.cos(ctx.flt.yaw), s = Math.sin(ctx.flt.yaw);
        const lx = dx * c - dz * s, lz = dx * s + dz * c, ex = 0.75 + R, ez = 0.61 + R;
        const e = Math.hypot(lx / ex, lz / ez);
        if (e < 1) { // move it onto the ellipse (radially in the scaled frame), bounce off the outward normal
          let ux = lx, uz = lz; if (e < 1e-4) { ux = ex; uz = 0; }
          const ee = Math.hypot(ux / ex, uz / ez), bx = ux / ee * 1.001, bz = uz / ee * 1.001;
          this.pos.x = ctx.flt.x + bx * c + bz * s; this.pos.z = ctx.flt.z - bx * s + bz * c;
          const nx = bx / (ex * ex), nz = bz / (ez * ez); const nl = Math.hypot(nx, nz) || 1;
          const wx = (nx * c + nz * s) / nl, wz = (-nx * s + nz * c) / nl; // outward normal, world
          const vn = this.vel.x * wx + this.vel.z * wz; if (vn < 0) { this.vel.x -= 1.4 * vn * wx; this.vel.z -= 1.4 * vn * wz; }
        }
      }
      if (ctx.boat) {
        const dx = this.pos.x - ctx.boat.x, dz = this.pos.z - ctx.boat.z, d = Math.hypot(dx, dz);
        if (d < 0.5) { const ux = d > 1e-3 ? dx / d : 1, uz = d > 1e-3 ? dz / d : 0;
          this.pos.x = ctx.boat.x + ux * 0.5; this.pos.z = ctx.boat.z + uz * 0.5;
          const vn = this.vel.x * ux + this.vel.z * uz; if (vn < 0.8) { this.vel.x += (0.8 - vn) * ux; this.vel.z += (0.8 - vn) * uz; } }
      }
      // walls last (a push off the float or the boat must not leave it in the wall)
      const mx = POOL.hx - R, mz = POOL.hz - R;
      if (Math.abs(this.pos.x) > mx) { this.pos.x = Math.sign(this.pos.x) * mx; this.vel.x *= -0.4; }
      if (Math.abs(this.pos.z) > mz) { this.pos.z = Math.sign(this.pos.z) * mz; this.vel.z *= -0.4; }
      // heave: a stiff, damped buoyancy spring (it pops back up after a splash)
      const w = 2 * Math.PI * 1.6, zeta = 0.3, hdt = Math.min(dt, 1 / 30);
      this.vy += (w * w * (surf - this.y) - 2 * zeta * w * this.vy) * hdt; this.y += this.vy * hdt;
      this.pos.y = wY + R - 0.013 + this.y;
      // it rolls as it drifts
      const sp = Math.hypot(this.vel.x, this.vel.z);
      if (sp > 1e-5) { const axis = new THREE.Vector3(this.vel.z, 0, -this.vel.x).normalize();
        this.q.premultiply(new THREE.Quaternion().setFromAxisAngle(axis, sp * dt / R)); }
      // ripples: heaving and pushing water as it drifts
      const vy = (this.pos.y - this.lastY) / Math.max(dt, 1e-3);
      sources.push({ x: this.pos.x, z: this.pos.z, r: 0.12, a: -vy * 0.0005 });
      if (sp > 0.01) { const ux = this.vel.x / sp, uz = this.vel.z / sp;
        sources.push({ x: this.pos.x + ux * 0.2, z: this.pos.z + uz * 0.2, r: 0.07, a: sp * 4e-4 }); }
    }
    this.lastY = this.pos.y;
    this.group.position.copy(this.pos); this.group.quaternion.copy(this.q);
    this.group.updateMatrixWorld(true);
    this.inv.value.copy(this.group.matrixWorld).invert();
    return impact;
  }
}

// ------------------------------------------------------------------ splash spray (droplets, ballistic)
export class Spray {
  constructor(max = 600) {
    this.max = max; this.n = 0;
    this.p = new Float32Array(max * 3); this.v = new Float32Array(max * 3); this.s = new Float32Array(max);
    this.life = new Float32Array(max); this.a = new Float32Array(max); // life > 0: foam on the surface (s left)
    const g = new THREE.BufferGeometry();
    this.aP = new THREE.BufferAttribute(this.p, 3); this.aP.setUsage(THREE.DynamicDrawUsage);
    this.aS = new THREE.BufferAttribute(this.s, 1); this.aS.setUsage(THREE.DynamicDrawUsage);
    this.aA = new THREE.BufferAttribute(this.a, 1); this.aA.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.aP); g.setAttribute('size', this.aS); g.setAttribute('alpha', this.aA); g.setDrawRange(0, 0);
    this.mat = new THREE.ShaderMaterial({
      uniforms: { col: { value: new THREE.Vector3(1, 1, 1) }, glint: { value: new THREE.Vector3() }, pxScale: { value: 500 }, time: { value: 0 } },
      transparent: true, depthWrite: false, toneMapped: false,
      // each droplet is a tiny ball lens: it shows the sky, and now and then the sun glints in it
      // (drawn 1.6x their size: the motion blur of a 1/60 s frame and a little glare)
      vertexShader: /* glsl */`attribute float size, alpha; uniform float pxScale, time; varying float vA, vG, vF;
        void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
          float px = 1.6 * pxScale * size / max(-mv.z, 0.05); gl_PointSize = clamp(px, 2.5, 64.0); vA = clamp(px / 2.5, 0.6, 1.0) * alpha;
          float h = fract(sin(dot(position.xz, vec2(91.7, 47.3)) + size * 9137.0) * 43758.5);
          vG = pow(max(sin(time * (9.0 + 14.0 * h) + h * 40.0), 0.0), 12.0); vF = size > 0.0095 ? 1.0 : 0.0; }`,
      fragmentShader: /* glsl */`uniform vec3 col, glint; varying float vA, vG, vF;
        void main(){ vec2 c = gl_PointCoord - 0.5; float r2 = dot(c, c); if (r2 > 0.25) discard;
          if (vF > 0.5) { gl_FragColor = vec4(col * 1.15, vA * (1.0 - 4.0 * r2) * 0.9); return; } // foam, sheet fragments: soft
          float rim = smoothstep(0.06, 0.25, r2);
          gl_FragColor = vec4(col * (0.6 + 0.8 * rim) + glint * vG * (1.0 - smoothstep(0.0, 0.05, r2)), vA * 0.85); }` });
    this.points = new THREE.Points(g, this.mat);
    this.points.layers.set(2); this.points.frustumCulled = false; this.points.renderOrder = 3;
  }
  emit(x, z, v, R) { // a crown of droplets thrown up and out by an impact at speed v (m/s)
    const k = THREE.MathUtils.clamp(v / 6, 0.3, 1.4), count = Math.round(500 + 400 * k), foam = Math.round(260 * k);
    for (let i = 0; i < count && this.n < this.max - foam; i++, this.n++) {
      // the crown: a ring of drops thrown up and out; a third come from its rim later and lower (the sheet breaking up)
      const a = Math.random() * Math.PI * 2, rr = R * (0.7 + 0.45 * Math.random());
      const late = Math.random() < 0.33;
      const h = (late ? 0.25 + 0.6 * Math.random() : 0.4 + 1.5 * Math.random()) * k;
      const up = (late ? 0.6 + 1.0 * Math.random() : 1.0 + 2.8 * Math.random() * Math.random()) * k;
      const j = this.n * 3;
      this.p[j] = x + rr * Math.cos(a); this.p[j + 1] = POOL.waterY + 0.02 + (late ? 0.06 : 0); this.p[j + 2] = z + rr * Math.sin(a);
      this.v[j] = h * Math.cos(a); this.v[j + 1] = up; this.v[j + 2] = h * Math.sin(a);
      // drop diameters 3-9 mm, and one in eight a 1-2.5 cm fragment of the crown's sheet
      this.s[this.n] = Math.random() < 0.125 ? 0.010 + 0.015 * Math.random() : 0.003 + 0.006 * Math.random() ** 2;
      this.life[this.n] = 0; this.a[this.n] = 1;
    }
    // white water: air beaten into the surface around the impact, gone in a second or two
    for (let i = 0; i < foam && this.n < this.max; i++, this.n++) {
      const a = Math.random() * Math.PI * 2, rr = R * 1.5 * Math.sqrt(Math.random()), j = this.n * 3;
      this.p[j] = x + rr * Math.cos(a); this.p[j + 1] = POOL.waterY + 0.004; this.p[j + 2] = z + rr * Math.sin(a);
      this.v[j] = 0.25 * Math.cos(a) * Math.random(); this.v[j + 1] = 0; this.v[j + 2] = 0.25 * Math.sin(a) * Math.random();
      this.s[this.n] = 0.012 + 0.018 * Math.random(); this.life[this.n] = 0.8 + 1.2 * Math.random(); this.a[this.n] = 0.55;
    }
  }
  update(dt, deckY, sources, maxNew) {
    let added = 0;
    for (let i = 0; i < this.n; i++) {
      const j = i * 3;
      let dead = false;
      if (this.life[i] > 0) { // foam: rides the surface outward, slows, fades
        this.life[i] -= dt; const dr = Math.exp(-dt * 2.5); this.v[j] *= dr; this.v[j + 2] *= dr;
        this.p[j] += this.v[j] * dt; this.p[j + 2] += this.v[j + 2] * dt;
        this.a[i] = 0.55 * Math.min(1, this.life[i] / 0.6);
        dead = this.life[i] <= 0 || Math.abs(this.p[j]) > POOL.hx || Math.abs(this.p[j + 2]) > POOL.hz;
      } else {
        this.v[j + 1] -= 9.81 * dt;
        const dr = Math.exp(-dt * 0.4); this.v[j] *= dr; this.v[j + 2] *= dr;
        this.p[j] += this.v[j] * dt; this.p[j + 1] += this.v[j + 1] * dt; this.p[j + 2] += this.v[j + 2] * dt;
        const inPool = Math.abs(this.p[j]) < POOL.hx && Math.abs(this.p[j + 2]) < POOL.hz;
        if (this.p[j + 1] < (inPool ? POOL.waterY : deckY)) {
          if (inPool && added < maxNew && this.s[i] > 0.004) { sources.push({ x: this.p[j], z: this.p[j + 2], r: 0.02, a: -0.0006 }); added++; }
          dead = true;
        }
      }
      if (dead) { // swap with the last live particle
        const l = (this.n - 1) * 3, m = this.n - 1;
        this.p[j] = this.p[l]; this.p[j + 1] = this.p[l + 1]; this.p[j + 2] = this.p[l + 2];
        this.v[j] = this.v[l]; this.v[j + 1] = this.v[l + 1]; this.v[j + 2] = this.v[l + 2];
        this.s[i] = this.s[m]; this.life[i] = this.life[m]; this.a[i] = this.a[m];
        this.n--; i--;
      }
    }
    this.points.geometry.setDrawRange(0, this.n);
    this.aP.needsUpdate = true; this.aS.needsUpdate = true; this.aA.needsUpdate = true;
  }
}

// ------------------------------------------------------------------ rain: falling streaks around the camera
export class Rain {
  constructor(n) {
    const g = new THREE.BufferGeometry();
    const pos = new Float32Array(n * 6), seed = new Float32Array(n * 6), end = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const s = [Math.random(), Math.random(), Math.random()];
      for (let k = 0; k < 2; k++) { seed.set(s, (i * 2 + k) * 3); end[i * 2 + k] = k; }
    }
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('seed', new THREE.BufferAttribute(seed, 3));
    g.setAttribute('endp', new THREE.BufferAttribute(end, 1));
    this.mat = new THREE.ShaderMaterial({
      uniforms: { time: { value: 0 }, camP: { value: new THREE.Vector3() }, box: { value: new THREE.Vector3(9, 6, 9) },
        vel: { value: new THREE.Vector3(0.7, -7.0, 0.35) }, len: { value: 0.22 }, deckY: { value: 0 }, col: { value: new THREE.Vector3(1, 1, 1) } },
      transparent: true, depthWrite: false, toneMapped: false,
      vertexShader: /* glsl */`uniform float time, len, deckY; uniform vec3 camP, box, vel; attribute vec3 seed; attribute float endp; varying float vA;
        void main(){
          vec3 p = seed * box + vel * time;
          p = mod(p - camP + box * 0.5, box) + camP - box * 0.5;
          float g = (abs(p.x) < ${POOL.hx.toFixed(3)} && abs(p.z) < ${POOL.hz.toFixed(3)}) ? ${POOL.waterY.toFixed(3)} : deckY;
          vA = p.y < g ? 0.0 : 1.0;
          vec3 w = p - normalize(vel) * len * endp;
          gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
        }`,
      // drops refract the bright sky (and catch the sun): additive streaks show against the hedge, not against the sky
      blending: THREE.AdditiveBlending,
      fragmentShader: 'uniform vec3 col; varying float vA; void main(){ if (vA < 0.5) discard; gl_FragColor = vec4(col, 1.0); }' });
    this.lines = new THREE.LineSegments(g, this.mat);
    this.lines.layers.set(2); this.lines.frustumCulled = false; this.lines.renderOrder = 3; this.lines.visible = false;
  }
}

// ------------------------------------------------------------------ fountain: one vertical jet from a riser in the pool
// The solid water column only: the drops it breaks into, the mist that leaves it and the rainbow they make are the
// mist module's (web/mist/, two hose-type sources set up in main.js). Radius from continuity (the jet thickens as it
// slows), a varicose wobble that grows with height and travels up with the water (Plateau-Rayleigh), clear at the
// nozzle and white higher up where air is drawn in, fading out where it breaks into drops. Same klx radiance units as
// the rest of the page: sun irradiance uSunE (klx) along uSunDir, sky radiance uSkyL (klx/sr).
export class Fountain {
  constructor() {
    const g = new THREE.CylinderGeometry(1, 1, 1, 18, 72, true); g.translate(0, 0.5, 0); // y: 0..1 of the drawn height
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uHb: { value: 2.2 }, uV0: { value: 8 }, uR0: { value: 0.013 }, uBaseY: { value: POOL.waterY + 0.1 },
        uXZ: { value: new THREE.Vector2() }, uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunE: { value: new THREE.Vector3() }, uSkyL: { value: 1 } },
      transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide,
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
      vertexShader: /* glsl */`
        uniform float uTime, uHb, uV0, uR0, uBaseY; uniform vec2 uXZ;
        varying vec3 vN; varying vec3 vW; varying float vU;
        void main() {
          float u = position.y, h = u * uHb;
          float v = sqrt(max(uV0 * uV0 - 19.62 * h, 0.5));
          float r = uR0 * sqrt(uV0 / v);
          float grow = smoothstep(0.1, 1.0, u), ang = atan(position.z, position.x), s = h - uTime * v * 0.85;
          r *= 1.0 + grow * (0.45 * sin(s * 31.0) + 0.25 * sin(s * 53.0 + ang * 2.0));
          vec2 sway = grow * grow * 0.035 * vec2(sin(uTime * 1.7 + h * 2.1), cos(uTime * 1.3 + h * 1.7));
          vec3 p = vec3(position.x * r + uXZ.x + sway.x, uBaseY + h, position.z * r + uXZ.y + sway.y);
          vN = normalize(vec3(position.x, 0.0, position.z)); vW = p; vU = u;
          gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: /* glsl */`
        uniform vec3 uSunDir, uSunE; uniform float uSkyL, uTime;
        varying vec3 vN; varying vec3 vW; varying float vU;
        float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
        void main() {
          // breaking up near the top: holes that grow until only drops (the mist module's) are left
          float cell = hash(floor(vec2(atan(vN.z, vN.x) * 3.0, vW.y * 24.0 - uTime * 18.0)));
          if (cell < smoothstep(0.62, 1.0, vU)) discard;
          vec3 n = normalize(vN), v = normalize(cameraPosition - vW);
          if (dot(n, v) < 0.0) n = -n;
          float F = 0.02 + 0.98 * pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 5.0);
          vec3 hv = normalize(uSunDir + v);
          float spec = pow(max(dot(n, hv), 0.0), 300.0) * (308.0 / 25.13);   // normalised Blinn-Phong
          float flick = 0.4 + 1.2 * hash(floor(vec2(atan(n.z, n.x) * 8.0, vW.y * 40.0 - uTime * 30.0)));
          vec3 clear = vec3(uSkyL) * F + uSunE * spec * F * flick;          // reflection; the rest passes through
          float aer = smoothstep(0.05, 0.7, vU) * 0.75;                     // air drawn in: white water
          vec3 white = (uSunE * max(dot(n, uSunDir), 0.0) + vec3(uSkyL) * 3.14159) * (0.7 / 3.14159);
          float fade = 1.0 - smoothstep(0.75, 1.0, vU);
          vec3 col = mix(clear, white, aer) * fade;
          float a = mix(0.10 + 0.5 * F, 0.8, aer) * fade;
          gl_FragColor = vec4(max(col, vec3(0.0)), a);                     // premultiplied
        }` });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.layers.set(2); this.mesh.frustumCulled = false; this.mesh.renderOrder = 3; this.mesh.visible = false;
    this.group = new THREE.Group(); this.group.name = 'fountain'; this.group.add(this.mesh);
    this.riser = null;
    // the water falling back: drops shed from the top part of the jet, lit like the splash drops (the sky in each
    // drop, now and then the sun), each landing as a ripple. The mist module's own drops carry the rainbow colours.
    const N = this.N = 700; this.p = new Float32Array(N * 3); this.v = new Float32Array(N * 3); this.s = new Float32Array(N).fill(-1);
    const g2 = new THREE.BufferGeometry(); this.aP = new THREE.BufferAttribute(this.p, 3); this.aP.setUsage(THREE.DynamicDrawUsage);
    this.aS = new THREE.BufferAttribute(this.s, 1); this.aS.setUsage(THREE.DynamicDrawUsage);
    g2.setAttribute('position', this.aP); g2.setAttribute('size', this.aS);
    this.dropMat = new THREE.ShaderMaterial({
      uniforms: { col: { value: new THREE.Vector3(1, 1, 1) }, glint: { value: new THREE.Vector3() }, pxScale: { value: 500 }, time: { value: 0 } },
      transparent: true, depthWrite: false, toneMapped: false,
      vertexShader: 'attribute float size; uniform float pxScale, time; varying float vA, vG;\n' +
        'void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;\n' +
        '  float px = 1.6 * pxScale * size / max(-mv.z, 0.05); gl_PointSize = clamp(px, 1.5, 24.0); vA = size > 0.0 ? clamp(px / 2.5, 0.25, 1.0) : 0.0;\n' +
        '  float h = fract(sin(dot(position.xz, vec2(91.7, 47.3)) + size * 9137.0) * 43758.5);\n' +
        '  vG = pow(max(sin(time * (9.0 + 14.0 * h) + h * 40.0), 0.0), 12.0); }',
      fragmentShader: 'uniform vec3 col, glint; varying float vA, vG;\n' +
        'void main(){ vec2 c = gl_PointCoord - 0.5; float r2 = dot(c, c); if (r2 > 0.25 || vA <= 0.0) discard;\n' +
        '  float rim = smoothstep(0.06, 0.25, r2);\n' +
        '  gl_FragColor = vec4(col * (0.6 + 0.8 * rim) + glint * vG * (1.0 - smoothstep(0.0, 0.05, r2)), vA * 0.7); }' });
    this.drops = new THREE.Points(g2, this.dropMat); this.drops.layers.set(2); this.drops.frustumCulled = false; this.drops.renderOrder = 3;
    this.group.add(this.drops); this.on = false; this.H = 2.2; this.x = 0; this.z = 0; this.acc = 0;
  }
  update(dt, sources, maxRip) {
    const N = this.N, P = this.p, V = this.v, S = this.s;
    let rip = 0;
    if (this.on) { // ~350 drops/s, born on the top part of the jet with the speed the water has there and a sideways kick
      this.acc = Math.min(this.acc + dt * 350, 5);
      for (let i = 0; i < N && this.acc >= 1; i++) {
        if (S[i] > 0) continue;
        this.acc -= 1;
        const h = this.H * (0.6 + 0.35 * Math.random()), up = Math.sqrt(Math.max(2 * 9.81 * (this.H - h), 0)) * (Math.random() < 0.5 ? 1 : -0.3);
        const a = Math.random() * 6.2832, sp = 0.25 + 0.55 * Math.random();
        P[i * 3] = this.x + 0.02 * Math.cos(a); P[i * 3 + 1] = POOL.waterY + 0.1 + h; P[i * 3 + 2] = this.z + 0.02 * Math.sin(a);
        V[i * 3] = sp * Math.cos(a); V[i * 3 + 1] = up; V[i * 3 + 2] = sp * Math.sin(a);
        S[i] = 0.003 + 0.004 * Math.random();
      }
    }
    for (let i = 0; i < N; i++) {
      if (S[i] <= 0) continue;
      const j = i * 3;
      V[j + 1] -= 9.81 * dt; const dr = Math.exp(-dt * 0.3); V[j] *= dr; V[j + 2] *= dr;
      P[j] += V[j] * dt; P[j + 1] += V[j + 1] * dt; P[j + 2] += V[j + 2] * dt;
      if (P[j + 1] < POOL.waterY) {
        if (rip < maxRip && Math.abs(P[j]) < POOL.hx && Math.abs(P[j + 2]) < POOL.hz) { sources.push({ x: P[j], z: P[j + 2], r: 0.025, a: -0.0008 }); rip++; }
        S[i] = -1;
      }
    }
    this.aP.needsUpdate = true; this.aS.needsUpdate = true;
  }
  // the stainless riser from the pool floor and the nozzle at the surface, in the page's own (ladder) material
  addRiser(mat, x, z, floorY) {
    const top = POOL.waterY + 0.1, pipe = new THREE.CylinderGeometry(0.028, 0.028, top - 0.02 - floorY, 16);
    pipe.translate(x, (top - 0.02 + floorY) / 2, z);
    const cap = new THREE.CylinderGeometry(0.018, 0.04, 0.05, 20); cap.translate(x, top - 0.025, z);
    this.riser = new THREE.Group();
    for (const geo of [pipe, cap]) { const m = new THREE.Mesh(geo, mat); m.castShadow = true; m.receiveShadow = true; this.riser.add(m); }
    this.riser.visible = false; this.group.add(this.riser);
  }
  set(on, H, v0, x, z) {
    this.mesh.visible = on; if (this.riser) this.riser.visible = on;
    this.on = on; this.H = H; this.x = x; this.z = z;
    const u = this.mat.uniforms; u.uHb.value = 0.85 * H; u.uV0.value = v0; u.uXZ.value.set(x, z);
  }
}

// Backyard pool, real time. three.js r170, WebGL2.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Sky } from 'three/addons/objects/Sky.js';
import { Water, makeSurfaceMaterial, makeVolumeMaterial, POOL, escapeCentroid, N_WATER, BOUNCE_H } from './water.js';
import { U, FLEX, buildMaterial, TRANSPARENT, setTexMeans, setSpotCodes, VINYL_T, VINYL_GLSL } from './materials.js';
import { FlyControls } from './fly.js';
import { Glass, BeachBall, Spray, Rain, Fountain, BALL_GLSL, BALL_R } from './fx.js';
import { bindFountainUI } from './mistui.js'; // the sunlit-mist module itself (web/mist/) is imported later, on its own

const $ = (s) => document.querySelector(s);
THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace('// v = agxLook(v, look);',
  'color = pow(color, vec3(1.22)); { float lum = dot(color, vec3(0.2126, 0.7152, 0.0722)); color = lum + 1.2 * (color - lum); }');
const B2T = (v) => new THREE.Vector3(v[0], v[2], -v[1]);
const IS_TEST = /[?&#]test\b/.test(location.href);

// ------------------------------------------------------------------ quality presets
const PRESETS = {
  low: { label: 'Low', pr: 1.25, scale: 0.8, sim: 256, waves: 24, causticRes: 512, causticGrid: 220, escapeRes: 256,
    escapeGrid: 160, refl: 0.33, shadow: 1024, spotShadow: 512, palms: 'lo', hedge: 'lo', volSteps: 10, escShadows: 1, msaa: 0, surf: 160, moonShadow: false },
  medium: { label: 'Medium', pr: 1.5, scale: 1, sim: 384, waves: 32, causticRes: 768, causticGrid: 320, escapeRes: 384,
    escapeGrid: 256, refl: 0.5, shadow: 2048, spotShadow: 1024, palms: 'lo', hedge: 'lo', volSteps: 12, escShadows: 2, msaa: 4, surf: 256, moonShadow: true },
  high: { label: 'High', pr: 2, scale: 1, sim: 512, waves: 40, causticRes: 1024, causticGrid: 460, escapeRes: 768,
    escapeGrid: 384, refl: 0.6, shadow: 2048, spotShadow: 1024, palms: 'hi', hedge: 'hi', volSteps: 16, escShadows: 2, msaa: 4, surf: 384, moonShadow: true },
};
const coarse = matchMedia('(pointer: coarse)').matches || Math.min(screen.width, screen.height) < 600;
let qName = coarse ? 'low' : 'medium';
try { const s = localStorage.getItem('pool-quality'); if (s && PRESETS[s]) qName = s; } catch (e) { /* storage blocked */ }
if (/[?&#]q=(low|medium|high)/.test(location.href)) qName = location.href.match(/q=(low|medium|high)/)[1];
let Q = PRESETS[qName];

// ------------------------------------------------------------------ renderer
const canvas = $('#c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: IS_TEST });
if (!renderer.capabilities.isWebGL2) { $('#loadmsg').textContent = 'This page needs WebGL 2.'; throw new Error('no webgl2'); }
{ const gl = renderer.getContext();
  if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
    $('#loadmsg').textContent = 'This device cannot render to HDR buffers (EXT_color_buffer_half_float), which the water needs.';
    throw new Error('no half-float render targets');
  } }
renderer.autoClear = false;
renderer.toneMapping = THREE.AgXToneMapping;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.localClippingEnabled = true; // the float: opaque below the waterline, translucent vinyl above it
renderer.shadowMap.type = THREE.PCFShadowMap; // 3x3 PCF: far cheaper to compile than PCFSoft
renderer.shadowMap.autoUpdate = false;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 1, 0.03, 120);
const camB = camera.clone(); // dome-port lower half
const mirrorCam = camera.clone();
const fsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const fsScene = new THREE.Scene();
const fsQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
fsQuad.frustumCulled = false; fsScene.add(fsQuad);
function fs(mat, target) { fsQuad.material = mat; renderer.setRenderTarget(target); renderer.render(fsScene, fsCam); }

// ------------------------------------------------------------------ state
const LENS_R_DEFAULT = 0.12; // m: a frosted 25 cm niche-light lens (chosen look; DESIGN uses a clear lens over a 5 cm LED cluster)
const S = {
  night: false, time: 14 + 20 / 60, bearing: 131, ev: 0, grad: true,
  lampColor: new THREE.Color(1, 1, 1), lampOn: true, subLight: true, uplights: false, spot: false,
  spotYaw: -36, spotPitch: -40, paused: false, autoExp: true, ltm: true, lensR: LENS_R_DEFAULT, water: 'breeze', view: 'hero', mode: 'orbit', dome: true,
  shafts: true, bounce: !coarse, props: true, touch: false,
};
let deckY = 0; // top of the deck / coping (raycast at load)
const info = { day: null, night: null };

// ------------------------------------------------------------------ render targets
let W = 2, H = 2;
let rtMain, rtFinalA, rtFinalB, rtRefl, shadowRT, uwShadowRT;
let dynScale = 1; // dynamic resolution (phones): adjusted from the measured frame rate, no shader changes
let rtLtmA = null, rtLtmB = null, tintRT = null;
function makeTargets() {
  [rtMain, rtFinalA, rtFinalB, rtRefl].forEach(t => t && t.dispose());
  const pr = Math.min(window.devicePixelRatio || 1, Q.pr) * Q.scale * dynScale;
  W = Math.max(2, Math.round(innerWidth * pr)); H = Math.max(2, Math.round(innerHeight * pr));
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight, false);
  canvas.style.width = innerWidth + 'px'; canvas.style.height = innerHeight + 'px';
  canvas.width = W; canvas.height = H;
  renderer.setSize(W, H, false);
  const dt = new THREE.DepthTexture(W, H); dt.type = THREE.UnsignedIntType;
  rtMain = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, depthTexture: dt, samples: Q.msaa });
  rtFinalA = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, depthBuffer: true });
  rtFinalB = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, depthBuffer: true });
  rtRefl = new THREE.WebGLRenderTarget(Math.round(W * Q.refl), Math.round(H * Q.refl), { type: THREE.HalfFloatType });
  [rtLtmA, rtLtmB].forEach(t => t && t.dispose());
  const lw = Math.max(8, Math.round(W / 8)), lh = Math.max(8, Math.round(H / 8));
  rtLtmA = new THREE.WebGLRenderTarget(lw, lh, { type: THREE.HalfFloatType });
  rtLtmB = new THREE.WebGLRenderTarget(lw, lh, { type: THREE.HalfFloatType });
  if (!shadowRT || shadowRT.width !== Q.shadow) {
    shadowRT && shadowRT.dispose(); uwShadowRT && uwShadowRT.dispose();
    const mk = (n) => { const d = new THREE.DepthTexture(n, n); d.type = THREE.UnsignedIntType;
      return new THREE.WebGLRenderTarget(n, n, { depthTexture: d, type: THREE.UnsignedByteType }); };
    shadowRT = mk(Q.shadow); uwShadowRT = mk(1024);
    U.rtShadow.value = shadowRT.depthTexture; U.rtUwShadow.value = uwShadowRT.depthTexture;
    tintRT && tintRT.dispose();
    tintRT = new THREE.WebGLRenderTarget(Q.shadow / 2, Q.shadow / 2, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    U.rtSunTint.value = tintRT.texture;
    U.rtShadowTexel.value.set(1 / Q.shadow, 1 / Q.shadow);
  }
  camera.aspect = camB.aspect = W / H;
  setFov();
}

// ------------------------------------------------------------------ water
let water = new Water(renderer, Q, U);
const surfMat = makeSurfaceMaterial(water, U);
const volMat = makeVolumeMaterial();
let surfMesh;
const waterScene = new THREE.Scene();
function buildSurface() {
  if (surfMesh) { waterScene.remove(surfMesh); surfMesh.geometry.dispose(); }
  const nx = Q.surf, nz = Math.round(Q.surf * POOL.sz / POOL.sx);
  const g = new THREE.BufferGeometry();
  const pos = new Float32Array(nx * nz * 3);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) { const k = (j * nx + i) * 3; pos[k] = i / (nx - 1); pos[k + 1] = j / (nz - 1); }
  const idx = [];
  for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i; idx.push(a, a + nx, a + 1, a + 1, a + nx, a + nx + 1); }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setIndex(idx);
  surfMesh = new THREE.Mesh(g, surfMat); surfMesh.frustumCulled = false;
  waterScene.add(surfMesh);
  surfMat.uniforms.tH.value = water.height.texture;
}
buildSurface();
function bindWaterTex() {
  U.rtCaustic.value = water.caustic.texture; U.rtCausticRegion.value.copy(water.causticRegion);
  U.rtEscape.value = water.escape.texture;
  U.rtBounce.value = water.bounce.texture; U.rtBounceRegion.value.copy(water.bounceRegion);
}
function rebuildWater() {
  water.dispose(); water = new Water(renderer, Q, U); buildSurface(); bindWaterTex();
}
bindWaterTex();

// ------------------------------------------------------------------ copy + post materials
const copyMat = new THREE.ShaderMaterial({
  depthTest: true, depthWrite: true, depthFunc: THREE.AlwaysDepth,
  uniforms: { tC: { value: null }, tD: { value: null } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: 'uniform sampler2D tC, tD; varying vec2 vUv; void main(){ gl_FragColor = texture2D(tC, vUv); gl_FragDepth = texture2D(tD, vUv).r; }',
});
const postMat = new THREE.ShaderMaterial({
  uniforms: { tA: { value: null }, tB: { value: null }, split: { value: -1 }, soft: { value: 0.012 },
    tLtm: { value: null }, ltmK: { value: 0 }, ltmKey: { value: 0 }, ltmTexel: { value: new THREE.Vector2(1, 1) },
    gradY: { value: -1 }, gradStops: { value: 0 }, gradSoft: { value: 0.06 }, refTex: { value: null }, refMix: { value: 0 },
    vign: { value: 0.0 }, time: { value: 0 } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: /* glsl */`
    uniform sampler2D tA, tB, refTex, tLtm; uniform float split, soft, gradY, gradStops, gradSoft, refMix, vign, time, ltmK, ltmKey; uniform vec2 ltmTexel;
    varying vec2 vUv;
    vec3 fin3(vec3 c){ return all(lessThan(abs(c), vec3(6e4))) ? c : vec3(0.0); } // NaN / Inf / overflow -> 0
    void main(){
      vec3 c = fin3(texture2D(tA, vUv).rgb);
      if (split >= 0.0) c = mix(fin3(texture2D(tB, vUv).rgb), c, smoothstep(split - soft, split + soft, vUv.y));
      if (ltmK > 0.0) {
        // joint bilateral upsample of the 1/8-res local key: weight the nearby low-res texels by how close their
        // level is to this pixel's own, so a dark float on bright water gets no dark halo (and vice versa)
        float Lp = log2(max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 1e-7));
        vec2 g = vUv / ltmTexel - 0.5; vec2 b = floor(g); vec2 f = g - b;
        float s = 0.0, w = 0.0;
        for (int j = 0; j <= 1; j++) for (int i = 0; i <= 1; i++) {
          vec2 o = vec2(float(i), float(j));
          float Lt = texture2D(tLtm, (b + o + 0.5) * ltmTexel).r;
          vec2 bw = mix(1.0 - f, f, o); float r = Lp - Lt;
          float k = bw.x * bw.y * exp(-r * r * 0.5) + 1e-5; // bilinear x range (1 stop)
          s += Lt * k; w += k;
        }
        c *= exp2(-ltmK * (s / w - ltmKey));
      }
      if (gradStops > 0.0) c *= exp2(-gradStops * (1.0 - smoothstep(gradY - gradSoft, gradY + gradSoft, vUv.y)));
      vec2 q = vUv - 0.5; c *= exp2(-vign * dot(q, q) * 4.0);
      gl_FragColor = vec4(c, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      if (refMix > 0.0 && vUv.x > 1.0 - refMix) gl_FragColor.rgb = texture2D(refTex, vUv).rgb;
      gl_FragColor.rgb += (fract(sin(dot(gl_FragCoord.xy + time, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
    }`,
});
postMat.toneMapped = true;

// ------------------------------------------------------------------ sky (day: Preetham analytic sky without the disc; night: masked moonlit HDRI)
const sky = new Sky(); sky.scale.setScalar(100);
// keep the sky in linear radiance: drop the example's display curves (pow 1.5 on in-scatter, gamma on output) and the disc
sky.material.fragmentShader = sky.material.fragmentShader
  .replace('L0 += ( vSunE * 19000.0 * Fex ) * sundisk;', 'L0 += ( vSunE * 19000.0 * Fex ) * sundisk * 0.0;')
  .replace('* ( 1.0 - Fex ), vec3( 1.5 ) );', '* ( 1.0 - Fex ), vec3( 1.0 ) );')
  .replace('vec3 retColor = pow( texColor, vec3( 1.0 / ( 1.2 + ( 1.2 * vSunfade ) ) ) );', 'vec3 retColor = texColor;');
if (!sky.material.fragmentShader.includes('vec3 retColor = texColor;')) console.warn('sky patch failed');
Object.assign(sky.material.uniforms, {});
sky.material.uniforms.turbidity.value = 1.6; sky.material.uniforms.rayleigh.value = 2.0;
sky.material.uniforms.mieCoefficient.value = 0.003; sky.material.uniforms.mieDirectionalG.value = 0.8;
const skyScene = new THREE.Scene(); skyScene.add(sky);
const skyCube = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
const cubeCam = new THREE.CubeCamera(0.5, 200, skyCube);
const pmrem = new THREE.PMREMGenerator(renderer);
// ---- live probe at the float: what its glossy vinyl reflects and the bounce light it receives (the yard, house,
// palms, deck and the lit pool below it). One cube face per frame (every other frame on Low), prefiltered once
// all six are new; the float itself is hidden while the probe renders.
const probeRT = new THREE.WebGLCubeRenderTarget(128, { type: THREE.HalfFloatType, generateMipmaps: false });
const probeCam = new THREE.CubeCamera(0.05, 80, probeRT);
probeCam.coordinateSystem = renderer.coordinateSystem; probeCam.updateCoordinateSystem();
probeCam.children.forEach(c => c.layers.set(0));
const probePmrem = new THREE.PMREMGenerator(renderer);
const probeEnvRT = probePmrem.fromCubemap(probeRT.texture);
const probeEnv = probeEnvRT.texture;
let probeFace = 0, probeWarm = false;
let envRT = null, nightCube = null, nightEquirect = null;
// calibration: a white Lambert card lit by the environment alone -> horizontal irradiance
const calibRT = new THREE.WebGLRenderTarget(4, 4, { type: THREE.FloatType });
const calibScene = new THREE.Scene();
const calibCard = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 }));
calibCard.rotation.x = -Math.PI / 2; calibScene.add(calibCard);
const calibCam = new THREE.OrthographicCamera(-0.1, 0.1, 0.1, -0.1, 0.1, 10); calibCam.position.set(0, 2, 0); calibCam.lookAt(0, 0, 0);
function envIrradiance(envTex) {
  calibScene.environment = envTex; calibScene.environmentIntensity = 1;
  const tm = renderer.toneMapping; renderer.toneMapping = THREE.NoToneMapping;
  renderer.setRenderTarget(calibRT); renderer.setClearColor(0, 0); renderer.clear(); renderer.render(calibScene, calibCam);
  const px = new Float32Array(16 * 4);
  try { renderer.readRenderTargetPixels(calibRT, 0, 0, 4, 4, px); } catch (e) { px.fill(0); }
  renderer.toneMapping = tm;
  if (!(px[1] > 0)) return 0;
  return Math.PI * (px[0] + px[1] * 1.0 + px[2]) / 3; // E = pi * L for a white Lambertian card
}

// ------------------------------------------------------------------ lights
const sun = new THREE.DirectionalLight(0xffffff, 100); sun.position.set(0, 10, 0); scene.add(sun); scene.add(sun.target);
const C3 = (c) => new THREE.Color(c[0], c[1], c[2]);
function kelvin(K) { // blackbody, normalised to luminance 1 (linear Rec.709)
  const t = K / 100; let r, g, b;
  r = t <= 66 ? 255 : 329.7 * Math.pow(t - 60, -0.1332);
  g = t <= 66 ? 99.47 * Math.log(t) - 161.12 : 288.12 * Math.pow(t - 60, -0.0755);
  b = t >= 66 ? 255 : (t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04);
  const lin = [r, g, b].map(v => { v = Math.min(Math.max(v, 0), 255) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  const Y = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  return new THREE.Color(lin[0] / Y, lin[1] / Y, lin[2] / Y);
}
const cd = (lm, coneDeg) => lm / (2 * Math.PI * (1 - Math.cos(THREE.MathUtils.degToRad(coneDeg / 2)))) / 1000; // klx-scaled candela
const code = (k) => 2 + k / 1000;
function spot(I, coneDeg, pen, c, k, shadow) {
  const l = new THREE.SpotLight(c, I, 0, THREE.MathUtils.degToRad(coneDeg / 2), pen, code(k));
  l.userData.I0 = I;
  l.layers.enableAll(); scene.add(l); scene.add(l.target);
  if (shadow) { l.castShadow = true; l.shadow.autoUpdate = false; l.shadow.mapSize.set(Q.spotShadow, Q.spotShadow); l.shadow.bias = -0.0004; l.shadow.normalBias = 0.02; l.shadow.camera.near = 0.1; l.shadow.camera.far = 20; }
  return l;
}
const L = {};
const LAMPS = [
  { pos: new THREE.Vector3(-2.72, -0.57, -1.0), axis: new THREE.Vector3(1, 0, 0) },        // west wall niche (DESIGN 2.1)
  { pos: new THREE.Vector3(-0.5, -0.75, 1.468), axis: new THREE.Vector3(0, 0, -1) },       // south wall niche (r3)
];
const LAMP_I = cd(3500, 150);
// S.lensR (m): lens radius of a 3,500 lm niche pool light (the stills used a 6 mm emitter, hence sharper patterns)
L.lampW = spot(LAMP_I, 150, 0.3, 0xffffff, 1, false);
L.lampS = spot(LAMP_I, 150, 0.3, 0xffffff, 1, false);
// (a soft cone edge: the escaped light near the projector's rim fades instead of ending on a line)
L.escW = spot(1, 172, 0.35, 0xffffff, 2, true);
L.escS = spot(1, 172, 0.35, 0xffffff, 3, true);
L.escSub = spot(1, 172, 0.35, 0xffffff, 4, false);
L.sub = spot(cd(400, 40), 40, 0.35, kelvin(6000), 1, false);
L.up = [0, 1, 2].map(() => spot(cd(350, 30), 30, 0.4, kelvin(3000), 0, false));
L.aim = spot(cd(1000, 20), 20, 0.15, kelvin(4000), 0, true);
L.path = [0, 1, 2].map(() => spot(cd(120, 180), 179, 1.0, kelvin(2700), 0, false));
sun.layers.enableAll();
L.escW.shadow.focus = L.escS.shadow.focus = 0.62;
{ // the spot order three.js will use: shadow casters first, then scene order (Array.sort is stable)
  const spots = scene.children.filter(o => o.isSpotLight);
  spots.sort((a, b) => (b.castShadow ? 2 : 0) - (a.castShadow ? 2 : 0));
  setSpotCodes(spots.map(l => Math.round((l.decay - 2) * 1000)));
}

// ------------------------------------------------------------------ loading
const loader = new GLTFLoader();
const matCache = {};
const props = {};
const groups = {};
const loadState = { done: 0, total: 0, bytes: {} };
function progress() {
  const tot = Object.values(loadState.bytes).reduce((a, b) => a + b[1], 0), got = Object.values(loadState.bytes).reduce((a, b) => a + b[0], 0);
  const pct = tot ? Math.round(100 * got / tot) : 0;
  $('#loadbar').style.width = pct + '%';
}
function loadGLB(name) {
  tlog('load ' + name);
  return new Promise((res, rej) => {
    loadState.bytes[name] = [0, 1];
    loader.load(`assets/${name}.glb.wasm`, (g) => { loadState.bytes[name][0] = loadState.bytes[name][1]; progress(); res(g); },
      (e) => { if (e.total) { loadState.bytes[name] = [e.loaded, e.total]; progress(); } }, rej);
  });
}
const VINYL = new Set(['flamingo_vinyl', 'flamingo_vinyl_neck']);
// pass 1 of the translucent vinyl: multiply what lies behind by the transmittance of every wall crossed
const vinylMulMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 1, 1), transparent: true, depthWrite: false,
  side: THREE.DoubleSide, forceSinglePass: true, toneMapped: false, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
  blendSrc: THREE.ZeroFactor, blendDst: THREE.SrcColorFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor });
vinylMulMat.color.setRGB(VINYL_T.x, VINYL_T.y, VINYL_T.z);
function vinylMulPatch(mat, ring) {
  mat.onBeforeCompile = (sh) => { // the neck's sway as in the shaded passes; welds (double vinyl) / neck cut-out
    Object.assign(sh.uniforms, FLEX);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nuniform vec3 rtFlexBase, rtFlexUp, rtFlexOff; varying vec3 vRtW;')
      .replace('#include <project_vertex>', `vec4 rtWp = modelMatrix * vec4(transformed, 1.0);
        { float hh = dot(rtWp.xyz - rtFlexBase, rtFlexUp); float k = smoothstep(0.15, 1.1, hh); rtWp.xyz += rtFlexOff * (k * k); }
        vRtW = rtWp.xyz; vec4 mvPosition = viewMatrix * rtWp; gl_Position = projectionMatrix * mvPosition;`);
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vRtW;' + VINYL_GLSL)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + (ring
        ? '{ float a, rd; float sm = rtSeam(rtRingLocal(vRtW), a, rd); diffuseColor.rgb *= mix(vec3(1.0), diffuseColor.rgb, sm); }'
        : 'if (rtInTube(vRtW) < 0.97) discard;'));
  };
  mat.customProgramCacheKey = () => 'vinylMul' + (ring ? 'Ring' : 'Neck');
}
vinylMulPatch(vinylMulMat, true);
const vinylMulNeckMat = vinylMulMat.clone(); vinylMulPatch(vinylMulNeckMat, false);
const clipKeepBelow = [new THREE.Plane(new THREE.Vector3(0, -1, 0), POOL.waterY + 0.002)];
const clipKeepAbove = [new THREE.Plane(new THREE.Vector3(0, 1, 0), -POOL.waterY)];
vinylMulMat.clippingPlanes = clipKeepAbove; vinylMulNeckMat.clippingPlanes = clipKeepAbove;
// The pool shell was decimated into long triangles that fan out from the drain and lamp niches; their vertices on
// the rim carry the rim's tilted normals, which drew a shading streak across the floor. Vertices lying on the
// floor or a wall plane get that plane's normal.
function flattenShellNormals(o) {
  const P = o.geometry.attributes.position, N = o.geometry.attributes.normal;
  if (!P || !N) return;
  o.updateMatrixWorld(true);
  const inv = new THREE.Matrix3().getNormalMatrix(o.matrixWorld).invert();
  const v = new THREE.Vector3(), n = new THREE.Vector3(); const e = 0.002;
  for (let i = 0; i < P.count; i++) {
    v.fromBufferAttribute(P, i).applyMatrix4(o.matrixWorld);
    const inX = Math.abs(v.x) < POOL.hx - e, inZ = Math.abs(v.z) < POOL.hz - e, inY = v.y > POOL.floorY + e && v.y < POOL.waterY;
    if (Math.abs(v.y - POOL.floorY) < e && inX && inZ) n.set(0, 1, 0);
    else if (Math.abs(Math.abs(v.x) - POOL.hx) < e && inZ && inY) n.set(-Math.sign(v.x), 0, 0);
    else if (Math.abs(Math.abs(v.z) - POOL.hz) < e && inX && inY) n.set(0, 0, -Math.sign(v.z));
    else continue;
    n.applyMatrix3(inv).normalize();
    N.setXYZ(i, n.x, n.y, n.z);
  }
  N.needsUpdate = true;
}
function prep(root, tag) {
  const clones = [];
  root.traverse((o) => {
    if (!o.isMesh || o.userData.vinylClone) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const out = mats.map((m) => {
      const n = (m.name || '').replace(/__rt$/, '');
      if (!matCache[n]) matCache[n] = buildMaterial(m.name || 'unnamed', m);
      return matCache[n];
    });
    o.material = Array.isArray(o.material) ? out : out[0];
    const name = (o.material.name || '');
    if (o.material.name === 'ENV_tile') flattenShellNormals(o);
    if (VINYL.has(name)) {
      // below the waterline: the opaque pass (seen through the water); above it: translucent vinyl in the
      // transparent pass. Neither casts a depth shadow: the sun passes through it, tinted (tint pass, layer 5).
      o.material.clippingPlanes = clipKeepBelow;
      o.layers.set(0); o.layers.enable(5); o.castShadow = false; o.receiveShadow = true;
      const cn = name + '_clear';
      if (!matCache[cn]) { matCache[cn] = buildMaterial(cn, o.material); matCache[cn].clippingPlanes = clipKeepAbove;
        matCache[cn].forceSinglePass = true; } // one pass for both faces: RT_BACKT sees the far wall as a back face
      clones.push([o, cn]);
      if (o.geometry) o.geometry.computeBoundingSphere();
      return;
    }
    if (TRANSPARENT.has(name)) { o.layers.set(2); o.castShadow = false; o.renderOrder = 2; return; }
    o.layers.set(0);
    const plant = tag === 'plants';
    if (!plant) o.layers.enable(6);
    if (tag === 'rcsub' || /ladder/i.test(o.parent?.name || '') || /ladder/i.test(o.name)) o.layers.enable(7);
    o.castShadow = !plant; o.receiveShadow = true;
    if (o.geometry) o.geometry.computeBoundingSphere(); // recompute from the (dequantised) positions
  });
  for (const [o, cn] of clones) {
    // same renderOrder: three sorts the pieces back to front by their bounding-sphere centres, and within a piece
    // the multiply clone (created first, lower id) draws before its shading clone
    [[cn === 'flamingo_vinyl_clear' ? vinylMulMat : vinylMulNeckMat, 1], [matCache[cn], 1]].forEach(([mat, order]) => {
      const c = new THREE.Mesh(o.geometry, mat);
      c.userData.vinylClone = true; c.position.copy(o.position); c.quaternion.copy(o.quaternion); c.scale.copy(o.scale);
      c.layers.set(2); c.renderOrder = order; c.castShadow = false; c.receiveShadow = true;
      o.parent.add(c);
    });
  }
  if (tag === 'flamingo') for (const [n, m] of Object.entries(matCache))
    if (n.startsWith('flamingo') && m.isMeshStandardMaterial) { m.envMap = probeEnv; m.envMapIntensity = 1; }
}
async function loadAll(onFirst) {
  const meansP = fetch('assets/tex/means.json').then(r => r.json()).then(setTexMeans).catch(() => {});
  const jsonP = Promise.all([fetch('assets/scene_day.json').then(r => r.json()), fetch('assets/scene_night.json').then(r => r.json())]);
  await meansP;
  const [jd, jn] = await jsonP; info.day = jd; info.night = jn;
  const first = ['env', 'flamingo', 'rcboat', 'rcsub'];
  const gl = await Promise.all(first.map(loadGLB));
  first.forEach((n, i) => {
    const g = gl[i].scene; prep(g, n);
    if (n === 'env') { scene.add(g); groups.env = g; }
    else { const grp = new THREE.Group(); grp.add(g); scene.add(grp); props[n] = grp; }
  });
  setupFixtures();
  placeProps();
  applyLights();
  updateDayLighting(); // the environment map is part of every program's key: set it before compiling
  await precompile(scene);
  { // full-screen and off-screen pass programs that the scene compile does not see: the in-water volume (sun shafts,
    // night beams), the bounce atlas blur and the tint pass with the ball's gores
    // (with the real textures bound: ANGLE builds a new shader variant when a sampler's texture type changes)
    const tmp = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
    const vu = volMat.uniforms;
    vu.tDepth.value = rtMain.depthTexture; vu.tUw.value = uwShadowRT.depthTexture; vu.tC.value = water.caustic.texture;
    vu.sunOn.value = 1;
    try { fs(volMat, tmp); fs(volMat, rtFinalA); fs(water.atlasBlurMat, tmp); } catch (e) { console.warn('warm-up', e); }
    vu.sunOn.value = 0;
    tmp.dispose(); renderer.setRenderTarget(null);
    // one hidden underwater view while the loading screen is up: the first draw of every pool-interior material in
    // the mirror pass otherwise finishes compiling lazily (a ~1 s hitch on the first dive)
    try {
      const wc = camera.clone(); wc.aspect = W / H; wc.updateProjectionMatrix();
      wc.position.set(-2.35, -0.78, 1.05); wc.lookAt(1.8, -0.95, -0.6); wc.updateMatrixWorld();
      S.sunDir = S.sunDir || new THREE.Vector3(0, 1, 0);
      renderView(wc, rtFinalA, null);
      wc.position.set(1.2, -1.0, -0.6); wc.lookAt(0.5, 0.6, 0.4); wc.updateMatrixWorld(); renderView(wc, rtFinalA, null);
    } catch (e) { console.warn('warm view', e); }
    renderer.setRenderTarget(null);
  }
  onFirst();
  const second = ['plants', `palms_${Q.palms === 'hi' ? 'lo' : 'lo'}`, 'hedge_lo'];
  for (const n of second) {
    const g = (await loadGLB(n)).scene; prep(g, n.split('_')[0]); await precompile(g); scene.add(g); groups[n.split('_')[0]] = g;
    renderer.shadowMap.needsUpdate = true;
  }
  $('#loading').hidden = true; tlog('loading screen hidden');
  showHint();
  loadMist();
  if (Q.palms === 'hi') upgradeLOD();
}
// a small "you can move around" hint 7 s after the scene is up, only if nobody has touched it yet; it fades on the
// first touch, scroll or key, or after another 7 s
function showHint() {
  const h = $('#hint'); if (!h) return;
  if (!coarse) $('#hintSub').textContent = '· scroll to zoom';
  let gone = false, shown = false;
  const hide = () => { if (gone) return; gone = true; ['pointerdown', 'wheel', 'keydown'].forEach(ev => removeEventListener(ev, hide, true));
    if (shown) { h.classList.remove('show'); setTimeout(() => { h.hidden = true; }, 700); } };
  ['pointerdown', 'wheel', 'keydown'].forEach(ev => addEventListener(ev, hide, true));
  setTimeout(() => {
    if (gone) return;
    shown = true; h.hidden = false; requestAnimationFrame(() => h.classList.add('show'));
    setTimeout(hide, 7000);
  }, 7000);
}
async function upgradeLOD() {
  for (const n of ['palms', 'hedge']) {
    if (groups[n + '_hi']) continue;
    const g = (await loadGLB(n + '_hi')).scene; prep(g, n); await precompile(g);
    scene.add(g); scene.remove(groups[n]); groups[n + '_lo'] = groups[n]; groups[n] = g; groups[n + '_hi'] = g;
    renderer.shadowMap.needsUpdate = true;
  }
}
function downgradeLOD() {
  for (const n of ['palms', 'hedge']) if (groups[n + '_lo'] && groups[n] !== groups[n + '_lo']) {
    scene.remove(groups[n]); groups[n] = groups[n + '_lo']; scene.add(groups[n]);
  }
}

const T0 = performance.now(); const tlog = (s) => { if (IS_TEST) console.log('T+' + Math.round(performance.now() - T0) + 'ms ' + s); };
const emptyScene = new THREE.Scene();
async function precompile(obj) {
  tlog('precompile start ' + (obj.name || obj.type));
  // compile while the loading screen shows (parallel compile where supported), incl. the clipped mirror-pass variants
  try {
    const tgt = obj === scene ? null : scene;
    renderer.setRenderTarget(rtMain);
    await renderer.compileAsync(obj, camera, tgt);
    // clipping state is only set up inside render(): prime it with an empty render, then compile the mirror variants
    renderer.clippingPlanes = clipAbove; renderer.render(emptyScene, camera);
    await renderer.compileAsync(obj, camera, tgt);
  } catch (e) { console.warn('precompile', e); }
  renderer.clippingPlanes = []; renderer.setRenderTarget(null);
  tlog('precompile done');
}
// light fixtures from the scene JSON (Blender coordinates -> three)
let subLocal = null;
function setupFixtures() {
  const ln = info.night.lights;
  ['L_uplight_1', 'L_uplight_2', 'L_uplight_3'].forEach((k, i) => {
    const l = ln[k]; const p = B2T(l.pos), d = B2T(l.dir);
    L.up[i].position.copy(p); L.up[i].target.position.copy(p.clone().add(d));
  });
  ['L_path_1', 'L_path_2', 'L_path_3'].forEach((k, i) => { const p = B2T(ln[k].pos); L.path[i].position.copy(p); L.path[i].target.position.copy(p).add(new THREE.Vector3(0, -1, 0)); });
  L.aim.position.copy(B2T(ln.L_spot.pos));
  // sub headlight in the sub's local frame (day file: pose and light are consistent)
  const md = new THREE.Matrix4().fromArray(info.day.poses.PROP_rcsub.flat()).transpose();
  const inv = md.clone().invert();
  const lp = new THREE.Vector3(...info.day.lights.L_sub_head.pos).applyMatrix4(inv);
  const ld = new THREE.Vector3(...info.day.lights.L_sub_head.dir).transformDirection(inv);
  subLocal = { pos: new THREE.Vector3(lp.x, lp.z, -lp.y), dir: new THREE.Vector3(ld.x, ld.z, -ld.y).normalize() };
  LAMPS.forEach((lm, i) => { const l = i ? L.lampS : L.lampW; l.position.copy(lm.pos); l.target.position.copy(lm.pos.clone().add(lm.axis)); });
  LAMPS.forEach(lm => { lm.E = escapeCentroid(lm.pos, lm.axis, Math.cos(THREE.MathUtils.degToRad(75)), Math.cos(THREE.MathUtils.degToRad(75 * 0.7)), 4096, 3); });
  [[L.escW, LAMPS[0].E], [L.escS, LAMPS[1].E]].forEach(([l, E]) => {
    l.position.copy(E); l.target.position.copy(E.clone().add(new THREE.Vector3(0.35, 1, 0)));
  });
  U.rtEscPos.value[0].copy(LAMPS[0].E); U.rtEscPos.value[1].copy(LAMPS[1].E);
}

// ------------------------------------------------------------------ sun position (2026-06-21, San Diego; site rotation as DESIGN r2)
function sunDirection(hours, bearingOfX) {
  const lat = THREE.MathUtils.degToRad(32.72), dec = THREE.MathUtils.degToRad(23.44);
  const ha = THREE.MathUtils.degToRad(15 * (hours - (12 + 51 / 60)));
  const el = Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(ha));
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(lat) - Math.tan(dec) * Math.cos(lat)) + Math.PI; // from north, clockwise
  const phi = THREE.MathUtils.degToRad(bearingOfX) - az;
  return { dir: new THREE.Vector3(Math.cos(el) * Math.cos(phi), Math.sin(el), -Math.cos(el) * Math.sin(phi)), el };
}
function sunIrradiance(el) { // normal-incidence direct sun (klx) and colour, simple clear-sky transmittance
  const s = Math.max(Math.sin(el), 0.0);
  const m = 1 / (s + 0.50572 * Math.pow(Math.max(THREE.MathUtils.radToDeg(el), 0) + 6.07995, -1.6364));
  const tau = [0.085, 0.255, 0.455];
  const T = tau.map(t => Math.exp(-t * m));
  const E = 118 * T[1];
  return { E, color: new THREE.Color(T[0] / T[1], 1, T[2] / T[1]) };
}

let skyDirty = true;
function updateDayLighting() {
  const { dir, el } = sunDirection(S.time, S.bearing);
  S.sunDir = dir;
  sky.material.uniforms.sunPosition.value.copy(dir);
  cubeCam.update(renderer, skyScene);
  envRT && envRT.dispose();
  envRT = pmrem.fromCubemap(skyCube.texture);
  const Eraw = envIrradiance(envRT.texture);
  const target = 10 * Math.pow(Math.max(Math.sin(el), 0.02), 0.6); // clear-sky diffuse horizontal, klx (10 klx at high sun)
  scene.environment = envRT.texture; scene.background = skyCube.texture;
  scene.environmentIntensity = scene.backgroundIntensity = Eraw > 0 ? target / Eraw : 1.4;
  S.envE = target;
  const si = sunIrradiance(el);
  sun.intensity = el > 0 ? si.E : 0; sun.color.copy(si.color);
  sun.position.copy(dir).multiplyScalar(30); sun.target.position.set(0, 0, 0);
  surfMat.uniforms.sky.value = skyCube.texture; surfMat.uniforms.skyGain.value = scene.backgroundIntensity;
  skyDirty = false;
}
async function loadNightSky() {
  if (nightCube) return;
  const t = await new RGBELoader().loadAsync('assets/tex/night_sky.hdr.wasm');
  t.mapping = THREE.EquirectangularReflectionMapping;
  nightEquirect = t;
  nightCube = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType }).fromEquirectangularTexture(renderer, t);
}
let nightEnv = null;
function updateNightLighting() {
  if (!nightCube) return;
  if (!nightEnv) nightEnv = pmrem.fromEquirectangular(nightEquirect);
  const Eraw = envIrradiance(nightEnv.texture);
  scene.environment = nightEnv.texture; scene.background = nightCube.texture;
  scene.environmentIntensity = scene.backgroundIntensity = Eraw > 0 ? 1.8e-4 / Eraw : 1.8e-4 / 0.1; // ~0.18 lx sky (DESIGN r3: x6, moonlit + skyglow)
  scene.backgroundRotation.set(0, THREE.MathUtils.degToRad(154), 0); scene.environmentRotation.copy(scene.backgroundRotation);
  const md = B2T(info.night.lights.L_moon.dir).negate();
  S.sunDir = md;
  sun.position.copy(md).multiplyScalar(30); sun.intensity = 2.0e-4; sun.color.copy(kelvin(4100));
  surfMat.uniforms.sky.value = nightCube.texture; surfMat.uniforms.skyGain.value = scene.backgroundIntensity;
  skyDirty = false;
}

// ------------------------------------------------------------------ night state
function applyLights() {
  const n = S.night;
  const lampC = S.lampColor;
  // every light stays in the scene; switching only changes intensity, so no shader is ever recompiled
  const set = (l, on) => { l.intensity = on ? l.userData.I0 : 0; };
  [L.lampW, L.lampS].forEach(l => { set(l, n && S.lampOn); l.color.copy(lampC); });
  set(L.escW, n && S.lampOn); set(L.escS, n && S.lampOn);
  set(L.sub, S.subLight); L.escSub.intensity = 0;
  L.up.forEach(l => set(l, n && S.uplights));
  L.path.forEach(l => set(l, n));
  set(L.aim, S.spot);
  for (const m of Object.values(matCache)) {
    if (m.userData.glow === 'pool') { m.emissive.copy(lampC); m.emissiveIntensity = n && S.lampOn ? 22 : 0; m.opacity = n && S.lampOn ? 0.95 : 0.35; }
    if (m.userData.glow === 'uplight') { m.emissive.copy(kelvin(3000)); m.emissiveIntensity = n && S.uplights ? 8 : 0; }
    if (m.userData.glow === 'sub') { m.emissive.copy(kelvin(6000)); m.emissiveIntensity = S.subLight ? 60 : 0; }
    if (m.userData.glow === 'path') { m.emissive.copy(kelvin(2700)); m.emissiveIntensity = n ? 0.9 : 0; }
  }
  U.rtSigmaS.value = n ? 0.12 : 0;       // night turbidity (DESIGN 3.3, r3), day: library-pure water
  U.rtNight.value = n ? 1 : 0;
  surfMat.uniforms.sigS.value = U.rtSigmaS.value;
  U.rtEscCol.value[0].set(lampC.r, lampC.g, lampC.b); U.rtEscCol.value[1].set(lampC.r, lampC.g, lampC.b);
  const sc = kelvin(6000); U.rtEscCol.value[2].set(sc.r, sc.g, sc.b);
  renderer.shadowMap.needsUpdate = true;
  skyDirty = true;
}
function aimSpot() {
  const y = THREE.MathUtils.degToRad(S.spotYaw), p = THREE.MathUtils.degToRad(S.spotPitch);
  const d = new THREE.Vector3(Math.cos(p) * Math.cos(y), Math.sin(p), -Math.cos(p) * Math.sin(y));
  L.aim.target.position.copy(L.aim.position).add(d);
  renderer.shadowMap.needsUpdate = true;
}

// ------------------------------------------------------------------ animation (props)
const anim = { t: 0, boatPhase: -2.4, subPhase: 2.0, flamY: POOL.waterY, flamV: 0, fph: 0, wm: null };
// water settings: wind-chop gain (1 = DESIGN r1 chop, 1.6 mm rms), the float's wander (amplitudes m, rate rad/s)
// and how much it rocks on its own. The breeze drops after dark (x0.6). Chosen values.
const WMODE = {
  calm: { gain: 0.12, ax: 0.30, az: 0.10, w: 0.026, rock: 0.35 },
  breeze: { gain: 0.7, ax: 0.60, az: 0.22, w: 0.05, rock: 1.0 },
  boat: { gain: 0.8, ax: 0.25, az: 0.06, w: 0.043, rock: 1.0 },
  rain: { gain: 0.35, ax: 0.40, az: 0.15, w: 0.035, rock: 0.7 }, // a sun shower: the drops' rings break up the caustics
};
const BALL_WIND = { calm: 0.008, breeze: 0.045, boat: 0.04, rain: 0.03 }; // m/s^2 on the light, big beach ball
const RAIN_RATE = 900; // drops per second landing in the pool (~55 per m^2 per s: light-moderate rain)
// pool filter: two return jets on the east wall push water west; their small surface boils never stop
const JETS = [new THREE.Vector2(2.45, -0.78), new THREE.Vector2(2.45, 0.78)];
const yawFromDir = (dx, dz) => Math.atan2(-dz, dx);
const sources = [];
function animate(dt) {
  if (!S.paused) anim.t += dt;
  const t = anim.t;
  sources.length = 0;
  // ease between water settings (no jumps)
  const wt = WMODE[S.water] || WMODE.breeze;
  if (!anim.wm) anim.wm = Object.assign({}, wt);
  const ke = Math.min(1, dt * 0.35);
  for (const k of ['ax', 'az', 'w', 'rock']) anim.wm[k] += (wt[k] - anim.wm[k]) * ke;
  const gu = water.composeMat.uniforms.gain;
  gu.value += (wt.gain * (S.night ? 0.6 : 1) - gu.value) * Math.min(1, dt * 0.5);
  if (!S.paused) anim.fph += anim.wm.w * dt;
  const boatOn = S.water === 'boat';
  if (props.rcboat) props.rcboat.visible = boatOn;
  if (!S.paused) fx.fountain.update(dt, sources, 6);
  if (!S.paused && FOUNT.on) for (let k = 0; k < 2; k++)
    sources.push({ x: FOUNT.x + (Math.random() - 0.5) * 0.12, z: FOUNT.z + (Math.random() - 0.5) * 0.12, r: 0.05, a: (Math.random() - 0.6) * 1.2e-3 });
  if (!S.paused) for (const j of JETS)
    sources.push({ x: j.x + (Math.random() - 0.5) * 0.35, z: j.y + (Math.random() - 0.5) * 0.25, r: 0.06, a: (Math.random() - 0.5) * 2.4e-4 });
  // flamingo: a 1.5 m float averages out the short wind ripples; it heaves and rocks slowly on damped springs,
  // rocks a little more when the boat's wake passes, and its soft vinyl neck sways a beat behind the body
  if (props.flamingo) {
    const fl = anim.fl || (anim.fl = { y: 0, vy: 0, rx: 0, vrx: 0, rz: 0, vrz: 0, o: new THREE.Vector2(), vo: new THREE.Vector2(),
      px: null, pz: 0, vx: 0, vz: 0, wake: 0, prevY: POOL.waterY, ptx: 0, ptz: 0, vtx: 0, vtz: 0 });
    const h0 = Math.min(dt, 1 / 30);
    // wander: the filter current carries it around slowly; the breeze pushes it farther
    const x = 0.25 + anim.wm.ax * Math.sin(anim.fph), z = anim.wm.az * Math.sin(1.42 * anim.fph + 1.3);
    // ripples averaged over the ring's waterline (16 points): what the float actually feels
    let ha = 0, hxa = 0, hza = 0;
    for (let i = 0; i < 16; i++) {
      const a = i / 16 * Math.PI * 2;
      const [h, hx, hz] = water.ambientAt(x + 0.6 * Math.cos(a), z + 0.48 * Math.sin(a));
      ha += h / 16; hxa += hx / 16; hza += hz / 16;
    }
    // boat wake: when the boat passes within ~1.3 m, a decaying rocking push (about 1 Hz, up to ~1.5 deg)
    const bp = props.rcboat && boatOn ? props.rcboat.position : null;
    let wx = 0, wz = 0;
    fl.wake *= Math.exp(-h0 / 2.5);
    if (bp) {
      const dx = x - bp.x, dz = z - bp.z, d = Math.hypot(dx, dz);
      fl.wake = Math.max(fl.wake, THREE.MathUtils.smoothstep(1.4 - d, 0, 0.6));
      const s = fl.wake * 0.026 * Math.sin(2 * Math.PI * 1.05 * t);
      wx = s * dx / Math.max(d, 0.1); wz = s * dz / Math.max(d, 0.1);
    }
    const spring = (pos, vel, target, f, zeta) => { // semi-implicit damped spring
      const w = 2 * Math.PI * f; const acc = w * w * (target - pos) - 2 * zeta * w * vel;
      vel += acc * h0; return [pos + vel * h0, vel];
    };
    const rk = anim.wm.rock;
    const tY = ha + rk * 0.0015 * Math.sin(2 * Math.PI * 0.21 * t) + fl.wake * 0.002 * Math.sin(2 * Math.PI * 1.05 * t + 0.7);
    [fl.y, fl.vy] = spring(fl.y, fl.vy, tY, 0.9, 0.55);
    const tRz = -hxa * 0.8 + rk * 0.006 * Math.sin(2 * Math.PI * 0.13 * t) + wx;
    const tRx = hza * 0.8 + rk * 0.005 * Math.sin(2 * Math.PI * 0.17 * t + 1) - wz;
    [fl.rz, fl.vrz] = spring(fl.rz, fl.vrz, tRz, 0.55, 0.35);
    [fl.rx, fl.vrx] = spring(fl.rx, fl.vrx, tRx, 0.55, 0.35);
    const y = POOL.waterY + fl.y;
    const g = props.flamingo;
    g.position.set(x, y, z);
    g.rotation.set(0, 0, 0); g.rotation.order = 'YZX';
    g.rotation.y = THREE.MathUtils.degToRad(140) + 0.5 * Math.sin(0.021 * t);
    g.rotation.z = fl.rz; g.rotation.x = fl.rx;
    // neck: a soft 1.5 Hz spring driven by the head's acceleration from the body's rocking, plus a light breeze
    const headX = x + Math.sin(fl.rz) * -0.9, headZ = z + Math.sin(fl.rx) * 0.9;
    if (fl.px === null) { fl.px = headX; fl.pz = headZ; }
    const vhx = (headX - fl.px) / Math.max(h0, 1e-3), vhz = (headZ - fl.pz) / Math.max(h0, 1e-3);
    const ahx = (vhx - fl.vtx) / Math.max(h0, 1e-3), ahz = (vhz - fl.vtz) / Math.max(h0, 1e-3);
    fl.px = headX; fl.pz = headZ; fl.vtx = vhx; fl.vtz = vhz;
    const wn = 2 * Math.PI * 1.5, ze = 0.12;
    const breezeX = 0.006 * Math.sin(2 * Math.PI * 0.23 * t), breezeZ = 0.004 * Math.sin(2 * Math.PI * 0.19 * t + 2);
    fl.vo.x += (wn * wn * (breezeX - fl.o.x) - 2 * ze * wn * fl.vo.x - THREE.MathUtils.clamp(ahx, -3, 3)) * h0;
    fl.vo.y += (wn * wn * (breezeZ - fl.o.y) - 2 * ze * wn * fl.vo.y - THREE.MathUtils.clamp(ahz, -3, 3)) * h0;
    fl.o.x = THREE.MathUtils.clamp(fl.o.x + fl.vo.x * h0, -0.04, 0.04); fl.o.y = THREE.MathUtils.clamp(fl.o.y + fl.vo.y * h0, -0.04, 0.04);
    g.updateMatrixWorld(true); FLEX.rtFltInv.value.copy(g.matrixWorld).invert();
    FLEX.rtFlexBase.value.copy(g.position);
    FLEX.rtFlexUp.value.set(0, 1, 0).applyEuler(g.rotation);
    FLEX.rtFlexOff.value.set(fl.o.x, 0, fl.o.y);
    const vy = (y - fl.prevY) / Math.max(dt, 1e-3); fl.prevY = y;
    // ripples: the ring heaving (4 points on its waterline, rotated with it) and pushing water as it drifts
    const cy = Math.cos(g.rotation.y), sy = Math.sin(g.rotation.y);
    for (let i = 0; i < 4; i++) {
      const a = i / 4 * Math.PI * 2 + 0.4, lx = 0.68 * Math.cos(a), lz = 0.53 * Math.sin(a);
      sources.push({ x: x + lx * cy + lz * sy, z: z - lx * sy + lz * cy, r: 0.09, a: -vy * 0.00035 });
    }
    if (fl.lx !== undefined && dt > 0 && !S.paused) {
      const vx = (x - fl.lx) / dt, vz = (z - fl.lz) / dt, sp = Math.hypot(vx, vz);
      if (sp > 1e-4) {
        const ux = vx / sp, uz = vz / sp;
        sources.push({ x: x + ux * 0.72, z: z + uz * 0.6, r: 0.1, a: sp * 6e-4 });
        sources.push({ x: x - ux * 0.72, z: z - uz * 0.6, r: 0.1, a: -sp * 6e-4 });
      }
    }
    fl.lx = x; fl.lz = z;
    water.composeMat.uniforms.flt.value.set(x, z, g.rotation.y, 1);
  }
  // RC boat: loop around the float at 0.8 m/s (DESIGN wake speed), banking into the turn
  if (props.rcboat && boatOn) {
    const a = 2.05, b = 1.08;
    const per = 2 * Math.PI * Math.sqrt((a * a + b * b) / 2);
    if (!S.paused) anim.boatPhase += dt * 0.8 * 2 * Math.PI / per;
    const ph = anim.boatPhase;
    const x = a * Math.cos(ph), z = b * Math.sin(ph);
    const dx = -a * Math.sin(ph), dz = b * Math.cos(ph);
    const g = props.rcboat; g.rotation.order = 'YZX';
    g.position.set(x, POOL.waterY + 0.002 + 0.2 * water.ambientAt(x, z)[0], z);
    g.rotation.y = yawFromDir(dx, dz);
    g.rotation.z = THREE.MathUtils.degToRad(4) + 0.01 * Math.sin(7 * t);
    g.rotation.x = -THREE.MathUtils.degToRad(7) * Math.sign(1) * 0.8;
    if (!S.paused) {
      const fx = Math.cos(g.rotation.y), fz = -Math.sin(g.rotation.y);
      const sx = -fz, sz = fx;
      for (const [lx, amp] of [[0.2, -0.00045], [0.0, -0.0003], [-0.22, -0.0002]])
        for (const s of [-0.075, 0.075]) sources.push({ x: x + fx * lx + sx * s, z: z + fz * lx + sz * s, r: 0.05, a: amp });
      // propeller churn behind the stern
      sources.push({ x: x - fx * 0.36 + (Math.random() - 0.5) * 0.03, z: z - fz * 0.36 + (Math.random() - 0.5) * 0.03, r: 0.025, a: (Math.random() - 0.5) * 0.0012 });
    }
  }
  // RC sub: cruise below the surface; every ~32 s it noses up for a look at the palms
  if (props.rcsub) {
    if (!S.paused) anim.subPhase += dt * 0.25 / 1.2;
    const ph = anim.subPhase;
    const x = 1.55 * Math.cos(-ph), z = 0.62 * Math.sin(-ph);
    const dx = 1.55 * Math.sin(-ph), dz = -0.62 * Math.cos(-ph);
    const cyc = (t % 32) / 32;
    const look = THREE.MathUtils.smoothstep(cyc, 0.55, 0.65) * (1 - THREE.MathUtils.smoothstep(cyc, 0.85, 0.95));
    const y = -0.9 + 0.08 * Math.sin(0.4 * t) + 0.3 * look;
    const g = props.rcsub; g.rotation.order = 'YZX';
    g.position.set(x, y, z);
    g.rotation.y = yawFromDir(dx, dz);
    g.rotation.z = THREE.MathUtils.degToRad(4 + 31 * look) + 0.05 * Math.cos(0.4 * t);
    g.rotation.x = 0.03 * Math.sin(0.5 * t);
    g.updateMatrixWorld(true);
    if (subLocal) {
      const p = subLocal.pos.clone().applyMatrix4(g.matrixWorld);
      const d = subLocal.dir.clone().transformDirection(g.matrixWorld);
      L.sub.position.copy(p); L.sub.target.position.copy(p.clone().add(d));
      anim.subLight = { pos: p, axis: d };
    }
  }
  if (pendingDrop) { sources.push(pendingDrop); pendingDrop = null; }
  // your finger in the water (Touch): a short wake along the drag
  for (const s of touchSrc.splice(0, 10)) sources.push(s);
  touchSrc.length = 0;
  // beach ball: drifts and bobs; a drop from above splashes (crater, rising ring, a crown of spray)
  if (fx.ball && fx.ball.group.visible) {
    const g = props.flamingo;
    const imp = fx.ball.update(dt, { water, paused: S.paused, wind: BALL_WIND[S.water] || 0.03,
      flt: g ? { x: g.position.x, z: g.position.z, yaw: g.rotation.y } : null,
      boat: props.rcboat && boatOn ? props.rcboat.position : null }, sources);
    if (imp) {
      const k = THREE.MathUtils.clamp(imp.v / 6, 0.3, 1.4);
      sources.push({ x: imp.x, z: imp.z, r: 0.14, a: -0.02 * k });
      sources.push({ x: imp.x, z: imp.z, r: 0.32, a: 0.0012 * k });
      fx.spray.emit(imp.x, imp.z, imp.v, BALL_R);
    }
  }
  if (fx.spray) fx.spray.update(S.paused ? 0 : dt, deckY, sources, 6);
  if (mistRip.length) { // mist drops landing in the pool (the module rate-limits them to 6 per 0.1 s)
    const rmin = Math.max(0.012, 0.9 * POOL.sx / Q.sim);
    for (const r of mistRip.splice(0)) if (!S.paused && sources.length < 44) sources.push({ x: r.x, z: r.z, r: rmin * 1.2, a: -0.004 * Math.sqrt(Math.min(r.s, 4)) });
  }
  // rain: drops landing anywhere on the pool (not under the float's tube)
  if (S.water === 'rain' && !S.paused) {
    anim.rainAcc = (anim.rainAcc || 0) + RAIN_RATE * dt;
    const rmin = Math.max(0.012, 0.9 * POOL.sx / Q.sim);
    let n = 0; const room = Math.max(0, 46 - sources.length);
    while (anim.rainAcc >= 1 && n < room) {
      anim.rainAcc -= 1; n++;
      sources.push({ x: (Math.random() * 2 - 1) * POOL.hx, z: (Math.random() * 2 - 1) * POOL.hz, r: rmin * (1 + 0.4 * Math.random()), a: -(0.0006 + 0.0009 * Math.random()) });
    }
    anim.rainAcc = Math.min(anim.rainAcc, 40);
  }
  for (const m of Object.values(matCache)) if (m.userData.propInv && props[m.userData.propInv]) {
    props[m.userData.propInv].updateMatrixWorld(true);
    const inv = props[m.userData.propInv].matrixWorld.clone().invert();
    if (m.userData.rt.extraUniforms.rtPropInv) m.userData.rt.extraUniforms.rtPropInv.value.copy(inv);
  }
}
let pendingDrop = null;
const touchSrc = [];

// ------------------------------------------------------------------ camera
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true; controls.dampingFactor = 0.08;
controls.minDistance = 0.25; controls.maxDistance = 16; controls.target.set(0, -0.2, 0);
const fly = new FlyControls(camera, canvas);
fly.enabled = false;
function setFov() {
  if (S.mode === 'tour') camera.fov = (tour.fov || 60) * (camera.aspect < 1 ? 1.3 : 1);
  else if (S.view === 'hero' && S.mode === 'hero') {
    const hf = 2 * Math.atan(18 / 14); // 14 mm on 36 mm (DESIGN 6)
    camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(hf / 2) / camera.aspect));
    camera.fov = Math.min(camera.fov, 110);
  } else camera.fov = camera.aspect < 1 ? 78 : 60;
  camera.updateProjectionMatrix();
}
function camFromBlender(m) {
  const M = new THREE.Matrix4().fromArray(m.flat()).transpose();
  const Cb = new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);
  return Cb.multiply(M);
}
const VIEWS = {
  hero: () => { const M = camFromBlender(info.day.cams.CAM_main.matrix); return { M }; },
  deck: () => { const M = camFromBlender(info.day.cams.CAM_alt.matrix); return { M }; },
  under: () => ({ pos: new THREE.Vector3(-2.35, -0.78, 1.05), look: new THREE.Vector3(1.8, -0.95, -0.6) }),
  palms: () => ({ pos: new THREE.Vector3(-1.9, 1.3, 1.25), look: new THREE.Vector3(3.6, 4.4, -0.5) }),
  above: () => ({ pos: new THREE.Vector3(-4.6, 4.2, 3.4), look: new THREE.Vector3(0.6, -0.6, -0.2) }),
  glass: () => { const c = fx.glass.C; return { pos: new THREE.Vector3(c.x + 0.5, c.y + 0.3, c.z + 0.42), look: new THREE.Vector3(c.x + 0.03, c.y + 0.03, c.z - 0.04) }; },
  sunrays: () => sunraysPose(0),
};
// under water, looking up past the float toward the sun: the shafts, Snell's window and the translucent vinyl.
// The camera sits 1.1 m below the surface, on the far side of the float from the sun (turned by `turn` rad around it).
function sunraysPose(turn) {
  const f = props.flamingo ? props.flamingo.position : new THREE.Vector3(0.25, POOL.waterY, 0);
  const s = S.sunDir || new THREE.Vector3(0, 1, 0);
  const h = new THREE.Vector3(s.x, 0, s.z); if (h.lengthSq() < 1e-4) h.set(1, 0, 0); h.normalize();
  h.applyAxisAngle(new THREE.Vector3(0, 1, 0), turn);
  const pos = new THREE.Vector3(THREE.MathUtils.clamp(f.x - h.x * 1.0, -POOL.hx + 0.25, POOL.hx - 0.25), POOL.waterY - 1.1,
    THREE.MathUtils.clamp(f.z - h.z * 1.0, -POOL.hz + 0.25, POOL.hz - 0.25));
  return { pos, look: new THREE.Vector3(f.x + h.x * 0.35, POOL.waterY + 0.25, f.z + h.z * 0.35) };
}

// ------------------------------------------------------------------ guided tour: every effect, one shot each
// Each shot sets the scene, then dollies the camera from one pose to another (eased) with a caption; a dip to black
// hides the switch. Any touch on the scene, or the button, stops it and puts everything back as it was.
const tour = { on: false, token: 0, shot: null, t0: 0, fov: 60, saved: null };
const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
const TOUR = [
  { cap: 'Caustics traced through the live water surface, every frame', fov: 64, dur: 9,
    set: { night: false, time: 14.333, water: 'breeze' },
    path: () => ({ a: { pos: V3(-2.45, -0.085, 0.35), look: V3(0.3, 0.05, -0.1) }, b: { pos: V3(-1.75, -0.08, 0.1), look: V3(0.3, -0.02, 0.0) } }) },
  { cap: 'Under water: sun shafts, Snell\'s window, a float of translucent pink vinyl', fov: 70, dur: 10,
    set: { night: false, time: 14.333, water: 'breeze' },
    path: () => ({ a: sunraysPose(-0.35), b: sunraysPose(0.35) }) },
  { cap: 'The float and the clear beach ball cast coloured shadows', fov: 62, dur: 8,
    set: { night: false, time: 14.333, water: 'calm' },
    path: () => { const f = props.flamingo ? props.flamingo.position : V3(0.25, 0, 0);
      return { a: { pos: V3(-2.3, -0.95, 1.1), look: V3(f.x, -1.45, f.z) }, b: { pos: V3(-1.2, -0.75, 1.15), look: V3(f.x + 0.3, -1.45, f.z - 0.2) } }; } },
  { cap: 'Splash! The wave simulation, spray and white water', fov: 60, dur: 7.5,
    set: { night: false, time: 14.333, water: 'breeze' },
    path: () => ({ a: { pos: V3(-0.15, 0.6, 1.25), look: V3(-1.45, -0.05, -0.3) }, b: { pos: V3(-0.3, 0.48, 1.1), look: V3(-1.45, -0.05, -0.3) } }),
    at: [[1.2, () => splash()]] },
  { cap: 'A glass of water: ray-traced refraction, and its rainbow-edged caustic', fov: 50, dur: 10,
    set: { night: false, time: 16.8, water: 'calm' },
    path: () => { const c = fx.glass.C; return { a: { pos: V3(c.x + 0.55, c.y + 0.32, c.z + 0.35), look: V3(c.x + 0.05, c.y + 0.03, c.z - 0.05) },
      b: { pos: V3(c.x + 0.25, c.y + 0.22, c.z + 0.55), look: V3(c.x + 0.12, c.y + 0.02, c.z - 0.12) } }; },
    tick: (u) => { const t = 16.8 + 1.4 * u; if (Math.abs(t - S.time) > 0.04) { S.time = t; skyDirty = true; } } },
  { cap: 'Low sun: light bounced off the ripples onto the walls and the tiles', fov: 60, dur: 8, skip: () => coarse,
    set: { night: false, time: 17.6, water: 'breeze', bounce: true },
    path: () => ({ a: { pos: V3(-1.6, 0.25, 0.9), look: V3(2.75, 0.1, -1.0) }, b: { pos: V3(-1.1, 0.4, 0.7), look: V3(2.75, 0.2, -1.2) } }) },
  { cap: 'A sun shower: raindrop rings break the caustics into sparkle', fov: 62, dur: 8,
    set: { night: false, time: 14.333, water: 'rain' },
    path: () => ({ a: { pos: V3(-2.2, 0.35, 1.2), look: V3(0.8, -0.7, -0.4) }, b: { pos: V3(-1.7, 0.25, 1.0), look: V3(1.0, -0.8, -0.5) } }) },
  { cap: 'Night: the pool lamps\' light escapes through the surface', fov: 64, dur: 10,
    set: { night: true, water: 'calm', lamp: 'K6500' },
    path: () => ({ a: { pos: V3(-2.45, 0.05, 0.6), look: V3(1.5, 0.9, -0.3) }, b: { pos: V3(-1.9, 0.15, 0.3), look: V3(1.5, 1.4, -0.3) } }),
    at: [[3.3, () => setLampColor('#22d3e6')], [5.6, () => setLampColor('#b03bff')], [7.9, () => setLampColor('#ff2f8a')]] },
  { cap: '...and paints the palms with moving caustics', fov: 60, dur: 8,
    set: { night: true, water: 'calm', lamp: '#22d3e6' },
    path: () => ({ a: { pos: V3(-1.9, 1.2, 1.25), look: V3(3.4, 4.2, -0.5) }, b: { pos: V3(-1.6, 1.0, 1.1), look: V3(3.6, 3.6, -0.7) } }) },
  { cap: 'Under water at night: lamp and headlight beams in the water', fov: 66, dur: 9,
    set: { night: true, water: 'calm', lamp: 'K6500' },
    path: () => ({ a: { pos: V3(-2.35, -0.8, 1.05), look: V3(1.8, -0.95, -0.6) }, b: { pos: V3(-1.6, -0.9, 0.9), look: V3(1.8, -0.9, -0.7) } }) },
];
function setLampColor(v) {
  S.lampColor.copy(v.startsWith('K') ? kelvin(+v.slice(1)) : new THREE.Color(v).convertSRGBToLinear());
  document.querySelectorAll('[data-lamp]').forEach(x => x.setAttribute('aria-pressed', x.dataset.lamp === v));
  applyLights();
}
const tourWait = (s, tok) => new Promise(r => setTimeout(r, s * 1000)).then(() => tok === tour.token);
async function tourFade(on, tok) { $('#fade').classList.toggle('on', on); return tourWait(0.4, tok); }
async function startTour() {
  if (tour.on) return;
  const tok = ++tour.token; tour.on = true;
  tour.saved = { night: S.night, time: S.time, water: S.water, lamp: S.lampColor.clone(), view: S.view, mode: S.mode, bounce: S.bounce,
    pos: camera.position.clone(), quat: camera.quaternion.clone(), target: controls.target.clone(), props: S.props };
  document.body.dataset.tour = '1'; $('#bTour').textContent = 'Stop tour'; $('#bTour').setAttribute('aria-pressed', 'true');
  $('#hint').hidden = true;
  try { await loadNightSky(); } catch (e) { /* night shots then show without the HDRI */ }
  if (!S.props) setProps(true);
  for (const sh of TOUR) {
    if (sh.skip && sh.skip()) continue;
    if (!await tourFade(true, tok)) return;
    const st = sh.set;
    if (st.night !== S.night) { S.night = st.night; applyLights(); }
    if (st.time !== undefined && Math.abs(st.time - S.time) > 1e-3) { S.time = st.time; skyDirty = true; } // a sky rebuild costs a stall
    S.water = st.water; S.bounce = st.bounce !== undefined ? st.bounce : tour.saved.bounce;
    if (st.lamp) setLampColor(st.lamp);
    autoExpReset = true;
    tour.fov = sh.fov; tour.shot = sh; tour.p = sh.path(); tour.t0 = performance.now(); tour.fired = 0;
    S.mode = 'tour'; S.view = 'tour'; controls.enabled = false; fly.enabled = false; setFov(); updateUI(); tourUpdate();
    $('#caption').textContent = sh.cap; $('#caption').classList.add('show');
    if (!await tourWait(0.35, tok)) return;
    $('#fade').classList.remove('on');
    if (!await tourWait(sh.dur - 0.3, tok)) return;
    $('#caption').classList.remove('show');
  }
  if (tok === tour.token) { await tourFade(true, tok); stopTour(); }
}
function tourUpdate() {
  const sh = tour.shot; if (!sh) return;
  const u = THREE.MathUtils.clamp((performance.now() - tour.t0) / (sh.dur * 1000), 0, 1);
  const e = u * u * (3 - 2 * u);
  camera.position.lerpVectors(tour.p.a.pos, tour.p.b.pos, e);
  camera.lookAt(tmpV.lerpVectors(tour.p.a.look, tour.p.b.look, e));
  camera.updateMatrixWorld();
  if (sh.tick) sh.tick(u);
  if (sh.at) while (tour.fired < sh.at.length && u * sh.dur >= sh.at[tour.fired][0]) sh.at[tour.fired++][1]();
}
function stopTour() {
  if (!tour.on) return;
  tour.token++; tour.on = false; tour.shot = null;
  const s = tour.saved;
  if (s.night !== S.night) { S.night = s.night; applyLights(); }
  S.time = s.time; skyDirty = true; S.water = s.water; S.bounce = s.bounce; S.lampColor.copy(s.lamp); applyLights();
  if (!s.props) setProps(false);
  autoExpReset = true;
  document.body.dataset.tour = '0'; $('#bTour').textContent = 'Tour'; $('#bTour').setAttribute('aria-pressed', 'false');
  $('#caption').classList.remove('show');
  if (VIEWS[s.view]) { S.mode = s.mode === 'fly' ? 'orbit' : s.mode; setView(s.view); }
  else { S.mode = 'orbit'; S.view = 'free'; camera.position.copy(s.pos); camera.quaternion.copy(s.quat); controls.target.copy(s.target);
    controls.enabled = true; setFov(); updateUI(); }
  $('#fade').classList.remove('on');
}
function setView(v) {
  S.view = v;
  const r = VIEWS[v]();
  if (r.M) { camera.matrix.copy(r.M); camera.matrix.decompose(camera.position, camera.quaternion, camera.scale); }
  else { camera.position.copy(r.pos); camera.lookAt(r.look); }
  camera.updateMatrixWorld();
  const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
  controls.target.copy(camera.position).add(fwd.multiplyScalar(v === 'hero' ? 2.5 : 4));
  if (v === 'glass') controls.target.copy(r.look); // orbit around the glass
  S.mode = v === 'hero' ? 'hero' : (S.mode === 'fly' ? 'fly' : 'orbit');
  controls.enabled = S.mode !== 'fly'; fly.enabled = S.mode === 'fly';
  if (S.mode === 'fly') fly.syncFromCamera();
  setFov(); updateUI();
}

// ------------------------------------------------------------------ shadows (sun / moon), custom ortho depth pass
const sunCam = new THREE.OrthographicCamera(-9.5, 9.5, 9.5, -9.5, 0.5, 60);
sunCam.layers.set(6);
const uwCam = new THREE.OrthographicCamera(-3.4, 3.4, 3.4, -3.4, 0.05, 8);
uwCam.layers.set(7);
const depthMat = new THREE.ShaderMaterial({
  uniforms: { rtTime: U.rtTime, rtWind: U.rtWind },
  vertexShader: /* glsl */`uniform float rtTime, rtWind;
    void main(){ vec4 p = modelMatrix * vec4(position, 1.0);
      float a = smoothstep(2.6, 6.0, p.y) * 0.045 * rtWind; float ph = p.x * 0.6 + p.z * 0.35;
      p.x += a * (sin(rtTime * 1.1 + ph) + 0.4 * sin(rtTime * 2.3 + ph * 1.7)); p.z += a * 0.7 * cos(rtTime * 0.9 + ph * 1.3);
      gl_Position = projectionMatrix * viewMatrix * p; }`,
  fragmentShader: 'void main(){ gl_FragColor = vec4(1.0); }',
  side: THREE.DoubleSide,
});
// sun transmittance through the translucent float: multiply each vinyl wall's transmittance (rgb) and keep the
// nearest wall's depth (alpha, MIN blending) in the sun's light space; receivers behind it take the tint
const tintMat = new THREE.ShaderMaterial({
  uniforms: { T: { value: VINYL_T }, mode: { value: 0 } }, // mode 1: the beach ball's gores (set per object)
  vertexShader: 'varying vec3 vL; void main(){ vL = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `uniform vec3 T; uniform float mode; varying vec3 vL; ${BALL_GLSL}
    void main(){ vec3 a; gl_FragColor = vec4(mode > 0.5 ? ballGore(vL, a) : T, gl_FragCoord.z); }`,
  side: THREE.DoubleSide, depthTest: false, depthWrite: false,
  blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.ZeroFactor, blendDst: THREE.SrcColorFactor,
  blendEquationAlpha: THREE.MinEquation, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
});
// show-off props and weather (fx.js): the glass of water on the deck, the beach ball, splash spray, rain
const fx = { glass: new Glass(U, coarse), ball: new BeachBall(tintMat), spray: new Spray(1400), rain: new Rain(coarse ? 800 : 1600), fountain: new Fountain() };
scene.add(fx.glass.mesh, fx.ball.group, fx.spray.points, fx.rain.lines, fx.fountain.group);
// sunlit mist (web/mist/, its own module): misters, sprays, a hose or a bottle; colour only where the drops sit on the
// rainbow cone. It is imported after the scene is up, so a problem in it can never stop the pool from loading.
let mist = null, mistUI = null; const mistRip = [];
const mistEnv = { sunDir: new THREE.Vector3(0, 1, 0), sunE: [0, 0, 0], night: false, shadowTex: null, shadowMat: U.rtShadowMat.value,
  shadowTexel: U.rtShadowTexel.value, depthTex: null, near: 0.1, far: 100, invProjView: new THREE.Matrix4(), lights: [],
  mirrorCam, refractTarget: null, below: false, colorTex: null, skyE: 10,
  // drops landing in the pool: queued here, turned into ripple sources in animate() (strength 1 = a 6 mm drop at 5 m/s)
  addRipple: (x, z, s) => { if (mistRip.length < 12 && Math.abs(x) < POOL.hx && Math.abs(z) < POOL.hz) mistRip.push({ x, z, s }); },
  raycast: (o, d) => sceneRaycast(o, d),
  sunAt: (h) => { const { dir, el } = sunDirection(h, S.bearing), si = sunIrradiance(el), E = el > 0 ? si.E : 0;
    return { dir, E: [si.color.r * E, si.color.g * E, si.color.b * E] }; } };
const mistRC = new THREE.Raycaster();
function sceneRaycast(o, d) { // the garden, plants and floats; world-space normals; only at placement, never per frame
  mistRC.set(o, d); mistRC.near = 0; mistRC.far = 80;
  const roots = ['env', 'plants', 'palms', 'hedge'].map(n => groups[n]).filter(Boolean).concat(Object.values(props).filter(g => g && g.visible));
  for (const h of mistRC.intersectObjects(roots, true)) {
    if (!h.object.isMesh || !h.object.visible) continue;
    const m = Array.isArray(h.object.material) ? h.object.material[h.face ? h.face.materialIndex : 0] : h.object.material;
    const n = h.face ? h.face.normal.clone().transformDirection(h.object.matrixWorld) : null;
    return { point: h.point, normal: n, object: { name: h.object.name, material: m } };
  }
  return null;
}
// at night the mist sees the pool light that escaped through the surface: one cone source per escape projector, at
// its escape centroid. Strength (an estimate): the niche light's intensity x ~0.9 transmission x 1/n^2 (refraction
// spreads the beam over the wider air cone), in the projector's colour
const mistLampArr = [0, 1, 2].map(() => ({ name: '', pos: new THREE.Vector3(), dir: new THREE.Vector3(0, 1, 0), cosOuter: 0, cosInner: 0, I: [0, 0, 0] }));
const mistLampNames = ['the west pool light', 'the south pool light', "the sub's headlight"];
function mistLamps() {
  const ls = [L.escW, L.escS, L.escSub], k = 0.9 / (1.333 * 1.333);
  ls.forEach((l, i) => {
    const o = mistLampArr[i], I0 = l.intensity > 0 ? (i < 2 ? (S.lampOn ? LAMP_I : 0) : L.sub.intensity) * k : 0, c = U.rtEscCol.value[i];
    o.name = mistLampNames[i]; o.pos.copy(U.rtEscPos.value[i]);
    o.dir.subVectors(l.target.position, l.position); if (o.dir.lengthSq() < 1e-8) o.dir.set(0, 1, 0); o.dir.normalize();
    o.cosOuter = Math.cos(l.angle); o.cosInner = Math.cos(l.angle * (1 - l.penumbra));
    o.I[0] = c.x * I0; o.I[1] = c.y * I0; o.I[2] = c.z * I0;
  });
  return mistLampArr;
}
async function loadMist() {
  try {
    const m = await import('../mist/mist.js');
    mist = new m.Mist({ THREE, renderer, quality: qName, showHardware: false }); // the fountain draws its own riser
    scene.add(mist.group);
    await mist.ready;
    addRiser();
    mistUI = bindFountainUI({ mist, schema: m.CONTROL_SCHEMA, $, fountain: fountainCtl });
    document.querySelectorAll('#mistSec button, #mistSec input').forEach(b => { b.disabled = false; });
    tlog('mist ready');
  } catch (e) {
    console.error('mist:', e); mist = null;
    const el = $('#mistMsg'); if (el) el.textContent = 'The fountain could not load (' + e.message + '). Everything else works.';
  }
}
// ------------------------------------------------------------------ fountain (Fountain tab)
// One jet from a riser in the middle of the pool. The column is fx.fountain; its drops and the mist that leaves it are
// two hose-type sources in the mist module: the jet itself (1 mm drops straight up, falling back into the pool as
// ripples) and a crown of fine spray released where the jet breaks up, which drifts with the breeze and holds the bow.
const FOUNT = { on: false, H: 2.4, x: 0.5, z: 0.8, ids: [] }; // off the floats' line of sight from the west-end cameras (they drift mid-pool)
// launch speed for an apex near H; the factor makes up for air drag on the 1 mm drops
const fountV0 = (H) => Math.sqrt(2 * 9.81 * H) * (1 + 0.06 * H); // apex p99 0.93 / 1.54 / 2.28 m for H 0.8 / 1.5 / 2.5 (mist R37 node sim)
function fountainSpecs() {
  const H = FOUNT.H, top = Math.min(3, 0.85 * H);
  const base = { type: 'hose', mode: 'continuous', mount: 'free', out: [0, 0, 1], aimTurn: 0, position: [FOUNT.x, 0, FOUNT.z],
    groundY: POOL.waterY, custom: { exitSpeed: true, flow: true, dropSize: true } };
  return [
    Object.assign({}, base, { label: 'Fountain jet', pattern: 'jet', aimTilt: 90, cone: 5, exitSpeed: fountV0(H), dropSize: 1000, sizeSpread: 1.3, flow: 12, height: 0.1 }),
    Object.assign({}, base, { label: 'Fountain spray', pattern: 'full', aimTilt: -90, cone: 160, exitSpeed: 3, dropSize: 250, sizeSpread: 2.0, flow: 15, height: Math.max(0.3, top) }),
  ];
}
function fountainApply() {
  if (!mist) return;
  for (const id of FOUNT.ids) mist.removeSource(id);
  FOUNT.ids = FOUNT.on ? fountainSpecs().map(sp => mist.addSource(sp)) : [];
  fx.fountain.set(FOUNT.on, FOUNT.H, fountV0(FOUNT.H), FOUNT.x, FOUNT.z);
}
function addRiser() {
  let mat = null;
  scene.traverse(o => { if (!mat && o.isMesh && (/ladder/i.test(o.name) || /ladder/i.test(o.parent?.name || ''))) mat = Array.isArray(o.material) ? o.material[0] : o.material; });
  if (!mat) mat = new THREE.MeshStandardMaterial({ color: 0x9aa3a8, metalness: 1, roughness: 0.25 });
  fx.fountain.addRiser(mat, FOUNT.x, FOUNT.z, POOL.floorY);
  fx.fountain.riser.traverse(o => { if (o.isMesh) { o.layers.set(0); o.layers.enable(6); o.layers.enable(7); } });
}
const fountMid = () => new THREE.Vector3(FOUNT.x, POOL.waterY + 0.6 * FOUNT.H, FOUNT.z);
// the sun for a rainbow on the spray from this camera: the primary bow is 40.6-42.4 deg from the antisolar point (red
// outside), so aim for 41.5 deg at the spray's middle. Keep the user's "Sun turn" if any time of day works with it, and
// skip times when the spray is in shade (a ray from it toward the sun hits the house, a palm or the hedge).
function rainbowSun() {
  const deg = THREE.MathUtils.radToDeg, cands = [];
  // where in the spray: the falling mist low down (a garden-hose bow, sun 25-40 deg up) or higher up the jet (lower sun)
  const pts = [0.12, 0.25, 0.4, 0.6, 0.8].map(f => ({ f, P: new THREE.Vector3(FOUNT.x, POOL.waterY + f * FOUNT.H, FOUNT.z) }));
  const scan = (b, pen) => {
    for (let h = 5.5; h <= 20.0; h += 1 / 30) {
      const { dir, el } = sunDirection(h, b), e = deg(el); if (e < 4) continue;
      for (const q of pts) {
        const th = deg(Math.acos(THREE.MathUtils.clamp(-dir.dot(q.P.clone().sub(camera.position).normalize()), -1, 1)));
        const d = Math.abs(th - 41.5); if (d > 2) continue;
        cands.push({ h, b, th, e, dir, P: q.P, f: q.f, sc: d + pen + 0.15 * Math.max(0, 12 - e) + 0.02 * Math.max(0, e - 40) });
      }
    }
  };
  scan(S.bearing, 0);
  if (!cands.some(c => c.sc < 1.5)) for (let b = 0; b < 360; b += 5) scan(b, 3 + 0.01 * Math.abs(((b - S.bearing + 540) % 360) - 180));
  cands.sort((a, b) => a.sc - b.sc);
  for (const c of cands.slice(0, 300)) if (!sceneRaycast(c.P, c.dir)) return c; // the spray there is in the sun
  return null;
}
const hhmm = (h) => { const m = Math.round(h * 60); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
const fountainCtl = {
  on: () => FOUNT.on, height: () => FOUNT.H,
  setOn(v) { FOUNT.on = !!v; fountainApply(); },
  setHeight(H) { FOUNT.H = THREE.MathUtils.clamp(H, 1, 3); if (FOUNT.on) fountainApply(); },
  status() {
    if (!FOUNT.on) return 'Fountain off.';
    if (S.night) return 'At night only a pool light can make a bow, and only in its beam. Press "Show me the rainbow" for a sunny one.';
    const { dir, el } = sunDirection(S.time, S.bearing);
    const th = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(-dir.dot(fountMid().sub(camera.position).normalize()), -1, 1)));
    if (el > 0 && Math.abs(th - 41.5) < 2.5) return 'The spray sits on the rainbow cone from here: look for the bow in the falling mist.';
    return 'The sun is ' + Math.round(THREE.MathUtils.radToDeg(el)) + '° high. From here the spray is ' + Math.round(th) +
      '° from the point opposite the sun; a rainbow needs about 42°. Press "Show me the rainbow".';
  },
  rainbow() {
    if (camera.position.y < POOL.waterY) return 'Come up out of the water first: the rainbow is in the air above the pool.';
    const c = rainbowSun();
    if (!c) return 'No time of day puts the rainbow on the fountain from here without the spray being in shade. Step back from the pool and try again.';
    if (S.night) { S.night = false; autoExpReset = true; applyLights(); }
    S.time = c.h; S.bearing = c.b; skyDirty = true; updateUI();
    const P = c.P.clone(), q = P.clone().project(camera); // face the bow's part of the spray if it is out of view
    if (q.z > 1 || Math.abs(q.x) > 0.85 || Math.abs(q.y) > 0.85) { S.view = 'free'; S.mode = 'orbit'; controls.target.copy(P); camera.lookAt(P); updateUI(); }
    const turned = Math.abs(((c.b - 131 + 540) % 360) - 180) > 0.5, where = c.f < 0.3 ? 'low in the falling spray' : c.f < 0.7 ? 'halfway up the spray' : 'near the top of the jet';
    return 'Sun set to ' + hhmm(c.h) + (turned ? ' with the yard turned to ' + c.b + '°' : '') + ', ' + Math.round(c.e) +
      '° high and behind you. A rainbow is a circle 42° around the shadow of your head; from here it crosses the spray ' + where +
      ': red on the outside, violet inside. Move, and it moves with you.';
  },
};
const GLASS_XZ = [-1.15, -1.78]; // on the north coping, in the waterline view's left side and the deck view
function placeProps() {
  // the deck/coping height from the geometry (top hit straight down)
  const rc = new THREE.Raycaster(new THREE.Vector3(GLASS_XZ[0], 3, GLASS_XZ[1]), new THREE.Vector3(0, -1, 0), 0, 6);
  const hit = groups.env ? rc.intersectObject(groups.env, true).find(h => h.face && h.face.normal) : null;
  deckY = hit ? hit.point.y : 0;
  fx.glass.place(GLASS_XZ[0], deckY, GLASS_XZ[1]);
  fx.glass.setOn(S.props);
  tlog('deck at ' + deckY.toFixed(3) + (hit ? ' (' + hit.object.material.name + ')' : ' (no hit)'));
}
function splash() { // drop the ball where the view centre meets the water (else anywhere free)
  camera.updateMatrixWorld(); const rc = new THREE.Raycaster(); rc.setFromCamera(new THREE.Vector2(0, 0), camera);
  const p = new THREE.Vector3(), hit = rc.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -POOL.waterY), p);
  fx.ball.drop(props.flamingo ? props.flamingo.position : null, hit && Math.abs(p.x) < POOL.hx && Math.abs(p.z) < POOL.hz ? p : null);
}
function setProps(on) {
  S.props = on; fx.glass.setOn(on); fx.ball.group.visible = on;
}
const biasM = new THREE.Matrix4().set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
function updateProbe() {
  const g = props.flamingo; if (!g) return;
  const n = probeWarm ? 1 : 6; probeWarm = true;
  for (let k = 0; k < n; k++) {
    if (probeFace === 0) { probeCam.position.set(g.position.x, POOL.waterY + 0.22, g.position.z); probeCam.updateMatrixWorld(true); }
    g.visible = false;
    renderer.setRenderTarget(probeRT, probeFace); renderer.setClearColor(0, 1); renderer.clear();
    renderer.render(scene, probeCam.children[probeFace]);
    g.visible = true;
    if (++probeFace === 6) { probeFace = 0; probePmrem.fromCubemap(probeRT.texture, probeEnvRT); }
  }
  renderer.setRenderTarget(null);
}
function renderShadows(dir, refr) {
  const bg = scene.background; scene.background = null; scene.overrideMaterial = depthMat;
  if (dir) {
    const c = new THREE.Vector3(0.5, 2.2, 0.2);
    sunCam.position.copy(c).addScaledVector(dir, 25); sunCam.lookAt(c); sunCam.updateMatrixWorld(); sunCam.updateProjectionMatrix();
    renderer.setRenderTarget(shadowRT); renderer.setClearColor(0xffffff, 1); renderer.clear(); renderer.render(scene, sunCam);
    scene.overrideMaterial = tintMat; sunCam.layers.set(5);
    renderer.setRenderTarget(tintRT); renderer.setClearColor(0xffffff, 1); renderer.clear(); renderer.render(scene, sunCam);
    scene.overrideMaterial = depthMat; sunCam.layers.set(6);
    U.rtShadowMat.value.multiplyMatrices(sunCam.projectionMatrix, sunCam.matrixWorldInverse);
    U.rtShadowOn.value = 1;
  }
  if (refr) {
    renderer.setClearColor(0xffffff, 1);
    const c2 = new THREE.Vector3(0, -0.8, 0);
    uwCam.position.copy(c2).addScaledVector(refr, -3.5); uwCam.lookAt(c2); uwCam.updateMatrixWorld(); uwCam.updateProjectionMatrix();
    renderer.setRenderTarget(uwShadowRT); renderer.clear(); renderer.render(scene, uwCam);
    U.rtUwShadowMat.value.multiplyMatrices(uwCam.projectionMatrix, uwCam.matrixWorldInverse);
    U.rtUwShadowOn.value = 1;
  }
  scene.overrideMaterial = null; scene.background = bg;
}

// ------------------------------------------------------------------ one view: mirror, opaque, water, volume, transparent
const depthOnlyMat = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
const clipAbove = [new THREE.Plane(new THREE.Vector3(0, 1, 0), -POOL.waterY + 0.004)];
const clipBelow = [new THREE.Plane(new THREE.Vector3(0, -1, 0), POOL.waterY + 0.004)];
const tmpV = new THREE.Vector3(), tmpM = new THREE.Matrix4();
const reflTexMat = new THREE.Matrix4();
function updateMirror(cam) {
  const n = new THREE.Vector3(0, 1, 0);
  const cp = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
  const rot = new THREE.Matrix4().extractRotation(cam.matrixWorld);
  const look = new THREE.Vector3(0, 0, -1).applyMatrix4(rot).add(cp);
  const refl = (v) => { v.y = 2 * POOL.waterY - v.y; return v; };
  mirrorCam.position.copy(refl(cp.clone()));
  mirrorCam.up.set(0, 1, 0).applyMatrix4(rot).reflect(n);
  mirrorCam.lookAt(refl(look));
  mirrorCam.near = cam.near; mirrorCam.far = cam.far;
  mirrorCam.projectionMatrix.copy(cam.projectionMatrix);
  mirrorCam.updateMatrixWorld();
  mirrorCam.matrixWorldInverse.copy(mirrorCam.matrixWorld).invert();
  reflTexMat.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1).multiply(cam.projectionMatrix).multiply(mirrorCam.matrixWorldInverse);
  return cp.y < POOL.waterY;
}
function renderView(cam, target, scissor) {
  cam.updateMatrixWorld(); cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
  const below = updateMirror(cam);
  if (mist) { mistEnv.below = below; mistEnv.depthTex = rtMain.depthTexture; mistEnv.near = cam.near; mistEnv.far = cam.far;
    mistEnv.refractTarget = rtMain; mistEnv.colorTex = rtMain.texture; mistEnv.invProjView.multiplyMatrices(cam.matrixWorld, cam.projectionMatrixInverse); }
  // mirror pass (half resolution); camera above sees the world above the water, below sees the pool interior
  mirrorCam.layers.set(0); mirrorCam.layers.enable(2);
  renderer.clippingPlanes = below ? clipBelow : clipAbove;
  U.rtPathMode.value = below ? 1 : 0;
  renderer.setRenderTarget(rtRefl); renderer.setClearColor(0, 1); renderer.clear();
  renderer.render(scene, mirrorCam); vlog('mirror');
  renderer.clippingPlanes = [];
  U.rtPathMode.value = 1;
  // opaque
  cam.layers.set(0);
  if (scissor) { scissor = [THREE.MathUtils.clamp(scissor[0], 0, 1), THREE.MathUtils.clamp(scissor[1], 0, 1)]; if (scissor[1] - scissor[0] < 1e-3) return; }
  const setSc = (rtg) => { if (scissor) { rtg.scissor.set(0, Math.floor(scissor[0] * H), W, Math.ceil((scissor[1] - scissor[0]) * H)); rtg.scissorTest = true; } else rtg.scissorTest = false; };
  surfMat.uniforms.vband.value.set(scissor ? scissor[0] : 0, scissor ? scissor[1] : 1);
  setSc(rtMain);
  renderer.setRenderTarget(rtMain); renderer.setClearColor(0, 1); renderer.clear(); renderer.render(scene, cam); vlog('main');
  if (below) { // seen from underwater, the float's vinyl above the water must be in what the surface refracts (Snell's window)
    const bg0 = scene.background; scene.background = null;
    cam.layers.set(2); renderer.render(scene, cam);
    // ...and their depth (transparent passes write none), so the surface's refraction march can find the float's
    // neck and head and the ball above the water
    const sv = fx.spray.points.visible, rv = fx.rain.lines.visible, mv = mist ? mist.group.visible : false;
    fx.spray.points.visible = fx.rain.lines.visible = false; if (mist) mist.group.visible = false;
    scene.overrideMaterial = depthOnlyMat; renderer.render(scene, cam); scene.overrideMaterial = null;
    fx.spray.points.visible = sv; fx.rain.lines.visible = rv; if (mist) mist.group.visible = mv;
    cam.layers.set(0); scene.background = bg0;
  }
  // composite target: copy colour + depth, then water surface, volume, transparent
  setSc(target);
  renderer.setRenderTarget(target); renderer.clear();
  copyMat.uniforms.tC.value = rtMain.texture; copyMat.uniforms.tD.value = rtMain.depthTexture;
  fsQuad.material = copyMat; renderer.render(fsScene, fsCam);
  const su = surfMat.uniforms;
  su.tScene.value = rtMain.texture; su.tDepth.value = rtMain.depthTexture; su.tRefl.value = rtRefl.texture;
  su.reflMat.value.copy(reflTexMat); su.projView.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse); su.resolution.value.set(W, H); su.camNear.value = cam.near; su.camFar.value = cam.far;
  su.tProbe.value = probeRT.texture; su.probeOn.value = S.probe !== false && probeWarm ? 1 : 0; // Snell's window
  su.sunDir.value.copy(S.sunDir || tmpV.set(0, 1, 0)); su.sunCol.value.set(sun.color.r, sun.color.g, sun.color.b).multiplyScalar(sun.intensity);
  renderer.render(waterScene, cam); vlog('water');
  const shafts = !S.night && S.shafts && below && (S.sunDir ? S.sunDir.y > 0.02 : false);
  if (S.night || shafts) {
    const vu = volMat.uniforms;
    vu.tDepth.value = rtMain.depthTexture; vu.camPos.value.copy(cam.position);
    vu.invProjView.value.multiplyMatrices(cam.matrixWorld, tmpM.copy(cam.projectionMatrix).invert());
    vu.steps.value = Q.volSteps; vu.time.value = anim.t % 10;
    vu.sigS.value = S.night ? 0.12 : 0;
    // day: sun shafts, seen from under water (looking up toward the sun they are bright; sideways they are faint)
    vu.sunOn.value = shafts ? 1 : 0;
    if (shafts) {
      vu.sunE.value.set(sun.color.r, sun.color.g, sun.color.b).multiplyScalar(sun.intensity);
      vu.sunR.value.copy(U.rtSunRefr.value); vu.tC.value = water.caustic.texture; vu.cReg.value.copy(water.causticRegion);
      vu.tUw.value = uwShadowRT.depthTexture; vu.uwMat.value.copy(U.rtUwShadowMat.value); vu.uwOn.value = U.rtUwShadowOn.value;
    }
    const ls = [[L.lampW, LAMPS[0]], [L.lampS, LAMPS[1]], [L.sub, null]];
    ls.forEach(([l, lm], i) => {
      vu.lp.value[i].copy(l.position);
      vu.ld.value[i].copy(lm ? lm.axis : (anim.subLight ? anim.subLight.axis : tmpV.set(1, 0, 0)));
      const on = l.intensity > 0;
      vu.lc.value[i].set(l.color.r, l.color.g, l.color.b).multiplyScalar(on ? l.intensity : 0);
      const outer = l.angle, inner = l.angle * (1 - l.penumbra);
      vu.lcone.value[i].set(Math.cos(outer), Math.cos(inner));
    });
    fsQuad.material = volMat; renderer.render(fsScene, fsCam);
  }
  // the fine mist (a low-resolution splat, composited premultiplied); its single drops are drawn with layer 2 next
  if (mist && mist.group.visible) { mist.renderVolume(renderer, cam, mistEnv); vlog('mist'); }
  const bg = scene.background; scene.background = null;
  cam.layers.set(2); renderer.render(scene, cam);
  if (fx.glass.mesh.visible && !below) { // the glass: traced against its own cylinder, refracting the opaque pass behind it
    const gu = fx.glass.mat.uniforms;
    gu.tScene.value = rtMain.texture; gu.projView.value.copy(su.projView.value);
    gu.sky.value = surfMat.uniforms.sky.value; gu.skyGain.value = surfMat.uniforms.skyGain.value;
    gu.sunDir.value.copy(S.sunDir || tmpV.set(0, 1, 0)); gu.sunCol.value.copy(su.sunCol.value); gu.vband.value.copy(su.vband.value);
    cam.layers.set(3); renderer.render(scene, cam);
  }
  cam.layers.set(0);
  scene.background = bg;
  rtMain.scissorTest = false; target.scissorTest = false;
}

// ------------------------------------------------------------------ frame
const clock = new THREE.Clock();
let PROF = false; const vlog = (s) => { if (PROF) { renderer.getContext().finish(); tlog('   ' + s); } };
let frameNo = 0, fpsAcc = 0, fpsN = 0, fpsShown = 0, lowFpsTime = 0;
const fpsHist = [];
function frame() {
  const dt = Math.min(clock.getDelta(), 0.05);
  frameNo++;
  fpsAcc += dt; fpsN++;
  if (fpsAcc > 0.5) { fpsShown = fpsN / fpsAcc; fpsHist.push(fpsShown); if (fpsHist.length > 120) fpsHist.shift(); $('#fps').textContent = fpsShown.toFixed(0) + ' fps · ' + Q.label + (dynScale < 0.99 ? ' ' + Math.round(dynScale * 100) + '%' : ''); fpsAcc = 0; fpsN = 0; adapt(); }
  U.rtTime.value = anim.t;
  if (S.mode === 'orbit') controls.update(); else if (S.mode === 'fly') fly.update(dt); else if (S.mode === 'tour') tourUpdate();
  const prof = IS_TEST && (frameNo <= 2 || S.profFrames > 0); if (S.profFrames > 0) S.profFrames--; PROF = prof; let pt = performance.now();
  const pstep = (s) => { if (prof) { renderer.getContext().finish(); const n = performance.now(); tlog(`  f${frameNo} ${s}: ${Math.round(n - pt)}ms`); pt = n; } };
  if (skyDirty) { if (S.night) updateNightLighting(); else updateDayLighting(); }
  pstep('sky');
  // the props are not in the path-traced stills: hide them (and splash, rain) while comparing, before any pass
  { const cmp = postMat.uniforms.refMix.value > 0;
    fx.glass.mesh.visible = fx.glass.on && !cmp; fx.ball.group.visible = S.props && !cmp; fx.spray.points.visible = !cmp; }
  animate(dt);
  water.update(S.paused ? 0 : dt, sources); pstep('water sim');
  const dir = S.sunDir || new THREE.Vector3(0, 1, 0);
  const doSun = !S.night || Q.moonShadow;
  const lowSkip = Q === PRESETS.low && frameNo % 2 === 1 && frameNo > 3; // phones: water light passes at half rate
  if (doSun && !lowSkip) renderShadows(dir, null); pstep('sun shadow');
  if (!doSun) { U.rtShadowOn.value = 0; U.rtUwShadowOn.value = 0; }
  if (!lowSkip) {
    const refr = water.renderCaustics(dir, U.rtSigmaS.value);
    U.rtSunRefr.value.copy(refr);
    if (doSun) renderShadows(null, refr);
  }
  pstep('caustics + uw shadow');
  // water-bounce light and the glass's caustic (day): sunlight off the ripples onto walls, trunks and fronds
  const day = !S.night && dir.y > 0.02;
  const wantBounce = day && S.bounce, wantGlass = day && fx.glass.on && postMat.uniforms.refMix.value === 0;
  if ((wantBounce || wantGlass) && !lowSkip) {
    let glassNew = false;
    if (wantGlass) { const key = dir.x.toFixed(4) + dir.y.toFixed(4) + dir.z.toFixed(4) + water.bounce.texture.uuid;
      if (key !== fx.glass.sunKey) { fx.glass.aim(dir); fx.glass.sunKey = key; glassNew = true; } }
    if (wantBounce || glassNew)
      U.rtBounceDir.value.copy(water.renderBounce(dir, wantBounce, deckY, wantGlass ? (r) => fx.glass.drawCaustic(r) : null));
  }
  if (!wantGlass) fx.glass.sunKey = ''; // a later redraw without the glass clears its tile
  if (wantBounce) U.rtBounceCol.value.set(sun.color.r, sun.color.g, sun.color.b).multiplyScalar(sun.intensity * (S.bounceGain || 1)); else U.rtBounceCol.value.set(0, 0, 0);
  U.rtGlass.value.w = wantGlass ? 1 : 0;
  U.rtSunW.value.copy(dir);
  pstep('bounce');
  if (S.night && !lowSkip) {
    const cosO = Math.cos(THREE.MathUtils.degToRad(75)), cosI = Math.cos(THREE.MathUtils.degToRad(75 * 0.7));
    // extended source: a niche pool light has a ~25 cm lens (radius LENS_R), so the escaped pattern is blurred by
    // the angle that lens subtends from the surface (Gaussian sigma ~ R/2 over the slant path, x1.33 out of the water)
    const lensBlur = (pos, R) => 1.33 * 0.5 * R / (Math.max(POOL.waterY - pos.y, 0.05) * 1.25);
    const lamps = [
      { on: S.lampOn, pos: LAMPS[0].pos, axis: LAMPS[0].axis, cosOuter: cosO, cosInner: cosI, I0: LAMP_I, blur: lensBlur(LAMPS[0].pos, S.lensR) },
      { on: S.lampOn, pos: LAMPS[1].pos, axis: LAMPS[1].axis, cosOuter: cosO, cosInner: cosI, I0: LAMP_I, blur: lensBlur(LAMPS[1].pos, S.lensR) },
      null];
    if (anim.subLight && S.subLight) {
      const E = escapeCentroid(anim.subLight.pos, anim.subLight.axis, Math.cos(THREE.MathUtils.degToRad(20)), Math.cos(THREE.MathUtils.degToRad(13)), 160, 5);
      if (E) {
        lamps[2] = { on: true, pos: anim.subLight.pos, axis: anim.subLight.axis, cosOuter: Math.cos(THREE.MathUtils.degToRad(20)), cosInner: Math.cos(THREE.MathUtils.degToRad(13)), I0: L.sub.intensity, blur: lensBlur(anim.subLight.pos, 0.02) };
        U.rtEscPos.value[2].copy(E); L.escSub.position.copy(E); L.escSub.target.position.copy(E.clone().add(new THREE.Vector3(0, 1, 0)));
        L.escSub.intensity = 1;
      } else L.escSub.intensity = 0;
    } else L.escSub.intensity = 0;
    water.renderEscape(lamps, U.rtSigmaS.value);
  }
  if (frameNo % 3 === 0) {
    // spot shadow maps refresh only for lights that are on (escS only on medium/high)
    L.escW.shadow.needsUpdate = L.escW.intensity > 0;
    L.escS.shadow.needsUpdate = L.escS.intensity > 0 && Q.escShadows > 1;
    L.aim.shadow.needsUpdate = L.aim.intensity > 0;
    renderer.shadowMap.needsUpdate = true;
  }
  pstep('escape');
  if (S.probe !== false && frameNo % (Q === PRESETS.low ? 4 : 2) === 1) updateProbe(); // float reflections + bounce
  pstep('probe');
  // spray and rain: droplets refract the sky (plus a little sun glint); points scale with the view's pixels per metre
  const skyRad = (S.night ? 1.8e-4 : (S.envE || 10)) / Math.PI;
  fx.spray.mat.uniforms.col.value.set(0.92, 0.96, 1.0).multiplyScalar(skyRad * 1.5 + sun.intensity * 0.06);
  fx.spray.mat.uniforms.glint.value.set(sun.color.r, sun.color.g, sun.color.b).multiplyScalar(sun.intensity * 0.6); fx.spray.mat.uniforms.time.value = anim.t;
  fx.spray.mat.uniforms.pxScale.value = H * camera.projectionMatrix.elements[5] / 2;
  fx.rain.lines.visible = S.water === 'rain' && postMat.uniforms.refMix.value === 0;
  { const ru = fx.rain.mat.uniforms; ru.time.value = anim.t; ru.camP.value.copy(camera.position); ru.deckY.value = deckY;
    ru.col.value.set(0.9, 0.93, 1.0).multiplyScalar(skyRad * 0.6 + sun.intensity * 0.008); }
  { const fu = fx.fountain.mat.uniforms, e = !S.night && dir.y > 0 ? sun.intensity : 0;
    fx.fountain.group.visible = postMat.uniforms.refMix.value === 0; fu.uTime.value = anim.t; fu.uSunDir.value.copy(dir);
    fu.uSunE.value.set(sun.color.r * e, sun.color.g * e, sun.color.b * e); fu.uSkyL.value = (S.night ? 1.8e-4 : (S.envE || 10)) / Math.PI;
    const du = fx.fountain.dropMat.uniforms; du.col.value.copy(fx.spray.mat.uniforms.col.value); du.glint.value.copy(fx.spray.mat.uniforms.glint.value);
    du.pxScale.value = fx.spray.mat.uniforms.pxScale.value; du.time.value = anim.t; }
  if (mist) {
    mist.group.visible = postMat.uniforms.refMix.value === 0; // not in the path-traced stills
    const e = !S.night && dir.y > 0 ? sun.intensity : 0;
    mistEnv.sunDir.copy(dir); mistEnv.sunE[0] = sun.color.r * e; mistEnv.sunE[1] = sun.color.g * e; mistEnv.sunE[2] = sun.color.b * e;
    mistEnv.night = S.night; mistEnv.skyE = S.night ? 1.8e-4 : (S.envE || 10);
    mistEnv.shadowTex = !S.night && U.rtShadowOn.value > 0.5 ? shadowRT.depthTexture : null;
    mistEnv.lights = S.night ? mistLamps() : [];
    mist.update(S.paused ? 0 : dt, mistEnv);
  }
  pstep('mist');
  // views
  const hero = S.mode === 'hero' && S.dome;
  if (hero) {
    // dome port: centre 2 cm above the water (DESIGN r2), r = 0.10 m; the lower half looks out from under water
    camB.copy(camera); camB.position.y = POOL.waterY - 0.04;
    const split = horizonV(camera, -Math.asin(0.02 / 0.1));
    renderView(camera, rtFinalA, [Math.max(split - 0.04, 0), 1]);
    renderView(camB, rtFinalB, [0, Math.min(split + 0.04, 1)]);
    postMat.uniforms.split.value = split;
  } else {
    renderView(camera, rtFinalA, null);
    postMat.uniforms.split.value = -1;
  }
  pstep('views');
  // post
  const nearWater = Math.abs(camera.position.y - POOL.waterY) < 0.4;
  // ND 1.8 soft grad (DESIGN r3) only without local tone mapping (both balance the bright pool against the garden)
  postMat.uniforms.gradStops.value = S.night && S.grad && !S.ltm && nearWater ? 6 : 0;
  postMat.uniforms.gradY.value = horizonV(camera);
  postMat.uniforms.vign.value = 0.35;
  postMat.uniforms.tA.value = S.debug === 'main' ? rtMain.texture : S.debug === 'refl' ? rtRefl.texture : S.debug === 'escape' ? water.escape.texture : S.debug === 'caustic' ? water.caustic.texture : S.debug === 'bounce' ? water.bounce.texture : rtFinalA.texture; postMat.uniforms.tB.value = rtFinalB.texture; postMat.uniforms.time.value = frameNo % 97;
  // exposure: the stills' film exposure (DESIGN r3: day -3.6 EV, night +7.9 EV; 1 Cycles unit = 0.754 klx here),
  // or a camera-style auto exposure in free views
  const fixedExp = Math.pow(2, S.night ? 7.9 : -3.6) / 0.754;
  // the stills' fixed exposure only for the side-by-side compare (it reads washed out with the real-time tone curve)
  const useAuto = S.autoExp && postMat.uniforms.refMix.value === 0;
  meterExposure(dt, hero);
  const k = ltmK();
  postMat.uniforms.ltmK.value = k; postMat.uniforms.ltmKey.value = meterLogAvg; postMat.uniforms.tLtm.value = rtLtmA.texture; postMat.uniforms.ltmTexel.value.set(1 / rtLtmA.width, 1 / rtLtmA.height);
  if (k > 0) renderLtm(hero);
  renderer.toneMappingExposure = (useAuto ? autoExp : fixedExp) * Math.pow(2, S.ev);
  renderer.setRenderTarget(null); renderer.setClearColor(0, 1); renderer.clear();
  fsQuad.material = postMat; renderer.render(fsScene, fsCam); pstep('post');
  if (IS_TEST) { window.__frames = frameNo; if (frameNo === 1 || frameNo === 2) tlog('frame ' + frameNo + ' done'); }
  requestAnimationFrame(frame);
}
// ---- local tone mapping: log luminance at 1/8 resolution, bilateral-blurred (edge-aware, 1.2-stop range sigma)
const ltmLumMat = new THREE.ShaderMaterial({
  uniforms: { tA: { value: null }, tB: { value: null }, split: { value: -1 }, texel: { value: new THREE.Vector2() } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `uniform sampler2D tA, tB; uniform float split; uniform vec2 texel; varying vec2 vUv;
    vec3 fin3(vec3 c){ return all(lessThan(abs(c), vec3(6e4))) ? c : vec3(0.0); } // NaN / Inf / overflow -> 0
    float L(vec2 uv){ vec3 c = fin3((split >= 0.0 && uv.y < split) ? texture2D(tB, uv).rgb : texture2D(tA, uv).rgb);
      return log2(max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 1e-7)); }
    void main(){ float s = 0.0; for (int i = 0; i < 4; i++) { vec2 o = (vec2(float(i / 2), float(i - 2 * (i / 2))) - 0.5) * texel * 4.0; s += L(vUv + o); }
      gl_FragColor = vec4(s * 0.25, 0.0, 0.0, 1.0); }` });
const ltmBlurMat = new THREE.ShaderMaterial({
  uniforms: { tSrc: { value: null }, dir: { value: new THREE.Vector2() } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `uniform sampler2D tSrc; uniform vec2 dir; varying vec2 vUv;
    void main(){ float c = texture2D(tSrc, vUv).r; float s = 0.0, w = 0.0;
      for (int i = -6; i <= 6; i++) { float v = texture2D(tSrc, vUv + dir * float(i)).r;
        float k = exp(-float(i * i) / 18.0) * exp(-(v - c) * (v - c) / 2.88); s += v * k; w += k; }
      gl_FragColor = vec4(s / w, 0.0, 0.0, 1.0); }` });
function renderLtm(hero) {
  const u = ltmLumMat.uniforms;
  u.tA.value = rtFinalA.texture; u.tB.value = rtFinalB.texture; u.split.value = hero ? postMat.uniforms.split.value : -1;
  u.texel.value.set(1 / W, 1 / H);
  fs(ltmLumMat, rtLtmA);
  const b = ltmBlurMat.uniforms;
  for (let pass = 0; pass < 2; pass++) {
    b.tSrc.value = rtLtmA.texture; b.dir.value.set(1 / rtLtmA.width, 0); fs(ltmBlurMat, rtLtmB);
    b.tSrc.value = rtLtmB.texture; b.dir.value.set(0, 1 / rtLtmA.height); fs(ltmBlurMat, rtLtmA);
  }
}
// ---- auto exposure: log-average luminance of a small downsample, read back every few frames
const lumRT = new THREE.WebGLRenderTarget(48, 27, { type: THREE.UnsignedByteType });
const lumMat = new THREE.ShaderMaterial({
  uniforms: { tA: { value: null }, tB: { value: null }, split: { value: -1 } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `uniform sampler2D tA, tB; uniform float split; varying vec2 vUv;
    vec3 fin3(vec3 c){ return all(lessThan(abs(c), vec3(6e4))) ? c : vec3(0.0); } // NaN / Inf / overflow -> 0
    void main(){ vec3 c = fin3((split >= 0.0 && vUv.y < split) ? texture2D(tB, vUv).rgb : texture2D(tA, vUv).rgb);
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722)); gl_FragColor = vec4(clamp((log2(max(l, 1e-7)) + 24.0) / 32.0, 0.0, 1.0), 0.0, 0.0, 1.0); }` });
let autoExp = 0.1, autoTarget = 0.1, meterFrame = 0, autoExpReset = false, meterLogAvg = 0, meterLog95 = 0;
const lumBuf = new Uint8Array(48 * 27 * 4);
const h2f = (h) => { const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 31, f = h & 1023; return e === 0 ? s * f * 5.960464477539063e-8 : e === 31 ? 0 : s * (1 + f / 1024) * Math.pow(2, e - 15); };
function ltmK() { return S.night && S.ltm ? 0.6 : 0; }
function meterExposure(dt, hero) {
  if (meterFrame++ % 8 === 0) {
    lumMat.uniforms.tA.value = rtFinalA.texture; lumMat.uniforms.tB.value = rtFinalB.texture;
    lumMat.uniforms.split.value = hero ? postMat.uniforms.split.value : -1;
    fs(lumMat, lumRT);
    try {
      { const g = renderer.getContext(); g.bindBuffer(g.PIXEL_PACK_BUFFER, null); } // an async read-back (mist probe) may leave one bound
      renderer.readRenderTargetPixels(lumRT, 0, 0, 48, 27, lumBuf);
      let s = 0, w = 0; const logs = [];
      for (let y = 0; y < 27; y++) for (let x = 0; x < 48; x++) {
        const cw = 1 + 1.5 * Math.exp(-(((x - 23.5) / 14) ** 2 + ((y - 13) / 9) ** 2)); // centre-weighted
        const lv = lumBuf[(y * 48 + x) * 4] / 255 * 32 - 24; logs.push(lv);
        s += cw * lv; w += cw;
      }
      logs.sort((a, b) => a - b);
      meterLogAvg = s / w; meterLog95 = logs[Math.floor(logs.length * 0.95)];
      // local tone mapping compresses large-scale contrast by ltmK: protect the brightest 5 % as they will be shown
      const k = ltmK();
      const L95 = Math.pow(2, meterLogAvg + (1 - k) * (meterLog95 - meterLogAvg));
      const Lavg = Math.max(Math.pow(2, meterLogAvg), L95 / 2.5); // keep a lit pool at night out of the shoulder
      const fixed = Math.pow(2, S.night ? 7.9 : -3.6) / 0.754;
      // a night camera should not turn the sky to day: brighten at most 1.5 stops over the still's exposure
      autoTarget = THREE.MathUtils.clamp(0.16 / Math.max(Lavg, 1e-9), fixed / 64, fixed * (S.night ? 2.8 : 4));
    } catch (e) { autoTarget = Math.pow(2, S.night ? 7.9 : -3.6) / 0.754; }
    if (meterFrame < 3 || autoExpReset) { autoExp = autoTarget; autoExpReset = false; }
  }
  autoExp *= Math.pow(autoTarget / autoExp, Math.min(1, dt * 2.0));
}
function horizonV(cam, elev = 0) {
  const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
  const h = new THREE.Vector3(fwd.x, 0, fwd.z).normalize().multiplyScalar(Math.cos(elev));
  h.y = Math.sin(elev); h.multiplyScalar(50).add(cam.position);
  h.project(cam);
  return THREE.MathUtils.clamp(h.y * 0.5 + 0.5, -0.5, 1.5);
}
let dynTrial = null, dynTrial0 = 1, dynFloor = 0.65;
function adapt() {
  if (IS_TEST || document.visibilityState !== 'visible') return;
  // first trade resolution for frame rate (target ~30 fps), down to 65 %, and back up when there is headroom; a step
  // down that did not raise the frame rate by 8 % is undone and becomes the floor (the limit is not the pixel count)
  const now = performance.now();
  if (dynTrial && now - dynTrial.t > 2000) {
    const gain = fpsShown / Math.max(dynTrial.fps, 1); dynTrial = null;
    if (gain < 1.08) { dynScale = dynTrial0; dynFloor = dynScale; makeTargets(); return; }
  }
  if (dynTrial) return;
  if (fpsShown < 27 && dynScale > dynFloor + 0.01) { dynTrial = { fps: fpsShown, t: now }; dynTrial0 = dynScale; dynScale = Math.max(dynFloor, dynScale * 0.88); makeTargets(); return; }
  if (fpsShown > 48 && dynScale < 1) { dynScale = Math.min(1, dynScale * 1.08); makeTargets(); return; }
  if (qLocked) return;
  if (fpsShown < 24 && dynScale <= dynFloor + 0.01) lowFpsTime += 0.5; else lowFpsTime = Math.max(0, lowFpsTime - 0.25);
  if (lowFpsTime > 4) {
    lowFpsTime = 0;
    if (Q === PRESETS.high) setQuality('medium', false); else if (Q === PRESETS.medium) setQuality('low', false);
  }
}
let qLocked = false;
function setQuality(n, user) {
  if (user) qLocked = true;
  qName = n; Q = PRESETS[n];
  try { if (user) localStorage.setItem('pool-quality', n); } catch (e) { /* ignore */ }
  dynFloor = 0.65; dynTrial = null; rebuildWater(); makeTargets();
  if (mist) mist.setQuality(n);
  [L.escW, L.aim].forEach(l => { l.shadow.mapSize.set(Q.spotShadow, Q.spotShadow); l.shadow.map && l.shadow.map.dispose(); l.shadow.map = null; });
  if (Q.palms === 'hi') upgradeLOD(); else downgradeLOD();
  renderer.shadowMap.needsUpdate = true;
  updateUI();
}

// ------------------------------------------------------------------ UI
function updateUI() {
  document.body.dataset.night = S.night ? '1' : '0';
  document.body.dataset.fly = S.mode === 'fly' ? '1' : '0';
  $('#bDay').setAttribute('aria-pressed', !S.night); $('#bNight').setAttribute('aria-pressed', S.night);
  const hh = Math.floor(S.time), mm = Math.round((S.time - hh) * 60);
  $('#timeVal').textContent = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  $('#bearVal').textContent = Math.round(S.bearing) + '°';
  $('#evVal').textContent = (S.ev >= 0 ? '+' : '') + S.ev.toFixed(1);
  $('#quality').value = qName;
  document.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === S.view && S.mode !== 'fly' || (b.dataset.view === 'fly' && S.mode === 'fly')));
  $('#tSub').checked = S.subLight; $('#tUp').checked = S.uplights; $('#tSpot').checked = S.spot; $('#tLamp').checked = S.lampOn;
  document.querySelectorAll('[data-water]').forEach(b => b.setAttribute('aria-pressed', b.dataset.water === S.water));
  $('#bTouch').setAttribute('aria-pressed', S.touch); $('#tShafts').checked = S.shafts; $('#tBounce').checked = S.bounce; $('#tProps').checked = S.props;
  $('#bSplash').disabled = !S.props;
  $('#tGrad').checked = S.grad; $('#tAuto').checked = S.autoExp; $('#tLtm').checked = S.ltm; $('#tPause').checked = S.paused; $('#tDome').checked = S.dome;
  $('#spotRow').hidden = !S.spot;
}
function bindUI() {
  $('#bDay').onclick = () => { if (!S.night) return; S.night = false; autoExpReset = true; applyLights(); updateUI(); };
  $('#bNight').onclick = async () => {
    if (S.night) return;
    $('#bNight').textContent = 'Loading…';
    try { await loadNightSky(); } finally { $('#bNight').textContent = 'Night'; }
    S.night = true; autoExpReset = true; applyLights(); updateUI();
  };
  $('#time').oninput = (e) => { S.time = +e.target.value; skyDirty = true; updateUI(); };
  $('#bear').oninput = (e) => { S.bearing = +e.target.value; skyDirty = true; updateUI(); };
  $('#ev').oninput = (e) => { S.ev = +e.target.value; updateUI(); };
  $('#quality').onchange = (e) => setQuality(e.target.value, true);
  $('#tSub').onchange = (e) => { S.subLight = e.target.checked; applyLights(); };
  $('#tUp').onchange = (e) => { S.uplights = e.target.checked; applyLights(); };
  $('#tSpot').onchange = (e) => { S.spot = e.target.checked; applyLights(); updateUI(); };
  $('#tLamp').onchange = (e) => { S.lampOn = e.target.checked; applyLights(); };
  $('#tGrad').onchange = (e) => { S.grad = e.target.checked; };
  $('#tAuto').onchange = (e) => { S.autoExp = e.target.checked; };
  document.querySelectorAll('[data-water]').forEach(b => b.onclick = () => { S.water = b.dataset.water; updateUI(); });
  $('#bTouch').onclick = () => { S.touch = !S.touch; updateUI(); };
  // control groups (tabs on phones; the desktop panel shows every group)
  const setTab = (t) => { $('#panel').dataset.tab = t;
    document.querySelectorAll('[data-tabbtn]').forEach(b => b.setAttribute('aria-selected', b.dataset.tabbtn === t));
    try { localStorage.setItem('pool-tab', t); } catch (e) { /* storage blocked */ } };
  document.querySelectorAll('[data-tabbtn]').forEach(b => b.onclick = () => setTab(b.dataset.tabbtn));
  try { const t = localStorage.getItem('pool-tab'); if (t && document.querySelector(`[data-tabbtn="${t}"]`)) setTab(t); } catch (e) { /* storage blocked */ }
  $('#bSplash').onclick = () => { if (S.props) splash(); };
  $('#tShafts').onchange = (e) => { S.shafts = e.target.checked; };
  $('#tBounce').onchange = (e) => { S.bounce = e.target.checked; };
  $('#tProps').onchange = (e) => { setProps(e.target.checked); updateUI(); };
  $('#tLtm').onchange = (e) => { S.ltm = e.target.checked; autoExpReset = true; };
  $('#tPause').onchange = (e) => { S.paused = e.target.checked; };
  $('#tDome').onchange = (e) => { S.dome = e.target.checked; };
  $('#spotYaw').oninput = (e) => { S.spotYaw = +e.target.value; aimSpot(); };
  $('#spotPitch').oninput = (e) => { S.spotPitch = +e.target.value; aimSpot(); };
  document.querySelectorAll('[data-lamp]').forEach(b => b.onclick = () => {
    const v = b.dataset.lamp; S.lampColor.copy(v.startsWith('K') ? kelvin(+v.slice(1)) : new THREE.Color(v).convertSRGBToLinear());
    document.querySelectorAll('[data-lamp]').forEach(x => x.setAttribute('aria-pressed', x === b));
    applyLights();
  });
  $('#lampCustom').oninput = (e) => { S.lampColor.copy(new THREE.Color(e.target.value).convertSRGBToLinear()); applyLights(); };
  $('#bTour').onclick = () => { if (tour.on) stopTour(); else startTour(); };
  canvas.addEventListener('pointerdown', () => { if (tour.on) stopTour(); });
  document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => {
    if (tour.on) stopTour();
    const v = b.dataset.view;
    if (v === 'fly') { S.mode = 'fly'; controls.enabled = false; fly.enabled = true; fly.syncFromCamera(); setFov(); updateUI(); return; }
    if (S.mode === 'fly' && v !== 'hero') S.mode = 'orbit';
    setView(v);
  });
  $('#bRef').onclick = () => {
    const on = postMat.uniforms.refMix.value === 0;
    if (on) { if (S.view !== 'hero') setView('hero'); loadRefs(); postMat.uniforms.refTex.value = refTex[S.night ? 'night' : 'day']; }
    postMat.uniforms.refMix.value = on ? 0.5 : 0;
    $('#bRef').setAttribute('aria-pressed', on);
  };
  document.querySelectorAll('[data-pad]').forEach(b => {
    const ax = b.dataset.pad[0], sg = b.dataset.pad[1] === '+' ? 1 : -1;
    const on = (e) => { e.preventDefault(); fly.pad[ax] = sg; }, off = () => { fly.pad[ax] = 0; };
    b.addEventListener('pointerdown', on); ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => b.addEventListener(ev, off));
  });
  $('#bPanel').onclick = () => { const p = $('#panel'); p.hidden = !p.hidden; $('#bPanel').setAttribute('aria-expanded', !p.hidden); };
  $('#bInfo').onclick = () => { $('#about').hidden = !$('#about').hidden; };
  $('#aboutClose').onclick = () => { $('#about').hidden = true; };
  // tap on the water: a drop
  const ray = new THREE.Raycaster(); const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -POOL.waterY);
  let down = null;
  const waterHit = (e) => {
    const ndc = new THREE.Vector2(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ndc, camera); const p = new THREE.Vector3();
    return ray.ray.intersectPlane(plane, p) && Math.abs(p.x) < POOL.hx && Math.abs(p.z) < POOL.hz ? p : null;
  };
  // Touch: a drag that starts on the water draws a wake with your finger instead of turning the camera
  // (capture phase on window, so it runs before the orbit / walk controls see the press)
  let drag = null;
  addEventListener('pointerdown', (e) => {
    if (!S.touch || e.target !== canvas || drag || !e.isPrimary) return;
    const p = waterHit(e); if (!p) return;
    drag = { id: e.pointerId, last: p, t: performance.now() };
    controls.enabled = false; fly.enabled = false;
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ }
  }, true);
  canvas.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const p = waterHit(e); if (!p) return;
    const now = performance.now(), d = p.distanceTo(drag.last), sp = d / Math.max((now - drag.t) / 1000, 1e-3);
    const n = Math.min(Math.floor(d / 0.03), 8);
    for (let i = 1; i <= n && touchSrc.length < 24; i++) {
      const q = drag.last.clone().lerp(p, i / n);
      touchSrc.push({ x: q.x, z: q.z, r: 0.028, a: -Math.min(0.0004 + sp * 0.0006, 0.0018) });
    }
    if (n > 0) { drag.last = p; drag.t = now; }
  });
  const endDrag = (e) => { if (!drag || e.pointerId !== drag.id) return; drag = null;
    controls.enabled = S.mode !== 'fly'; fly.enabled = S.mode === 'fly'; };
  ['pointerup', 'pointercancel'].forEach(ev => addEventListener(ev, endDrag, true));
  canvas.addEventListener('lostpointercapture', endDrag);
  canvas.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY, performance.now()]; });
  canvas.addEventListener('pointerup', (e) => {
    if (mistUI && mistUI.placing) return; // the Mist tab places a spray with this tap
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6 || performance.now() - down[2] > 350) return;
    const ndc = new THREE.Vector2(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const p = new THREE.Vector3();
    if (ray.ray.intersectPlane(plane, p) && Math.abs(p.x) < POOL.hx && Math.abs(p.z) < POOL.hz) pendingDrop = { x: p.x, z: p.z, r: 0.035, a: -0.006 };
  });
  controls.addEventListener('start', () => { if (S.mode === 'hero') { S.mode = 'orbit'; S.view = 'free'; setFov(); updateUI(); } });
  addEventListener('resize', () => { makeTargets(); });
}
const refTex = {};
function loadRefs() {
  if (refTex.day) return;
  const tl = new THREE.TextureLoader();
  refTex.day = tl.load('assets/ref_day.jpg'); refTex.night = tl.load('assets/ref_night.jpg');
  refTex.day.colorSpace = refTex.night.colorSpace = THREE.NoColorSpace;
}

// ------------------------------------------------------------------ boot
if (coarse) { $('#panel').hidden = true; $('#bPanel').setAttribute('aria-expanded', 'false'); S.dome = false; } // the dome split renders the view twice
makeTargets();
bindUI();
loadAll(() => {
  aimSpot();
  setView('hero');
  applyLights();
  updateUI();
  requestAnimationFrame(frame);
  $('#loadmsg').textContent = 'Loading palms and garden…';
}).catch((e) => { console.error(e); $('#loadmsg').textContent = 'Loading failed: ' + e.message; });

// test hooks (headless checks)
window.__scene = scene; window.__pool = { U, L, props, water: () => water, groups, S, setView, setQuality, applyLights, get fps() { return fpsHist.slice(); }, loadNightSky, renderer, camera,
  night: async (v) => { if (v) { await loadNightSky(); S.night = true; } else S.night = false; autoExpReset = true; applyLights(); updateUI(); },
  setTime: (h) => { S.time = h; skyDirty = true; updateUI(); }, info: () => renderer.info,
  fx, get deckY() { return deckY; }, splash, setProps, startTour, stopTour, tour,
  sunDir: () => S.sunDir && S.sunDir.toArray(), get mist() { return mist; }, mistEnv,
  lookFrom: (p, l) => { S.view = 'free'; S.mode = 'orbit'; camera.position.set(...p); controls.target.set(...l); camera.lookAt(controls.target); setFov(); updateUI(); } };

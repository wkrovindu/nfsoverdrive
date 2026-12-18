import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { clone as cloneModel } from 'three/addons/utils/SkeletonUtils.js';

const CARS = window.CARS;
const $ = (id) => document.getElementById(id);
const V3 = THREE.Vector3;

/* ====================================================== settings ====== */
const CFG = {
  roadWidth: 28,
  trackSamples: 400,
  stunSeconds: 3,            // car freezes + blinks this long after it causes a crash
  immuneSeconds: 1.5,        // extra protection after the freeze so you do not get frozen again at once
  poleRespawnMs: 20000,      // broken street lights come back after this long
  poleCount: 56,
  buildingCount: 140,
  buildingGap: 12,           // minimum free space between a building and the road edge
  syncMs: 350,               // how often positions are sent (raise this (e.g. 500) to use fewer requests)
  bloom: { strength: 0.32, radius: 0.35, threshold: 0.9 },
  exposure: 1.0,
};
// Per-model fixes for your own .glb files. rotY: Math.PI turns a car that faces backwards. length = size in game units.
// Example: 3: { rotY: Math.PI, length: 4.8, y: 0.05 }
const MODEL_TWEAKS = { 3: { rotY: -Math.PI / 2 }, police: { length: 4.4 } };   // Camaro file points along +X, so it is turned to face forward
const POLICE = { id: 'police', model: 'models/police.glb' };

const SECTORS = [
  { at: 0.00, name: 'START / FINISH STRAIGHT' }, { at: 0.14, name: 'NORTH HAIRPIN' },
  { at: 0.30, name: 'NEON OVERPASS' }, { at: 0.48, name: 'HARBOR CHICANE' },
  { at: 0.66, name: 'DOWNTOWN DRIFT BOWL' }, { at: 0.84, name: 'BAYSIDE TUNNEL RUN' },
];

window.__raceReady = true;

/* ======================================================= world ======== */
let renderer, scene, camera, composer, curve, mapPts, p0, t0;
let worldBuilt = false;
const poles = [];          // street lights
const buildings = [];      // solid boxes {x,z,hw}
const skids = []; let skidIdx = 0;
const debris = [];         // flying pieces of broken poles
let cops = [];
const gltf = new GLTFLoader();
const draco = new DRACOLoader(); draco.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.6/');
gltf.setDRACOLoader(draco);
const modelCache = new Map();

function glowTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const x = c.getContext('2d'); const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.35, 'rgba(255,255,255,.35)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
function roadTexture(maxAniso) {
  const c = document.createElement('canvas'); c.width = 512; c.height = 512;
  const x = c.getContext('2d');
  x.fillStyle = '#171e2c'; x.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 6000; i++) { x.fillStyle = i % 2 ? 'rgba(255,255,255,.035)' : 'rgba(0,0,0,.10)'; x.fillRect(Math.random() * 512, Math.random() * 512, 2, 2); }
  x.fillStyle = 'rgba(235,200,110,.75)'; for (let y = 0; y < 512; y += 128) x.fillRect(251, y + 20, 10, 64);     // centre dashes
  x.fillStyle = 'rgba(210,220,235,.55)'; x.fillRect(14, 0, 8, 512); x.fillRect(490, 0, 8, 512);                  // soft edge lines (no neon glare)
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = Math.min(8, maxAniso); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function buildWorld() {
  if (worldBuilt) return; worldBuilt = true;
  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = CFG.exposure;
  $('raceMount').appendChild(renderer.domElement);
  $('raceMount').addEventListener('contextmenu', (e) => e.preventDefault());

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x040714);
  scene.fog = new THREE.FogExp2(0x040714, 0.0019);
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;

  camera = new THREE.PerspectiveCamera(62, innerWidth / innerHeight, 0.4, 1400);
  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), CFG.bloom.strength, CFG.bloom.radius, CFG.bloom.threshold));

  scene.add(new THREE.HemisphereLight(0x8ec5fc, 0x11172a, 0.8));
  const moon = new THREE.DirectionalLight(0xe0f2fe, 1.4); moon.position.set(140, 210, 100); scene.add(moon);

  scene.add(new THREE.Mesh(new THREE.SphereGeometry(900, 24, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false,
    uniforms: { top: { value: new THREE.Color(0x030510) }, mid: { value: new THREE.Color(0x130b2e) }, bot: { value: new THREE.Color(0x051829) } },
    vertexShader: `varying vec3 vP; void main(){ vP=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
    fragmentShader: `uniform vec3 top,mid,bot; varying vec3 vP; void main(){ float h=clamp(normalize(vP).y,0.0,1.0); vec3 c=mix(bot,mid,smoothstep(0.0,0.35,h)); c=mix(c,top,smoothstep(0.35,1.0,h)); gl_FragColor=vec4(c,1.0); }`
  })));

  curve = new THREE.CatmullRomCurve3([
    new V3(0, 0, 0), new V3(0, 0, -190), new V3(130, 0, -330), new V3(310, 0, -300), new V3(380, 0, -125),
    new V3(245, 0, 35), new V3(330, 0, 205), new V3(155, 0, 290), new V3(15, 0, 170),
  ], true, 'catmullrom', 0.5);
  mapPts = curve.getSpacedPoints(CFG.trackSamples);
  mapPts.pop();                                   // last point duplicates the first one
  p0 = curve.getPointAt(0); t0 = curve.getTangentAt(0).normalize();
  const trackLen = curve.getLength();

  // ---- road (matte asphalt: low shine so it does not glare)
  const segs = 300, pos = [], uvs = [], idx = [], half = CFG.roadWidth * 0.5;
  for (let i = 0; i <= segs; i++) {
    const t = i / segs, p = curve.getPointAt(t), tan = curve.getTangentAt(t).normalize();
    const right = new V3().crossVectors(tan, new V3(0, 1, 0)).normalize();
    const l = p.clone().addScaledVector(right, -half), r = p.clone().addScaledVector(right, half);
    pos.push(l.x, 0.06, l.z, r.x, 0.06, r.z); uvs.push(0, t * trackLen / 40, 1, t * trackLen / 40);
    if (i < segs) { const b = i * 2; idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2); }
  }
  const rGeo = new THREE.BufferGeometry();
  rGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  rGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  rGeo.setIndex(idx); rGeo.computeVertexNormals();
  scene.add(new THREE.Mesh(rGeo, new THREE.MeshStandardMaterial({
    map: roadTexture(renderer.capabilities.getMaxAnisotropy()), roughness: 0.86, metalness: 0.0, envMapIntensity: 0.12,
  })));

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(2400, 2400), new THREE.MeshStandardMaterial({ color: 0x060a14, roughness: 0.95 }));
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.35; scene.add(ground);

  const distToTrack = (x, z) => { let m = Infinity; for (const q of mapPts) { const d = (q.x - x) ** 2 + (q.z - z) ** 2; if (d < m) m = d; } return Math.sqrt(m); };

  buildPoles(distToTrack);
  buildBuildings(distToTrack);

  // skid marks
  const skidGeo = new THREE.PlaneGeometry(0.45, 2.2); skidGeo.rotateX(-Math.PI / 2);
  for (let i = 0; i < 140; i++) {
    const sm = new THREE.Mesh(skidGeo, new THREE.MeshBasicMaterial({ color: 0x050608, transparent: true, opacity: 0, depthWrite: false }));
    scene.add(sm); skids.push({ sm, life: 0 });
  }
  // debris pool for broken street lights
  const dGeo = new THREE.BoxGeometry(0.3, 0.3, 0.3), dMat = new THREE.MeshBasicMaterial({ color: 0xffd9a0 });
  for (let i = 0; i < 90; i++) { const m = new THREE.Mesh(dGeo, dMat); m.visible = false; scene.add(m); debris.push({ m, vel: new V3(), spin: new V3(), life: 0, base: new V3(1, 1, 1) }); }

  buildCelebrationAssets();
  cops = [0, 1].map(() => { const c = buildCar(1, true); scene.add(c.group); return c; });

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight); composer.setSize(innerWidth, innerHeight);
  });
}

/* ---------- street lights: real lamp arm + warm light, can be knocked down ---------- */
function buildPoles(distToTrack) {
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x3a4658, metalness: 0.6, roughness: 0.5 });
  const headMat = new THREE.MeshBasicMaterial({ color: 0xffe2b0 });
  const glowTex = glowTexture();
  const glowMat = new THREE.MeshBasicMaterial({ map: glowTex, color: 0xffd9a0, transparent: true, opacity: 0.26, blending: THREE.AdditiveBlending, depthWrite: false });
  const glowGeo = new THREE.PlaneGeometry(24, 24); glowGeo.rotateX(-Math.PI / 2);
  const shaft = new THREE.CylinderGeometry(0.16, 0.24, 12, 8), arm = new THREE.BoxGeometry(4.4, 0.18, 0.18), head = new THREE.BoxGeometry(1.6, 0.26, 0.7);
  for (let k = 0; k < CFG.poleCount; k++) {
    const t = k / CFG.poleCount, p = curve.getPointAt(t), tan = curve.getTangentAt(t).normalize();
    const right = new V3().crossVectors(tan, new V3(0, 1, 0)).normalize();
    const side = k % 2 ? 1 : -1, off = CFG.roadWidth * 0.5 + 2.6;
    const base = p.clone().addScaledVector(right, side * off);
    if (distToTrack(base.x, base.z) < CFG.roadWidth * 0.5 + 1.5) { poles.push(null); continue; }   // never put a pole on the road
    const toRoad = right.clone().multiplyScalar(-side);
    const outer = new THREE.Group(); outer.position.set(base.x, 0, base.z);
    const inner = new THREE.Group(); inner.rotation.y = Math.atan2(-toRoad.z, toRoad.x); outer.add(inner);
    const s = new THREE.Mesh(shaft, poleMat); s.position.y = 6; inner.add(s);
    const a = new THREE.Mesh(arm, poleMat); a.position.set(2.0, 12, 0); inner.add(a);
    const h = new THREE.Mesh(head, headMat); h.position.set(4.0, 11.85, 0); inner.add(h);
    const band = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.27, 0.22, 8), new THREE.MeshBasicMaterial({ color: side > 0 ? 0x00c8d8 : 0xd8176f })); band.position.y = 2.6; inner.add(band);
    scene.add(outer);
    const glow = new THREE.Mesh(glowGeo, glowMat); glow.position.set(base.x + toRoad.x * 6, 0.11, base.z + toRoad.z * 6); scene.add(glow);
    poles.push({ k, x: base.x, z: base.z, outer, head: h, glow, broken: false, brokenAt: 0, fall: 0, axis: new V3(1, 0, 0), headWorld: new V3() });
  }
}

/* ---------- buildings: never on the road, and solid ---------- */
function buildBuildings(distToTrack) {
  const bGeo = new THREE.BoxGeometry(1, 1, 1);
  for (let i = 0; i < CFG.buildingCount; i++) {
    const t = i / CFG.buildingCount, p = curve.getPointAt(t), tan = curve.getTangentAt(t).normalize();
    const right = new V3().crossVectors(tan, new V3(0, 1, 0)).normalize();
    const w = 15 + ((i * 23) % 18), h = 28 + ((i * 41) % 95), hw = w / 2, dir = i % 2 ? 1 : -1;
    let lateral = CFG.roadWidth * 0.5 + CFG.buildingGap + hw * 1.42 + (i % 6) * 14, bx = 0, bz = 0, ok = false;
    for (let tries = 0; tries < 5 && !ok; tries++, lateral += 28) {
      bx = p.x + right.x * dir * lateral; bz = p.z + right.z * dir * lateral;
      ok = distToTrack(bx, bz) > CFG.roadWidth * 0.5 + CFG.buildingGap + hw * 1.42;     // the whole footprint clears the road
    }
    if (!ok) continue;
    const m = new THREE.Mesh(bGeo, new THREE.MeshStandardMaterial({
      color: 0x0b1224, metalness: 0.4, roughness: 0.6,
      emissive: i % 6 === 0 ? 0x00a8b8 : (i % 9 === 0 ? 0xb8156a : 0x081326), emissiveIntensity: i % 6 === 0 || i % 9 === 0 ? 0.3 : 0.14,
    }));
    m.scale.set(w, h, w); m.position.set(bx, h * 0.5 - 1, bz); scene.add(m);
    buildings.push({ x: bx, z: bz, hw });
  }
}

/* ======================================================= cars ========= */
function loadModel(spec) {
  if (!modelCache.has(spec.id)) {
    modelCache.set(spec.id, gltf.loadAsync(spec.model).then((g) => normalizeModel(g.scene, MODEL_TWEAKS[spec.id] || {})).catch(() => null));
  }
  return modelCache.get(spec.id);
}
function normalizeModel(root, tw) {
  const wrap = new THREE.Group(); wrap.add(root);
  const lights = []; root.traverse((o) => { if (o.isLight) lights.push(o); }); lights.forEach((o) => o.parent.remove(o));   // models must not add their own lights
  root.rotation.y += tw.rotY || 0;
  const box = new THREE.Box3(), size = new V3();
  box.setFromObject(wrap).getSize(size);
  if (!tw.rotY && size.x > size.z * 1.15) { root.rotation.y += Math.PI / 2; box.setFromObject(wrap).getSize(size); }   // length must run along Z
  root.scale.multiplyScalar((tw.length || 4.6) / Math.max(size.x, size.z));
  box.setFromObject(wrap);
  const c = box.getCenter(new V3());
  root.position.x -= c.x; root.position.z -= c.z; root.position.y -= box.min.y - (tw.y || 0);
  return wrap;
}
function buildCar(carId, isPolice = false) {
  const spec = CARS[(carId - 1) % CARS.length], g = new THREE.Group(), body = new THREE.Group(); g.add(body);
  const paint = new THREE.MeshPhysicalMaterial({ color: isPolice ? 0xf1f5f9 : spec.color, metalness: 0.7, roughness: 0.25, clearcoat: 1, envMapIntensity: 0.6 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x090d16, metalness: 0.7, roughness: 0.3 });
  const lower = new THREE.Mesh(new THREE.BoxGeometry(2.16, 0.52, 4.6), paint); lower.position.y = 0.54; body.add(lower);
  const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.66, 0.52, 2.05), dark); cabin.position.set(0, 1.14, -0.22); body.add(cabin);
  if (!isPolice && spec.wing > 0) { const w = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.1, 0.52), dark); w.position.set(0, 1.25, -2.18); body.add(w); }
  const glow = new THREE.Mesh(new THREE.PlaneGeometry(2.0, 3.9), new THREE.MeshBasicMaterial({ color: isPolice ? 0x3b82f6 : spec.color, transparent: true, opacity: 0.2, side: THREE.DoubleSide, depthWrite: false }));
  glow.rotation.x = Math.PI / 2; glow.position.y = 0.16; g.add(glow);
  const siren = { red: null, blue: null };
  if (isPolice) {
    siren.red = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.25, 0.36), new THREE.MeshBasicMaterial({ color: 0xff1e42 }));
    siren.blue = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.25, 0.36), new THREE.MeshBasicMaterial({ color: 0x1e90ff }));
    siren.red.position.set(-0.46, 1.48, -0.1); siren.blue.position.set(0.46, 1.48, -0.1); g.add(siren.red, siren.blue);
    siren.red.position.set(-0.3, 1.65, -0.5); siren.blue.position.set(0.3, 1.65, -0.5);
  }
  body.visible = false;                                          // box car only shows if the .glb is missing
  loadModel(isPolice ? POLICE : spec).then((m) => { if (m) g.add(cloneModel(m)); else body.visible = true; });
  return { group: g, siren };
}
function makeLabel(text, hex) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64;
  const x = c.getContext('2d');
  x.fillStyle = 'rgba(6,10,20,.7)'; x.fillRect(0, 8, 256, 48);
  x.fillStyle = hex; x.fillRect(0, 8, 6, 48);
  x.font = 'bold 28px Arial, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillStyle = '#fff';
  x.fillText(String(text).slice(0, 14), 134, 33);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  sp.scale.set(7, 1.75, 1); sp.position.y = 3.4; sp.renderOrder = 10; return sp;
}

/* ============================================ broken street lights ===== */
function spawnDebris(pos, vel, spin, scale, life) {
  const d = debris.find((q) => q.life <= 0); if (!d) return;
  d.m.visible = true; d.m.position.copy(pos); d.vel.copy(vel); d.spin.copy(spin); d.base.copy(scale); d.life = life; d.max = life;
  d.m.scale.copy(scale); d.m.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
}
const pendingBroke = [];
function breakPole(i, srcX, srcZ, remoteAgeMs = -1) {
  const p = poles[i]; if (!p || p.broken) return;
  const local = remoteAgeMs < 0, late = remoteAgeMs > 1200;
  p.broken = true; p.brokenAt = performance.now() - Math.max(0, remoteAgeMs);
  let dx = p.x - srcX, dz = p.z - srcZ; const len = Math.hypot(dx, dz) || 1; dx /= len; dz /= len;
  p.axis.set(0, 1, 0).cross(new V3(dx, 0, dz)).normalize();
  p.fall = late ? 1 : 0; p.glow.visible = false; p.head.visible = false;
  if (late) { p.outer.quaternion.setFromAxisAngle(p.axis, 1.45); return; }
  p.outer.updateMatrixWorld(true); p.head.getWorldPosition(p.headWorld);
  spawnDebris(p.headWorld, new V3(dx * 9, 8, dz * 9), new V3(6, 9, 4), new V3(5.3, 0.9, 2.3), 4);
  for (let n = 0; n < 16; n++) {
    const a = Math.random() * Math.PI * 2, sp = 3 + Math.random() * 9;
    spawnDebris(new V3(p.x, 1 + Math.random() * 8, p.z), new V3(Math.cos(a) * sp + dx * 6, 3 + Math.random() * 10, Math.sin(a) * sp + dz * 6),
      new V3(Math.random() * 12, Math.random() * 12, Math.random() * 12), new V3(0.5, 0.5, 0.5).multiplyScalar(0.4 + Math.random() * 0.9), 1.2 + Math.random() * 1.2);
  }
  if (local) pendingBroke.push(i);
}
function updatePoles(dt, now) {
  for (const p of poles) {
    if (!p || !p.broken) continue;
    if (p.fall < 1) { p.fall = Math.min(1, p.fall + dt / 0.75); p.outer.quaternion.setFromAxisAngle(p.axis, p.fall * p.fall * 1.45); }
    if (now - p.brokenAt > CFG.poleRespawnMs) { p.broken = false; p.outer.quaternion.identity(); p.head.visible = true; p.glow.visible = true; }
  }
  for (const d of debris) {
    if (d.life <= 0) continue;
    d.life -= dt; if (d.life <= 0) { d.m.visible = false; continue; }
    d.vel.y -= 24 * dt; d.m.position.addScaledVector(d.vel, dt);
    d.m.rotation.x += d.spin.x * dt; d.m.rotation.y += d.spin.y * dt; d.m.rotation.z += d.spin.z * dt;
    if (d.m.position.y < 0.15) { d.m.position.y = 0.15; d.vel.y *= -0.35; d.vel.x *= 0.6; d.vel.z *= 0.6; d.spin.multiplyScalar(0.5); }
    d.m.scale.copy(d.base).multiplyScalar(Math.min(1, d.life / 0.5));
  }
}


/* ================================================== victory celebration ===== */
let fw, conf, trophy, trophyLight, celeb = null; const beams = [];
class Particles {
  constructor(max, mat, additive) {
    this.max = max; this.additive = additive; this.cursor = 0;
    this.pos = new Float32Array(max * 3); this.col = new Float32Array(max * 3); this.base = new Float32Array(max * 3);
    this.vel = new Float32Array(max * 3); this.life = new Float32Array(max); this.maxLife = new Float32Array(max); this.kind = new Uint8Array(max);
    this.pos.fill(-999);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
    this.points = new THREE.Points(g, mat); this.points.frustumCulled = false;
  }
  spawn(x, y, z, vx, vy, vz, r, g, b, life, kind) {
    const i = this.cursor, k = i * 3; this.cursor = (i + 1) % this.max;
    this.pos[k] = x; this.pos[k + 1] = y; this.pos[k + 2] = z; this.vel[k] = vx; this.vel[k + 1] = vy; this.vel[k + 2] = vz;
    this.base[k] = r; this.base[k + 1] = g; this.base[k + 2] = b; this.col[k] = r; this.col[k + 1] = g; this.col[k + 2] = b;
    this.life[i] = life; this.maxLife[i] = life; this.kind[i] = kind;
  }
  clear() { this.life.fill(0); this.pos.fill(-999); this.points.geometry.attributes.position.needsUpdate = true; }
  update(dt) {
    for (let i = 0; i < this.max; i++) {
      if (this.life[i] <= 0) continue;
      const k = i * 3, kind = this.kind[i]; this.life[i] -= dt;
      if (this.life[i] <= 0) {
        if (kind === 1) burst(this.pos[k], this.pos[k + 1], this.pos[k + 2]);
        this.pos[k + 1] = -999; this.col[k] = this.col[k + 1] = this.col[k + 2] = 0; continue;
      }
      if (kind === 2) {                                        // confetti flutters down and lies on the road
        this.vel[k + 1] -= 5 * dt; const d = Math.pow(0.35, dt); this.vel[k] *= d; this.vel[k + 2] *= d;
        this.pos[k] += Math.sin(this.life[i] * 7 + i) * dt * 2.2;
        if (this.pos[k + 1] <= 0.12) { this.pos[k + 1] = 0.12; this.vel[k] = this.vel[k + 1] = this.vel[k + 2] = 0; continue; }
      } else {
        this.vel[k + 1] -= 14 * dt;
        if (kind === 0) { const d = Math.pow(0.25, dt); this.vel[k] *= d; this.vel[k + 1] *= d; this.vel[k + 2] *= d; }
        else if (Math.random() < 0.7) this.spawn(this.pos[k], this.pos[k + 1], this.pos[k + 2], (Math.random() - 0.5) * 2, -3, (Math.random() - 0.5) * 2, 1, 0.6, 0.2, 0.4, 0);   // rocket trail
      }
      this.pos[k] += this.vel[k] * dt; this.pos[k + 1] += this.vel[k + 1] * dt; this.pos[k + 2] += this.vel[k + 2] * dt;
      if (this.additive) { const f = Math.min(1, (this.life[i] / this.maxLife[i]) * 2.2); this.col[k] = this.base[k] * f; this.col[k + 1] = this.base[k + 1] * f; this.col[k + 2] = this.base[k + 2] * f; }
    }
    this.points.geometry.attributes.position.needsUpdate = true; this.points.geometry.attributes.color.needsUpdate = true;
  }
}
const FW_COLORS = [[1, 0.85, 0.3], [1, 0.3, 0.6], [0.3, 0.9, 1], [0.6, 1, 0.4], [0.8, 0.5, 1]];
function burst(x, y, z) {
  const c = FW_COLORS[Math.floor(Math.random() * FW_COLORS.length)];
  for (let n = 0; n < 90; n++) {
    const u = Math.random() * 2 - 1, a = Math.random() * Math.PI * 2, s = Math.sqrt(1 - u * u), sp = 14 + Math.random() * 10, j = 0.8 + Math.random() * 0.4;
    fw.spawn(x, y, z, s * Math.cos(a) * sp, u * sp, s * Math.sin(a) * sp, c[0] * j, c[1] * j, c[2] * j, 1.3 + Math.random() * 0.7, 0);
  }
}
function buildCelebrationAssets() {
  fw = new Particles(2400, new THREE.PointsMaterial({ size: 2.4, map: glowTexture(), vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }), true);
  conf = new Particles(900, new THREE.PointsMaterial({ size: 0.75, vertexColors: true, transparent: true, depthWrite: false }), false);
  scene.add(fw.points, conf.points);
  const gold = new THREE.MeshStandardMaterial({ color: 0xffc83a, metalness: 1, roughness: 0.22, envMapIntensity: 1.2, side: THREE.DoubleSide });
  const prof = [[0.001, 0], [0.9, 0], [0.9, 0.25], [0.4, 0.5], [0.22, 0.8], [0.22, 1.3], [0.55, 1.55], [1.05, 2.1], [1.2, 3.0], [1.05, 3.0], [0.9, 2.2], [0.001, 1.9]].map((q) => new THREE.Vector2(q[0], q[1]));
  trophy = new THREE.Group();
  const cup = new THREE.Mesh(new THREE.LatheGeometry(prof, 32), gold); cup.position.y = -1.5; trophy.add(cup);
  const hGeo = new THREE.TorusGeometry(0.5, 0.09, 8, 18, Math.PI);
  const h1 = new THREE.Mesh(hGeo, gold), h2 = new THREE.Mesh(hGeo, gold);
  h1.rotation.z = -Math.PI / 2; h1.position.set(1.12, 0.7, 0); h2.rotation.z = Math.PI / 2; h2.position.set(-1.12, 0.7, 0); trophy.add(h1, h2);
  trophyLight = new THREE.PointLight(0xffd36b, 80, 45); trophy.add(trophyLight);
  trophy.visible = false; scene.add(trophy);
  const bGeo = new THREE.CylinderGeometry(0.4, 3.2, 110, 20, 1, true); bGeo.translate(0, 55, 0);
  [0x66e8ff, 0xff5fa8, 0xffd36b].forEach((c) => {
    const m = new THREE.Mesh(bGeo, new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: 0.08, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
    m.visible = false; scene.add(m); beams.push(m);
  });
}
function fanfare() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext, ac = new AC(), notes = [523.25, 659.25, 783.99, 1046.5, 783.99, 1046.5, 1318.5];
    notes.forEach((f, i) => {
      const o = ac.createOscillator(), g = ac.createGain(), when = ac.currentTime + i * 0.14; o.type = 'triangle'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, when); g.gain.exponentialRampToValueAtTime(0.16, when + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, when + (i === notes.length - 1 ? 1.0 : 0.3));
      o.connect(g); g.connect(ac.destination); o.start(when); o.stop(when + 1.1);
    });
    setTimeout(() => ac.close(), 2800);
  } catch (e) { /* sound is optional */ }
}
function startCelebration(solo) {
  celeb = { t: 0, nextRocket: 0.3, angle: Math.atan2(camera.position.x - st.pos.x, camera.position.z - st.pos.z) };
  $('raceView').classList.add('celebrating');
  $('raceVictoryTitle').textContent = solo ? 'RACE COMPLETE' : 'VICTORY';
  $('raceVictorySub').textContent = (solo ? '' : 'YOU WON THE RACE  ·  ') + me.username.toUpperCase();
  const v = $('raceVictory'); v.classList.remove('show', 'done'); void v.offsetWidth; v.classList.add('show');
  trophy.visible = true; trophy.scale.setScalar(0.001); beams.forEach((b) => { b.visible = true; });
  fanfare();
}
function updateCelebration(dt) {
  const t = (celeb.t += dt);
  celeb.angle += dt * 0.5;
  const r = 14 - Math.min(4, t * 1.2), h = 3.4 + Math.sin(t * 0.8) * 0.8 + Math.min(2.2, t * 0.7);
  camera.position.lerp(new V3(st.pos.x + Math.sin(celeb.angle) * r, h, st.pos.z + Math.cos(celeb.angle) * r), 0.07);
  camera.fov = THREE.MathUtils.lerp(camera.fov, 56, 0.05); camera.updateProjectionMatrix();
  camera.lookAt(st.pos.x, 2.6, st.pos.z);
  if (t > 0.3 && t < 9.5) {
    celeb.nextRocket -= dt;
    if (celeb.nextRocket <= 0) {
      celeb.nextRocket = 0.25 + Math.random() * 0.3;
      const a = Math.random() * 6.28, d = 18 + Math.random() * 30;
      fw.spawn(st.pos.x + Math.cos(a) * d, 0.5, st.pos.z + Math.sin(a) * d, (Math.random() - 0.5) * 3, 40 + Math.random() * 10, (Math.random() - 0.5) * 3, 1, 0.85, 0.5, 0.85 + Math.random() * 0.25, 1);
    }
  }
  if (t > 0.2 && t < 7) for (let n = 0; n < 12; n++) {
    const c = new THREE.Color().setHSL(Math.random(), 0.9, 0.6);
    conf.spawn(st.pos.x + (Math.random() - 0.5) * 50, 16 + Math.random() * 10, st.pos.z + (Math.random() - 0.5) * 50, (Math.random() - 0.5) * 3, -2 - Math.random() * 2, (Math.random() - 0.5) * 3, c.r, c.g, c.b, 4 + Math.random() * 2, 2);
  }
  fw.update(dt); conf.update(dt);
  if (t > 1) {
    const k = Math.min(1, (t - 1) / 0.9), e = 1 + 2.70158 * Math.pow(k - 1, 3) + 1.70158 * Math.pow(k - 1, 2);    // pops in with a bounce
    trophy.scale.setScalar(Math.max(0.001, e * 1.3));
    trophy.position.set(st.pos.x, 7 + Math.sin(t * 2.2) * 0.35, st.pos.z); trophy.rotation.y = t * 1.4;
  }
  beams.forEach((b, i) => {
    const a = i * 2.09 + t * 0.3; b.position.set(st.pos.x + Math.cos(a) * 16, 0, st.pos.z + Math.sin(a) * 16);
    b.rotation.set(Math.sin(t * 1.1 + i * 2) * 0.35, 0, Math.cos(t * 0.9 + i) * 0.35);
  });
}
function endCelebration() {
  celeb = null;
  if (!fw) return;
  fw.clear(); conf.clear(); trophy.visible = false; beams.forEach((b) => { b.visible = false; });
  $('raceView').classList.remove('celebrating'); $('raceVictory').classList.remove('show', 'done');
}

/* ======================================================= game state === */
const keys = {};
addEventListener('keydown', (e) => { keys[e.code] = true; if (running && ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault(); if (e.code === 'KeyR' && running) respawn(); });
addEventListener('keyup', (e) => { keys[e.code] = false; });

const st = { pos: new V3(), vel: new V3(), heading: 0, speed: 0, nitro: 100, lap: 1, maxLaps: 3, cp: 0, drift: 0, heat: 1, bestT: 0, stunT: 0, immuneT: 0, fin: 0 };
let running = false, active = false, finished = false, phase = 'idle';
let cfgRace = null, me = null, spec = CARS[0], playerCar = null, offsetMs = 0, startAt = 0, totalRacers = 1;
let syncTimer = null, syncBusy = false, resultsTimer = null, resultsDelay = null, rafId = 0, lastToast = 0;
const remotes = new Map();     // uid -> {c, label, target, rot, v, stunUntil, info}
let roster = [];
const clock = new THREE.Clock();
const serverNow = () => Date.now() + offsetMs;

function toast(text, ms = 1400) {
  const el = $('raceToast'); el.textContent = text; el.classList.add('show');
  clearTimeout(lastToast); lastToast = setTimeout(() => el.classList.remove('show'), ms);
}
function lerpAngle(a, b, k) { let d = ((b - a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI; return a + d * k; }
function gridSlot(i) {
  const right = new V3().crossVectors(t0, new V3(0, 1, 0)).normalize();
  const row = Math.floor(i / 2), col = i % 2;
  return p0.clone().addScaledVector(t0, -(4 + row * 8)).addScaledVector(right, col ? 4.2 : -4.2);
}
function nearestT(x, z) {
  let best = Infinity, bi = 0;
  for (let i = 0; i < mapPts.length; i++) { const d = (mapPts[i].x - x) ** 2 + (mapPts[i].z - z) ** 2; if (d < best) { best = d; bi = i; } }
  return bi / mapPts.length;
}
function respawn() {
  if (!active || finished) return;
  const t = st.bestT, p = curve.getPointAt(t), tan = curve.getTangentAt(t);
  st.pos.copy(p); st.heading = Math.atan2(tan.x, tan.z); st.vel.set(0, 0, 0); st.speed = 0; st.immuneT = Math.max(st.immuneT, 0.6);
}

/* ---------- ranking ---------- */
function myProgress() { const t = (st.lap === 1 && st.cp === 0 && st.bestT > 0.9) ? st.bestT - 1 : st.bestT; return st.lap - 1 + t; }
function ranking() {
  const list = [{ uid: me.uid, name: me.username, me: true, fin: st.fin, prog: myProgress() }];
  remotes.forEach((e, uid) => { const i = e.info; list.push({ uid, name: i.username, me: false, fin: i.fin || 0, prog: (i.lap || 1) - 1 + (i.t || 0) }); });
  list.sort((a, b) => {
    if (a.fin && b.fin) return a.fin - b.fin;
    if (a.fin) return -1; if (b.fin) return 1;
    return b.prog - a.prog;
  });
  return list;
}

/* ---------- collisions ---------- */
function carHitsBox(px, pz, heading, bx, bz, hw) {
  // three sample points along the car (front, middle, rear), radius = half car width
  const fx = Math.sin(heading), fz = Math.cos(heading);
  for (const off of [-1.7, 0, 1.7]) {
    const cx = px + fx * off, cz = pz + fz * off;
    const qx = Math.max(bx - hw, Math.min(bx + hw, cx)), qz = Math.max(bz - hw, Math.min(bz + hw, cz));
    const dx = cx - qx, dz = cz - qz, d = Math.hypot(dx, dz);
    if (d < 1.15) {
      let nx = dx, nz = dz;
      if (d < 0.0001) { nx = cx - bx; nz = cz - bz; }
      const nl = Math.hypot(nx, nz) || 1; return { nx: nx / nl, nz: nz / nl, push: 1.15 - d + 0.02 };
    }
  }
  return null;
}
function obbOverlap(ax, az, ar, bx, bz, br) {
  const hw = 1.08, hl = 2.3, A = [[Math.cos(ar), -Math.sin(ar)], [Math.sin(ar), Math.cos(ar)]], B = [[Math.cos(br), -Math.sin(br)], [Math.sin(br), Math.cos(br)]];
  const dx = bx - ax, dz = bz - az; let minO = Infinity, mx = 0, mz = 0;
  for (const n of [...A, ...B]) {
    const rA = hw * Math.abs(A[0][0] * n[0] + A[0][1] * n[1]) + hl * Math.abs(A[1][0] * n[0] + A[1][1] * n[1]);
    const rB = hw * Math.abs(B[0][0] * n[0] + B[0][1] * n[1]) + hl * Math.abs(B[1][0] * n[0] + B[1][1] * n[1]);
    const proj = dx * n[0] + dz * n[1], o = rA + rB - Math.abs(proj);
    if (o <= 0) return null;
    if (o < minO) { minO = o; const s = proj >= 0 ? 1 : -1; mx = n[0] * s; mz = n[1] * s; }   // points from A towards B
  }
  return { depth: minO, nx: mx, nz: mz };
}
function handleCollisions(dt) {
  // street lights
  const fx = Math.sin(st.heading), fz = Math.cos(st.heading);
  for (let i = 0; i < poles.length; i++) {
    const p = poles[i]; if (!p || p.broken) continue;
    const dx = p.x - st.pos.x, dz = p.z - st.pos.z;
    if (Math.abs(dx) > 5 || Math.abs(dz) > 5) continue;
    const f = dx * fx + dz * fz, l = dx * fz - dz * fx;       // pole position in the car's own axes
    if (Math.abs(f) < 2.7 && Math.abs(l) < 1.4) {
      breakPole(i, st.pos.x, st.pos.z);
      st.speed *= 0.8; toast('LIGHT DOWN!', 900);
    }
  }
  // buildings
  for (const b of buildings) {
    if (Math.abs(b.x - st.pos.x) > b.hw + 6 || Math.abs(b.z - st.pos.z) > b.hw + 6) continue;
    const h = carHitsBox(st.pos.x, st.pos.z, st.heading, b.x, b.z, b.hw);
    if (h) {
      st.pos.x += h.nx * h.push; st.pos.z += h.nz * h.push;
      const vn = st.vel.x * h.nx + st.vel.z * h.nz;
      if (vn < 0) { st.vel.x -= h.nx * vn * 1.3; st.vel.z -= h.nz * vn * 1.3; }
      st.speed *= 0.55;
    }
  }
  // other players
  remotes.forEach((e) => {
    const rp = e.c.group.position;
    if (Math.abs(rp.x - st.pos.x) > 6 || Math.abs(rp.z - st.pos.z) > 6) return;
    const o = obbOverlap(st.pos.x, st.pos.z, st.heading, rp.x, rp.z, e.rot);
    if (!o) return;
    st.pos.x -= o.nx * (o.depth * 0.5 + 0.02); st.pos.z -= o.nz * (o.depth * 0.5 + 0.02);   // push myself out
    if (st.immuneT > 0 || finished) return;
    const myClosing = Math.max(0, st.speed * (fx * o.nx + fz * o.nz));
    const theirClosing = Math.max(0, e.v * (Math.sin(e.rot) * -o.nx + Math.cos(e.rot) * -o.nz));
    if (myClosing < 4 && theirClosing < 4) { st.speed *= 0.8; st.immuneT = 0.25; return; }          // gentle touch
    const iAmAtFault = !(theirClosing > myClosing * 1.25);                                          // the faster-closing car (or both) pays
    if (iAmAtFault) {
      st.stunT = CFG.stunSeconds; st.immuneT = CFG.stunSeconds + CFG.immuneSeconds;
      st.speed = 0; st.vel.set(0, 0, 0); st.drift = Math.max(0, st.drift - 150);
      toast('CRASH!  FROZEN ' + CFG.stunSeconds + 's', 1800);
    } else { st.speed *= 0.5; st.immuneT = 0.4; toast('HIT!', 700); }
  });
}

/* ======================================================= frame ======== */
const mini = $('rhMap'), mctx = mini.getContext('2d');
function drawMap() {
  mctx.clearRect(0, 0, mini.width, mini.height);
  const s = 0.22, ox = 18, oy = 86;
  mctx.strokeStyle = 'rgba(255,255,255,.3)'; mctx.lineWidth = 4; mctx.beginPath();
  mapPts.forEach((pt, i) => { const x = ox + pt.x * s, y = oy + pt.z * s; i ? mctx.lineTo(x, y) : mctx.moveTo(x, y); });
  mctx.closePath(); mctx.stroke();
  remotes.forEach((e) => { mctx.fillStyle = e.hex; mctx.beginPath(); mctx.arc(ox + e.c.group.position.x * s, oy + e.c.group.position.z * s, 3.5, 0, 6.3); mctx.fill(); });
  mctx.fillStyle = '#ffffff'; mctx.beginPath(); mctx.arc(ox + st.pos.x * s, oy + st.pos.z * s, 5, 0, 6.3); mctx.fill();
  mctx.fillStyle = '#ff1e8a'; cops.forEach((c) => { mctx.beginPath(); mctx.arc(ox + c.group.position.x * s, oy + c.group.position.z * s, 3, 0, 6.3); mctx.fill(); });
}

function frame() {
  if (!running) return;
  rafId = requestAnimationFrame(frame);
  const dt = Math.min(clock.getDelta(), 0.05), elapsed = clock.getElapsedTime(), nowPerf = performance.now();

  // countdown synced to the server clock
  if (phase === 'countdown') {
    const rem = startAt - serverNow(), el = $('raceCountdown');
    el.style.display = 'flex';
    if (rem > 3000) el.textContent = 'GET READY';
    else if (rem > 0) el.textContent = String(Math.ceil(rem / 1000));
    else { el.textContent = 'GO!'; if (!active) { active = true; setTimeout(() => { if (phase === 'racing') el.style.display = 'none'; }, 800); phase = 'racing'; } }
  }

  const canDrive = active && !finished && st.stunT <= 0;
  const thr = canDrive ? ((keys.KeyW || keys.ArrowUp) ? 1 : (keys.KeyS || keys.ArrowDown) ? -0.65 : 0) : 0;
  const str = canDrive ? ((keys.KeyA || keys.ArrowLeft) ? 1 : (keys.KeyD || keys.ArrowRight) ? -1 : 0) : 0;
  const drift = canDrive && Boolean(keys.Space) && Math.abs(st.speed) > 12;
  const nitro = canDrive && (keys.ShiftLeft || keys.ShiftRight) && thr > 0 && st.nitro > 1;
  st.nitro = nitro ? Math.max(0, st.nitro - 28 * dt) : Math.min(100, st.nitro + 11 * dt);

  if (st.stunT > 0) {                 // frozen on the spot after a crash
    st.stunT -= dt; st.speed = 0; st.vel.set(0, 0, 0);
    if (st.stunT <= 0) toast('GO!', 700);
  }
  if (st.immuneT > 0) st.immuneT -= dt;

  st.speed += thr * (nitro ? 78 : 50) * dt; st.speed *= Math.pow(0.46, dt);
  st.speed = THREE.MathUtils.clamp(st.speed, -24, (nitro ? 84 : 62) * spec.top);
  st.heading += str * (drift ? 2.68 : 2.04) * spec.grip * (st.speed >= 0 ? 1 : -1) * Math.min(1, Math.abs(st.speed) / 15) * dt;
  if (celeb && celeb.t < 3.4) { st.speed += (17 - st.speed) * Math.min(1, 3 * dt); st.heading += 2.5 * dt * (1 - celeb.t / 6.8); }   // victory donut
  const fwd = new V3(Math.sin(st.heading), 0, Math.cos(st.heading));
  st.vel.lerp(fwd.clone().multiplyScalar(st.speed), Math.min(1, (drift ? 2.3 : 7.8) * dt));
  st.pos.addScaledVector(st.vel, dt);

  const donut = celeb && celeb.t < 3.4;
  if ((drift && Math.abs(str) > 0) || donut) { if (!donut) st.drift += Math.abs(st.speed) * dt * 3.2; const s = skids[skidIdx++ % skids.length]; s.sm.position.set(st.pos.x - fwd.x * 1.8, 0.09, st.pos.z - fwd.z * 1.8); s.sm.rotation.y = st.heading; s.sm.material.opacity = 0.5; s.life = 1; }

  handleCollisions(dt);

  // lap tracking
  st.bestT = nearestT(st.pos.x, st.pos.z);
  const sec = [...SECTORS].reverse().find((s) => st.bestT >= s.at) || SECTORS[0];
  $('rhSector').textContent = `SECTOR: ${sec.name}`;
  if (active && !finished) {
    if (st.bestT > 0.35 && st.bestT < 0.65) st.cp = Math.max(st.cp, 1);
    if (st.bestT > 0.75 && st.cp === 1) st.cp = 2;
    if (st.bestT < 0.12 && st.cp === 2) { st.cp = 0; if (st.lap >= st.maxLaps) finishRace(); else { st.lap++; toast(`LAP ${st.lap} / ${st.maxLaps}`, 1200); } }
  }

  // visuals
  playerCar.group.position.copy(st.pos); playerCar.group.rotation.y = st.heading; playerCar.group.rotation.z = -str * (drift ? 0.18 : 0.08);
  playerCar.group.visible = st.stunT > 0 ? Math.floor(nowPerf / 110) % 2 === 0 : true;      // blink while frozen
  if (celeb) updateCelebration(dt);
  else {
    camera.fov = THREE.MathUtils.lerp(camera.fov, nitro ? 78 : 62 + Math.abs(st.speed) * 0.14, 0.1); camera.updateProjectionMatrix();
    camera.position.lerp(st.pos.clone().addScaledVector(fwd, -11.5).add(new V3(0, 4.7, 0)), phase === 'countdown' ? 1 : 0.13);
    camera.lookAt(st.pos.clone().addScaledVector(fwd, 11).add(new V3(0, 1.3, 0)));
  }

  st.heat = Math.min(5, 1 + Math.floor(st.drift / 750) + (st.speed > 58 ? 1 : 0));
  cops.forEach((c, i) => {
    const goal = curve.getPointAt(((st.bestT - 0.045 - i * 0.03) % 1 + 1) % 1), dir = goal.clone().sub(c.group.position);
    if (active && dir.length() > 0.2) { dir.normalize(); c.group.position.addScaledVector(dir, (18 + st.heat * 4.8) * dt); c.group.lookAt(c.group.position.clone().add(dir)); }
    const f = Math.floor(elapsed * 14 + i) % 2 === 0;
    c.siren.red.material.color.setHex(f ? 0xff1e42 : 0x2b040b); c.siren.blue.material.color.setHex(f ? 0x091a38 : 0x1e90ff);
  });

  // other players: dead-reckoning between updates so movement looks smooth
  remotes.forEach((e) => {
    const since = Math.min(0.8, (nowPerf - e.lastUpdate) / 1000);
    if (since < 0.8) e.target.x += Math.sin(e.rot) * e.v * dt, e.target.z += Math.cos(e.rot) * e.v * dt;
    e.c.group.position.lerp(e.target, 1 - Math.exp(-12 * dt));
    e.c.group.rotation.y = lerpAngle(e.c.group.rotation.y, e.rot, 1 - Math.exp(-14 * dt));
    e.c.group.visible = nowPerf < e.stunUntil ? Math.floor(nowPerf / 110) % 2 === 0 : true;
  });

  updatePoles(dt, nowPerf);
  for (const s of skids) if (s.life > 0) { s.life -= dt * 0.35; s.sm.material.opacity = Math.max(0, s.life * 0.5); }

  // HUD
  const rank = ranking(), myRank = rank.findIndex((r) => r.me) + 1;
  $('rhPos').textContent = `P${myRank}/${rank.length}`;
  $('rhLap').textContent = `LAP ${st.lap} / ${st.maxLaps}`;
  $('rhSpeed').textContent = Math.round(Math.abs(st.speed) * 3.2);
  $('rhDrift').textContent = `${Math.floor(st.drift).toLocaleString()} DRIFT`;
  $('rhNitro').style.width = `${st.nitro}%`; $('rhNitroPct').textContent = `${Math.round(st.nitro)}%`;
  $('rhHeat').textContent = '★'.repeat(st.heat) + '☆'.repeat(5 - st.heat);
  drawMap();
  composer.render();
}

/* ======================================================= network ====== */
async function syncTick() {
  if (!running || syncBusy || !cfgRace) return;
  syncBusy = true;
  try {
    const t = (st.lap === 1 && st.cp === 0 && st.bestT > 0.9) ? st.bestT - 1 : st.bestT;
    const res = await window.gameApi('sync', {
      code: cfgRace.room.code,
      s: { x: st.pos.x, z: st.pos.z, r: st.heading, v: st.speed, lap: st.lap, t, dr: Math.floor(st.drift), st: Math.max(0, st.stunT), fin: st.fin },
      broke: pendingBroke.splice(0),
    });
    offsetMs = res.now - Date.now();
    const seen = new Set(); roster = [];
    for (const p of res.players) {
      roster.push(p.username);
      if (p.uid === me.uid) continue;
      if (p.age > 15000) continue;
      seen.add(p.uid);
      let e = remotes.get(p.uid);
      const sp = CARS[(p.car - 1) % CARS.length], ahead = p.v * Math.min(p.age, 800) / 1000;
      const tx = p.x + Math.sin(p.r) * ahead, tz = p.z + Math.cos(p.r) * ahead;
      if (!e) {
        const c = buildCar(p.car, false); c.group.add(makeLabel(p.username, sp.hex)); c.group.position.set(tx, 0, tz); c.group.rotation.y = p.r; scene.add(c.group);
        e = { c, hex: sp.hex, target: new V3(tx, 0, tz), rot: p.r, v: p.v, stunUntil: 0, lastUpdate: 0, info: p }; remotes.set(p.uid, e);
      }
      e.target.set(tx, 0, tz); e.rot = p.r; e.v = p.v; e.info = p; e.lastUpdate = performance.now();
      e.stunUntil = p.st > 0 ? performance.now() + p.st * 1000 : 0;
    }
    for (const [uid, e] of remotes) if (!seen.has(uid)) { scene.remove(e.c.group); remotes.delete(uid); }
    for (const q of res.poles) { const p = poles[q.i]; if (p && !p.broken) breakPole(q.i, p.x + 1, p.z + 1, q.age); }
    $('rhRoster').textContent = 'ONLINE: ' + (roster.join(' · ') || 'SOLO');
  } catch (err) {
    if (err && (err.status === 403 || err.status === 401 || err.status === 404)) { toast('DISCONNECTED FROM ROOM', 3000); }
  } finally { syncBusy = false; }
}

/* ======================================================= flow ========= */
function renderResults() {
  const rank = ranking();
  $('raceResultList').innerHTML = rank.map((r, i) => `<li class="${r.me ? 'me' : ''}"><span>${i + 1}. ${r.name.replace(/[<>&]/g, '')}</span><span>${r.fin ? 'FINISHED' : 'RACING…'}</span></li>`).join('');
}
function showResults(place) {
  $('raceResultTitle').textContent = place === 1 ? '🏆 YOU WIN!' : `FINISHED P${place}`;
  $('raceVictory').classList.add('done');
  $('raceResults').style.display = 'flex';
  renderResults(); clearInterval(resultsTimer); resultsTimer = setInterval(renderResults, 600);
}
function finishRace() {
  finished = true; st.fin = Math.round(serverNow());
  const rank = ranking(), place = rank.findIndex((r) => r.me) + 1, total = Math.max(totalRacers, rank.length);
  if (place === 1) { startCelebration(total === 1); resultsDelay = setTimeout(() => showResults(place), 6000); }
  else showResults(place);
  window.dispatchEvent(new CustomEvent('race:finished', { detail: { place, total } }));
}
function stopRace() {
  running = false; active = false; phase = 'idle'; cancelAnimationFrame(rafId);
  clearInterval(syncTimer); clearInterval(resultsTimer); clearTimeout(resultsDelay); endCelebration();
  remotes.forEach((e) => scene.remove(e.c.group)); remotes.clear();
  if (playerCar) { scene.remove(playerCar.group); playerCar = null; }
  poles.forEach((p) => { if (p && p.broken) { p.broken = false; p.outer.quaternion.identity(); p.head.visible = true; p.glow.visible = true; } });
  $('raceView').classList.add('hidden'); $('raceResults').style.display = 'none'; $('raceCountdown').style.display = 'none';
  window.dispatchEvent(new Event('race:exit'));
}
function startRace(d) {
  buildWorld();
  cfgRace = d; me = d.me; offsetMs = d.offset; startAt = d.startAt;
  const players = d.room.players, slot = Math.max(0, players.findIndex((p) => p.uid === me.uid));
  totalRacers = players.length;
  spec = CARS[(players[slot].car - 1) % CARS.length];
  if (playerCar) scene.remove(playerCar.group);
  playerCar = buildCar(spec.id, false); scene.add(playerCar.group);
  const gp = gridSlot(slot);
  Object.assign(st, { heading: Math.atan2(t0.x, t0.z), speed: 0, nitro: 100, lap: 1, maxLaps: d.room.laps || 3, cp: 0, drift: 0, heat: 1, stunT: 0, immuneT: 0, fin: 0 });
  st.pos.copy(gp); st.vel.set(0, 0, 0); st.bestT = nearestT(gp.x, gp.z);
  cops.forEach((c, i) => c.group.position.copy(curve.getPointAt(0.93 - i * 0.035)));
  const fwd = new V3(Math.sin(st.heading), 0, Math.cos(st.heading));
  camera.position.copy(st.pos).addScaledVector(fwd, -11.5).add(new V3(0, 4.7, 0));
  finished = false; active = false; pendingBroke.length = 0; roster = [];
  phase = serverNow() >= startAt ? 'racing' : 'countdown'; if (phase === 'racing') active = true;
  $('raceView').classList.remove('hidden'); $('raceResults').style.display = 'none';
  $('rhRoster').textContent = 'ONLINE: ' + players.map((p) => p.username).join(' · ');
  running = true; clock.getDelta(); frame();
  clearInterval(syncTimer); syncTimer = setInterval(syncTick, CFG.syncMs); syncTick();
}

window.addEventListener('race:start', (e) => startRace(e.detail));
$('raceExitBtn').addEventListener('click', stopRace);
$('raceResultBack').addEventListener('click', stopRace);

// start downloading the models as soon as the page loads so the first race has no pop-in
CARS.forEach(loadModel); loadModel(POLICE);

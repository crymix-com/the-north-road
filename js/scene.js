// scene.js — рендерер, ночная атмосфера, свет, небо с сиянием, падающий снег,
// алмазная пыль, объёмный луч фары, снежная взвесь из-под колёс и пост-обработка
// (HDR → bloom, хроматическая аберрация, лёгкая резкость, ACES, киногрейд, виньетка, зерно).
// Наружу: applyBiome(blend) (0 — глухой ночной лес, 1 — лунное поле), followSun(),
// setLanterns(), spray.emit(), setSpeedFx(), render(), resize().

import * as THREE from 'three';

// Тёмная снежная ночь в духе референса (−34°): почти чёрное небо, плотная
// метель, тёплые натриевые фонари и фара, выхватывающая снег из темноты.
const PAL = {
  forest: {
    fog: new THREE.Color(0x07090d), fogDensity: 0.042,
    skyTop: new THREE.Color(0x020304), skyHorizon: new THREE.Color(0x0c0e12),
    moonColor: new THREE.Color(0x8494b4), moonIntensity: 0.5,
    hemiSky: new THREE.Color(0x232c3b), hemiGround: new THREE.Color(0x070809), hemiIntensity: 0.5,
    exposure: 1.04, bloom: 1.55, stars: 0.32, aurora: 0.015, moonGlow: 0.26,
  },
  field: {
    fog: new THREE.Color(0x0c0f14), fogDensity: 0.032,
    skyTop: new THREE.Color(0x030406), skyHorizon: new THREE.Color(0x14181f),
    moonColor: new THREE.Color(0x93a2bc), moonIntensity: 0.85,
    hemiSky: new THREE.Color(0x2c3648), hemiGround: new THREE.Color(0x0c0e11), hemiIntensity: 0.6,
    exposure: 1.0, bloom: 1.38, stars: 0.5, aurora: 0.05, moonGlow: 0.42,
  },
  // Спокойный Lo-Fi-вечер: сине-фиолетовые сумерки с тёплой полосой заката
  // на горизонте, мягче контраст, больше звёзд, тихое сияние и медленный снег.
  calmForest: {
    fog: new THREE.Color(0x141326), fogDensity: 0.034,
    skyTop: new THREE.Color(0x080b20), skyHorizon: new THREE.Color(0x3a2438),
    moonColor: new THREE.Color(0xa4a6dc), moonIntensity: 0.44,
    hemiSky: new THREE.Color(0x4c4a7c), hemiGround: new THREE.Color(0x1a1420), hemiIntensity: 0.58,
    exposure: 1.0, bloom: 1.78, stars: 0.72, aurora: 0.09, moonGlow: 0.34,
  },
  calmField: {
    fog: new THREE.Color(0x1d1830), fogDensity: 0.026,
    skyTop: new THREE.Color(0x0c0f26), skyHorizon: new THREE.Color(0x5a3440),
    moonColor: new THREE.Color(0xb4b8e6), moonIntensity: 0.62,
    hemiSky: new THREE.Color(0x5c5488), hemiGround: new THREE.Color(0x201828), hemiIntensity: 0.64,
    exposure: 0.98, bloom: 1.56, stars: 0.78, aurora: 0.16, moonGlow: 0.52,
  },
};

// Направление на луну (оно же — направление лунного света): впереди-слева-сверху,
// поэтому луна видна в небе над тропой, а свет ложится на снег и контровой кистью
// обводит ели и фонари.
const MOON_DIR = new THREE.Vector3(-0.34, 0.44, -0.83).normalize();

export function createScene(canvas) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = PAL.forest.exposure;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(PAL.forest.fog.clone(), PAL.forest.fogDensity);

  const camera = new THREE.PerspectiveCamera(72, window.innerWidth / window.innerHeight, 0.06, 1600);
  camera.position.set(0, 1.6, 0);
  scene.add(camera);

  // ---------- свет ----------
  const hemi = new THREE.HemisphereLight(PAL.forest.hemiSky, PAL.forest.hemiGround, PAL.forest.hemiIntensity);
  scene.add(hemi);

  const moon = new THREE.DirectionalLight(PAL.forest.moonColor, PAL.forest.moonIntensity);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  {
    const sc = moon.shadow.camera;
    sc.left = -46; sc.right = 46; sc.top = 46; sc.bottom = -46;
    sc.near = 1; sc.far = 230;
  }
  moon.shadow.bias = -0.0005;
  moon.shadow.normalBias = 0.045;
  scene.add(moon);
  scene.add(moon.target);

  // Фара велосипеда: тёплый луч вперёд-вниз, прикреплён к камере (трясётся вместе с ней).
  const headlamp = new THREE.SpotLight(0xffe4bf, 84, 46, 0.56, 0.92, 1.38);
  headlamp.position.set(0, -0.42, -0.95);
  headlamp.target.position.set(0, -1.85, -15.5);
  camera.add(headlamp);
  camera.add(headlamp.target);

  // Тёплый «отсвет приборки» на кокпите — как оранжевая подсветка в салоне референса.
  const cockpitGlow = new THREE.PointLight(0xff8236, 0.55, 2.2, 2);
  cockpitGlow.position.set(0, -0.32, -0.18);
  camera.add(cockpitGlow);

  // Едва заметный контровой «лунный» источник со стороны луны, чтобы снег и кокпит
  // не проваливались в черноту, когда едешь прямо на луну.
  const rim = new THREE.DirectionalLight(0x86a8ff, 0.22);
  rim.position.set(-0.34, 0.6, 0.83);
  scene.add(rim);

  // Пул тёплых точечных источников для ближайших фонарей (позиции обновляет main).
  const LAMP_COUNT = 5;
  const lampLights = [];
  for (let i = 0; i < LAMP_COUNT; i++) {
    const l = new THREE.PointLight(0xff8f3f, 0, 30, 2);
    scene.add(l);
    lampLights.push(l);
  }

  // ---------- объёмный луч фары ----------
  // Открытый конус от фары вперёд: мягкое тёплое свечение в морозном воздухе.
  // Вершина у фары, основание растворяется в тумане; аддитивно, без записи глубины.
  const coneLen = 13.5;
  const coneGeo = new THREE.CylinderGeometry(0.06, 3.05, coneLen, 28, 10, true);
  coneGeo.translate(0, -coneLen / 2, 0);
  coneGeo.rotateX(-Math.PI / 2 - 0.105);
  const coneMat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0xffd2a0) },
      uOpacity: { value: 0.135 },
      uTime: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vPos;
      varying vec3 vN;
      varying vec3 vView;
      void main() {
        vPos = position;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vView = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uTime;
      varying vec3 vPos;
      varying vec3 vN;
      varying vec3 vView;
      void main() {
        // вдоль луча: ярче у фары, мягко тает к концу
        float along = clamp(-vPos.z / ${coneLen.toFixed(1)}, 0.0, 1.0);
        float fade = pow(1.0 - along, 1.7) * smoothstep(0.0, 0.08, along);
        // мягкие края конуса (чем «плашмя» к камере — тем плотнее)
        float rim = pow(abs(dot(normalize(vN), normalize(vView))), 1.35);
        // лёгкая пыль/кристаллики в воздухе
        float motes = 0.86 + 0.14 * sin(vPos.y * 5.3 + uTime * 1.3 + vPos.x * 3.1);
        float a = fade * rim * motes * uOpacity;
        gl_FragColor = vec4(uColor * a, 1.0);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
  });
  const beam = new THREE.Mesh(coneGeo, coneMat);
  beam.position.set(0, -0.47, -0.6);
  beam.renderOrder = 3;
  beam.frustumCulled = false;
  camera.add(beam);

  // ---------- небо: градиент, звёзды, луна, северное сияние ----------
  const skyUniforms = {
    topColor: { value: PAL.forest.skyTop.clone() },
    horizonColor: { value: PAL.forest.skyHorizon.clone() },
    moonColor: { value: PAL.forest.moonColor.clone() },
    moonDir: { value: MOON_DIR.clone() },
    uStars: { value: PAL.forest.stars },
    uAurora: { value: PAL.forest.aurora },
    uMoonGlow: { value: 1.0 },
    uTime: { value: 0 },
  };
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(1100, 32, 16),
    new THREE.ShaderMaterial({
      uniforms: skyUniforms,
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 topColor;
        uniform vec3 horizonColor;
        uniform vec3 moonColor;
        uniform vec3 moonDir;
        uniform float uStars;
        uniform float uAurora;
        uniform float uMoonGlow;
        uniform float uTime;
        varying vec3 vDir;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }
        float noise2(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
                     mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        float fbm(vec2 p) {
          float s = 0.0, a = 0.5;
          for (int i = 0; i < 4; i++) { s += a * noise2(p); p = p * 2.03 + 11.7; a *= 0.5; }
          return s;
        }

        // Северное сияние: извилистые «шторы» из шума, медленно плывущие по небу.
        vec3 aurora(vec3 dir) {
          if (dir.y < 0.02) return vec3(0.0);
          float az = atan(dir.x, -dir.z);
          float el = asin(clamp(dir.y, -1.0, 1.0));
          // изгиб полосы сияния по азимуту
          float band = sin(az * 2.1 + 0.6 + uTime * 0.035) * 0.11 + sin(az * 4.7 - uTime * 0.05) * 0.045;
          float d = el - (0.46 + band);
          float curtain = exp(-pow(d / 0.16, 2.0));
          // вертикальные «лучи» шторы
          float rays = fbm(vec2(az * 7.5 + uTime * 0.06, el * 1.4 - uTime * 0.02));
          rays = pow(clamp(rays * 1.35, 0.0, 1.0), 2.2);
          float lower = smoothstep(-0.14, 0.02, d) * (1.0 - smoothstep(0.0, 0.36, d));
          vec3 green = vec3(0.16, 0.92, 0.56);
          vec3 teal = vec3(0.10, 0.62, 0.72);
          vec3 violet = vec3(0.55, 0.32, 0.95);
          vec3 c = mix(teal, green, smoothstep(-0.05, 0.12, d));
          c = mix(c, violet, smoothstep(0.10, 0.34, d) * 0.75);
          float strength = curtain * (0.3 + 0.7 * rays) + lower * rays * 0.55;
          // у горизонта сияние гаснет, чтобы не спорить с туманом
          strength *= smoothstep(0.05, 0.3, dir.y);
          // вторая, дальняя полоса
          float d2 = el - (0.72 + sin(az * 1.4 + 1.3 - uTime * 0.025) * 0.08);
          float c2 = exp(-pow(d2 / 0.12, 2.0)) * pow(clamp(fbm(vec2(az * 5.1 - uTime * 0.04, el * 1.1)) * 1.4, 0.0, 1.0), 2.5);
          c += violet * c2 * 0.45;
          return c * strength;
        }

        void main() {
          vec3 dir = normalize(vDir);
          float h = clamp(dir.y, 0.0, 1.0);
          vec3 col = mix(horizonColor, topColor, pow(h, 0.52));

          // лёгкая дымка у горизонта
          col += horizonColor * 0.35 * exp(-h * 9.0);

          // звёзды: сетка в «панорамных» координатах, видны только над горизонтом
          vec2 sp = vec2(atan(dir.z, dir.x) * 68.0, asin(clamp(dir.y, -1.0, 1.0)) * 136.0);
          vec2 id = floor(sp);
          vec2 f = fract(sp) - 0.5;
          float rnd = hash21(id);
          vec2 off = (vec2(hash21(id + 1.7), hash21(id + 5.3)) - 0.5) * 0.7;
          float sd = length(f - off);
          float star = smoothstep(0.11, 0.0, sd) * step(0.89, rnd);
          float tw = 0.62 + 0.38 * sin(uTime * (1.2 + rnd * 2.5) + rnd * 40.0);
          // редкие яркие звёзды с крестиком-бликом
          float bright = step(0.985, rnd);
          vec3 starCol = mix(vec3(0.72, 0.84, 1.0), vec3(1.0, 0.9, 0.78), hash21(id + 9.1));
          col += starCol * star * tw * (1.0 + bright * 1.6) * uStars * smoothstep(0.03, 0.28, dir.y);

          // северное сияние
          col += aurora(dir) * uAurora;

          // луна: диск с лёгким «кратерным» пятном + два ореола
          vec3 md = normalize(moonDir);
          float m = max(dot(dir, md), 0.0);
          float disc = smoothstep(0.99962, 0.99985, m);
          float mare = 0.82 + 0.18 * noise2(dir.xz * 190.0 + dir.y * 90.0);
          col += moonColor * disc * 3.4 * mare * uMoonGlow;
          col += moonColor * (pow(m, 240.0) * 0.55 + pow(m, 28.0) * 0.22 + pow(m, 5.0) * 0.085) * uMoonGlow;
          gl_FragColor = vec4(col, 1.0);
        }
      `,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    }),
  );
  sky.frustumCulled = false;
  sky.renderOrder = -1;
  scene.add(sky);

  // ---------- падающий снег ----------
  const SNOW_COUNT = 3400;
  const snowGeo = new THREE.BufferGeometry();
  {
    const pos = new Float32Array(SNOW_COUNT * 3);
    const spd = new Float32Array(SNOW_COUNT);
    const siz = new Float32Array(SNOW_COUNT);
    for (let i = 0; i < SNOW_COUNT; i++) {
      pos[i * 3] = (Math.random() - 0.5) * 44;
      pos[i * 3 + 1] = Math.random() * 18;
      pos[i * 3 + 2] = (Math.random() - 0.5) * 44;
      spd[i] = 0.5 + Math.random() * 1.2;
      siz[i] = 0.5 + Math.random() * 1.4;
    }
    snowGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    snowGeo.setAttribute('aSpeed', new THREE.BufferAttribute(spd, 1));
    snowGeo.setAttribute('aSize', new THREE.BufferAttribute(siz, 1));
  }
  const snowUniforms = {
    uTime: { value: 0 }, uScale: { value: 34 }, uOpacity: { value: 0.95 },
    uCalm: { value: 0 },
  };
  const snow = new THREE.Points(
    snowGeo,
    new THREE.ShaderMaterial({
      uniforms: snowUniforms,
      vertexShader: /* glsl */ `
        attribute float aSpeed;
        attribute float aSize;
        uniform float uTime;
        uniform float uScale;
        uniform float uCalm;
        varying float vFade;
        varying float vShade;
        void main() {
          vec3 p = position;
          float fall = mix(1.0, 0.5, uCalm);
          float drift = mix(1.0, 0.6, uCalm);
          p.y = mod(p.y - uTime * (2.2 + aSpeed * 2.6) * fall, 18.0) - 2.0;
          p.x = mod(p.x + uTime * (1.8 + aSpeed * 1.6) * drift + sin(uTime * 0.6 + position.y * 0.7) * mix(0.5, 0.9, uCalm) + 22.0, 44.0) - 22.0;
          p.z = mod(p.z + uTime * (1.4 + aSpeed * 2.4) * fall + 22.0, 44.0) - 22.0;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          float dist = max(-mv.z, 0.01);
          gl_PointSize = aSize * uScale * mix(1.0, 1.3, uCalm) / dist;
          vFade = smoothstep(30.0, 6.0, dist) * smoothstep(0.35, 1.4, dist);
          // ближние хлопья ловят свет фары и становятся теплее
          vShade = smoothstep(13.0, 2.5, dist);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        varying float vFade;
        varying float vShade;
        void main() {
          float d = length(gl_PointCoord - 0.5) * 2.0;
          float a = smoothstep(1.0, 0.1, d);
          vec3 c = mix(vec3(0.66, 0.8, 1.0), vec3(1.0, 0.9, 0.76), vShade * 0.65);
          gl_FragColor = vec4(c * a * vFade * uOpacity, 1.0);
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    }),
  );
  snow.frustumCulled = false;
  snow.renderOrder = 4;
  scene.add(snow);

  // ---------- алмазная пыль (мелкие ледяные искры в морозном воздухе) ----------
  const DUST_COUNT = 420;
  const dustGeo = new THREE.BufferGeometry();
  {
    const pos = new Float32Array(DUST_COUNT * 3);
    const ph = new Float32Array(DUST_COUNT);
    for (let i = 0; i < DUST_COUNT; i++) {
      pos[i * 3] = (Math.random() - 0.5) * 22;
      pos[i * 3 + 1] = Math.random() * 5.2 - 0.6;
      pos[i * 3 + 2] = (Math.random() - 0.5) * 22;
      ph[i] = Math.random() * 100;
    }
    dustGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    dustGeo.setAttribute('aPhase', new THREE.BufferAttribute(ph, 1));
  }
  const dustUniforms = { uTime: { value: 0 }, uScale: { value: 30 } };
  const dust = new THREE.Points(
    dustGeo,
    new THREE.ShaderMaterial({
      uniforms: dustUniforms,
      vertexShader: /* glsl */ `
        attribute float aPhase;
        uniform float uTime;
        uniform float uScale;
        varying float vTw;
        void main() {
          vec3 p = position;
          p.x = mod(p.x + sin(uTime * 0.31 + aPhase) * 0.6 + uTime * 0.12 + 11.0, 22.0) - 11.0;
          p.z = mod(p.z + cos(uTime * 0.27 + aPhase * 1.7) * 0.6 + 11.0, 22.0) - 11.0;
          p.y = mod(p.y - uTime * 0.11 + sin(uTime * 0.7 + aPhase) * 0.12 + 0.6, 5.2) - 0.6;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          float dist = max(-mv.z, 0.01);
          float tw = pow(0.5 + 0.5 * sin(uTime * (2.0 + fract(aPhase) * 3.0) + aPhase * 6.0), 6.0);
          vTw = tw * smoothstep(11.0, 2.0, dist) * smoothstep(0.6, 1.6, dist);
          gl_PointSize = (1.4 + tw * 3.4) * uScale / dist;
        }
      `,
      fragmentShader: /* glsl */ `
        varying float vTw;
        void main() {
          float d = length(gl_PointCoord - 0.5) * 2.0;
          float core = smoothstep(0.55, 0.0, d);
          float halo = smoothstep(1.0, 0.0, d) * 0.35;
          // крестик-блик у самых ярких искр
          vec2 q = abs(gl_PointCoord - 0.5) * 2.0;
          float cross = smoothstep(0.08, 0.0, q.x) * smoothstep(0.9, 0.0, q.y) + smoothstep(0.08, 0.0, q.y) * smoothstep(0.9, 0.0, q.x);
          float a = (core + halo + cross * 0.35) * vTw;
          vec3 c = mix(vec3(0.7, 0.86, 1.0), vec3(1.0, 0.92, 0.8), 0.35);
          gl_FragColor = vec4(c * a, 1.0);
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    }),
  );
  dust.frustumCulled = false;
  dust.renderOrder = 4;
  scene.add(dust);

  // ---------- снежная взвесь из-под колёс (занос, торможение, обочина) ----------
  const SPRAY_COUNT = 360;
  const sprayPos = new Float32Array(SPRAY_COUNT * 3);
  const sprayVel = new Float32Array(SPRAY_COUNT * 3);
  const sprayLife = new Float32Array(SPRAY_COUNT);
  const sprayMax = new Float32Array(SPRAY_COUNT);
  const spraySize = new Float32Array(SPRAY_COUNT);
  const sprayAlpha = new Float32Array(SPRAY_COUNT);
  for (let i = 0; i < SPRAY_COUNT; i++) {
    sprayPos[i * 3 + 1] = -999;
    spraySize[i] = 1;
  }
  const sprayGeo = new THREE.BufferGeometry();
  sprayGeo.setAttribute('position', new THREE.BufferAttribute(sprayPos, 3));
  sprayGeo.setAttribute('aSize', new THREE.BufferAttribute(spraySize, 1));
  sprayGeo.setAttribute('aAlpha', new THREE.BufferAttribute(sprayAlpha, 1));
  const sprayUniforms = { uScale: { value: 300 } };
  const sprayPoints = new THREE.Points(
    sprayGeo,
    new THREE.ShaderMaterial({
      uniforms: sprayUniforms,
      vertexShader: /* glsl */ `
        attribute float aSize;
        attribute float aAlpha;
        uniform float uScale;
        varying float vA;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          float dist = max(-mv.z, 0.05);
          gl_PointSize = aSize * uScale / dist;
          vA = aAlpha * smoothstep(0.15, 0.7, dist);
        }
      `,
      fragmentShader: /* glsl */ `
        varying float vA;
        void main() {
          float d = length(gl_PointCoord - 0.5) * 2.0;
          float a = smoothstep(1.0, 0.15, d);
          gl_FragColor = vec4(vec3(0.78, 0.88, 1.0) * a * vA, 1.0);
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    }),
  );
  sprayPoints.frustumCulled = false;
  sprayPoints.renderOrder = 5;
  scene.add(sprayPoints);

  let sprayCursor = 0;
  const spray = {
    /** Выпустить облачко снега: позиция в мировых координатах, скорость, размер, время жизни. */
    emit(x, y, z, vx, vy, vz, size, life) {
      const i = sprayCursor;
      sprayCursor = (sprayCursor + 1) % SPRAY_COUNT;
      sprayPos[i * 3] = x; sprayPos[i * 3 + 1] = y; sprayPos[i * 3 + 2] = z;
      sprayVel[i * 3] = vx; sprayVel[i * 3 + 1] = vy; sprayVel[i * 3 + 2] = vz;
      sprayLife[i] = life; sprayMax[i] = life; spraySize[i] = size;
    },
    update(dt) {
      for (let i = 0; i < SPRAY_COUNT; i++) {
        if (sprayLife[i] <= 0) { sprayAlpha[i] = 0; continue; }
        sprayLife[i] -= dt;
        if (sprayLife[i] <= 0) { sprayAlpha[i] = 0; sprayPos[i * 3 + 1] = -999; continue; }
        const k = i * 3;
        sprayVel[k + 1] -= 3.6 * dt;
        sprayVel[k] *= 1 - 1.6 * dt;
        sprayVel[k + 2] *= 1 - 1.6 * dt;
        sprayPos[k] += sprayVel[k] * dt;
        sprayPos[k + 1] += sprayVel[k + 1] * dt;
        sprayPos[k + 2] += sprayVel[k + 2] * dt;
        const lr = sprayLife[i] / sprayMax[i];
        sprayAlpha[i] = Math.min(1, lr * 1.6) * lr * 0.55;
        spraySize[i] += 5.5 * dt; // хлопья «распухают» и тают
      }
      sprayGeo.attributes.position.needsUpdate = true;
      sprayGeo.attributes.aSize.needsUpdate = true;
      sprayGeo.attributes.aAlpha.needsUpdate = true;
    },
  };

  // ---------- пост-обработка ----------
  // Сцена рисуется в линейный HDR-таргет (HalfFloat, MSAA ×4), затем:
  //   1) яркие места → таргет в 1/4 разрешения (bright pass);
  //   2) две итерации гауссова размытия (мягкие bloom-ореолы);
  //   3) композит на экран: лёгкая хроматическая аберрация к краям, подчёркнутая
  //      резкость, сцена + bloom, ACES, sRGB, киногрейд, виньетка, зерно.
  // Если HDR-таргеты недоступны — тихий откат на прямой рендер.
  const isWebGL2 = renderer.capabilities.isWebGL2;
  let postEnabled = isWebGL2 && (renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float'));
  let rtScene = null;
  let rtA = null;
  let rtB = null;

  function makeTargets() {
    const w = Math.max(2, Math.floor(window.innerWidth * renderer.getPixelRatio()));
    const h = Math.max(2, Math.floor(window.innerHeight * renderer.getPixelRatio()));
    const bw = Math.max(2, Math.floor(w / 4));
    const bh = Math.max(2, Math.floor(h / 4));
    if (rtScene) { rtScene.dispose(); rtA.dispose(); rtB.dispose(); }
    rtScene = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: true, samples: 4,
    });
    rtA = new THREE.WebGLRenderTarget(bw, bh, {
      type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: false,
    });
    rtB = new THREE.WebGLRenderTarget(bw, bh, {
      type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: false,
    });
  }

  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadScene = new THREE.Scene();
  const quad = new THREE.Mesh(quadGeo, null);
  quad.frustumCulled = false;
  quadScene.add(quad);

  const VERT = /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `;

  const brightMat = new THREE.ShaderMaterial({
    uniforms: { tScene: { value: null }, uTexel: { value: new THREE.Vector2() }, uThreshold: { value: 0.62 } },
    vertexShader: VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tScene;
      uniform vec2 uTexel;
      uniform float uThreshold;
      varying vec2 vUv;
      void main() {
        vec3 c = texture2D(tScene, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
        c += texture2D(tScene, vUv + uTexel * vec2(1.0, -1.0)).rgb;
        c += texture2D(tScene, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
        c += texture2D(tScene, vUv + uTexel * vec2(1.0, 1.0)).rgb;
        c *= 0.25;
        float l = max(c.r, max(c.g, c.b));
        float k = smoothstep(uThreshold, uThreshold + 0.75, l);
        // тёплые источники (фонари, фара) получают чуть больший вес в ореоле
        vec3 warm = c * vec3(1.08, 0.98, 0.86);
        gl_FragColor = vec4(min(mix(c, warm, 0.5) * k, vec3(16.0)), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });

  // Разделимое гауссово размытие (5 выборок с линейной интерполяцией = 9 отсчётов).
  const blurMat = new THREE.ShaderMaterial({
    uniforms: { tInput: { value: null }, uStep: { value: new THREE.Vector2(1, 0) } },
    vertexShader: VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tInput;
      uniform vec2 uStep;
      varying vec2 vUv;
      void main() {
        vec3 c = texture2D(tInput, vUv).rgb * 0.2270270270;
        c += (texture2D(tInput, vUv + uStep * 1.3846153846).rgb + texture2D(tInput, vUv - uStep * 1.3846153846).rgb) * 0.3162162162;
        c += (texture2D(tInput, vUv + uStep * 3.2307692308).rgb + texture2D(tInput, vUv - uStep * 3.2307692308).rgb) * 0.0702702703;
        gl_FragColor = vec4(c, 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });

  const compositeMat = new THREE.ShaderMaterial({
    uniforms: {
      tScene: { value: null }, tBloom: { value: null },
      uBloom: { value: 1.4 }, uExposure: { value: 1.2 },
      uVignette: { value: 1.15 }, uGrain: { value: 0.055 }, uTime: { value: 0 },
      uTexel: { value: new THREE.Vector2(1, 1) },
      uCA: { value: 0.0042 }, uSharpen: { value: 0.1 }, uSat: { value: 0.84 },
      uSpeed: { value: 0 },
    },
    vertexShader: VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tScene;
      uniform sampler2D tBloom;
      uniform float uBloom;
      uniform float uExposure;
      uniform float uVignette;
      uniform float uGrain;
      uniform float uTime;
      uniform float uCA;
      uniform float uSharpen;
      uniform float uSat;
      uniform float uSpeed;
      uniform vec2 uTexel;
      varying vec2 vUv;

      vec3 filmFit(vec3 v) {
        vec3 a = v * (v + 0.0245786) - 0.000090537;
        vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
        return a / b;
      }
      vec3 toneACES(vec3 color) {
        const mat3 inMat = mat3(
          vec3(0.59719, 0.07600, 0.02840),
          vec3(0.35458, 0.90834, 0.13383),
          vec3(0.04823, 0.01566, 0.83777)
        );
        const mat3 outMat = mat3(
          vec3(1.60475, -0.10208, -0.00327),
          vec3(-0.53108, 1.10813, -0.07276),
          vec3(-0.07367, -0.00605, 1.07602)
        );
        color *= uExposure / 0.6;
        color = inMat * color;
        color = filmFit(color);
        color = outMat * color;
        return clamp(color, 0.0, 1.0);
      }
      vec3 encodeSRGB(vec3 c) {
        return mix(c * 12.92, 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
      }
      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
      }

      void main() {
        // хроматическая аберрация: к краям кадра каналы слегка расходятся
        vec2 c0 = vUv - 0.5;
        float r2 = dot(c0, c0);
        vec2 shift = c0 * (uCA + uSpeed * 0.004) * (0.25 + r2 * 1.7);
        vec3 col;
        col.r = texture2D(tScene, vUv + shift).r;
        col.g = texture2D(tScene, vUv).g;
        col.b = texture2D(tScene, vUv - shift).b;

        // мягкая резкость по 4 соседям (только по середине, края не трогаем)
        vec3 nb = texture2D(tScene, vUv + vec2(uTexel.x, 0.0)).rgb
                + texture2D(tScene, vUv - vec2(uTexel.x, 0.0)).rgb
                + texture2D(tScene, vUv + vec2(0.0, uTexel.y)).rgb
                + texture2D(tScene, vUv - vec2(0.0, uTexel.y)).rgb;
        vec3 detail = col - nb * 0.25;
        col += detail * uSharpen;

        vec3 bloom = texture2D(tBloom, vUv).rgb;
        col += bloom * uBloom;
        col = toneACES(col);

        // Грейд в духе референса: холодные сине-серые тени, тёплые янтарные света,
        // приглушённая насыщенность и плотная плёночная кривая.
        float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = mix(col, col * vec3(0.84, 0.94, 1.10), (1.0 - smoothstep(0.0, 0.42, lum)) * 0.62);
        col = mix(col, col * vec3(1.16, 1.0, 0.82), smoothstep(0.34, 0.95, lum) * 0.58);
        // S-кривая: глубже тени, плотнее контраст
        col = mix(col, col * col * (3.0 - 2.0 * col), 0.3);
        // насыщенность
        float lum2 = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = mix(vec3(lum2), col, uSat);

        col = encodeSRGB(clamp(col, 0.0, 1.0));

        // виньетка (чуть вытянутая по вертикали, как в кабине)
        vec2 q = (vUv - 0.5) * vec2(1.04, 1.2);
        float vig = smoothstep(0.92, 0.24, length(q));
        col *= mix(1.0 - 0.74 * uVignette, 1.0, vig);

        // плёночное зерно
        float g = hash(gl_FragCoord.xy + fract(uTime) * 173.0) - 0.5;
        col += g * uGrain;

        gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });

  if (postEnabled) {
    try {
      makeTargets();
    } catch (err) {
      console.warn('Пост-обработка недоступна, прямой рендер:', err);
      postEnabled = false;
    }
  }
  const _texel = new THREE.Vector2(1, 1);

  function render() {
    if (!postEnabled || !rtScene) {
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
      return;
    }

    // 1) сцена → линейный HDR-таргет
    renderer.setRenderTarget(rtScene);
    renderer.render(scene, camera);

    // 2) яркие места → четверть разрешения
    brightMat.uniforms.tScene.value = rtScene.texture;
    brightMat.uniforms.uTexel.value.set(1 / rtScene.width, 1 / rtScene.height);
    quad.material = brightMat;
    renderer.setRenderTarget(rtA);
    renderer.render(quadScene, quadCam);

    // 3) размытие: две итерации (горизонт → вертикаль) с разным шагом
    for (const spread of [1.0, 2.4]) {
      blurMat.uniforms.tInput.value = rtA.texture;
      blurMat.uniforms.uStep.value.set(spread / rtA.width, 0);
      quad.material = blurMat;
      renderer.setRenderTarget(rtB);
      renderer.render(quadScene, quadCam);

      blurMat.uniforms.tInput.value = rtB.texture;
      blurMat.uniforms.uStep.value.set(0, spread / rtA.height);
      quad.material = blurMat;
      renderer.setRenderTarget(rtA);
      renderer.render(quadScene, quadCam);
    }

    // 4) композит на экран
    compositeMat.uniforms.tScene.value = rtScene.texture;
    compositeMat.uniforms.tBloom.value = rtA.texture;
    _texel.set(1 / rtScene.width, 1 / rtScene.height);
    compositeMat.uniforms.uTexel.value.copy(_texel);
    quad.material = compositeMat;
    renderer.setRenderTarget(null);
    renderer.render(quadScene, quadCam);
  }

  // ---------- плавное смешивание биомов ----------
  const F = PAL.forest;
  const G = PAL.field;
  const CF = PAL.calmForest;
  const CG = PAL.calmField;
  const lerp = THREE.MathUtils.lerp;
  const _cA = new THREE.Color(), _cB = new THREE.Color();

  let calmTarget = 0;
  let calmMix = 0;

  /** Включить/выключить спокойную Lo-Fi-атмосферу (вечерние сумерки, медленный снег). */
  function setCalm(on, instant = false) {
    calmTarget = on ? 1 : 0;
    if (instant) calmMix = calmTarget;
  }

  function pickColor(out, a, b, ca, cb, t, c) {
    _cA.copy(a).lerp(b, t);
    _cB.copy(ca).lerp(cb, t);
    return out.copy(_cA).lerp(_cB, c);
  }
  function pickNum(a, b, ca, cb, t, c) {
    return lerp(lerp(a, b, t), lerp(ca, cb, t), c);
  }

  function applyBiome(blend) {
    const t = Math.max(0, Math.min(1, blend));
    // Плавный переход атмосферы при переключении режима.
    calmMix += (calmTarget - calmMix) * 0.07;
    if (Math.abs(calmTarget - calmMix) < 0.002) calmMix = calmTarget;
    const c = calmMix;

    pickColor(scene.fog.color, F.fog, G.fog, CF.fog, CG.fog, t, c);
    scene.fog.density = pickNum(F.fogDensity, G.fogDensity, CF.fogDensity, CG.fogDensity, t, c);

    pickColor(moon.color, F.moonColor, G.moonColor, CF.moonColor, CG.moonColor, t, c);
    moon.intensity = pickNum(F.moonIntensity, G.moonIntensity, CF.moonIntensity, CG.moonIntensity, t, c);
    rim.intensity = pickNum(0.22, 0.12, 0.27, 0.16, t, c);

    pickColor(hemi.color, F.hemiSky, G.hemiSky, CF.hemiSky, CG.hemiSky, t, c);
    pickColor(hemi.groundColor, F.hemiGround, G.hemiGround, CF.hemiGround, CG.hemiGround, t, c);
    hemi.intensity = pickNum(F.hemiIntensity, G.hemiIntensity, CF.hemiIntensity, CG.hemiIntensity, t, c);

    const exp = pickNum(F.exposure, G.exposure, CF.exposure, CG.exposure, t, c);
    renderer.toneMappingExposure = exp;
    compositeMat.uniforms.uExposure.value = exp;
    compositeMat.uniforms.uBloom.value = pickNum(F.bloom, G.bloom, CF.bloom, CG.bloom, t, c);

    pickColor(skyUniforms.topColor.value, F.skyTop, G.skyTop, CF.skyTop, CG.skyTop, t, c);
    pickColor(skyUniforms.horizonColor.value, F.skyHorizon, G.skyHorizon, CF.skyHorizon, CG.skyHorizon, t, c);
    pickColor(skyUniforms.moonColor.value, F.moonColor, G.moonColor, CF.moonColor, CG.moonColor, t, c);
    skyUniforms.uStars.value = pickNum(F.stars, G.stars, CF.stars, CG.stars, t, c);
    skyUniforms.uAurora.value = pickNum(F.aurora, G.aurora, CF.aurora, CG.aurora, t, c);
    skyUniforms.uMoonGlow.value = pickNum(F.moonGlow, G.moonGlow, CF.moonGlow, CG.moonGlow, t, c);
    skyUniforms.moonDir.value.copy(MOON_DIR);

    // Снег в тихом режиме крупнее, медленнее и чуть мягче по плотности.
    snowUniforms.uCalm.value = c;
    snowUniforms.uOpacity.value = lerp(0.95, 0.84, c);
  }

  function resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    if (postEnabled && rtScene) makeTargets();
  }
  window.addEventListener('resize', resize);

  // Луна, купол неба, снег и пыль следуют за игроком; время анимирует звёзды, снег, сияние и зерно.
  const moonOffset = MOON_DIR.clone().multiplyScalar(92);
  let lastTime = 0;
  function followSun(x, z, time = 0) {
    moon.position.set(x + moonOffset.x, moonOffset.y, z + moonOffset.z);
    moon.target.position.set(x, 0, z);
    moon.target.updateMatrixWorld();
    sky.position.set(camera.position.x, 0, camera.position.z);
    skyUniforms.uTime.value = time;
    snow.position.copy(camera.position);
    snowUniforms.uTime.value = time;
    dustUniforms.uTime.value = time;
    dust.position.set(camera.position.x, 0, camera.position.z);
    coneMat.uniforms.uTime.value = time;
    compositeMat.uniforms.uTime.value = time;
  }

  /** Скоростные эффекты пост-обработки: 0..1 (лёгкое расширение аберрации на скорости). */
  function setSpeedFx(v) {
    compositeMat.uniforms.uSpeed.value = Math.max(0, Math.min(1, v));
  }

  // Тёплые источники для ближайших фонарей с лёгким мерцанием.
  function setLanterns(list, time = 0) {
    for (let i = 0; i < lampLights.length; i++) {
      const l = lampLights[i];
      const L = list[i];
      if (!L) {
        l.intensity = 0;
        continue;
      }
      const flicker = 0.9 + 0.1 * Math.sin(time * (5.3 + L.i * 0.7) + L.phase) + 0.04 * Math.sin(time * 17.0 + L.i);
      l.position.set(L.x, L.ground + L.height + 0.35, L.z);
      l.intensity = 88 * flicker;
    }
  }

  /** Продвинуть частицы (вызывается из main после physics). */
  function updateParticles(dt, time) {
    spray.update(dt);
    lastTime = time;
  }

  return {
    renderer, scene, camera, moon, sun: moon, hemi, sky, lampLights, beam, spray,
    applyBiome, setCalm, followSun, setLanterns, setSpeedFx, updateParticles, render, resize,
  };
}

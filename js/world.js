// world.js — бесконечный мир: узкая лесная тропа, связные участки рельефа (кочки, корни,
// трамплины), биомы (ночной северный лес → заснеженное поле), ели, кусты, камни, фонари.
// Вся геометрия процедурная и детерминированная: высота рельефа в физике и в меше совпадает.

import * as THREE from 'three';

export const CHUNK_LEN = 40; // длина одного куска мира по Z

const AHEAD = 10;  // сколько чанков держим впереди
const BEHIND = 2;  // и позади

// Узкая пешеходная тропа (singletrack): полная ширина ~2.1 м в лесу и ~2.6 м на поле.
const HW_FOREST = 1.05, HW_FIELD = 1.3;
const SW_FOREST = 0.75, SW_FIELD = 1.5; // обочина: снег, корни, трава
// Свободная снежная полоса между кромкой обочины и стволами/валунами/кустами.
// Чем она шире, тем реже случайно цепляешь деревья на виражах.
export const TRAIL_VERGE = 1.2;

// ---------- дальние мега-мосты (каждые 5 км) ----------
// В конце каждого 5-километрового отрезка — длинный 300-метровый мост через
// широкую замёрзшую реку/озеро. У дальнего берега настил переходит в трамплин.
export const MEGA_BRIDGE_FIRST = 5000;
export const MEGA_BRIDGE_PERIOD = 5000;
export const MEGA_BRIDGE_LENGTH = 300;
const MEGA_BRIDGE_HALF = MEGA_BRIDGE_LENGTH / 2;
const MEGA_BRIDGE_APPROACH = 22;
const MEGA_BRIDGE_LANDING = 46; // полоса приземления за трамплином, м (укатанная поляна)
const MEGA_LANDING_HALF_W = 7.9; // полуширина укатанной поляны приземления (настил + запас)

/** Пересекает ли отрезок дистанций [s0, s1] вдоль тропы зону мега-моста
 *  (настил + полоса приземления, с запасом по краям)? Там не ставим развилки,
 *  перекрёстки и их фонари/указатели — иначе они вырастают прямо на настиле. */
function nearMegaBridgeSpan(s0, s1) {
  const pad = 12;
  const lo = s0 - pad, hi = s1 + pad;
  const n0 = Math.max(0, Math.floor((lo - MEGA_BRIDGE_FIRST - MEGA_BRIDGE_HALF - MEGA_BRIDGE_LANDING) / MEGA_BRIDGE_PERIOD) - 1);
  const n1 = Math.ceil((hi - MEGA_BRIDGE_FIRST + MEGA_BRIDGE_HALF) / MEGA_BRIDGE_PERIOD) + 1;
  for (let n = n0; n <= n1; n++) {
    const c = MEGA_BRIDGE_FIRST + n * MEGA_BRIDGE_PERIOD;
    const a = c - MEGA_BRIDGE_HALF, b = c + MEGA_BRIDGE_HALF + MEGA_BRIDGE_LANDING;
    if (hi > a && lo < b) return true;
  }
  return false;
}

// Спокойный Lo-Fi-режим: шире тропа, мягче рельеф и плавнее повороты.
let calmMode = false;
const calmHwBonus = () => (calmMode ? 0.55 : 0);
const calmSwBonus = () => (calmMode ? 0.3 : 0);

/** Включён ли спокойный Lo-Fi-режим (шире тропа, мягче рельеф и повороты). */
export function isCalmMode() {
  return calmMode;
}

/** Переключить спокойный Lo-Fi-режим. Сбрасывает кэши формы тропы и рельефа,
 *  чтобы новый рисунок поворотов/кочек пересчитался с нуля. */
export function setCalmMode(on) {
  const next = !!on;
  if (next === calmMode) return;
  calmMode = next;
  bendCache.clear();
  bendBagCache.clear();
  slotSumCache.clear();
  bendPrefix.length = 1;
  bendPrefix[0] = 0;
  crossCache.clear();
  armCache.clear();
  extraCache.clear();
  obstCache.clear();
  sectionCache.clear();
}

const lerp = THREE.MathUtils.lerp;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

// ---------- детерминированный шум ----------

export function hash1(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function hash2(x, y) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- форма тропы, повороты, развилки, перекрёстки и биомы ----------

/** Базовая плавная кривая (медленные дуги + змеиный рисунок). */
function baseCenter(z) {
  return (
    Math.sin(z * 0.0085) * 9.0 +
    Math.sin(z * 0.019 + 1.7) * 4.0 +
    Math.sin(z * 0.041 + 4.2) * 1.6
  );
}

// ---- повороты. Тропа разбита на слоты по BEND_GAP метров; в каждом слоте свой
//      характер. Типы слотов идут «мешком» (каждый тип встречается в каждой
//      ротации по разу, без повторов подряд), поэтому однообразие не копится:
//        sweep       — плавный широкий вираж;
//        carousel    — длинная дуга с постоянным радиусом;
//        sharp       — резкий поворот влево/вправо;
//        double_apex — двухступенчатый поворот в одну сторону;
//        switchback  — S-образный зигзаг с возвратом на прежнюю линию;
//        slalom      — три быстрых перекладки влево-вправо-влево;
//        chicane     — короткая шикана;
//        straight    — передышка-пролёт.
//      В спокойном режиме резкие типы исключены, а амплитуды уменьшены.
export const BEND_GAP = 76;
const bendCache = new Map();

// Нормированный профиль сдвига 0..1: разгон наклона за e от края, затем
// постоянный наклон, затем торможение. e = 0.5 — обычный smoothstep.
// Профиль C2-гладкий на стыке с прямым участком: наклон начинается с нуля
// и выходит на постоянный без скачка, поэтому у тропы нет изломов.
function bendProfile(t, e) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const M = 1 / (1 - e);
  const ye = M * e * 0.5;
  // g(x) = 2x³ − x⁴: g(0)=0, g(1)=1, g'(0)=0, g'(1)=2 → на стыке с прямым
  // участком и наклон, и кривизна непрерывны (никаких изломов).
  const ease = (x) => ye * x * x * x * (2 - x);
  if (t < e) return ease(t / e);
  if (t > 1 - e) return 1 - ease((1 - t) / e);
  return ye + M * (t - e);
}

/** Сторона поворота в слоте: соседние резкие повороты чередуют лево/право,
 *  чтобы тропа не уходила всё время в одну сторону. */
function bendSide(b) {
  if (b <= 1) return 1;
  const r = hash1(b * 17.37 + 2.1) < 0.5 ? -1 : 1;
  const prev = bendSide(b - 1);
  if (r === prev) return -r;
  return hash1(b * 4.31 + 7.7) < 0.85 ? r : -r;
}

const BEND_KINDS = ['sweep', 'carousel', 'sharp', 'double_apex', 'switchback', 'slalom', 'chicane', 'straight'];
const CALM_BEND_KINDS = ['sweep', 'carousel', 'double_apex', 'switchback', 'slalom', 'chicane', 'straight'];
const bendBagCache = new Map();

/** Тип слота из детерминированной перестановки: в каждой «ротации» все типы
 *  встречаются по разу, а на стыке ротаций первый тип не повторяет предыдущий. */
function bendKindFor(b, calm) {
  const list = calm ? CALM_BEND_KINDS : BEND_KINDS;
  const n = list.length;
  const idx = b - 2;
  const group = Math.floor(idx / n), pos = idx % n;
  const key = (calm ? 'c' : 'n') + group;
  let bag = bendBagCache.get(key);
  if (!bag) {
    const rng = mulberry32((Math.imul(group + 1, 0x9e3779b1) ^ (calm ? 0x51ed270b : 0x7f4a7c15)) >>> 0);
    bag = list.slice();
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = bag[i]; bag[i] = bag[j]; bag[j] = t;
    }
    if (pos === 0 && b > 2 && bag[0] === bendKindFor(b - 1, calm)) bag.push(bag.shift());
    bendBagCache.set(key, bag);
    if (bendBagCache.size > 128) bendBagCache.clear();
  }
  return bag[pos];
}

function isMegaBridgeSlot(b) {
  const s0 = b * BEND_GAP;
  const s1 = (b + 1) * BEND_GAP;
  const n = Math.max(0, Math.floor((s0 - MEGA_BRIDGE_FIRST + MEGA_BRIDGE_HALF) / MEGA_BRIDGE_PERIOD));
  for (let j = n; j <= n + 1; j++) {
    const c = MEGA_BRIDGE_FIRST + j * MEGA_BRIDGE_PERIOD;
    if (s1 > c - MEGA_BRIDGE_HALF - MEGA_BRIDGE_APPROACH && s0 < c + MEGA_BRIDGE_HALF + MEGA_BRIDGE_LANDING) return true;
  }
  return false;
}

/** Тип слота поворота в точке z (для отладки, подсказок и проверок трассы):
 *  'straight' в начале, 'sweep' на тёплом старте, 'bridge' на мега-мосту,
 *  иначе — один из типов «мешка» поворотов текущего режима. */
export function getBendKindAt(z) {
  const b = Math.floor((-z) / BEND_GAP);
  if (b <= 0) return 'straight';
  if (b === 1) return 'sweep';
  if (isMegaBridgeSlot(b)) return 'bridge';
  return bendKindFor(b, calmMode);
}

function bendSlot(b) {
  let list = bendCache.get(b);
  if (list) return list;
  const rng = mulberry32((Math.imul(b + 11, 2246822519) ^ 0x51ed270b) >>> 0);
  list = [];
  // sc — центр поворота по s=-z, lh — половина длины, a — боковой сдвиг (м),
  // e — доля разгона/торможения наклона. Максимальный наклон = a/((1-e)*2*lh).
  const add = (sc, lh, a, side, e = 0.5) => list.push({ sc, lh, a, side, e });
  if (b === 1) {
    // тёплый старт: первые ~100 м без резких поворотов, только мягкий вираж
    add(76 + 38, 26, 4.6, 1, 0.5);
  } else if (b >= 2) {
    const side = bendSide(b);
    const c0 = b * BEND_GAP + 38;
    const E = 0.42, K = 2 * (1 - E);
    if (isMegaBridgeSlot(b)) {
      // Длинный мост и зона приземления после трамплина — почти прямой настил,
      // чтобы не закладывать слепой занос на узких перилах.
      add(c0, 28, 1.2 + rng() * 1.3, side, 0.5);
    } else {
      const kind = bendKindFor(b, calmMode);
      const q = calmMode ? 0.68 : 1; // в тихом режиме все виражи мягче
      if (kind === 'sweep') {
        // плавный широкий вираж: наклон 16–24°
        const lh = 22 + rng() * 7;
        const slope = (0.29 + rng() * 0.14) * q;
        add(c0 + (rng() - 0.5) * 6, lh, slope * lh, side, 0.5);
      } else if (kind === 'carousel') {
        // длинная дуга: наклон держится почти постоянно, тропа красиво уходит вбок
        const lh = 28 + rng() * 4;
        const e = 0.3;
        const slope = (0.46 + rng() * 0.12) * q;
        add(c0 + (rng() - 0.5) * 4, lh, slope * lh * 2 * (1 - e), side, e);
      } else if (kind === 'sharp') {
        // РЕЗКИЙ поворот налево/направо: тропа уходит вбок под 42–52° на 25–32 м.
        const lh = 12 + rng() * 4;
        const slope = (0.9 + rng() * 0.32) * q;
        add(c0 + (rng() - 0.5) * 6, lh, slope * lh * K, side, E);
      } else if (kind === 'double_apex') {
        // Двухступенчатый поворот в одну сторону: сначала короткий подворот,
        // затем более длинная дуга — траектория читается и проходится мягче.
        const lh = 9.2 + rng() * 0.8;
        const sl1 = (0.52 + rng() * 0.12) * q;
        const sl2 = (0.72 + rng() * 0.14) * q;
        add(c0 - lh, lh, sl1 * lh * K, side, E);
        add(c0 + lh, lh, sl2 * lh * K, side, E);
      } else if (kind === 'switchback') {
        // S-образный зигзаг: вправо — влево — вправо, с возвратом на прежнюю ось.
        const lh = 6.3, lh2 = 9.0;
        const sl = (0.62 + rng() * 0.1) * q;
        const A = sl * lh * K;
        const off = lh + lh2;
        add(c0 - off, lh, A, side, E);
        add(c0, lh2, 2 * A, -side, E);
        add(c0 + off, lh, A, side, E);
      } else if (kind === 'slalom') {
        // Три быстрых перекладки: короткий слаломный «змей».
        const lh = 6.3 + rng() * 0.8;
        const sl1 = (0.5 + rng() * 0.12) * q;
        const sl2 = (0.8 + rng() * 0.15) * q;
        const step = lh * 2 * 0.94;
        add(c0 - step, lh, sl1 * lh * K, side, E);
        add(c0, lh, sl2 * lh * K, -side, E);
        add(c0 + step, lh, sl1 * lh * K, side, E);
      } else if (kind === 'chicane') {
        // короткая шикана: резкий бросок в одну сторону и сразу в другую
        const lh = 6.9 + rng() * 2.1;
        const slope = (0.74 + rng() * 0.26) * q;
        const a = slope * lh * K;
        const cc = c0 + (rng() - 0.5) * 8;
        add(cc - lh * 0.94, lh, a, side, E);
        add(cc + lh * 0.94, lh, a, -side, E);
      } else {
        // straight: короткая передышка — прямой пролёт или едва заметная дуга
        const a = rng() < 0.35 ? 0 : (0.45 + rng() * 0.8) * q;
        add(c0, 28, a, side, 0.5);
      }
    }
  }
  bendCache.set(b, list);
  if (bendCache.size > 96) bendCache.clear();
  return list;
}

// Каждый поворот — накопительный сдвиг: он плавно «вводит» тропу в новое
// направление и остаётся навсегда. Поэтому соседние виражи складываются в
// непрерывно вьющуюся линию, без скачков в точках входа/выхода.
const bendPrefix = [0]; // сумма сдвигов завершённых слотов
const slotSumCache = new Map();

function slotSum(b) {
  let v = slotSumCache.get(b);
  if (v === undefined) {
    v = 0;
    const list = bendSlot(b);
    for (let j = 0; j < list.length; j++) v += list[j].side * list[j].a;
    slotSumCache.set(b, v);
    if (slotSumCache.size > 512) slotSumCache.clear();
  }
  return v;
}

function bendPrefixAt(b) {
  if (b <= 0) return 0;
  while (bendPrefix.length <= b) bendPrefix.push(bendPrefix[bendPrefix.length - 1] + slotSum(bendPrefix.length - 1));
  return bendPrefix[b];
}

/** Центр основной тропы по Z: плавная основа + все повороты поблизости. */
export function getTrailCenter(z) {
  let c = baseCenter(z);
  if (z < -4) {
    const s = -z;
    const b = Math.floor(s / BEND_GAP);
    // завершённые слоты — одной суммой, три соседних считаем точно
    c += bendPrefixAt(b - 2);
    for (let i = Math.max(0, b - 2); i <= b + 1; i++) {
      const list = bendSlot(i);
      for (let j = 0; j < list.length; j++) {
        const o = list[j];
        const t = (s - o.sc) / o.lh;
        if (t >= 1) {
          c += o.side * o.a; // поворот пройден — направление осталось
        } else if (t > -1) {
          c += o.side * o.a * bendProfile((t + 1) * 0.5, o.e); // гладкий S-сдвиг
        }
      }
    }
  }
  return c;
}

/** Масштаб ширины тропы на косогоре: на резком повороте тропа идёт наискось,
 *  поэтому её горизонтальная полуширина умножается на sqrt(1 + slope²), чтобы
 *  поперечная (перпендикулярная движению) ширина оставалась прежней. */
export function getTrailK(z) {
  const d = 0.6;
  const slope = (getTrailCenter(z - d) - getTrailCenter(z + d)) / (2 * d);
  return Math.sqrt(1 + slope * slope);
}

// ---- развилки: тропа расходится на две узкие колеи, между ними «остров» с елью,
//      камнями, кустами и указателем; через 2*FORK_HALF метров колеи сходятся.
export const FORK_FIRST = 260;
export const FORK_PERIOD = 360;
const FORK_HALF = 25;
const FORK_W = 3.35;
const LANE_HW = 0.92;
const LANE_SW = 0.52;

/** Полуширина раздвоения в точке z (0 — обычная одиночная тропа). */
export function getForkW(z) {
  const s = -z;
  if (s < FORK_FIRST - FORK_HALF) return 0;
  // На мега-мосту и в зоне приземления развилки не нужны: настил прямой.
  if (nearMegaBridgeSpan(s - FORK_HALF, s + FORK_HALF)) return 0;
  const k = Math.round((s - FORK_FIRST) / FORK_PERIOD);
  if (k < 0) return 0;
  const t = (s - (FORK_FIRST + k * FORK_PERIOD)) / FORK_HALF;
  if (t <= -1 || t >= 1) return 0;
  return FORK_W * (0.5 + 0.5 * Math.cos(Math.PI * t));
}

// ---- перекрёстки-свороты: основная тропа идёт дальше, а от перекрёстка влево
//      и вправо расходятся две полноценные боковые тропы. Каждая плавно (как
//      широкая колея) отходит от основной на 8–12 м, идёт рядом и через ~100 м
//      так же плавно вливается обратно. Свернул на перекрёстке — едешь дальше
//      по другой тропе, а не в тупик; управлять такой сворот несложно даже
//      на входе, потому что угол расхождения нарастает постепенно.
export const CROSS_FIRST = 440;
export const CROSS_PERIOD = 360;
const CROSS_HW = 1.22;       // полуширина боковой тропы
const CROSS_SW = 0.85;       // обочина боковой тропы
const CROSS_WIDEN = 0.5;     // расширение основной тропы на самом перекрёстке
const CROSS_REJOIN = 96;     // метров до слияния (плюс разброс)
const CROSS_REJOIN_SPAN = 16;

const crossCache = new Map();
/** Описание перекрёстка № k (0 — первый). */
export function getCrossFeature(k) {
  if (k < 0) return null;
  let f = crossCache.get(k);
  if (f) return f;
  const sX = CROSS_FIRST + k * CROSS_PERIOD;
  // Перекрёсток с боковыми тропами не раскладываем поверх мега-моста/приземления.
  if (nearMegaBridgeSpan(sX, sX + CROSS_REJOIN + CROSS_REJOIN_SPAN + 20)) return null;
  const r1 = hash1(k * 7.31 + 1.9);
  const r2 = hash1(k * 4.17 + 5.2);
  const r3 = hash1(k * 9.73 + 3.3);
  const zX = -sX;
  const cx = getTrailCenter(zX);
  const ang = (r1 < 0.5 ? -1 : 1) * (0.35 + r2 * 0.5);
  const dirx = Math.cos(ang), dirz = Math.sin(ang);
  const nx = -dirz, nz = dirx;
  f = { k, sX, zX, cx, ang, dirx, dirz, nx, nz, half: 20, hw: CROSS_HW, sw: CROSS_SW, seed: r3 };
  crossCache.set(k, f);
  if (crossCache.size > 48) crossCache.clear();
  return f;
}

const armCache = new Map();
const ARM_SAMPLES = 120;
const ARM_RIBBON_HALF = CROSS_HW + CROSS_SW * 0.85; // полуширина снежной ленты сворота

/** Две боковые тропы перекрёстка k: плавно отходят от основной тропы в сторону
 *  на 8–12 м, идут вдоль неё и через ~100 м вливаются обратно. x(u) = ось
 *  основной тропы + side · W · sin(πu)^p; z вдоль каждой строго убывает,
 *  а наклон на концах нулевой — сворот отходит и сливается касательно. */
function crossArms(k) {
  let arms = armCache.get(k);
  if (arms) return arms;
  arms = [];
  const f = getCrossFeature(k);
  if (!f) { armCache.set(k, arms); return arms; }
  for (const side of [1, -1]) {
    const h1 = hash1(k * 5.71 + side * 3.3 + 0.7);
    const h2 = hash1(k * 8.23 + side * 1.9 + 4.1);
    const h3 = hash1(k * 2.47 + side * 6.1 + 2.6);
    const W = 8.5 + h1 * 3.5;                                  // отход в сторону, м
    const Lr = CROSS_REJOIN + (side > 0 ? 0 : CROSS_REJOIN_SPAN) + h3 * 6;
    const pw = 1.45 + h2 * 0.45;                               // форма дуги
    const zR = f.zX - Lr;
    const pts = [];
    let len = 0, px = f.cx, pz = f.zX;
    for (let i = 0; i <= ARM_SAMPLES; i++) {
      const u = i / ARM_SAMPLES;
      const z = f.zX - u * Lr;
      const bump = Math.pow(Math.max(0, Math.sin(Math.PI * u)), pw);
      const x = getTrailCenter(z) + side * W * bump;
      if (i > 0) len += Math.hypot(x - px, z - pz);
      pts.push({ x, z, d: len });
      px = x; pz = z;
    }
    for (let i = 0; i <= ARM_SAMPLES; i++) {
      const A = pts[Math.max(0, i - 1)], B = pts[Math.min(ARM_SAMPLES, i + 1)];
      const dx = B.x - A.x, dz = B.z - A.z;
      const dl = Math.hypot(dx, dz) || 1e-6;
      pts[i].tx = dx / dl; pts[i].tz = dz / dl;
    }
    arms.push({
      k, side, hw: CROSS_HW, sw: CROSS_SW, pts, len, width: W,
      zX: f.zX, zR, zMax: f.zX + 0.5, zMin: zR - 0.5, seed: f.seed + side * 1.7,
    });
  }
  armCache.set(k, arms);
  if (armCache.size > 48) armCache.clear();
  return arms;
}

/** Точка на боковой тропе по z (pts[].z строго убывает). */
function armSampleAtZ(arm, z) {
  const pts = arm.pts;
  const n = pts.length;
  if (z >= pts[0].z) return pts[0];
  if (z <= pts[n - 1].z) return pts[n - 1];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].z >= z) lo = mid; else hi = mid;
  }
  const A = pts[lo], B = pts[hi];
  const t = (z - A.z) / (B.z - A.z || 1e-6);
  return { x: A.x + (B.x - A.x) * t, z, tz: A.tz + (B.tz - A.tz) * t };
}

/** Точка и нормаль на боковой тропе на расстоянии s метров от перекрёстка. */
function armPointAt(arm, s) {
  const pts = arm.pts;
  const n = pts.length;
  s = clamp(s, 0, arm.len);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].d <= s) lo = mid; else hi = mid;
  }
  const A = pts[lo], B = pts[hi];
  const t = (s - A.d) / (B.d - A.d || 1e-6);
  const tx = A.tx + (B.tx - A.tx) * t, tz = A.tz + (B.tz - A.tz) * t;
  const tl = Math.hypot(tx, tz) || 1;
  return {
    x: A.x + (B.x - A.x) * t, z: A.z + (B.z - A.z) * t,
    tx: tx / tl, tz: tz / tl, nx: -tz / tl, nz: tx / tl,
  };
}

/** Ближайшая точка боковой тропы (сворот с перекрёстка) к (x,z) или null. */
export function getSidePathAt(x, z) {
  const s = -z;
  const k0 = Math.round((s - CROSS_FIRST) / CROSS_PERIOD);
  if (k0 < -1) return null;
  let best = null, bestD = Infinity;
  for (let k = Math.max(0, k0 - 1); k <= k0 + 1; k++) {
    const arms = crossArms(k);
    for (const a of arms) {
      if (z > a.zMax || z < a.zMin) continue;
      const pts = a.pts;
      const n = pts.length;
      if (z >= pts[0].z || z <= pts[n - 1].z) {
        const P = z >= pts[0].z ? pts[0] : pts[n - 1];
        const d = Math.hypot(x - P.x, z - P.z);
        if (d < bestD) {
          bestD = d;
          best = {
            kind: 'cross', k, side: a.side, dist: d, hw: a.hw, sw: a.sw,
            qx: P.x, qz: P.z, tx: P.tx, tz: P.tz, along: P.d, arm: a,
          };
        }
        continue;
      }
      // pts[].z строго убывает — двоичным поиском находим отрезок, пересекающий z
      let lo = 0, hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].z >= z) lo = mid; else hi = mid;
      }
      for (let i = Math.max(0, lo - 1); i <= Math.min(n - 2, lo + 1); i++) {
        const A = pts[i], B = pts[i + 1];
        const abx = B.x - A.x, abz = B.z - A.z;
        const l2 = abx * abx + abz * abz || 1e-9;
        const t = clamp(((x - A.x) * abx + (z - A.z) * abz) / l2, 0, 1);
        const qx = A.x + abx * t, qz = A.z + abz * t;
        const d = Math.hypot(x - qx, z - qz);
        if (d < bestD) {
          bestD = d;
          best = {
            kind: 'cross', k, side: a.side, dist: d, hw: a.hw, sw: a.sw,
            qx, qz, tx: A.tx + (B.tx - A.tx) * t, tz: A.tz + (B.tz - A.tz) * t,
            along: A.d + (B.d - A.d) * t, arm: a,
          };
        }
      }
    }
  }
  return best;
}

/** Проезжая часть под точкой (x,z): основная тропа/колея развилки ИЛИ боковая
 *  тропа перекрёстка. Возвращает, на тропе ли байк, на обочине ли, насколько
 *  далеко за кромкой и глубину целика 0..1. */
export function getRidingSurface(x, z) {
  const lane = getLaneInfo(z, x);
  let over = Math.abs(x - lane.center) - lane.hw;
  let width = lane.sw;
  let side = null;
  const sp = getSidePathAt(x, z);
  if (sp) {
    const o2 = sp.dist - sp.hw;
    if (o2 < over) { over = o2; width = sp.sw; side = sp; }
  }
  // На мосту (в т.ч. мега-мосту) весь деревянный настил до перил — утоптанная
  // дорога: не проваливаемся в «целик» у края, даже если разошёлся с колеёй.
  let onDeck = false;
  const bk = bridgeIndexAt(z);
  if (bk >= 0) {
    const b = getBridgeInfo(bk);
    if (b && z <= b.zA + 0.3 && z >= b.zB - 0.3) {
      onDeck = Math.abs(x - getTrailCenter(z)) <= b.halfW - 0.1;
    }
  }
  // Поляна приземления сразу за трамплином мега-моста — широкая укатанная
  // площадка: райдер, перелетевший озеро по прямой, не проваливается в целик
  // в первые метры после приземления. За пределами площадки — снова глубокий снег.
  let inLandingPad = false;
  if (inMegaLanding(z)) {
    const s = -z;
    const n = Math.max(0, Math.floor((s - MEGA_BRIDGE_FIRST) / MEGA_BRIDGE_PERIOD));
    for (let j = Math.max(0, n - 1); j <= n + 1; j++) {
      const c = MEGA_BRIDGE_FIRST + j * MEGA_BRIDGE_PERIOD;
      if (s > c + MEGA_BRIDGE_HALF && s < c + MEGA_BRIDGE_HALF + MEGA_BRIDGE_LANDING) {
        inLandingPad = Math.abs(x - getTrailCenter(z)) <= MEGA_LANDING_HALF_W;
        break;
      }
    }
  }
  const onTrail = onDeck || inLandingPad || over <= 0;
  const onShoulder = onTrail || over <= width;
  const offroad = onTrail ? 0
    : onShoulder ? 0.35 + 0.3 * clamp(over / Math.max(0.3, width), 0, 1) : 1;
  return { onTrail, onShoulder, over: onTrail ? Math.min(over, -0.001) : over, offroad, side, lane };
}

function crossWidenAt(z) {
  const s = -z;
  if (s < CROSS_FIRST - 8) return 0;
  const k = Math.round((s - CROSS_FIRST) / CROSS_PERIOD);
  if (k < 0) return 0;
  if (!getCrossFeature(k)) return 0;
  const ad = Math.abs(s - (CROSS_FIRST + k * CROSS_PERIOD));
  return ad < 7 ? 1 - smoothstep(2.2, 7, ad) : 0;
}

/** 0 — глухой северный лес, 1 — открытое поле. Переходы плавные. */
export function getBiomeBlend(z) {
  const s = -z;
  const P = 1500;
  let t = s % P;
  if (t < 0) t += P;
  if (t < 720) return 0;
  if (t < 850) return smoothstep(720, 850, t);
  if (t < 1280) return 1;
  return 1 - smoothstep(1280, 1500, t);
}

export function getTrailInfo(z) {
  const blend = getBiomeBlend(z);
  const forkW = getForkW(z);
  const cw = crossWidenAt(z);
  const k = getTrailK(z);
  return {
    blend,
    center: getTrailCenter(z),
    // горизонтальные полуширины: на косогоре шире, чтобы перпендикулярная
    // ширина тропы оставалась постоянной; в тихом режиме тропа шире
    hw: (lerp(HW_FOREST, HW_FIELD, blend) + CROSS_WIDEN * cw + calmHwBonus()) * k,
    sw: (lerp(SW_FOREST, SW_FIELD, blend) + calmSwBonus()) * k,
    forkW,
    crossK: cw,
    k,
  };
}

/** Колея, в которой едет райдер: на развилке — выбранная из двух, иначе обычная тропа. */
export function getLaneInfo(z, x) {
  const info = getTrailInfo(z);
  const fw = info.forkW;
  const kz = info.k;
  if (fw < 0.02) return { info, center: info.center, hw: info.hw, sw: info.sw, forkW: 0, sign: 0, k: kz };
  const k = smoothstep(0.2, 1.5, fw);
  const hw = lerp(info.hw, LANE_HW * kz, k);
  const sw = lerp(info.sw, LANE_SW * kz, k);
  const offBase = x - info.center;
  const sign = offBase >= 0 ? 1 : -1;
  return { info, center: info.center + sign * fw * kz, hw, sw, forkW: fw, sign, k: kz };
}

/** Центр выбранной колеи в точке впереди (для камеры): laneSign ∈ [-1, 1]. */
export function getRideCenter(z, laneSign) {
  return getTrailCenter(z) + (laneSign || 0) * getForkW(z) * getTrailK(z);
}

/** Насколько райдер выбрал левую/правую колею развилки (для взгляда камеры). */
export function getLaneSignAt(z, x) {
  const fw = getForkW(z);
  if (fw < 0.04) return 0;
  const o = (x - getTrailCenter(z)) / Math.max(0.9, fw * 0.62 * getTrailK(z));
  return clamp(o, -1, 1);
}

// ---------- фонари вдоль тропы ----------

export const LANTERN_SPACING = 20; // фонарь каждые ~20 м, стороны чередуются

/** Детерминированное описание фонаря по номеру i (используют и мир, и источник света). */
export function getLantern(i) {
  const r1 = hash1(i * 3.71 + 0.11);
  const r2 = hash1(i * 7.13 + 2.7);
  const r3 = hash1(i * 5.31 + 4.2);
  let z = -(i + 0.12 + r1 * 0.62) * LANTERN_SPACING;
  // Фонарь не должен стоять посреди реки: если попал в зону моста,
  // переносим его на ближайший берег за мостом.
  const bk = bridgeIndexAt(z);
  if (bk >= 0) {
    const b = getBridgeInfo(bk);
    z = b.zc + (z >= b.zc ? 1 : -1) * (b.half + 3.2);
  }
  const info = getTrailInfo(z);
  // На повороте фонарь встаёт с внешней стороны дуги и подсвечивает изгиб тропы.
  const slope = getTrailCenter(z - 2) - getTrailCenter(z + 2);
  let side = i % 2 === 0 ? 1 : -1;
  if (Math.abs(slope) > 0.22) side = slope > 0 ? -1 : 1;
  let off;
  if (info.forkW > 0.08) {
    // на развилке — за внешней кромкой своей колеи
    const k = smoothstep(0.2, 1.5, info.forkW);
    const lhw = lerp(info.hw, LANE_HW, k), lsw = lerp(info.sw, LANE_SW, k);
    off = side * (info.forkW + lhw + lsw + 0.44 + r2 * 0.2);
  } else {
    off = side * (info.hw + info.sw + 0.46 + info.crossK * 2.4 + r2 * 0.22);
  }
  const x = info.center + off;
  const ground = getHeight(x, z);
  return { i, x, z, side, ground, height: 2.7 + r3 * 0.35, phase: r1 * 40 };
}

// ---------- фонари и указатели на развилках и перекрёстках ----------

function makeLanternDesc(id, x, z, height, phase) {
  return { i: id, x, z, side: 0, ground: getHeight(x, z), height, phase };
}

const extraCache = new Map();

function forkExtras(k) {
  const key = 'f' + k;
  let e = extraCache.get(key);
  if (e) return e;
  const zF = -(FORK_FIRST + k * FORK_PERIOD);
  if (getForkW(zF) <= 0) {
    // Развилка подавлена (например, попала на мега-мост) — фонарей и указателя нет.
    e = { lamps: [], sign: null };
    extraCache.set(key, e);
    return e;
  }
  const lamps = [];
  for (const t of [-0.25, 0.25]) {
    const z = zF - t * FORK_HALF;
    const x = getTrailCenter(z);
    lamps.push(makeLanternDesc(-(1000 + k * 10 + lamps.length), x, z,
      2.82 + hash1(k * 3.3 + t) * 0.2, hash1(k * 5.1 + t * 7.0) * 40));
  }
  const zs = zF + 0.43 * FORK_HALF;
  const sx = getTrailCenter(zs);
  const sign = { x: sx, z: zs, ry: 0.3, kind: 'fork', ground: getHeight(sx, zs) };
  e = { lamps, sign };
  extraCache.set(key, e);
  return e;
}

function crossExtras(k) {
  const key = 'c' + k;
  let e = extraCache.get(key);
  if (e) return e;
  const f = getCrossFeature(k);
  if (!f) {
    // Перекрёсток подавлен (мега-мост) — ни фонарей, ни указателя.
    e = { lamps: [], sign: null };
    extraCache.set(key, e);
    return e;
  }
  const arms = crossArms(k);
  const lamps = [];
  let idx = 0;
  for (const a of arms) {
    // фонари вдоль боковой тропы: у входа, на середине и у слияния с основной
    for (const along of [8, a.len * 0.5, a.len - 14]) {
      const p = armPointAt(a, along);
      const perp = a.hw + a.sw + 0.55;
      const c1x = p.x + p.nx * perp, c1z = p.z + p.nz * perp;
      const c2x = p.x - p.nx * perp, c2z = p.z - p.nz * perp;
      const d1 = Math.abs(c1x - getTrailCenter(c1z)), d2 = Math.abs(c2x - getTrailCenter(c2z));
      const lx = d1 >= d2 ? c1x : c2x, lz = d1 >= d2 ? c1z : c2z;
      lamps.push(makeLanternDesc(-(2000 + k * 10 + idx), lx, lz,
        2.86 + hash1(k * 4.7 + idx) * 0.18, hash1(k * 6.9 + idx * 3.3) * 40));
      idx++;
    }
  }
  // указатель перед перекрёстком — справа от основной тропы
  const zs = f.zX + 7.5;
  const sx = getTrailCenter(zs) + 2.45;
  e = { lamps, sign: { x: sx, z: zs, ry: 0.3, kind: 'cross', ground: getHeight(sx, zs) } };
  extraCache.set(key, e);
  if (extraCache.size > 64) extraCache.clear();
  return e;
}

/** Фонари у входов на мост: по одному на каждом берегу, с разных сторон. */
function bridgeExtras(id) {
  const key = 'b' + id;
  let e = extraCache.get(key);
  if (e) return e;
  const b = getBridgeInfo(id);
  const lamps = [];
  let idx = 0;
  for (const dir of [1, -1]) {
    const z = b.zc + dir * (b.half + 0.35);
    const cx = getTrailCenter(z);
    const x = cx + dir * (b.halfW + 0.55);
    lamps.push({
      i: -(3000 + id * 10 + idx), x, z, side: 0, ground: getHeight(x, z),
      height: 2.8, phase: hash1(id * 3.1 + idx * 1.7) * 40,
    });
    idx++;
  }
  if (b.mega) {
    // Тёплые фонари вдоль перил: на 300-метровом мега-мосту не темно.
    const inner = 6;
    for (let i = 0; i < inner; i++) {
      const z = b.zc + b.half - (i + 0.5) * (2 * b.half / inner);
      const dir = i % 2 === 0 ? 1 : -1;
      const x = getTrailCenter(z) + dir * (b.halfW - 0.24);
      lamps.push({
        i: -(3000 + id * 10 + idx), x, z, side: 0, ground: getBridgeDeckY(b, z),
        height: 2.8, phase: hash1(id * 3.1 + idx * 1.7) * 40,
      });
      idx++;
    }
    // Пара фонарей у начала трамплина — видно, куда взлетать.
    const zR = b.zB + b.rampLen + 0.5;
    const cxR = getTrailCenter(zR);
    for (const dir of [-1, 1]) {
      lamps.push({
        i: -(3000 + id * 10 + idx), x: cxR + dir * (b.halfW - 0.24), z: zR, side: 0,
        ground: getBridgeDeckY(b, zR), height: 2.9, phase: hash1(id * 3.1 + idx * 1.7) * 40,
      });
      idx++;
    }
  }
  e = { lamps };
  extraCache.set(key, e);
  if (extraCache.size > 96) extraCache.clear();
  return e;
}

/** Дополнительные тёплые фонари у развилок, перекрёстков и мостов рядом с z. */
export function getExtraLanterns(z, range) {
  const out = [];
  const s = -z;
  const kf = Math.round((s - FORK_FIRST) / FORK_PERIOD);
  for (let k = Math.max(0, kf - 1); k <= kf + 1; k++) {
    for (const L of forkExtras(k).lamps) if (Math.abs(L.z - z) < range) out.push(L);
  }
  const kc = Math.round((s - CROSS_FIRST) / CROSS_PERIOD);
  for (let k = Math.max(0, kc - 1); k <= kc + 1; k++) {
    for (const L of crossExtras(k).lamps) if (Math.abs(L.z - z) < range) out.push(L);
  }
  for (const b of getBridgesInRange(z + range, z - range)) {
    for (const L of bridgeExtras(b.id).lamps) if (Math.abs(L.z - z) < range) out.push(L);
  }
  return out;
}

// ---------- придорожные препятствия у самой кромки ----------
// Валуны, кусты и молодые ели стоят вплотную к стене леса; визуально это
// полноценный декор, но коллайдер получают только ели — валуны и кусты
// можно проехать насквозь, чтобы не ловить случайные аварии.

const OBST_STEP = 9.5;
const OBST_FIRST = 36;
const OBST_KINDS = ['rock', 'bush', 'bush', 'rock', 'tree', 'rock', 'bush', 'tree', 'rock', 'bush'];
const obstCache = new Map();

export function getObstacleAt(n) {
  if (n < 0) return null;
  let o = obstCache.get(n);
  if (o) return o;
  const r1 = hash1(n * 6.17 + 0.31);
  const r2 = hash1(n * 2.93 + 6.4);
  const r3 = hash1(n * 8.71 + 2.2);
  const z = -(OBST_FIRST + n * OBST_STEP) - (r1 - 0.5) * 3.6;
  const side = n % 2 === 0 ? 1 : -1;
  const kind = OBST_KINDS[Math.floor(r2 * OBST_KINDS.length) % OBST_KINDS.length];
  const info = getTrailInfo(z);
  const k = smoothstep(0.2, 1.5, info.forkW);
  const hw = lerp(info.hw, LANE_HW, k), sw = lerp(info.sw, LANE_SW, k);
  const wall = (info.forkW > 0.05 ? info.forkW : 0) + hw + sw;
  let size, push;
  if (kind === 'rock') { size = 0.8 + r3 * 0.42; push = 0.58 * size; }
  else if (kind === 'bush') { size = 1.0 + r3 * 0.42; push = 0.5 * size; }
  else { size = 0.72 + r3 * 0.22; push = 0.92 * size; }
  const x = info.center + side * (wall + TRAIL_VERGE - 0.02 + push);
  // на развилках, перекрёстках, боковых тропах и у реки придорожные препятствия не ставим
  const sp = getSidePathAt(x, z);
  const skip = info.forkW > 0.04 || info.crossK > 0.12 || isBridgeClearing(z) ||
    (!!sp && sp.dist < sp.hw + sp.sw + TRAIL_VERGE);
  o = { n, kind, x, z, side, size, ry: r1 * Math.PI * 2, tint: 0.74 + r3 * 0.3, skip, ground: getHeight(x, z) };
  obstCache.set(n, o);
  if (obstCache.size > 200) obstCache.clear();
  return o;
}

/** Ближайшее придорожное препятствие на стороне side (1 — справа, −1 — слева) у точки z. */
export function getWallObstacle(z, side) {
  const m = Math.floor((-z - OBST_FIRST) / OBST_STEP);
  let best = null, bestD = 6.8;
  for (let n = m - 2; n <= m + 2; n++) {
    const o = getObstacleAt(n);
    if (!o || o.skip || o.side !== side) continue;
    const d = Math.abs(o.z - z);
    if (d < bestD) { bestD = d; best = o; }
  }
  return best;
}

// ---------- связные участки тропы ----------
// Тропа разбита на отрезки по SECTION_LEN метров. Каждый отрезок — один «тип» рельефа:
// ровный накат (flow), ритмичные волны-роллеры (whoops), гребёнка корней (roots),
// трамплины с приземлением (kickers), каменистая гребёнка (rough). Тип выбирается
// детерминированно по номеру отрезка, поэтому кочки складываются в осмысленные секции,
// а не сыплются случайно. Центры кочек держатся внутри отрезка, так что высота в точке
// зависит только от трёх соседних секций.

const SECTION_LEN = 84;
const SECTION_TYPES = ['flow', 'whoops', 'roots', 'kickers', 'rough', 'whoops', 'flow', 'roots', 'kickers', 'rough'];
const CALM_SECTION_TYPES = ['flow', 'whoops', 'roots', 'flow', 'whoops', 'flow', 'roots'];
const sectionCache = new Map();

function sectionType(k) {
  if (k <= 0) return 'flow'; // тёплый старт: первые ~84 м почти ровные
  if (calmMode) {
    // тихий режим: только мягкие волны, корни и ровный накат — без трамплинов
    let idx = Math.floor(hash1(k * 9.13 + 0.7) * CALM_SECTION_TYPES.length) % CALM_SECTION_TYPES.length;
    if (CALM_SECTION_TYPES[idx] === sectionType(k - 1)) idx = (idx + 1) % CALM_SECTION_TYPES.length;
    return CALM_SECTION_TYPES[idx];
  }
  let idx = Math.floor(hash1(k * 9.13 + 0.7) * SECTION_TYPES.length) % SECTION_TYPES.length;
  if (SECTION_TYPES[idx] === sectionType(k - 1)) idx = (idx + 1) % SECTION_TYPES.length;
  return SECTION_TYPES[idx];
}

function buildSection(k) {
  const rng = mulberry32((Math.imul(k, 2654435761) + 0x9e3779b9) >>> 0);
  const type = sectionType(k);
  const zNear = -k * SECTION_LEN;       // ближний к игроку край (z больше)
  const zFar = zNear - SECTION_LEN;     // дальний край (z меньше)
  const bumps = [];
  const info = getTrailInfo((zNear + zFar) / 2);
  const hw = info.hw;
  const sw = info.sw;
  const inner = SECTION_LEN - 16;
  const bumpScale = calmMode ? 0.55 : 1; // в тихом режиме кочки ниже и мягче

  // Добавить бугор: (zc, off, rx, rz, h, sharp). sharp=2 — пологий, 1.55–1.75 — резкий.
  const add = (zc, off, rx, rz, h, sharp = 2) => {
    zc = clamp(zc, zFar + 6, zNear - 6);
    bumps.push({ xc: getTrailCenter(zc) + off, zc, rx, rz, h: h * bumpScale, sharp });
  };

  if (type === 'whoops') {
    // Ритмичная «стиральная доска»: ровные валы через каждые 5–6 м + моховые кочки на обочинах.
    const gap = 5.2 + rng() * 1.1;
    const n = Math.floor((inner - 1) / gap);
    for (let i = 0; i < n; i++) {
      const zc = zNear - 8.5 - i * gap;
      add(zc, (rng() - 0.5) * hw * 0.45, hw * 0.95 + 0.4, gap * 0.42 + 0.2, 0.23 + rng() * 0.15, 2);
      if (i % 2 === 1) {
        const side = (i >> 1) % 2 === 0 ? 1 : -1;
        add(zc - gap * 0.5, side * (hw + sw * 0.45 + rng() * sw * 0.3), 0.55, 0.85, 0.2 + rng() * 0.12, 2);
      }
    }
  } else if (type === 'kickers') {
    // 2–3 трамплина за секцию: крутой подъём, полёт, пологий вал-приземление, мелкие корни.
    const n = 2 + (rng() < 0.45 ? 1 : 0);
    const gap = inner / n;
    for (let i = 0; i < n; i++) {
      const zc = zNear - 10 - gap * (i + 0.5);
      const off = (rng() - 0.5) * hw * 0.5;
      add(zc, off, hw * 0.9 + 0.35, 1.15 + rng() * 0.3, 0.34 + rng() * 0.2, 2);
      add(zc - 6.5 - rng() * 1.5, off, hw + 0.6, 1.9, 0.1 + rng() * 0.05, 2);
      add(zc + 3.4 + rng(), (rng() - 0.5) * hw, hw + 0.2, 0.4, 0.09 + rng() * 0.05, 1.6);
      add(zc + 6.2 + rng() * 1.2, (rng() - 0.5) * hw, hw + 0.2, 0.45, 0.08 + rng() * 0.05, 1.6);
    }
  } else if (type === 'roots') {
    // Две гребёнки корней поперёк тропы, часть корней уходит на обочину.
    for (let c = 0; c < 2; c++) {
      let zc = zNear - 14 - c * 38 - rng() * 6;
      const perCluster = 4 + Math.floor(rng() * 2);
      for (let i = 0; i < perCluster; i++) {
        const big = rng() < 0.3;
        add(zc, (rng() - 0.5) * hw * 0.5, hw + 0.45 + rng() * 0.35, 0.34 + rng() * 0.16,
          big ? 0.27 + rng() * 0.08 : 0.12 + rng() * 0.1, 1.55);
        if (rng() < 0.6) {
          const side = rng() < 0.5 ? -1 : 1;
          add(zc - 0.8 - rng(), side * (hw + 0.25 + rng() * sw * 0.65), 0.5, 0.5 + rng() * 0.2, 0.16 + rng() * 0.12, 1.6);
        }
        zc -= 2.8 + rng() * 1.6;
      }
    }
    for (let i = 0; i < 3; i++) {
      add(zNear - 12 - rng() * inner, (rng() - 0.5) * hw * 0.6, hw + 0.3, 0.4, 0.08 + rng() * 0.05, 1.6);
    }
  } else if (type === 'rough') {
    // Каменистая гребёнка: много мелких неровностей + крупные валуны и камни на обочине.
    const n = 26;
    for (let i = 0; i < n; i++) {
      const zc = zNear - 8 - (i / (n - 1)) * inner + (rng() - 0.5) * 1.2;
      const off = (rng() - 0.5) * 2 * hw * 0.9;
      const big = i % 6 === 2;
      add(zc, off, big ? 0.42 + rng() * 0.14 : 0.24 + rng() * 0.28,
        big ? 0.5 + rng() * 0.15 : 0.34 + rng() * 0.36,
        big ? 0.2 + rng() * 0.1 : 0.065 + rng() * 0.1, 1.75);
    }
    for (let i = 0; i < 7; i++) {
      const side = i % 2 ? 1 : -1;
      add(zNear - 10 - i * 9 - rng() * 4, side * (hw + 0.15 + rng() * sw * 0.8), 0.4 + rng() * 0.2, 0.45 + rng() * 0.3,
        0.1 + rng() * 0.12, 1.7);
    }
  } else {
    // flow: ровный накат, лишь редкие одиночные корешки и моховые кочки на обочинах.
    if (k > 0) {
      const n = 1 + Math.floor(rng() * 2);
      for (let i = 0; i < n; i++) {
        add(zNear - 20 - i * 30 - rng() * 12, (rng() - 0.5) * hw * 0.4, hw + 0.25, 0.42 + rng() * 0.12, 0.07 + rng() * 0.05, 1.6);
      }
    }
    for (let i = 0; i < 5; i++) {
      const side = i % 2 ? -1 : 1;
      add(zNear - 10 - i * 13 - rng() * 5, side * (hw + sw * (0.45 + rng() * 0.45)), 0.5, 0.75, 0.12 + rng() * 0.08, 2);
    }
  }

  return { k, type, zNear, zFar, bumps };
}

function getSection(k) {
  let s = sectionCache.get(k);
  if (!s) {
    s = buildSection(k);
    if (sectionCache.size > 240) sectionCache.clear();
    sectionCache.set(k, s);
  }
  return s;
}

/** Тип секции в точке z — для HUD/отладки. */
export function getSectionTypeAt(z) {
  return getSection(Math.floor(-z / SECTION_LEN)).type;
}

function bumpHeight(x, z) {
  const s = Math.floor(-z / SECTION_LEN);
  let h = 0;
  for (let k = s - 1; k <= s + 1; k++) {
    const bumps = getSection(k).bumps;
    for (let i = 0; i < bumps.length; i++) {
      const b = bumps[i];
      const dz = z - b.zc;
      if (dz >= b.rz || dz <= -b.rz) continue;
      const dx = x - b.xc;
      const q = (dx * dx) / (b.rx * b.rx) + (dz * dz) / (b.rz * b.rz);
      if (q < 1) h += b.h * Math.pow(1 - q, b.sharp);
    }
  }
  return h;
}

// ---------- рельеф ----------

// ---------- реки и мосты ----------
// Каждые BRIDGE_PERIOD метров тропа пересекает широкую замёрзшую реку (мост
// ~48 м). А каждые MEGA_BRIDGE_PERIOD метров — 300-метровый мега-мост через
// замёрзшее озеро: у дальнего берега настил переходит в трамплин.
// Рельеф прорезает русло, а через него перекинут деревянный мост с перилами
// и фонарями. Настил моста и лёд — часть функции высоты, поэтому физика,
// камера и снежная лента едут по ним без отдельных костылей.
export const BRIDGE_FIRST = 360;
export const BRIDGE_PERIOD = 360;
const RIVER_HALF = 16.0;         // половина ширины русла обычной реки вдоль z, м
const RIVER_BANK = 8.0;          // полоса плавного спуска к воде
const BRIDGE_HALF = RIVER_HALF + RIVER_BANK; // полуширина зоны моста/реки (48 м моста)
const BRIDGE_W = 2.85;           // полуширина настила по горизонтали, м
const BRIDGE_ARCH = 0.45;        // пологий подъём настила к середине
const MEGA_BRIDGE_W = 3.9;       // мега-мост шире — на нём помещается вираж
const MEGA_ARCH = 0.8;
const MEGA_RIVER_BANK = 20;      // пологий спуск к озеру у мега-моста
const MEGA_RAMP_LEN = 10.5;      // длина трамплина в конце мега-моста, м
const MEGA_RAMP_HEIGHT = 2.15;   // высота губы трамплина над берегом, м
const RIVER_DEPTH = 2.7;         // насколько лёд ниже берега
const RIVER_ICE_LIFT = 0.045;    // лёд чуть приподнят над расчётным руслом
export const BRIDGE_SPAN = BRIDGE_HALF;
const BRIDGE_MEGA_ID = 100000;   // id мега-мостов: 100000 + номер (0 = 5000 м)
const bridgeCache = new Map();

/** Обычный мост не ставим рядом с мега-мостом (он попадает в его зону). */
function normalSuppressed(centerS) {
  const n = Math.max(0, Math.round((centerS - MEGA_BRIDGE_FIRST) / MEGA_BRIDGE_PERIOD));
  const cm = MEGA_BRIDGE_FIRST + n * MEGA_BRIDGE_PERIOD;
  return Math.abs(centerS - cm) < MEGA_BRIDGE_HALF + BRIDGE_HALF + 30;
}

/** Номер ближайшего моста, если z попадает в зону реки/моста, иначе -1.
 *  Обычные: 0,1,2…; мега-мосты: 100000 + n (n=0 — первый на 5000 м). */
export function bridgeIndexAt(z) {
  const s = -z;
  const nm = Math.round((s - MEGA_BRIDGE_FIRST) / MEGA_BRIDGE_PERIOD);
  if (nm >= 0) {
    const cm = MEGA_BRIDGE_FIRST + nm * MEGA_BRIDGE_PERIOD;
    if (Math.abs(s - cm) <= MEGA_BRIDGE_HALF + 0.6) return BRIDGE_MEGA_ID + nm;
  }
  if (s < BRIDGE_FIRST - BRIDGE_HALF - 0.6) return -1;
  const k = Math.round((s - BRIDGE_FIRST) / BRIDGE_PERIOD);
  if (k < 0) return -1;
  const c = BRIDGE_FIRST + k * BRIDGE_PERIOD;
  if (normalSuppressed(c)) return -1;
  return Math.abs(s - c) <= BRIDGE_HALF + 0.6 ? k : -1;
}

/** Зона приземления сразу за дальним концом мега-моста (без декора и деревьев). */
export function inMegaLanding(z) {
  const s = -z;
  const n = Math.floor((s - MEGA_BRIDGE_FIRST) / MEGA_BRIDGE_PERIOD);
  for (let j = Math.max(0, n - 1); j <= n + 1; j++) {
    const c = MEGA_BRIDGE_FIRST + j * MEGA_BRIDGE_PERIOD;
    if (s > c + MEGA_BRIDGE_HALF && s < c + MEGA_BRIDGE_HALF + MEGA_BRIDGE_LANDING) return true;
  }
  return false;
}

/** Вся полоса, где нельзя ставить декор: река/мост и зона приземления. */
export function isBridgeClearing(z) {
  return bridgeIndexAt(z) >= 0 || inMegaLanding(z);
}

export function getBridgeInfo(id) {
  if (id < 0) return null;
  const mega = id >= BRIDGE_MEGA_ID;
  const k = mega ? id - BRIDGE_MEGA_ID : id;
  let b = bridgeCache.get(id);
  if (b) return b;
  const center = mega ? MEGA_BRIDGE_FIRST + k * MEGA_BRIDGE_PERIOD : BRIDGE_FIRST + k * BRIDGE_PERIOD;
  if (!mega && normalSuppressed(center)) return null;
  const half = mega ? MEGA_BRIDGE_HALF : BRIDGE_HALF;
  const riverHalf = mega ? Math.max(40, half - MEGA_RIVER_BANK) : RIVER_HALF;
  const zc = -center;
  const infoC = getTrailInfo(zc);
  const zA = zc + half; // берег до моста (z больше)
  const zB = zc - half; // берег после моста
  const hA = naturalHeightAt(getTrailCenter(zA), zA, getTrailInfo(zA));
  const hB = naturalHeightAt(getTrailCenter(zB), zB, getTrailInfo(zB));
  const hC = naturalHeightAt(infoC.center, zc, infoC);
  const waterY = Math.min(hA, hB, hC) - RIVER_DEPTH - (mega ? 0.35 : 0);
  b = {
    id, k, mega, n: k, zc, zA, zB, hA, hB, hC, waterY,
    iceY: waterY + RIVER_ICE_LIFT,
    half, riverHalf, halfW: mega ? MEGA_BRIDGE_W : BRIDGE_W,
    arch: mega ? MEGA_ARCH : BRIDGE_ARCH,
    rampLen: mega ? MEGA_RAMP_LEN : 0,
    rampHeight: mega ? MEGA_RAMP_HEIGHT : 0,
    seed: hash1(id * 7.17 + 1.37),
  };
  bridgeCache.set(id, b);
  if (bridgeCache.size > 64) bridgeCache.clear();
  return b;
}

/** Мега-мост ли это (для HUD, фонарей и геометрии). */
export function isMegaBridge(id) {
  return id >= BRIDGE_MEGA_ID;
}

/** Перила моста в точке z для коллизии байка радиуса radius:
 *  |x - cx| <= inside — внутри перил, |x - cx| >= outside — снаружи,
 *  nx/nz — единичная нормаль «вправо» от оси настила (с учётом изгиба),
 *  top — верхняя кромка перил (над ней можно перелететь).
 *  null — если здесь перил нет (не на мосту или у открытых торцов). */
export function getBridgeRailAt(z, radius = 0) {
  const id = bridgeIndexAt(z);
  if (id < 0) return null;
  const b = getBridgeInfo(id);
  if (!b) return null;
  // Перила идут вдоль настила от zA до zB (у трамплина — до самой губы).
  if (z > b.zA - 0.05 || z < b.zB + 0.05) return null;
  const railCenter = b.halfW - 0.08; // ось столбиков/поручней (как в геометрии)
  const railHalf = 0.075;            // половина толщины деревянных перил
  const cx = getTrailCenter(z);
  const dz = 1.0;
  const dx = getTrailCenter(z - dz * 0.5) - getTrailCenter(z + dz * 0.5);
  const len = Math.hypot(dx, dz) || 1;
  const deckY = getBridgeDeckY(b, z);
  return {
    id,
    cx,
    nx: dz / len,   // нормаль вправо: (1, dx/dz) / len, где dz = 1
    nz: dx / len,
    inside: railCenter - railHalf - radius,
    outside: railCenter + railHalf + radius,
    zA: b.zA,
    zB: b.zB,
    deckY,
    top: deckY + 1.12,
  };
}

/** Все мосты, чьи зоны пересекают диапазон z ∈ [zLow, zHigh]. */
export function getBridgesInRange(zHigh, zLow) {
  const out = [];
  const seen = new Set();
  const sLow = -zHigh, sHigh = -zLow;
  // обычные
  const k0 = Math.max(0, Math.floor((sLow - BRIDGE_HALF - BRIDGE_FIRST) / BRIDGE_PERIOD) - 1);
  const k1 = Math.ceil((sHigh + BRIDGE_HALF - BRIDGE_FIRST) / BRIDGE_PERIOD) + 1;
  for (let k = k0; k <= k1; k++) {
    const b = getBridgeInfo(k);
    if (b && b.zc + b.half > zLow && b.zc - b.half < zHigh && !seen.has(b.id)) {
      seen.add(b.id); out.push(b);
    }
  }
  // мега-мосты
  const m0 = Math.max(0, Math.floor((sLow - MEGA_BRIDGE_HALF - MEGA_BRIDGE_FIRST) / MEGA_BRIDGE_PERIOD) - 1);
  const m1 = Math.ceil((sHigh + MEGA_BRIDGE_HALF - MEGA_BRIDGE_FIRST) / MEGA_BRIDGE_PERIOD) + 1;
  for (let n = m0; n <= m1; n++) {
    const id = BRIDGE_MEGA_ID + n;
    const b = getBridgeInfo(id);
    if (b && b.zc + b.half > zLow && b.zc - b.half < zHigh && !seen.has(b.id)) {
      seen.add(b.id); out.push(b);
    }
  }
  out.sort((a, b) => b.zc - a.zc);
  return out;
}

/** Высота настила моста в точке z: линия между берегами, пологая арка и
 *  (у мега-моста) квадратичный трамплин на последних MEGA_RAMP_LEN метрах. */
export function getBridgeDeckY(b, z) {
  const t = clamp((z - b.zA) / (b.zB - b.zA), 0, 1);
  let y = b.hA + (b.hB - b.hA) * t + b.arch * 4 * t * (1 - t);
  if (b.rampLen > 0) {
    const zr = b.zB + b.rampLen;
    if (z < zr) {
      const p = clamp((zr - z) / b.rampLen, 0, 1);
      y += b.rampHeight * p * p;
    }
  }
  return y;
}

/** Русло и настил: физическая высота (sinkIce=false) или высота меша земли
 *  (sinkIce=true — дно чуть ниже ледяной ленты, чтобы не было z-fighting). */
function applyRiverAndBridge(x, z, h, sinkIce) {
  const id = bridgeIndexAt(z);
  if (id < 0) return h;
  const b = getBridgeInfo(id);
  if (!b) return h;
  const dzc = Math.abs(z - b.zc);
  const cx = getTrailCenter(z);
  if (dzc <= b.half && Math.abs(x - cx) <= b.halfW) {
    // Настил: у берегов плавно сходится с землёй. У мега-моста дальний
    // конец не сглаживаем — там губа трамплина, с которой байк улетает.
    let tEnd = 0;
    if (!b.mega || z > b.zc) tEnd = smoothstep(b.half - 2.6, b.half, dzc);
    return lerp(getBridgeDeckY(b, z), h, tEnd);
  }
  if (dzc < b.half) {
    const f = 1 - smoothstep(b.riverHalf, b.half, dzc);
    return lerp(h, b.iceY - (sinkIce ? 0.22 : 0), f);
  }
  return h;
}

function heightAt(x, z, info) {
  return applyRiverAndBridge(x, z, naturalHeightAt(x, z, info), false);
}

/** Высота земли для меша (лёд утоплен под ледяную ленту). */
function groundHeightAt(x, z, info) {
  return applyRiverAndBridge(x, z, naturalHeightAt(x, z, info), true);
}

function naturalHeightAt(x, z, info) {
  let h =
    0.5 * Math.sin(z * 0.0125 + 0.7) +
    0.32 * Math.sin(z * 0.026 + 2.9) +
    0.16 * Math.sin(x * 0.045 + z * 0.011);

  const u = Math.abs(x - info.center);

  // Утоптанная середина тропы чуть ниже краёв.
  const tread = Math.max(0, 1 - (u / (info.hw * 1.12)) ** 2);
  h -= 0.055 * tread;

  // Приподнятый валик дёрна у самой кромки тропы.
  const v = (u - (info.hw + 0.18)) / 0.3;
  h += 0.045 * Math.exp(-v * v);

  return h + bumpHeight(x, z);
}

/** Высота земли в произвольной точке мира. Используется и физикой, и геометрией. */
export function getHeight(x, z) {
  return heightAt(x, z, getTrailInfo(z));
}

/** Пятна снега/изморози: детерминированная «тригонометрическая» шумовая маска 0..1. */
function snowMask(x, z) {
  return (
    0.5 +
    0.28 * Math.sin(x * 0.55 + Math.sin(z * 0.21 + 1.3) * 2.3) +
    0.22 * Math.sin(z * 0.47 + x * 0.33 + 0.6) +
    0.1 * Math.sin(x * 1.7 + z * 1.3)
  );
}

// ---------- вспомогательная геометрия ----------

function paint(geo, hex, jitter = 0) {
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  const pos = geo.attributes.position;
  for (let i = 0; i < n; i++) {
    let k = 1;
    if (jitter) k = 1 - jitter + hash2(pos.getX(i) * 9.1, pos.getZ(i) * 9.1) * jitter * 2;
    arr[i * 3] = c.r * k;
    arr[i * 3 + 1] = c.g * k;
    arr[i * 3 + 2] = c.b * k;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

function mergeGeometries(geos) {
  let vCount = 0;
  let iCount = 0;
  for (const g of geos) {
    vCount += g.attributes.position.count;
    iCount += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(vCount * 3);
  const nor = new Float32Array(vCount * 3);
  const col = new Float32Array(vCount * 3);
  const idx = new Uint32Array(iCount);

  let vo = 0;
  let io = 0;
  for (const g of geos) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array, vo * 3);
    nor.set(g.attributes.normal.array, vo * 3);
    col.set(g.attributes.color.array, vo * 3);
    if (g.index) {
      const gi = g.index.array;
      for (let i = 0; i < gi.length; i++) idx[io + i] = gi[i] + vo;
      io += gi.length;
    } else {
      for (let i = 0; i < n; i++) idx[io + i] = vo + i;
      io += n;
    }
    vo += n;
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

/** Заснеженная ель высотой ~16 м: ствол + ярусы рваной хвои. Два силуэта: густой (0)
 *  и более стройный высокий (1) — вместе они дают живой разнокалиберный лес. */
function makeSpruceGeometry(variant = 0) {
  const rng = mulberry32(variant ? 9187 : 4242);
  const parts = [];

  const trunk = new THREE.CylinderGeometry(variant ? 0.08 : 0.09, variant ? 0.24 : 0.28, 14.8, 7, 1, true);
  trunk.translate(0, 7.4, 0);
  parts.push(paint(trunk, 0x3a2b21, 0.2));

  const tiers = variant ? 8 : 10;
  const seg = variant ? 8 : 10;
  const slim = variant ? 0.84 : 1.0;
  const pos = [];
  const col = [];
  const idx = [];
  const cBase = new THREE.Color(0x1c4336);
  const cTip = new THREE.Color(0x4f7a68);
  const cSnow = new THREE.Color(0xb4cde2);
  const ca = new THREE.Color();
  const cb = new THREE.Color();

  for (let l = 0; l < tiers; l++) {
    const t = l / (tiers - 1);
    const yBase = 1.42 + t * 12.3;
    const R = ((1 - t * 0.86) * (1.85 + rng() * 0.32) + 0.1) * slim;
    const H = 2.75 - t * 1.12 + rng() * 0.35;
    const rot = rng() * Math.PI * 2;

    // верхушка яруса чуть светлее (её подсвечивает луна/фонари)
    ca.copy(cTip).lerp(cBase, 0.25 + rng() * 0.3);
    const apex = pos.length / 3;
    pos.push((rng() - 0.5) * 0.14, yBase + H, (rng() - 0.5) * 0.14);
    col.push(ca.r, ca.g, ca.b);

    // рваный «подол» яруса: радиус и высота кончиков ветвей слегка гуляют, края свисают
    const ring = pos.length / 3;
    for (let s = 0; s < seg; s++) {
      const a = rot + (s / seg) * Math.PI * 2 + (rng() - 0.5) * 0.25;
      const rr = R * (0.66 + rng() * 0.52);
      const yy = yBase - (rr / R) * 0.32 + (rng() - 0.5) * 0.36;
      pos.push(Math.cos(a) * rr, yy, Math.sin(a) * rr);
      cb.copy(cBase).lerp(cTip, rng() * 0.6);
      const snowRoll = rng();
      if (snowRoll < 0.42) cb.lerp(cSnow, 0.42 + rng() * 0.46); // снег на кончиках ветвей
      else if (snowRoll < 0.58) cb.multiplyScalar(0.84);
      col.push(cb.r, cb.g, cb.b);
    }
    for (let s = 0; s < seg; s++) idx.push(apex, ring + ((s + 1) % seg), ring + s);
  }

  const crown = new THREE.BufferGeometry();
  crown.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  crown.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  crown.setIndex(idx);
  crown.computeVertexNormals();
  parts.push(crown);

  return mergeGeometries(parts);
}

/** Указатель на развилке/перекрёстке: потемневший столб и две деревянные стрелки. */
function makeSignGeometry() {
  const parts = [];
  const post = new THREE.CylinderGeometry(0.042, 0.06, 2.35, 6);
  post.translate(0, 1.175, 0);
  parts.push(paint(post, 0x2b2019, 0.22));

  const board = (y, ry, len) => {
    const g1 = new THREE.BoxGeometry(len, 0.16, 0.036);
    paint(g1, 0x93683a, 0.14);
    const tipL = new THREE.ConeGeometry(0.112, 0.17, 4);
    tipL.rotateZ(Math.PI / 2);
    tipL.rotateY(0);
    paint(tipL, 0x93683a, 0.14);
    const tipR = new THREE.ConeGeometry(0.112, 0.17, 4);
    tipR.rotateZ(-Math.PI / 2);
    paint(tipR, 0x93683a, 0.14);
    const a = new THREE.Matrix4().makeRotationY(ry).setPosition(0, y, 0);
    const t1 = tipL.clone().applyMatrix4(a);
    g1.applyMatrix4(a);
    const t2 = tipR.clone().applyMatrix4(a);
    return [g1, t1, t2].map((g) => { g.computeVertexNormals(); return g; });
  };
  const arr = board(2.06, 0.0, 0.62).concat(board(2.25, 0.62, 0.5));
  for (const g of arr) parts.push(g);

  const snow = new THREE.SphereGeometry(0.1, 8, 5);
  snow.scale(1, 0.34, 1);
  snow.translate(0, 2.37, 0);
  paint(snow, 0xc4d6e8, 0.05);
  parts.push(snow);
  const out = mergeGeometries(parts);
  return out;
}

/** Заснеженный куст: несколько приплюснутых «шапок» хвои/можжевельника. */
function makeBushGeometry() {
  const parts = [];
  const rng = mulberry32(8181);
  const blobs = [
    [0, 0.4, 0, 0.55, 1],
    [0.36, 0.3, 0.14, 0.4, 1],
    [-0.32, 0.28, -0.12, 0.42, 0],
    [0.04, 0.26, -0.34, 0.36, 0],
  ];
  for (const [x, y, z, r, det] of blobs) {
    const g = new THREE.IcosahedronGeometry(r, det);
    g.scale(1.15, 0.78 + rng() * 0.2, 1.15);
    g.translate(x, y, z);
    paint(g, 0x1f3a33, 0.2);
    // припорошенные снегом макушки
    const ca = g.attributes.color;
    const pa = g.attributes.position;
    for (let i = 0; i < pa.count; i++) {
      if (pa.getY(i) > y + r * 0.18) {
        ca.setXYZ(i, 0.5, 0.6, 0.7);
      }
    }
    g.computeVertexNormals();
    parts.push(g);
  }
  return mergeGeometries(parts);
}

function makeRockGeometry() {
  let g = new THREE.DodecahedronGeometry(0.7, 0);
  g = g.index ? g.toNonIndexed() : g;
  g.scale(1.1, 0.68, 1);
  g.translate(0, 0.3, 0);
  paint(g, 0x565c66, 0.18);
  g.computeVertexNormals();
  return g;
}

/** Пучок сухой травы, пробивающейся из-под снега. */
function makeGrassGeometry() {
  const parts = [];
  const rng = mulberry32(555);
  for (let i = 0; i < 6; i++) {
    const h = 0.34 + rng() * 0.3;
    const g = new THREE.ConeGeometry(0.035, h, 3, 1);
    g.translate(0, h * 0.5, 0);
    g.rotateX((rng() - 0.5) * 0.75);
    g.rotateZ((rng() - 0.5) * 0.75);
    g.translate((rng() - 0.5) * 0.3, 0, (rng() - 0.5) * 0.3);
    paint(g, i % 2 ? 0xa3a679 : 0x777f5e, 0.15);
    parts.push(g);
  }
  return mergeGeometries(parts);
}

/** Лесной папоротник у кромки тропы: веер плоских листьев. */
function makeFernGeometry() {
  const parts = [];
  const rng = mulberry32(909);
  for (let i = 0; i < 7; i++) {
    const len = 0.5 + rng() * 0.3;
    const g = new THREE.ConeGeometry(0.09, len, 3, 1);
    g.scale(1, 1, 0.25);
    g.translate(0, len * 0.5, 0);
    g.rotateX(0.95 + rng() * 0.35);
    g.rotateY((i / 7) * Math.PI * 2 + rng() * 0.4);
    g.translate(0, 0.03, 0);
    paint(g, i % 2 ? 0x35664a : 0x457a52, 0.2);
    parts.push(g);
  }
  return mergeGeometries(parts);
}

/** Фонарный столб: тёмный шест, тёплое стекло и колпак. Красится вершинными цветами. */
function makeLanternGeometry() {
  const parts = [];
  const pole = new THREE.CylinderGeometry(0.03, 0.06, 2.95, 6);
  pole.translate(0, 1.475, 0);
  parts.push(paint(pole, 0x0c1016, 0.3));

  const collar = new THREE.CylinderGeometry(0.075, 0.055, 0.1, 6);
  collar.translate(0, 2.95, 0);
  parts.push(paint(collar, 0x141a22, 0.2));

  const glass = new THREE.CylinderGeometry(0.085, 0.07, 0.24, 6);
  glass.translate(0, 3.11, 0);
  parts.push(paint(glass, 0xffd9a0, 0.04));
  // стекло «светится»: поднимаем яркость выше 1, чтобы bloom подхватил ореол
  {
    const gp = parts[parts.length - 1];
    const gc = gp.attributes.color;
    for (let i = 0; i < gc.count; i++) gc.setXYZ(i, gc.getX(i) * 2.6, gc.getY(i) * 2.3, gc.getZ(i) * 1.9);
  }

  const cap = new THREE.ConeGeometry(0.14, 0.12, 6);
  cap.translate(0, 3.29, 0);
  parts.push(paint(cap, 0x0c1016, 0.2));

  return mergeGeometries(parts);
}

// ---------- процедурные текстуры ----------

function valueNoise2D(size, cells, seed) {
  const rng = mulberry32(seed);
  const g = new Float32Array(cells * cells);
  for (let i = 0; i < g.length; i++) g[i] = rng();
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const fy = (y / size) * cells;
    const y0 = Math.floor(fy);
    const ty = fy - y0;
    const sy = ty * ty * (3 - 2 * ty);
    const ya = y0 % cells;
    const yb = (y0 + 1) % cells;
    for (let x = 0; x < size; x++) {
      const fx = (x / size) * cells;
      const x0 = Math.floor(fx);
      const tx = fx - x0;
      const sx = tx * tx * (3 - 2 * tx);
      const xa = x0 % cells;
      const xb = (x0 + 1) % cells;
      const a = g[ya * cells + xa];
      const b = g[ya * cells + xb];
      const c = g[yb * cells + xa];
      const d = g[yb * cells + xb];
      out[y * size + x] = (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
    }
  }
  return out;
}

/** Бесшовная текстура земли: многослойный шум + крупинки гравия. */
function makeGroundTexture() {
  const S = 256;
  const n1 = valueNoise2D(S, 4, 101);
  const n2 = valueNoise2D(S, 8, 202);
  const n3 = valueNoise2D(S, 16, 303);
  const n4 = valueNoise2D(S, 32, 404);
  const n5 = valueNoise2D(S, 64, 505);
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');
  const img = ctx.createImageData(S, S);
  const rng = mulberry32(77);
  for (let i = 0; i < S * S; i++) {
    let v = 0.68 + (n1[i] - 0.5) * 0.3 + (n2[i] - 0.5) * 0.24 + (n3[i] - 0.5) * 0.16 + (n4[i] - 0.5) * 0.12 + (n5[i] - 0.5) * 0.16;
    if (rng() < 0.025) v += 0.1 * rng();
    const c = Math.round(clamp(v, 0.3, 1) * 255);
    img.data[i * 4] = c;
    img.data[i * 4 + 1] = c;
    img.data[i * 4 + 2] = c;
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(cv);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** Мягкое тёплое свечение для ореолов фонарей и снежинок. */
function makeGlowTexture() {
  const S = 128;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.18, 'rgba(255,244,220,0.9)');
  g.addColorStop(0.45, 'rgba(255,210,160,0.35)');
  g.addColorStop(0.8, 'rgba(255,190,130,0.06)');
  g.addColorStop(1, 'rgba(255,180,120,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Снежный настил тропы: пухлый снег, продавленные колеи шин и цепочки человеческих следов.
 *  Текстура 512×1024 тайлится вдоль тропы каждые 8 м (все следы построены на периодических
 *  функциях, поэтому стыков нет), а по ширине альфа плавно тает к обочине. */
function makeTrailSnowTexture() {
  const W = 512, H = 1024;
  const PX = 146.3;  // пикселей на метр поперёк (лента 3.5 м)
  const TAU = Math.PI * 2;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const c = cv.getContext('2d');
  const rng = mulberry32(20261221);
  const X = (x) => W / 2 + x * PX;

  // ---- 1. Снежная подушка во всю ширину колеи, тающая к обочине ----
  const g = c.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0.0, 'rgba(208,222,240,0)');
  g.addColorStop(0.07, 'rgba(212,226,244,0.58)');
  g.addColorStop(0.16, 'rgba(228,238,250,0.97)');
  g.addColorStop(0.5, 'rgba(238,245,253,1)');
  g.addColorStop(0.84, 'rgba(228,238,250,0.97)');
  g.addColorStop(0.93, 'rgba(212,226,244,0.58)');
  g.addColorStop(1.0, 'rgba(208,222,240,0)');
  c.fillStyle = g;
  c.fillRect(0, 0, W, H);

  // утоптанная середина чуть темнее и плотнее (снег слежался под шинами)
  const gm = c.createLinearGradient(X(-0.85), 0, X(0.85), 0);
  gm.addColorStop(0, 'rgba(128,150,180,0)');
  gm.addColorStop(0.5, 'rgba(128,150,180,0.3)');
  gm.addColorStop(1, 'rgba(128,150,180,0)');
  c.fillStyle = gm;
  c.fillRect(X(-0.85), 0, 1.7 * PX, H);

  // неоднородность снега: светлые бугры и синеватые тени (с переносом через край тайла)
  for (let i = 0; i < 180; i++) {
    const x = (rng() * 2 - 1) * 1.12;
    const y = rng() * H;
    const rx = 12 + rng() * 34;
    const ry = 10 + rng() * 30;
    const rot = rng() * 0.9 - 0.45;
    const light = rng() < 0.55;
    const col = light ? '246,251,255' : '132,154,186';
    const a = light ? 0.1 + rng() * 0.16 : 0.07 + rng() * 0.12;
    for (let k = -1; k <= 1; k++) {
      const cy = y + k * H;
      if (cy + ry < 0 || cy - ry > H) continue;
      c.fillStyle = 'rgba(' + col + ',' + a.toFixed(3) + ')';
      c.beginPath();
      c.ellipse(X(x), cy, rx, ry, rot, 0, TAU);
      c.fill();
    }
  }

  // ветровые надувы и ледяные корки: только светлые/голубоватые пятна, никакой земли
  for (let i = 0; i < 28; i++) {
    const x = (rng() * 2 - 1) * 0.95;
    const y = rng() * H;
    const rx = 14 + rng() * 30;
    const ry = 4 + rng() * 8;
    const a = 0.1 + rng() * 0.14;
    const col = rng() < 0.5 ? '248,252,255' : '176,196,222';
    for (let k = -1; k <= 1; k++) {
      const cy = y + k * H;
      if (cy + ry < 0 || cy - ry > H) continue;
      c.fillStyle = 'rgba(' + col + ',' + a.toFixed(3) + ')';
      c.beginPath();
      c.ellipse(X(x), cy, rx, ry, (rng() - 0.5) * 0.4, 0, TAU);
      c.fill();
    }
  }

  // ---- 2. Следы других велосипедов: узкие волнистые колеи шин ----
  const tracks = [
    { base: 0.14, amp: 0.15, f: 1, ph: 0.5, k2: 0.045, f2: 3, w: 0.052, a: 0.62, dash: [4, 3] },
    { base: -0.3, amp: 0.2, f: 2, ph: 2.1, k2: 0.03, f2: 1, w: 0.045, a: 0.4, dash: [3, 4] },
    { base: 0.44, amp: 0.13, f: 1, ph: 3.6, k2: 0.0, f2: 1, w: 0.042, a: 0.3, dash: null },
  ];
  c.lineCap = 'round';
  c.lineJoin = 'round';
  for (const t of tracks) {
    const path = new Path2D();
    for (let py = -10; py <= H + 10; py += 6) {
      const v = (py / H) * 8;
      const x = t.base + t.amp * Math.sin((TAU * t.f * v) / 8 + t.ph) + t.k2 * Math.sin((TAU * t.f2 * v) / 8 + t.ph * 1.7);
      if (py === -10) path.moveTo(X(x), py);
      else path.lineTo(X(x), py);
    }
    // снежный валик-бортик вдоль колеи (светлая приподнятая кромка)
    c.save();
    c.translate(t.w * PX * 0.78, 0);
    c.strokeStyle = 'rgba(250,253,255,' + (t.a * 0.42).toFixed(2) + ')';
    c.lineWidth = Math.max(2, t.w * PX * 0.42);
    c.stroke(path);
    c.restore();
    // мягкая голубая тень колеи
    c.strokeStyle = 'rgba(74,92,120,' + (t.a * 0.36).toFixed(2) + ')';
    c.lineWidth = t.w * PX * 1.9;
    c.stroke(path);
    // продавленная дорожка: слежавшийся снег, не земля
    c.strokeStyle = 'rgba(112,132,162,' + t.a + ')';
    c.lineWidth = t.w * PX;
    c.stroke(path);
    // насечки протектора
    if (t.dash) {
      c.setLineDash(t.dash);
      c.strokeStyle = 'rgba(68,86,114,' + (t.a * 0.8).toFixed(2) + ')';
      c.lineWidth = t.w * PX * 0.45;
      c.stroke(path);
      c.setLineDash([]);
    }
  }

  // ---- 3. Следы людей: цепочки ботинок с ритмичным шагом ----
  // След рисуется носком вверх по тайлу (+py = вперёд по ходу движения).
  function footprint(px, py, ang, len, alpha) {
    c.save();
    c.translate(px, py);
    c.rotate(ang);
    // светлый снежный валик вокруг следа
    c.strokeStyle = 'rgba(248,252,255,' + (alpha * 0.42).toFixed(2) + ')';
    c.lineWidth = 1.6;
    c.beginPath();
    c.ellipse(0, len * 0.2, len * 0.29, len * 0.62, 0, 0, TAU);
    c.stroke();
    // подошва: пятка, перемычка, носок — вдавленный голубоватый снег
    c.fillStyle = 'rgba(86,106,136,' + (alpha * 0.92).toFixed(2) + ')';
    c.beginPath();
    c.ellipse(0, -len * 0.18, len * 0.2, len * 0.25, 0, 0, TAU);
    c.fill();
    c.beginPath();
    c.ellipse(0, len * 0.62, len * 0.235, len * 0.33, 0, 0, TAU);
    c.fill();
    c.beginPath();
    c.ellipse(0, len * 0.38, len * 0.15, len * 0.3, 0, 0, TAU);
    c.fill();
    // тёмная сердцевина пятки и носка
    c.fillStyle = 'rgba(52,68,94,' + Math.min(1, alpha * 1.15).toFixed(2) + ')';
    c.beginPath();
    c.ellipse(0, -len * 0.18, len * 0.1, len * 0.13, 0, 0, TAU);
    c.fill();
    c.beginPath();
    c.ellipse(0, len * 0.66, len * 0.125, len * 0.16, 0, 0, TAU);
    c.fill();
    c.restore();
  }

  function footTrail(o) {
    const stride = 8 / o.steps;
    for (let i = 0; i < o.steps; i++) {
      const v = i * stride + o.phase;
      const xc = o.base + o.amp * Math.sin((TAU * v) / 8 + o.ph) + o.amp2 * Math.sin((TAU * 2 * v) / 8 + o.ph * 0.6);
      const side = i % 2 === 0 ? -1 : 1;
      const dxdv = o.amp * (TAU / 8) * Math.cos((TAU * v) / 8 + o.ph) +
        o.amp2 * (TAU * 2 / 8) * Math.cos((TAU * 2 * v) / 8 + o.ph * 0.6);
      const slope = Math.atan2(dxdv, 1);
      const ang = (o.reverse ? Math.PI : 0) - slope + side * 0.1 * (o.reverse ? -1 : 1);
      const py = ((v % 8) / 8) * H;
      const fx = xc + side * o.gap;
      for (let k = -1; k <= 1; k++) {
        const y = py + k * H;
        if (y < -50 || y > H + 50) continue;
        footprint(X(fx), y, ang, o.len, o.alpha);
      }
    }
  }

  // основной след: человек прошёл по тропе вперёд (шаг ~57 см)
  footTrail({ steps: 14, phase: 0.12, base: -0.08, amp: 0.3, amp2: 0.08, ph: 1.1, gap: 0.085, len: 37, alpha: 0.62 });
  // второй, более старый след — навстречу (шаг ~67 см)
  footTrail({ steps: 12, phase: 0.3, base: 0.36, amp: 0.2, amp2: 0.05, ph: 4.2, gap: 0.075, len: 34, alpha: 0.34, reverse: true });
  // третий, едва заметный — ближе к левой кромке
  footTrail({ steps: 10, phase: 0.55, base: -0.42, amp: 0.16, amp2: 0.06, ph: 2.7, gap: 0.09, len: 36, alpha: 0.22 });

  // ---- 4. Искры снежной крупы ----
  for (let i = 0; i < 420; i++) {
    const x = (rng() * 2 - 1) * 1.15;
    const y = rng() * H;
    c.fillStyle = 'rgba(255,255,255,' + (0.25 + rng() * 0.45).toFixed(2) + ')';
    c.fillRect(X(x), y, 1 + rng() * 1.4, 1 + rng() * 1.4);
  }

  const tex = new THREE.CanvasTexture(cv);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** Текстура замёрзшей реки: тёмно-синий лёд, полосы течения, трещины и снежные надувы. */
function makeRiverTexture() {
  const S = 512;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const c = cv.getContext('2d');
  const rng = mulberry32(7331);
  // фон: холодный тёмный лёд
  const g = c.createLinearGradient(0, 0, 0, S);
  g.addColorStop(0, '#1b3346');
  g.addColorStop(0.5, '#294b62');
  g.addColorStop(1, '#1b3346');
  c.fillStyle = g;
  c.fillRect(0, 0, S, S);
  // вытянутые вдоль течения полосы льда
  for (let i = 0; i < 90; i++) {
    const y = rng() * S;
    const h = 2 + rng() * 9;
    const a = 0.05 + rng() * 0.16;
    const col = rng() < 0.5 ? '150,200,230' : '10,24,36';
    c.fillStyle = 'rgba(' + col + ',' + a.toFixed(3) + ')';
    for (let k = -1; k <= 1; k++) c.fillRect(k * S, y, S, h);
  }
  // трещины
  c.lineCap = 'round';
  for (let i = 0; i < 26; i++) {
    let x = rng() * S, y = rng() * S;
    c.strokeStyle = 'rgba(190,225,245,' + (0.1 + rng() * 0.2).toFixed(2) + ')';
    c.lineWidth = 0.8 + rng() * 1.4;
    c.beginPath();
    c.moveTo(x, y);
    const n = 3 + Math.floor(rng() * 5);
    for (let j = 0; j < n; j++) {
      x += (rng() - 0.4) * 46;
      y += (rng() - 0.5) * 26;
      c.lineTo(x, y);
    }
    c.stroke();
  }
  // припорошенные снегом участки (с переносом через край)
  for (let i = 0; i < 42; i++) {
    const x = rng() * S, y = rng() * S, rx = 10 + rng() * 44, ry = 4 + rng() * 12;
    const a = 0.1 + rng() * 0.24;
    for (let k = -1; k <= 1; k++) {
      c.fillStyle = 'rgba(206,224,240,' + a.toFixed(3) + ')';
      c.beginPath();
      c.ellipse(x + k * S, y, rx, ry, 0, 0, Math.PI * 2);
      c.fill();
    }
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// ---------- поперечные профили земли ----------
// Частые колонки только там, где есть тропа, обочина и кочки (|offset| <= 5.2 м),
// дальше шаг растёт: так меш передаёт узкую колею и при этом остаётся лёгким.

const OFFSETS = (() => {
  const a = [];
  for (let o = -200; o < -48; o += 16) a.push(o);
  for (let o = -48; o < -18; o += 6) a.push(o);
  for (let o = -18; o < -5; o += 1.6) a.push(o);
  for (let o = -5; o < -2.6 - 1e-6; o += 0.6) a.push(o);
  for (let i = -20; i <= 20; i++) a.push(i * 0.13);
  for (let o = 3.2; o <= 5.01; o += 0.6) a.push(o);
  for (let o = 6.6; o <= 18.01; o += 1.6) a.push(o);
  for (let o = 24; o <= 48.01; o += 6) a.push(o);
  for (let o = 64; o <= 200.01; o += 16) a.push(o);
  return a;
})();

const ROWS = 81; // шаг 0.5 м по Z: трамплины и корни читаются без «граней»

// Палитры: ночной зимний лес и заснеженное поле.
// Полотно тропы (бывш. «земля») — слежавшийся снег/наст: даже если лента
// настила где-то чуть просвечивает, на дороге виден только снег, а не грунт.
const C_DIRT_F = new THREE.Color(0x8498b2);
const C_DIRT_D = new THREE.Color(0xb0c2d8);
const C_VERGE_F = new THREE.Color(0x3d5248);
const C_VERGE_D = new THREE.Color(0x7d8794);
const C_FLOOR_F = new THREE.Color(0x18262a);
const C_FLOOR_D = new THREE.Color(0xa9bbcf);
const C_SNOW_F = new THREE.Color(0xb2c6da);
const C_SNOW_D = new THREE.Color(0xd2e0ef);

const tmpA = new THREE.Color();
const tmpB = new THREE.Color();
const tmpC = new THREE.Color();
const tmpD = new THREE.Color();
const tmpOut = new THREE.Color();

/** Точка лежит на проезжей части (основная тропа, колеи развилки, поперечная тропа)
 *  или слишком близко к ней. margin — запас от кромки, extra — дополнительный запас
 *  (например, радиус кроны ели). */
function onRidingPath(x, z, margin, extra = 0) {
  // В зоне реки/моста и приземления за мега-мостом декор не ставим вообще:
  // берега и русло остаются чистыми, а на мосту и так тесно (перила, фонари).
  if (isBridgeClearing(z)) return true;
  const info = getTrailInfo(z);
  const off = x - info.center;
  const fw = info.forkW;
  if (fw < 0.04) {
    if (Math.abs(off) <= info.hw + info.sw + margin + extra) return true;
  } else {
    const k = smoothstep(0.2, 1.5, fw);
    const lhw = lerp(info.hw, LANE_HW, k), lsw = lerp(info.sw, LANE_SW, k);
    if (Math.abs(off) <= fw + lhw + lsw + margin + extra) return true;
  }
  // Боковые тропы-свороты: декор не ставим ни на полотно, ни на обочину,
  // плюс такой же запас TRAIL_VERGE, как у основной тропы — чтобы стволы и
  // валуны не стояли у самой кромки.
  const sp = getSidePathAt(x, z);
  if (sp && sp.dist <= sp.hw + sp.sw + margin + extra + TRAIL_VERGE) return true;
  return false;
}

// ---------- коллайдеры декора: стволы елей ----------
// Записываются при сборке чанка (кусты и валуны — чисто визуальные) и
// удаляются вместе с ним. Байк сталкивается именно со стволами, а не с
// невидимой стеной.
const chunkColliders = new Map();

/** Ближайшее препятствие, пересекающееся с кругом (x, z, radius), или null. */
export function collideAt(x, z, radius) {
  const reach = radius + 1.0;
  const c0 = Math.floor(-(z + reach) / CHUNK_LEN);
  const c1 = Math.floor(-(z - reach) / CHUNK_LEN);
  const a = Math.min(c0, c1), b = Math.max(c0, c1);
  for (let ci = a; ci <= b; ci++) {
    const list = chunkColliders.get(ci);
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const rr = c.r + radius;
      const dz = c.z - z;
      if (dz > rr || dz < -rr) continue;
      const dx = c.x - x;
      if (dx > rr || dx < -rr) continue;
      const d2 = dx * dx + dz * dz;
      if (d2 >= rr * rr) continue;
      const d = Math.sqrt(d2) || 1e-4;
      return {
        c,
        nx: (x - c.x) / d,
        nz: (z - c.z) / d,
        depth: rr - d,
        px: x,
        pz: z,
      };
    }
  }
  return null;
}

// ---------- мир ----------

export function createWorld(scene) {
  const groundTex = makeGroundTexture();
  const glowTex = makeGlowTexture();

  const spruceGeo = makeSpruceGeometry(0);
  const spruceGeo2 = makeSpruceGeometry(1);
  const bushGeo = makeBushGeometry();
  const rockGeo = makeRockGeometry();
  const grassGeo = makeGrassGeometry();
  const fernGeo = makeFernGeometry();
  const lanternGeo = makeLanternGeometry();
  const signGeo = makeSignGeometry();

  // Хвоя двусторонняя: ярусы видны и снизу, и сбоку.
  const spruceMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.93, metalness: 0, side: THREE.DoubleSide });
  const vegMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
  const lampMat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true });
  const groundMat = new THREE.MeshStandardMaterial({ vertexColors: true, map: groundTex, roughness: 0.96, metalness: 0 });
  // Снежный настил тропы: полупрозрачная лента поверх земли со следами шин и людей.
  const trailSnowTex = makeTrailSnowTexture();
  const trailSnowMat = new THREE.MeshStandardMaterial({
    map: trailSnowTex, transparent: true, depthWrite: false, roughness: 0.93, metalness: 0,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8,
  });

  // Замёрзшая река и деревянный мост: лёд с лёгким глянцем, брёвна и доски — матовые.
  const riverMat = new THREE.MeshStandardMaterial({
    map: makeRiverTexture(), color: 0xc2d6e6, roughness: 0.34, metalness: 0.12,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
  });
  const bridgeMat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.86, metalness: 0, side: THREE.DoubleSide,
  });

  // Биллиборд-ореол фонаря: яркое ядро + мягкое тёплое гало (аддитивное смешивание).
  const glowMat = new THREE.ShaderMaterial({
    uniforms: {},
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 mv = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        mv.xy += position.xy * vec2(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz));
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        float d = length(vUv - 0.5) * 2.0;
        float halo = pow(max(0.0, 1.0 - d), 3.0);
        float core = pow(max(0.0, 1.0 - d * 3.2), 2.0);
        vec3 col = vec3(1.0, 0.55, 0.24) * halo * 0.62 + vec3(1.0, 0.84, 0.6) * core * 1.65;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });

  const chunks = [];
  let nextIndex = -1;

  function buildGround(chunk) {
    const cols = OFFSETS.length;
    const verts = ROWS * cols;
    const positions = new Float32Array(verts * 3);
    const colors = new Float32Array(verts * 3);
    const uvs = new Float32Array(verts * 2);

    for (let r = 0; r < ROWS; r++) {
      const z = chunk.z0 - r * (CHUNK_LEN / (ROWS - 1));
      const info = getTrailInfo(z);
      for (let c = 0; c < cols; c++) {
        const off = OFFSETS[c];
        const x = info.center + off;
        const i = r * cols + c;

        positions[i * 3] = x;
        positions[i * 3 + 1] = groundHeightAt(x, z, info);
        positions[i * 3 + 2] = z;

        uvs[i * 2] = x * 0.4;
        uvs[i * 2 + 1] = z * 0.4;

        // ---- цвет: колея → обочина → подстилка/снег ----
        const u = Math.abs(off);
        const n = hash2(x * 0.53, z * 0.53);
        const n2 = hash2(x * 0.11 + 7.3, z * 0.11 + 3.1);
        const sf = snowMask(x, z);

        const dirt = tmpA.copy(C_DIRT_F).lerp(C_DIRT_D, info.blend);
        const verge = tmpB.copy(C_VERGE_F).lerp(C_VERGE_D, info.blend);
        const floor = tmpC.copy(C_FLOOR_F).lerp(C_FLOOR_D, info.blend);
        const snow = tmpD.copy(C_SNOW_F).lerp(C_SNOW_D, info.blend);

        const tPath = smoothstep(info.hw * 0.72, info.hw * 1.02, u);
        const tFloor = smoothstep(info.hw + info.sw * 0.3, info.hw + info.sw * 0.85, u);

        tmpOut.copy(dirt).lerp(verge, tPath).lerp(floor, tFloor);

        // Снег: сразу за утоптанным краем колеи лежит почти сплошной снежный борт
        // (в поле — тем более); на самой колее — слежавшийся наст в тон ленты.
        const snowEdge = lerp(0.55 + 0.3 * smoothstep(0.35, 0.7, sf), 0.94, info.blend);
        const snowAmt = lerp(snowEdge, 0.97, tFloor) *
          smoothstep(info.hw * 0.78, info.hw + 0.12, u);
        tmpOut.lerp(snow, Math.min(1, snowAmt));

        // Продавленная колея по центру тропы.
        const rut = 1 - Math.min(1, u / (info.hw * 0.62));
        tmpOut.multiplyScalar(1 - rut * 0.1 * (1 - tPath));

        // Мелкая пятнистость.
        tmpOut.multiplyScalar(0.9 + 0.2 * n + 0.08 * (n2 - 0.5));

        colors[i * 3] = tmpOut.r;
        colors[i * 3 + 1] = tmpOut.g;
        colors[i * 3 + 2] = tmpOut.b;
      }
    }

    const indices = new Uint32Array((ROWS - 1) * (cols - 1) * 6);
    let k = 0;
    for (let r = 0; r < ROWS - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const i = r * cols + c;
        indices[k++] = i;
        indices[k++] = i + 1;
        indices[k++] = i + cols;
        indices[k++] = i + 1;
        indices[k++] = i + cols + 1;
        indices[k++] = i + cols;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();

    const mesh = new THREE.Mesh(geo, groundMat);
    mesh.receiveShadow = true;
    return mesh;
  }

  // Лента снежного настила вдоль тропы: повторяет рельеф (включая кочки) и изгибы оси.
  const SNOW_W = 1.8;     // полуширина ленты, м (текстура тает к краю и там прозрачна)
  const SNOW_TILE = 8.0;  // метров тропы на один повтор текстуры
  const SNOW_COLS = 15;   // чаще колонки — лента не «проваливается» под землю на буграх
  const SNOW_STEP = 0.3;
  const SNOW_LIFT = 0.05; // приподнята над землёй, чтобы на выпуклых кочках не мигала

  function stripGeometry(rows) {
    // rows: массив { z, cx, half } — одна снежная полоса вдоль колеи/тропы.
    const nr = rows.length;
    const cols = SNOW_COLS;
    const pos = new Float32Array(nr * cols * 3);
    const uv = new Float32Array(nr * cols * 2);
    for (let r = 0; r < nr; r++) {
      const { z, cx, half } = rows[r];
      for (let c = 0; c < cols; c++) {
        const t = c / (cols - 1);
        const x = cx + (t * 2 - 1) * half;
        const i = r * cols + c;
        pos[i * 3] = x;
        pos[i * 3 + 1] = getHeight(x, z) + SNOW_LIFT;
        pos[i * 3 + 2] = z;
        uv[i * 2] = t;
        uv[i * 2 + 1] = -z / SNOW_TILE;
      }
    }
    const idx = new Uint32Array((nr - 1) * (cols - 1) * 6);
    let k = 0;
    for (let r = 0; r < nr - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const i = r * cols + c;
        idx[k++] = i; idx[k++] = i + 1; idx[k++] = i + cols;
        idx[k++] = i + 1; idx[k++] = i + cols + 1; idx[k++] = i + cols;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, trailSnowMat);
    mesh.receiveShadow = true;
    mesh.renderOrder = 1;
    return mesh;
  }

  // Лента снежного настила вдоль тропы и обеих колей развилки: повторяет рельеф (включая
  // кочки и изгибы), на развилке расходится на две узкие ленты вокруг «острова».
  function buildTrailSnow(chunk) {
    const group = new THREE.Group();
    const rows = Math.round(CHUNK_LEN / SNOW_STEP) + 1;
    const zRow = (r) => chunk.z0 - r * SNOW_STEP;
    const mode = new Uint8Array(rows);
    for (let r = 0; r < rows; r++) mode[r] = getForkW(zRow(r)) > 0.04 ? 1 : 0;

    const rowMain = (z) => ({ z, cx: getTrailCenter(z), half: SNOW_W });
    const rowLane = (z, side) => {
      const fw = getForkW(z);
      const k = smoothstep(0.2, 1.5, fw);
      return {
        z,
        cx: getTrailCenter(z) + side * fw,
        half: lerp(SNOW_W, LANE_HW + LANE_SW + 0.42, k),
      };
    };

    let r = 0;
    while (r < rows) {
      const m = mode[r];
      let e = r;
      while (e + 1 < rows && mode[e + 1] === m) e++;
      // соседние строки захватываем с нахлёстом, чтобы на стыке не было щели
      const a = Math.max(0, r - 1), b = Math.min(rows - 1, e + 1);
      if (m === 0) {
        const rowsArr = [];
        for (let i = a; i <= b; i++) rowsArr.push(rowMain(zRow(i)));
        group.add(stripGeometry(rowsArr));
      } else {
        for (const side of [-1, 1]) {
          const rowsArr = [];
          for (let i = a; i <= b; i++) rowsArr.push(rowLane(zRow(i), side));
          group.add(stripGeometry(rowsArr));
        }
      }
      r = e + 1;
    }

    // Боковые тропы-свороты перекрёстков: снежные ленты вдоль кривых Безье.
    // Каждый чанк рисует свой отрезок тропы; на стыках чанков строки ленты
    // совпадают по z, поэтому щелей нет.
    const kcMid = Math.round((-chunk.z0 - CHUNK_LEN * 0.5 - CROSS_FIRST) / CROSS_PERIOD);
    for (let k = Math.max(0, kcMid - 2); k <= kcMid + 2; k++) {
      for (const arm of crossArms(k)) {
        const pts = arm.pts;
        const zTop = pts[0].z, zBot = pts[pts.length - 1].z;
        if (zTop < chunk.z1 || zBot > chunk.z0) continue;
        const start = Math.min(zTop, chunk.z0);
        const end = Math.max(zBot, chunk.z1);
        if (start - end < 0.05) continue;
        const rowsArr = [];
        let z = start;
        for (;;) {
          const smp = armSampleAtZ(arm, z);
          // лента режется по z, поэтому на косом участке она шире в горизонтали
          const half = ARM_RIBBON_HALF / clamp(-smp.tz, 0.32, 1);
          rowsArr.push({ z, cx: smp.x, half });
          if (z <= end + 1e-4) break;
          z = Math.max(end, z - SNOW_STEP);
        }
        if (rowsArr.length >= 2) group.add(stripGeometry(rowsArr));
      }
    }
    return group;
  }

  // ---------- реки и мосты: геометрия ----------

  function addWoodBox(geos, w, h, d, x, y, z, ry, hex, jitter = 0.14) {
    const g = new THREE.BoxGeometry(w, h, d);
    if (ry) g.rotateY(ry);
    g.translate(x, y, z);
    paint(g, hex, jitter);
    g.computeVertexNormals();
    geos.push(g);
  }

  /** Ледяная лента реки поперёк тропы (в пределах чанка). */
  function makeRiverMesh(chunk, b) {
    const span = b.riverHalf + 3.4;
    const zTop = Math.min(chunk.z0, b.zc + span);
    const zBot = Math.max(chunk.z1, b.zc - span);
    if (zTop - zBot < 0.05) return null;
    const offs = [];
    for (let o = -240; o < -28; o += 18) offs.push(o);
    for (let o = -28; o < 28; o += 2.8) offs.push(o);
    for (let o = 28; o <= 240; o += 18) offs.push(o);
    const cols = offs.length;
    const x0 = getTrailCenter(b.zc);
    const nRows = Math.max(2, Math.ceil((zTop - zBot) / 3.0) + 1);
    const pos = new Float32Array(nRows * cols * 3);
    const uv = new Float32Array(nRows * cols * 2);
    for (let r = 0; r < nRows; r++) {
      const z = zTop - (r / (nRows - 1)) * (zTop - zBot);
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const x = x0 + offs[c];
        pos[i * 3] = x;
        pos[i * 3 + 1] = b.iceY;
        pos[i * 3 + 2] = z;
        uv[i * 2] = x / 16;
        uv[i * 2 + 1] = z / 16;
      }
    }
    const idx = new Uint32Array((nRows - 1) * (cols - 1) * 6);
    let k = 0;
    for (let r = 0; r < nRows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const i = r * cols + c;
        idx[k++] = i; idx[k++] = i + 1; idx[k++] = i + cols;
        idx[k++] = i + 1; idx[k++] = i + cols + 1; idx[k++] = i + cols;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, riverMat);
    mesh.receiveShadow = true;
    return mesh;
  }

  /** Дощатый настил моста: полоса со скруглённым профилем и чередованием досок. */
  function makeBridgeDeck(chunk, b) {
    const zTop = Math.min(chunk.z0, b.zA);
    const zBot = Math.max(chunk.z1, b.zB);
    if (zTop - zBot < 0.05) return null;
    const cols = 7;
    const nRows = Math.max(2, Math.ceil((zTop - zBot) / 0.55) + 1);
    const pos = new Float32Array(nRows * cols * 3);
    const col = new Float32Array(nRows * cols * 3);
    const cA = new THREE.Color(0x705033);
    const cB = new THREE.Color(0x563a25);
    const cTmp = new THREE.Color();
    for (let r = 0; r < nRows; r++) {
      const z = zTop - (r / (nRows - 1)) * (zTop - zBot);
      const cx = getTrailCenter(z);
      const dy = getBridgeDeckY(b, z);
      const board = Math.floor((b.zA - z) / 0.61);
      const shade = 0.84 + (hash1(board * 3.77 + b.k * 1.9) - 0.5) * 0.3;
      cTmp.copy((board & 1) ? cA : cB).multiplyScalar(shade);
      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1);
        const off = (u * 2 - 1) * b.halfW;
        const crown = 0.035 * (1 - (off / b.halfW) * (off / b.halfW));
        const i = r * cols + c;
        pos[i * 3] = cx + off;
        pos[i * 3 + 1] = dy + crown;
        pos[i * 3 + 2] = z;
        const strip = 1 - 0.06 * hash1(board * 1.3 + c * 2.1);
        col[i * 3] = cTmp.r * strip;
        col[i * 3 + 1] = cTmp.g * strip;
        col[i * 3 + 2] = cTmp.b * strip;
      }
    }
    const idx = new Uint32Array((nRows - 1) * (cols - 1) * 6);
    let k = 0;
    for (let r = 0; r < nRows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const i = r * cols + c;
        idx[k++] = i; idx[k++] = i + 1; idx[k++] = i + cols;
        idx[k++] = i + 1; idx[k++] = i + cols + 1; idx[k++] = i + cols;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, bridgeMat);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    return mesh;
  }

  /** Боковые фасции настила: доски видны сбоку как толщина моста. */
  function makeBridgeSides(chunk, b) {
    const zTop = Math.min(chunk.z0, b.zA);
    const zBot = Math.max(chunk.z1, b.zB);
    if (zTop - zBot < 0.05) return null;
    const nRows = Math.max(2, Math.ceil((zTop - zBot) / 0.6) + 1);
    const pos = [], col = [], idx = [];
    const base = new THREE.Color(0x3a2717);
    for (let r = 0; r < nRows; r++) {
      const z = zTop - (r / (nRows - 1)) * (zTop - zBot);
      const cx = getTrailCenter(z);
      const dy = getBridgeDeckY(b, z);
      const shade = 0.82 + 0.2 * hash1(r * 2.3 + b.k);
      for (const side of [-1, 1]) {
        const x = cx + side * (b.halfW + 0.02);
        pos.push(x, dy + 0.02, z, x, dy - 0.26, z);
        const c = base.clone().multiplyScalar(shade * (side < 0 ? 0.9 : 1));
        col.push(c.r, c.g, c.b, c.r * 0.78, c.g * 0.78, c.b * 0.78);
      }
    }
    for (let r = 0; r < nRows - 1; r++) {
      const a = r * 4, n = (r + 1) * 4;
      idx.push(a, a + 1, n, a + 1, n + 1, n);
      idx.push(a + 2, a + 3, n + 2, a + 3, n + 3, n + 2);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, bridgeMat);
    mesh.receiveShadow = true;
    return mesh;
  }

  /** Перила моста: столбики, поручни, средняя перекладина и опоры в русле. */
  function makeBridgeRails(chunk, b) {
    const span = b.zA - b.zB;
    const n = Math.max(2, Math.round(span / 2.1));
    const geos = [];
    const inChunk = (z) => z <= chunk.z0 + 1e-4 && z > chunk.z1 - 1e-4;
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const z = b.zA - (i / n) * span;
      const cx = getTrailCenter(z);
      const dy = getBridgeDeckY(b, z);
      pts.push({ z, cx, dy });
      if (!inChunk(z)) continue;
      for (const side of [-1, 1]) {
        const x = cx + side * (b.halfW - 0.08);
        addWoodBox(geos, 0.15, 1.3, 0.15, x, dy + 0.5, z, 0, 0x4e3622, 0.14);
        addWoodBox(geos, 0.2, 0.08, 0.2, x, dy + 1.18, z, 0, 0x3c2a1a, 0.1);
        // опора под настилом в русле реки
        if (Math.abs(z - b.zc) < b.riverHalf - 0.5) {
          const legH = Math.max(0.4, dy - b.iceY + 0.4);
          addWoodBox(geos, 0.2, legH, 0.2, cx + side * (b.halfW - 0.35), dy - legH * 0.5 - 0.1, z, 0, 0x332417, 0.12);
        }
      }
    }
    for (let i = 0; i < n; i++) {
      const A = pts[i], B = pts[i + 1];
      const midZ = (A.z + B.z) * 0.5;
      if (!inChunk(midZ)) continue;
      const dx = B.cx - A.cx, dz = B.z - A.z;
      const len = Math.hypot(dx, dz) + 0.04;
      const ry = Math.atan2(dx, dz);
      const my = (A.dy + B.dy) * 0.5;
      for (const side of [-1, 1]) {
        const mx = (A.cx + B.cx) * 0.5 + side * (b.halfW - 0.08);
        addWoodBox(geos, 0.11, 0.12, len, mx, my + 1.06, midZ, ry, 0x5c4028, 0.12);
        addWoodBox(geos, 0.07, 0.08, len, mx, my + 0.6, midZ, ry, 0x4a3422, 0.12);
        addWoodBox(geos, 0.15, 0.16, len, mx, my + 0.06, midZ, ry, 0x3b2a1a, 0.1);
      }
    }
    if (!geos.length) return null;
    const mesh = new THREE.Mesh(mergeGeometries(geos), bridgeMat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  }

  function buildBridgeFeature(chunk) {
    const group = new THREE.Group();
    let added = 0;
    // Обычные мосты и 300-метровые мега-мосты с трамплином на дальнем конце.
    for (const b of getBridgesInRange(chunk.z0 + 1, chunk.z1 - 1)) {
      const ice = makeRiverMesh(chunk, b);
      if (ice) { group.add(ice); added++; }
      const sides = makeBridgeSides(chunk, b);
      if (sides) { group.add(sides); added++; }
      const deck = makeBridgeDeck(chunk, b);
      if (deck) { group.add(deck); added++; }
      const rails = makeBridgeRails(chunk, b);
      if (rails) { group.add(rails); added++; }
    }
    return added ? group : null;
  }

  function makeInstanced(geometry, material, items, castShadow = true) {
    if (!items.length) return null;
    const mesh = new THREE.InstancedMesh(geometry, material, items.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    const e = new THREE.Euler();

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      p.set(it.x, it.y, it.z);
      e.set(it.rx || 0, it.ry || 0, it.rz || 0);
      q.setFromEuler(e);
      s.set(it.sx, it.sy, it.sz);
      m.compose(p, q, s);
      mesh.setMatrixAt(i, m);
      if (it.tint) mesh.setColorAt(i, it.tint);
    }

    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    return mesh;
  }

  function makeGlows(items) {
    if (!items.length) return null;
    const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), glowMat, items.length);
    const m = new THREE.Matrix4();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      m.makeScale(it.s, it.s, it.s);
      m.setPosition(it.x, it.y, it.z);
      mesh.setMatrixAt(i, m);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.frustumCulled = false;
    mesh.renderOrder = 5;
    return mesh;
  }

  function buildDecor(chunk) {
    const rng = mulberry32((chunk.index * 7919 + 13) >>> 0);
    const trees = [];
    const trees2 = [];
    const bushes = [];
    const rocks = [];
    const grass = [];
    const ferns = [];
    const posts = [];
    const signs = [];
    const glows = [];
    const cols = []; // коллайдеры: { kind, x, z, r }
    const inChunk = (z) => z <= chunk.z0 && z > chunk.z1;
    const treeTint = (b, frosted) => new THREE.Color(
      b * (0.86 + rng() * 0.14),
      b * (0.92 + rng() * 0.12) * (frosted ? 0.96 : 1.04),
      b * (frosted ? 1.08 : 0.95),
    );
    const pushTree = (x, y, z, s, sy, ry, tint, variant) => {
      (variant < 0.55 ? trees : trees2).push({ x, y: y - 0.3 * s, z, ry, sx: s, sy: s * sy, sz: s, tint });
      // хитбокс — только ствол, крона не мешает
      cols.push({ kind: 'tree', x, z, r: 0.15 * s + 0.05 });
    };

    for (const side of [-1, 1]) {
      // ---- Ели: плотная стена в лесу, рощи и группы в поле ----
      let placed = 0;
      for (let i = 0; i < 170 && placed < 112; i++) {
        const z = chunk.z0 - rng() * CHUNK_LEN;
        const blend = getBiomeBlend(z);
        const rv = rng();
        const s = 0.68 + rng() * 0.72;
        const info = getTrailInfo(z);
        if (rv < blend * 0.3) continue; // в поле часть елей уступает место полянам
        // Ствол стоит у самой кромки утоптанной обочины: крона может нависать,
        // но «ловит» райдера именно ствол, а не пустая полоса перед лесом.
        const start = info.hw + info.sw + TRAIL_VERGE + 0.15 + blend * 0.9 + s * 0.7;
        const off = start + Math.pow(rng(), 1.45) * Math.max(6, 40 - start);
        const x = info.center + side * off;
        const b = 0.72 + rng() * 0.5;
        const frosted = rng() < 0.3;
        const ry = rng() * Math.PI * 2, sy = 0.9 + rng() * 0.26, variant = rng();
        if (onRidingPath(x, z, 0.1, s * 0.45 + 0.05)) continue;
        pushTree(x, getHeight(x, z), z, s, sy, ry, treeTint(b, frosted), variant);
        placed++;
      }

      // ---- Рощи и одиночные ели в открытом поле (заметно гуще, чем раньше) ----
      const blendSide = getBiomeBlend(chunk.z0 - CHUNK_LEN * (0.25 + rng() * 0.5));
      const grove = Math.floor(blendSide * 30);
      for (let i = 0; i < grove; i++) {
        const z = chunk.z0 - rng() * CHUNK_LEN;
        const info = getTrailInfo(z);
        const s = 0.72 + rng() * 0.68;
        const off = info.hw + info.sw + 3.4 + Math.pow(rng(), 1.2) * 42;
        const x = info.center + side * off;
        const b = 0.72 + rng() * 0.42;
        const frosted = rng() < 0.36;
        const ry = rng() * Math.PI * 2, sy = 0.88 + rng() * 0.3, variant = rng();
        if (onRidingPath(x, z, 0.5, s * 0.8 + 0.3)) continue;
        pushTree(x, getHeight(x, z), z, s, sy, ry, treeTint(b, frosted), variant);
      }

      // ---- Дальняя линия леса на горизонте поля ----
      const farCount = Math.floor(getBiomeBlend(chunk.z0 - CHUNK_LEN * 0.5) * 26);
      for (let i = 0; i < farCount; i++) {
        const z = chunk.z0 - rng() * CHUNK_LEN;
        const info = getTrailInfo(z);
        const off = 40 + rng() * 90;
        const x = info.center + side * off;
        const s = 0.9 + rng() * 1.0;
        const b = 0.65 + rng() * 0.3;
        // лес не растёт прямо в русле/озере и на полосе приземления
        if (isBridgeClearing(z)) continue;
        pushTree(x, getHeight(x, z), z, s, 1, rng() * Math.PI * 2,
          new THREE.Color(b * 0.82, b * 0.9, b * 1.05), 0.4);
      }

      // ---- Кусты у кромки тропы ----
      for (let i = 0; i < 34; i++) {
        const z = chunk.z0 - rng() * CHUNK_LEN;
        const blend = getBiomeBlend(z);
        const rv = rng();
        const s = 0.42 + rng() * 0.55;
        const info = getTrailInfo(z);
        if (rv < 0.38 - blend * 0.08) continue;
        const off = info.hw + info.sw + 0.45 + TRAIL_VERGE * 0.25 + rng() * (1.7 + blend * 2.4 + 2.2 * blend);
        const x = info.center + side * off;
        const b = 0.72 + rng() * 0.4;
        const ry = rng() * Math.PI * 2;
        if (onRidingPath(x, z, 0.12)) continue;
        bushes.push({
          x, y: getHeight(x, z) - 0.08, z, ry,
          sx: s * (0.9 + rng() * 0.4), sy: s * (0.75 + rng() * 0.4), sz: s * (0.9 + rng() * 0.4),
          tint: new THREE.Color(b * 0.86, b, b * 1.02),
        });
      }

      // ---- Камни ----
      for (let i = 0; i < 13; i++) {
        const z = chunk.z0 - rng() * CHUNK_LEN;
        const blend = getBiomeBlend(z);
        const rv = rng();
        const s = 0.24 + rng() * 0.4;
        const info = getTrailInfo(z);
        if (rv < 0.42 - blend * 0.3) continue;
        const off = info.hw + info.sw + 0.45 + TRAIL_VERGE * 0.25 + rng() * (1.8 + blend * 1.6);
        const x = info.center + side * off;
        const b = 0.72 + rng() * 0.36;
        const ry = rng() * Math.PI * 2;
        if (onRidingPath(x, z, 0.12)) continue;
        rocks.push({
          x, y: getHeight(x, z) - 0.1, z, ry,
          sx: s, sy: s * (0.8 + rng() * 0.5), sz: s,
          tint: new THREE.Color(b * 0.92, b * 0.97, b * 1.05),
        });
      }
    }

    // ---- Сухая трава в поле и на опушке ----
    const blendMid = getBiomeBlend(chunk.z0 - CHUNK_LEN * 0.5);
    const grassCount = Math.floor(blendMid * 190);
    for (let i = 0; i < grassCount; i++) {
      const z = chunk.z0 - rng() * CHUNK_LEN;
      const info = getTrailInfo(z);
      const side = rng() < 0.5 ? -1 : 1;
      const off = info.hw + 0.15 + rng() * (info.sw + 9);
      const x = info.center + side * off;
      const s = 0.75 + rng() * 0.8;
      if (onRidingPath(x, z, 0.06)) continue;
      grass.push({ x, y: getHeight(x, z) - 0.04, z, ry: rng() * Math.PI * 2, sx: s, sy: s, sz: s });
    }

    // ---- Папоротники у самой тропы в лесу ----
    const fernCount = Math.floor((1 - blendMid * 0.7) * 52);
    for (let i = 0; i < fernCount; i++) {
      const z = chunk.z0 - rng() * CHUNK_LEN;
      const info = getTrailInfo(z);
      const side = rng() < 0.5 ? -1 : 1;
      const off = info.hw + info.sw * 0.45 + 0.35 + rng() * 2.3;
      const x = info.center + side * off;
      const s = 0.5 + rng() * 0.38;
      if (onRidingPath(x, z, 0.05)) continue;
      ferns.push({ x, y: getHeight(x, z) - 0.02, z, ry: rng() * Math.PI * 2, sx: s, sy: s * (0.85 + rng() * 0.3), sz: s });
    }

    // ---- Придорожные препятствия у самой кромки: валуны, кусты, молодые ели ----
    {
      const n0 = Math.floor((-chunk.z0 - OBST_FIRST) / OBST_STEP) - 1;
      const n1 = Math.ceil((-chunk.z1 - OBST_FIRST) / OBST_STEP) + 1;
      for (let n = n0; n <= n1; n++) {
        const o = getObstacleAt(n);
        if (!o || o.skip || !inChunk(o.z)) continue;
        const b = o.tint;
        if (o.kind === 'rock') {
          rocks.push({
            x: o.x, y: o.ground - 0.14, z: o.z, ry: o.ry,
            sx: o.size * 1.18, sy: o.size * (0.82 + hash1(n * 1.7) * 0.34), sz: o.size * 1.04,
            tint: new THREE.Color(b * 0.95, b, b * 1.08),
          });
        } else if (o.kind === 'bush') {
          bushes.push({
            x: o.x, y: o.ground - 0.08, z: o.z, ry: o.ry,
            sx: o.size * 1.12, sy: o.size * 0.96, sz: o.size * 1.06,
            tint: new THREE.Color(b * 0.86, b, b * 1.02),
          });
        } else {
          const s = o.size;
          trees.push({
            x: o.x, y: o.ground - 0.3 * s, z: o.z, ry: o.ry, sx: s, sy: s * 1.03, sz: s,
            tint: new THREE.Color(b * 0.86, b * 0.96, b * 1.06),
          });
        }
      }
    }

    // ---- Развилки: «остров» между колеями (ель, кусты, камни) и указатель ----
    const kf0 = Math.max(0, Math.floor((-chunk.z1 - FORK_FIRST) / FORK_PERIOD) - 1);
    const kf1 = Math.max(0, Math.ceil((-chunk.z0 - FORK_FIRST) / FORK_PERIOD) + 1);
    for (let k = kf0; k <= kf1; k++) {
      const zF = -(FORK_FIRST + k * FORK_PERIOD);
      const fr = mulberry32((k * 4471 + 91) >>> 0);
      const items = [
        // [t (доля половины развилки от центра), доля от середины острова, вид, размер]
        [0.07, 0.0, 'tree', 0.62],
        [-0.3, 0.0, 'tree', 0.5],
        [0.3, -0.25, 'bush', 0.66],
        [-0.12, 0.35, 'bush', 0.56],
        [0.22, 0.5, 'rock', 0.52],
        [-0.2, -0.5, 'rock', 0.46],
        [0.38, -0.15, 'bush', 0.54],
        [-0.38, 0.25, 'rock', 0.44],
      ];
      for (const [t, frac, kind, s0] of items) {
        const z = zF - t * FORK_HALF;
        if (!inChunk(z)) continue;
        const fw = getForkW(z);
        const kk = smoothstep(0.2, 1.5, fw);
        const inner = fw - lerp(HW_FOREST, LANE_HW, kk) - lerp(SW_FOREST, LANE_SW, kk);
        const s = s0 * (0.9 + fr() * 0.2);
        // ели — по ширине кроны, кусты и камни — по своему радиусу
        if (inner < (kind === 'tree' ? 1.62 * s : 0.5 * s + 0.1)) continue;
        const x = getTrailCenter(z) + frac * inner;
        const y = getHeight(x, z);
        const b = 0.78 + fr() * 0.32;
        const ry = fr() * Math.PI * 2;
        if (kind === 'tree') {
          pushTree(x, y, z, s, 1.05, ry, new THREE.Color(b * 0.86, b * 0.97, b * 1.07), fr());
        } else if (kind === 'bush') {
          bushes.push({ x, y: y - 0.08, z, ry, sx: s * 1.05, sy: s * 0.92, sz: s, tint: new THREE.Color(b * 0.86, b, b * 1.02) });
        } else {
          rocks.push({ x, y: y - 0.1, z, ry, sx: s, sy: s * 0.86, sz: s, tint: new THREE.Color(b * 0.95, b, b * 1.08) });
        }
      }
      const ex = forkExtras(k);
      if (ex.sign && inChunk(ex.sign.z)) {
        signs.push({ x: ex.sign.x, y: ex.sign.ground - 0.05, z: ex.sign.z, ry: ex.sign.ry, sx: 1, sy: 1, sz: 1 });
      }
    }

    // ---- Фонари: обычные вдоль тропы и дополнительные на развилках/перекрёстках ----
    const addLamp = (L) => {
      if (!inChunk(L.z)) return;
      posts.push({ x: L.x, y: L.ground - 0.06, z: L.z, ry: rng() * Math.PI * 2, sx: 1, sy: 1, sz: 1 });
      const gy = L.ground + 3.1;
      glows.push({ x: L.x, y: gy, z: L.z, s: 6.8 });
      glows.push({ x: L.x, y: gy, z: L.z, s: 1.05 });
    };
    const li0 = Math.floor(-chunk.z1 / LANTERN_SPACING) - 1;
    const li1 = Math.ceil(-chunk.z0 / LANTERN_SPACING) + 1;
    for (let li = li0; li <= li1; li++) {
      const L = getLantern(li);
      if (L.z <= chunk.z0 && L.z > chunk.z1) addLamp(L); // ровно один чанк на фонарь
    }
    for (let k = kf0; k <= kf1; k++) for (const L of forkExtras(k).lamps) addLamp(L);
    const kc0 = Math.max(0, Math.floor((-chunk.z1 - CROSS_FIRST) / CROSS_PERIOD) - 1);
    const kc1 = Math.max(0, Math.ceil((-chunk.z0 - CROSS_FIRST) / CROSS_PERIOD) + 1);
    for (let k = kc0; k <= kc1; k++) {
      const ex = crossExtras(k);
      for (const L of ex.lamps) addLamp(L);
      if (ex.sign && inChunk(ex.sign.z)) {
        signs.push({ x: ex.sign.x, y: ex.sign.ground - 0.05, z: ex.sign.z, ry: ex.sign.ry, sx: 1, sy: 1, sz: 1 });
      }
    }
    for (const b of getBridgesInRange(chunk.z0 + 1, chunk.z1 - 1)) {
      for (const L of bridgeExtras(b.id).lamps) addLamp(L);
    }

    // Коллайдеры декора: только стволы елей (они добавляются в pushTree).
    // Кусты и камни — чисто визуальные: сквозь них можно проехать, чтобы
    // не собирать случайные аварии на каждом шагу.
    chunkColliders.set(chunk.index, cols);

    const group = new THREE.Group();
    const add = (mesh) => { if (mesh) group.add(mesh); };
    add(makeInstanced(spruceGeo, spruceMat, trees, true));
    add(makeInstanced(spruceGeo2, spruceMat, trees2, true));
    add(makeInstanced(bushGeo, vegMat, bushes, true));
    add(makeInstanced(rockGeo, vegMat, rocks, true));
    add(makeInstanced(grassGeo, vegMat, grass, false));
    add(makeInstanced(fernGeo, vegMat, ferns, false));
    add(makeInstanced(lanternGeo, lampMat, posts, false));
    add(makeInstanced(signGeo, vegMat, signs, false));
    add(makeGlows(glows));
    return group;
  }

  function build(index) {
    const z0 = -index * CHUNK_LEN;
    const chunk = {
      index,
      z0,
      z1: z0 - CHUNK_LEN,
      group: new THREE.Group(),
      ground: null,
      snow: null,
    };

    chunk.ground = buildGround(chunk);
    chunk.snow = buildTrailSnow(chunk);
    chunk.group.add(chunk.ground);
    chunk.group.add(chunk.snow);
    const bridge = buildBridgeFeature(chunk);
    if (bridge) chunk.group.add(bridge);
    chunk.group.add(buildDecor(chunk));
    scene.add(chunk.group);
    chunks.push(chunk);
  }

  function removeChunk(chunk) {
    scene.remove(chunk.group);
    chunk.group.traverse((o) => {
      if (o.isInstancedMesh) o.dispose();
      else if (o.isMesh && o.geometry && o !== chunk.ground) o.geometry.dispose();
    });
    chunk.ground.geometry.dispose();
    chunkColliders.delete(chunk.index);
    const i = chunks.indexOf(chunk);
    if (i >= 0) chunks.splice(i, 1);
  }

  function update(z, maxBuild = 2) {
    let built = 0;
    while (built < maxBuild) {
      const last = chunks[chunks.length - 1];
      const lastZ1 = last ? last.z1 : 0;
      if (lastZ1 > z - AHEAD * CHUNK_LEN) build(nextIndex++);
      else break;
      built++;
    }

    while (chunks.length) {
      const c = chunks[0];
      if (c.z1 > z + BEHIND * CHUNK_LEN) removeChunk(c);
      else break;
    }
  }

  function reset() {
    while (chunks.length) removeChunk(chunks[0]);
    chunkColliders.clear();
    nextIndex = -1;
  }

  // Режим «Тихий вечер» (Lo-Fi): шире тропа и мягче рельеф; кэши сбрасываются.
  return {
    update, reset, chunks, setCalmMode, isCalmMode,
    /** Отладочный доступ ко всем коллайдерам построенных чанков (для автотестов). */
    colliders: () => {
      const out = [];
      for (const list of chunkColliders.values()) for (const c of list) out.push(c);
      return out;
    },
  };
}





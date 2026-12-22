// world.js — бесконечный мир: узкая лесная тропа, связные участки рельефа (кочки, корни,
// трамплины), биомы (ночной северный лес → заснеженное поле), ели, кусты, камни, фонари.
// Вся геометрия процедурная и детерминированная: высота рельефа в физике и в меше совпадает.

import * as THREE from 'three';

export const CHUNK_LEN = 40; // длина одного куска мира по Z

const AHEAD = 10;  // сколько чанков держим впереди
const BEHIND = 2;  // и позади

// Узкая пешеходная тропа (singletrack): полная ширина ~2.1 м в лесу и ~2.6 м на поле.
const HW_FOREST = 1.05, HW_FIELD = 1.3;
const SW_FOREST = 0.75, SW_FIELD = 1.5; // обочина: мох, корни, трава
// Утоптанная кромка за обочиной: по ней ещё можно ехать, и именно у её края
// стоят стволы. Так «хитбокс» дерева — это сам ствол, а не невидимая стена.
export const TRAIL_VERGE = 0.5;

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
//      характер: плавный широкий вираж, резкий короткий «крюк», S-шикана или почти
//      прямой пролёт. Сдвиг — гладкая S-образная функция, поэтому тропа и её наклон
//      непрерывны, а мир, физика и камера пользуются одной и той же формулой.
const BEND_GAP = 76;
const bendCache = new Map();

function bendSlot(b) {
  let list = bendCache.get(b);
  if (list) return list;
  const rng = mulberry32((Math.imul(b + 11, 2246822519) ^ 0x51ed270b) >>> 0);
  list = [];
  const add = (sc, lh, a, side) => list.push({ sc, lh, a, side });
  if (b === 1) {
    // тёплый старт: первые ~100 м без резких поворотов, только мягкий вираж
    add(76 + 38, 22, 3.4, 1);
  } else if (b >= 2) {
    const r = rng();
    const side = rng() < 0.5 ? 1 : -1;
    const c0 = b * BEND_GAP + 38;
    if (r < 0.42) {
      // плавный широкий вираж
      const lh = 17 + rng() * 7;
      add(c0 + (rng() - 0.5) * 6, lh, 6.0 + rng() * 3.0, side);
    } else if (r < 0.7) {
      // резкий крюк: требует сбросить скорость или пройти в заносе
      const lh = 7.5 + rng() * 3.5;
      const ang = 3.4 + rng() * 1.4;
      add(c0 + (rng() - 0.5) * 4, lh, ang, side);
    } else if (r < 0.86) {
      // шикана: перегиб в одну сторону и сразу в другую
      const lh = 4.8 + rng() * 1.4;
      const a = 2.2 + rng() * 0.9;
      const cc = c0 + (rng() - 0.5) * 8;
      add(cc - lh * 0.96, lh, a, side);
      add(cc + lh * 1.04, lh, a, -side);
    } else {
      // редкий почти прямой пролёт с лёгким изгибом
      add(c0, 28, 1.4 + rng() * 0.9, side);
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
          const u = (t + 1) * 0.5;
          c += o.side * o.a * (u * u * (3 - 2 * u)); // smoothstep: нулевой наклон на краях
        }
      }
    }
  }
  return c;
}

// ---- развилки: тропа расходится на две узкие колеи, между ними «остров» с елью,
//      камнями, кустами и указателем; через 2*FORK_HALF метров колеи сходятся.
export const FORK_FIRST = 260;
export const FORK_PERIOD = 360;
const FORK_HALF = 25;
const FORK_W = 2.62;
const LANE_HW = 0.74;
const LANE_SW = 0.4;

/** Полуширина раздвоения в точке z (0 — обычная одиночная тропа). */
export function getForkW(z) {
  const s = -z;
  if (s < FORK_FIRST - FORK_HALF) return 0;
  const k = Math.round((s - FORK_FIRST) / FORK_PERIOD);
  if (k < 0) return 0;
  const t = (s - (FORK_FIRST + k * FORK_PERIOD)) / FORK_HALF;
  if (t <= -1 || t >= 1) return 0;
  return FORK_W * (0.5 + 0.5 * Math.cos(Math.PI * t));
}

// ---- перекрёстки: поперечная снежная тропа пересекает основную под углом.
export const CROSS_FIRST = 440;
export const CROSS_PERIOD = 360;
const CROSS_HALF = 20;
const CROSS_HW = 1.05;
const CROSS_WIDEN = 0.42;

const crossCache = new Map();
/** Описание перекрёстка № k (0 — первый). */
export function getCrossFeature(k) {
  if (k < 0) return null;
  let f = crossCache.get(k);
  if (f) return f;
  const r1 = hash1(k * 7.31 + 1.9);
  const r2 = hash1(k * 4.17 + 5.2);
  const r3 = hash1(k * 9.73 + 3.3);
  const sX = CROSS_FIRST + k * CROSS_PERIOD;
  const zX = -sX;
  const cx = getTrailCenter(zX);
  // поперечная тропа идёт почти поперёк, с диагональным наклоном 20–48°
  const ang = (r1 < 0.5 ? -1 : 1) * (0.35 + r2 * 0.5);
  const dirx = Math.cos(ang), dirz = Math.sin(ang);
  const nx = -dirz, nz = dirx;
  f = { k, sX, zX, cx, ang, dirx, dirz, nx, nz, half: CROSS_HALF, hw: CROSS_HW, seed: r3 };
  crossCache.set(k, f);
  if (crossCache.size > 48) crossCache.clear();
  return f;
}

function crossWidenAt(z) {
  const s = -z;
  if (s < CROSS_FIRST - 8) return 0;
  const k = Math.round((s - CROSS_FIRST) / CROSS_PERIOD);
  if (k < 0) return 0;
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
  return {
    blend,
    center: getTrailCenter(z),
    hw: lerp(HW_FOREST, HW_FIELD, blend) + CROSS_WIDEN * cw,
    sw: lerp(SW_FOREST, SW_FIELD, blend) + 0.28 * cw,
    forkW,
    crossK: cw,
  };
}

/** Колея, в которой едет райдер: на развилке — выбранная из двух, иначе обычная тропа. */
export function getLaneInfo(z, x) {
  const info = getTrailInfo(z);
  const fw = info.forkW;
  if (fw < 0.02) return { info, center: info.center, hw: info.hw, sw: info.sw, forkW: 0, sign: 0 };
  const k = smoothstep(0.2, 1.5, fw);
  const hw = lerp(info.hw, LANE_HW, k);
  const sw = lerp(info.sw, LANE_SW, k);
  const offBase = x - info.center;
  const sign = offBase >= 0 ? 1 : -1;
  return { info, center: info.center + sign * fw, hw, sw, forkW: fw, sign };
}

/** Центр выбранной колеи в точке впереди (для камеры): laneSign ∈ [-1, 1]. */
export function getRideCenter(z, laneSign) {
  return getTrailCenter(z) + (laneSign || 0) * getForkW(z);
}

/** Насколько райдер выбрал левую/правую колею развилки (для взгляда камеры). */
export function getLaneSignAt(z, x) {
  const fw = getForkW(z);
  if (fw < 0.04) return 0;
  const o = (x - getTrailCenter(z)) / Math.max(0.9, fw * 0.62);
  return clamp(o, -1, 1);
}

// ---------- фонари вдоль тропы ----------

export const LANTERN_SPACING = 20; // фонарь каждые ~20 м, стороны чередуются

/** Детерминированное описание фонаря по номеру i (используют и мир, и источник света). */
export function getLantern(i) {
  const r1 = hash1(i * 3.71 + 0.11);
  const r2 = hash1(i * 7.13 + 2.7);
  const r3 = hash1(i * 5.31 + 4.2);
  const z = -(i + 0.12 + r1 * 0.62) * LANTERN_SPACING;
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
  const lamps = [];
  for (const t of [-0.25, 0.25]) {
    const z = zF - t * FORK_HALF;
    const x = getTrailCenter(z);
    lamps.push(makeLanternDesc(-(1000 + k * 10 + lamps.length), x, z,
      2.82 + hash1(k * 3.3 + t) * 0.2, hash1(k * 5.1 + t * 7.0) * 40));
  }
  const zs = zF + 0.43 * FORK_HALF;
  const sign = { x: getTrailCenter(zs), z: zs, ry: 0.3, kind: 'fork' };
  e = { lamps, sign };
  extraCache.set(key, e);
  return e;
}

function crossExtras(k) {
  const key = 'c' + k;
  let e = extraCache.get(key);
  if (e) return e;
  const f = getCrossFeature(k);
  const lamps = [];
  const lampAt = (along, perp, idx) => {
    const x = f.cx + f.dirx * along + f.nx * perp;
    const z = f.zX + f.dirz * along + f.nz * perp;
    lamps.push(makeLanternDesc(-(2000 + k * 10 + idx), x, z,
      2.86 + hash1(k * 4.7 + idx) * 0.18, hash1(k * 6.9 + idx * 3.3) * 40));
  };
  lampAt(2.5, -2.15, 0);
  lampAt(-2.5, 2.15, 1);
  const sx = f.cx - f.dirx * 3.4 + f.nx * 2.3;
  const sz = f.zX - f.dirz * 3.4 + f.nz * 2.3;
  e = { lamps, sign: { x: sx, z: sz, ry: -f.ang, kind: 'cross' } };
  extraCache.set(key, e);
  if (extraCache.size > 64) extraCache.clear();
  return e;
}

/** Дополнительные тёплые фонари у развилок и перекрёстков рядом с z (для пула света). */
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
  return out;
}

// ---------- придорожные препятствия у самой кромки ----------
// Валуны, кусты и молодые ели стоят вплотную к стене леса; физика по ним определяет,
// во что именно врезался райдер (камень, куст или сосна).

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
  // на развилках и перекрёстках придорожные препятствия не ставим (там свои)
  const skip = info.forkW > 0.04 || info.crossK > 0.12;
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
const sectionCache = new Map();

function sectionType(k) {
  if (k <= 0) return 'flow'; // тёплый старт: первые ~84 м почти ровные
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

  // Добавить бугор: (zc, off, rx, rz, h, sharp). sharp=2 — пологий, 1.55–1.75 — резкий.
  const add = (zc, off, rx, rz, h, sharp = 2) => {
    zc = clamp(zc, zFar + 6, zNear - 6);
    bumps.push({ xc: getTrailCenter(zc) + off, zc, rx, rz, h, sharp });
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

function heightAt(x, z, info) {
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
  g.addColorStop(0.0, 'rgba(214,226,240,0)');
  g.addColorStop(0.07, 'rgba(214,226,240,0.55)');
  g.addColorStop(0.17, 'rgba(220,231,244,0.94)');
  g.addColorStop(0.5, 'rgba(226,236,247,0.95)');
  g.addColorStop(0.83, 'rgba(220,231,244,0.94)');
  g.addColorStop(0.93, 'rgba(214,226,240,0.55)');
  g.addColorStop(1.0, 'rgba(214,226,240,0)');
  c.fillStyle = g;
  c.fillRect(0, 0, W, H);

  // утоптанная середина чуть темнее и плотнее
  const gm = c.createLinearGradient(X(-0.78), 0, X(0.78), 0);
  gm.addColorStop(0, 'rgba(146,160,180,0)');
  gm.addColorStop(0.5, 'rgba(146,160,180,0.32)');
  gm.addColorStop(1, 'rgba(146,160,180,0)');
  c.fillStyle = gm;
  c.fillRect(X(-0.78), 0, 1.56 * PX, H);

  // неоднородность снега: светлые бугры и синеватые тени (с переносом через край тайла)
  for (let i = 0; i < 180; i++) {
    const x = (rng() * 2 - 1) * 1.12;
    const y = rng() * H;
    const rx = 12 + rng() * 34;
    const ry = 10 + rng() * 30;
    const rot = rng() * 0.9 - 0.45;
    const light = rng() < 0.5;
    const col = light ? '236,243,252' : '162,178,200';
    const a = light ? 0.1 + rng() * 0.16 : 0.08 + rng() * 0.14;
    for (let k = -1; k <= 1; k++) {
      const cy = y + k * H;
      if (cy + ry < 0 || cy - ry > H) continue;
      c.fillStyle = 'rgba(' + col + ',' + a.toFixed(3) + ')';
      c.beginPath();
      c.ellipse(X(x), cy, rx, ry, rot, 0, TAU);
      c.fill();
    }
  }

  // проталины/плотный снег с проступающей землёй ближе к середине колеи
  for (let i = 0; i < 22; i++) {
    const x = (rng() * 2 - 1) * 0.5;
    const y = rng() * H;
    const rx = 16 + rng() * 34;
    const ry = 5 + rng() * 9;
    const a = 0.16 + rng() * 0.2;
    for (let k = -1; k <= 1; k++) {
      const cy = y + k * H;
      if (cy + ry < 0 || cy - ry > H) continue;
      c.fillStyle = 'rgba(104,88,74,' + a.toFixed(3) + ')';
      c.beginPath();
      c.ellipse(X(x), cy, rx, ry, (rng() - 0.5) * 0.5, 0, TAU);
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
    // мягкая тень колеи
    c.strokeStyle = 'rgba(66,72,90,' + (t.a * 0.32).toFixed(2) + ')';
    c.lineWidth = t.w * PX * 1.9;
    c.stroke(path);
    // тёмная продавленная дорожка
    c.strokeStyle = 'rgba(46,40,38,' + t.a + ')';
    c.lineWidth = t.w * PX;
    c.stroke(path);
    // насечки протектора
    if (t.dash) {
      c.setLineDash(t.dash);
      c.strokeStyle = 'rgba(20,16,15,' + (t.a * 0.85).toFixed(2) + ')';
      c.lineWidth = t.w * PX * 0.5;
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
    c.strokeStyle = 'rgba(244,249,255,' + (alpha * 0.34).toFixed(2) + ')';
    c.lineWidth = 1.6;
    c.beginPath();
    c.ellipse(0, len * 0.2, len * 0.29, len * 0.62, 0, 0, TAU);
    c.stroke();
    // подошва: пятка, перемычка, носок
    c.fillStyle = 'rgba(44,37,33,' + alpha + ')';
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
    c.fillStyle = 'rgba(24,19,17,' + Math.min(1, alpha * 1.2).toFixed(2) + ')';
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
const C_DIRT_F = new THREE.Color(0x6d5846);
const C_DIRT_D = new THREE.Color(0x7c6853);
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
  const s = -z;
  const kc = Math.round((s - CROSS_FIRST) / CROSS_PERIOD);
  if (kc >= 0) {
    const d = s - (CROSS_FIRST + kc * CROSS_PERIOD);
    if (Math.abs(d) < CROSS_HALF + 8 + extra) {
      const f = getCrossFeature(kc);
      const dx = x - f.cx, dz = z - f.zX;
      const along = dx * f.dirx + dz * f.dirz;
      const perp = Math.abs(-dx * f.dirz + dz * f.dirx);
      if (Math.abs(along) <= f.half + margin + extra && perp <= f.hw * 1.7 + margin + extra) return true;
    }
  }
  return false;
}

// ---------- коллайдеры декора: стволы елей, кусты, валуны ----------
// Записываются при сборке чанка и удаляются вместе с ним. Байк сталкивается
// именно с этими объектами (реальные стволы/камни), а не с невидимой стеной.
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
    map: trailSnowTex, transparent: true, depthWrite: false, roughness: 0.94, metalness: 0,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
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
        positions[i * 3 + 1] = heightAt(x, z, info);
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
        // (в поле — тем более), а на колее снега нет — тропа читается тёмной лентой.
        const snowEdge = lerp(0.35 + 0.4 * smoothstep(0.35, 0.7, sf), 0.92, info.blend);
        const snowAmt = lerp(snowEdge, 0.95, tFloor) *
          smoothstep(info.hw * 0.9, info.hw + 0.22, u);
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
  const SNOW_W = 1.75;    // полуширина ленты, м (текстура тает к краю и там прозрачна)
  const SNOW_TILE = 8.0;  // метров тропы на один повтор текстуры
  const SNOW_COLS = 11;
  const SNOW_STEP = 0.35;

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
        pos[i * 3 + 1] = getHeight(x, z) + 0.024;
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

    // Поперечные тропы перекрёстков, попадающие в этот чанк.
    const kc = Math.round((-chunk.z0 - CHUNK_LEN * 0.5 - CROSS_FIRST) / CROSS_PERIOD);
    for (let k = Math.max(0, kc - 1); k <= kc + 1; k++) {
      const f = getCrossFeature(k);
      const zSpan = f.half * Math.abs(f.dirz) + 2.2;
      if (f.zX + zSpan < chunk.z1 || f.zX - zSpan > chunk.z0) continue;
      const steps = 90;
      const cols = 9;
      const half = 1.75;
      const pos = new Float32Array((steps + 1) * cols * 3);
      const uv = new Float32Array((steps + 1) * cols * 2);
      for (let i = 0; i <= steps; i++) {
        const t = -f.half + (i / steps) * f.half * 2;
        for (let c = 0; c < cols; c++) {
          const u = c / (cols - 1);
          const s = (u * 2 - 1) * half;
          const x = f.cx + f.dirx * t + f.nx * s;
          const z = f.zX + f.dirz * t + f.nz * s;
          const idx = i * cols + c;
          pos[idx * 3] = x;
          pos[idx * 3 + 1] = getHeight(x, z) + 0.03;
          pos[idx * 3 + 2] = z;
          uv[idx * 2] = u;
          uv[idx * 2 + 1] = t / SNOW_TILE + f.seed * 3;
        }
      }
      const idx = new Uint32Array(steps * (cols - 1) * 6);
      let q = 0;
      for (let i = 0; i < steps; i++) {
        for (let c = 0; c < cols - 1; c++) {
          const v = i * cols + c;
          idx[q++] = v; idx[q++] = v + 1; idx[q++] = v + cols;
          idx[q++] = v + 1; idx[q++] = v + cols + 1; idx[q++] = v + cols;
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
      group.add(mesh);
    }
    return group;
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
        const off = info.hw + info.sw + 0.15 + rng() * (1.7 + blend * 2.4 + 2.2 * blend);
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
        const off = info.hw + info.sw + 0.15 + rng() * (1.8 + blend * 1.6);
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
      const off = info.hw + info.sw * 0.45 + rng() * 2.3;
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
      if (inChunk(ex.sign.z)) {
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
      if (inChunk(ex.sign.z)) {
        signs.push({ x: ex.sign.x, y: ex.sign.ground - 0.05, z: ex.sign.z, ry: ex.sign.ry, sx: 1, sy: 1, sz: 1 });
      }
    }

    // Коллайдеры декора: стволы уже добавлены в pushTree, здесь кусты и камни.
    // Мелкие кустики и камешки не мешают — байк проезжает сквозь них.
    for (const b of bushes) if (b.sz > 0.8) cols.push({ kind: 'bush', x: b.x, z: b.z, r: Math.min(0.9, 0.36 * Math.max(b.sx, b.sz)) });
    for (const r of rocks) if (r.sx > 0.38) cols.push({ kind: 'rock', x: r.x, z: r.z, r: Math.min(0.8, 0.46 * r.sx) });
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

  // __WORLD_PART4__
  return { update, reset, chunks };
}





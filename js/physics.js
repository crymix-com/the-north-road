// physics.js — свободная езда: W — педали, S — тормоз, A/D — руль, никаких
// невидимых стен и прилипания к тропе. Байк сам держит курс (heading), а
// направление движения (travel) догоняет его с определённым сцеплением:
// в заносе сцепление падает, байк разворачивает боком. На большой скорости
// занос срывает райдера — его уносит с тропы в деревья.
// Вертикаль честная: разгон по трамплину даёт вертикальную скорость, на
// гребне байк отрывается от земли и летит по баллистике до приземления.

import { getRidingSurface, getHeight, collideAt, getTrailCenter, getBridgeRailAt } from './world.js';

const GRAVITY = 15.0;        // чуть тяжелее земной — прыжки короче и плотнее
const SOFT_HIT_SPEED = 5.5;  // м/с: ниже — просто отталкиваемся от препятствия
const BIKE_R = 0.24;         // радиус байка для столкновений
export const CRASH_TIME = 1.7; // сек: лежим после аварии, потом ставим на тропу

// Настройки режимов. «Спуск» — быстрый и злой, «Тихий вечер» — спокойный
// Lo-Fi-режим: ниже скорость, мягче разгон и автоторможение, шире тропа.
const CFG_NORMAL = {
  maxSpeed: 30,
  maxPedal: 31,
  pedalPower: 8.5,
  brakeDecel: 15,
  crashSpeed: 15,
  driftMin: 8.5,
  driftEjectSpeed: 18.5,
};
const CFG_CALM = {
  maxSpeed: 13.5,
  maxPedal: 17,
  pedalPower: 5.6,
  brakeDecel: 9.0,
  crashSpeed: 13,
  driftMin: 12.5,
  driftEjectSpeed: 24,
};

const wrapAngle = (a) => {
  a = (a + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
};
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function createPhysics() {
  const state = {
    x: 0,
    y: 0,
    z: 0,
    vy: 0,
    speed: 0,
    steer: 0,
    latVel: 0,
    drift: 0,
    slip: 0,
    distance: 0,
    heading: 0,      // куда смотрит байк (0 — вдоль тропы, + — вправо)
    travel: 0,       // куда реально едет (направление вектора скорости)
    wipeout: 0,      // >0 — потерян контроль после лихого заноса
    wipeoutSide: 1,
    airborne: false,
    airTime: 0,
    suspension: 0,
    suspVel: 0,
    trauma: 0,
    offroad: 0,
    lean: 0,
    pitch: 0,
    time: 0,
    hitCooldown: 0,
    railCooldown: 0,
    ground: 0,
    crashed: false,
    crashT: 0,
    crashTimer: 0,
    crashSide: 1,
    crashKind: 'tree',
    crashX: 0,
    crashZ: 0,
    crashes: 0,
    lastCrashSpeed: 0,
    // Газ — педали, пока кнопка нажата. Отпустил — байк катится дальше по
    // инерции и постепенно замедляется от сопротивления снега (без автотормоза).
    // pulse > 0 — педали крутятся прямо сейчас (анимация, звук, рывок снега).
    pulse: 0,         // 1 — активное педалирование, 0 — накат/торможение
    pedal: 0,         // запас до maxPedal, м (для HUD/отладки)
    accelPrev: false, // была ли нажата педаль на прошлом кадре
    calm: false,
  };

  let cfg = CFG_NORMAL;

  /** Переключить режим физики: false — обычный спуск, true — тихий Lo-Fi. */
  function setMode(calm) {
    state.calm = !!calm;
    cfg = calm ? CFG_CALM : CFG_NORMAL;
    state.pulse = 0;
    state.pedal = 0;
    state.accelPrev = false;
  }

  /** Поставить байк на ось тропы (на развилке — в ближнюю колею). */
  function placeOnTrail() {
    state.x = getTrailCenter(state.z);
    state.y = getHeight(state.x, state.z);
    state.ground = state.y;
    state.vy = 0;
    state.airborne = false;
    state.airTime = 0;
    state.steer = 0;
    state.drift = 0;
    state.slip = 0;
    state.latVel = 0;
    state.heading = 0;
    state.travel = 0;
    state.wipeout = 0;
    state.suspVel = 0;
    state.pulse = 0;
    state.pedal = 0;
  }

  function reset() {
    state.z = 0;
    state.speed = 0;
    state.x = 0;
    state.distance = 0;
    state.suspension = 0;
    state.trauma = 0;
    state.offroad = 0;
    state.lean = 0;
    state.pitch = 0;
    state.time = 0;
    state.hitCooldown = 0;
    state.railCooldown = 0;
    state.crashed = false;
    state.crashT = 0;
    state.crashTimer = 0;
    state.crashSide = 1;
    state.crashKind = 'tree';
    state.crashX = 0;
    state.crashZ = 0;
    state.crashes = 0;
    state.lastCrashSpeed = 0;
    state.pulse = 0;
    state.pedal = 0;
    state.accelPrev = false;
    placeOnTrail();
  }

  function startCrash(kind, side, x, z, events) {
    state.crashed = true;
    state.crashT = 0;
    state.crashTimer = CRASH_TIME;
    state.crashSide = side;
    state.crashKind = kind;
    state.crashX = x;
    state.crashZ = z;
    state.crashes += 1;
    state.lastCrashSpeed = state.speed;
    state.speed = 0;
    state.latVel = 0;
    state.drift = 0;
    state.slip = 0;
    state.wipeout = 0;
    state.airborne = false;
    state.vy = 0;
    state.trauma = 1;
    state.pulse = 0;
    state.pedal = 0;
    state.accelPrev = true;
    state.lean = -side * 0.4;
    state.offroad = Math.max(state.offroad, 0.5);
    events.push({
      type: 'crash', kind, strength: Math.min(1, state.lastCrashSpeed / cfg.maxSpeed),
      side, x, z,
    });
  }

  function step(dt, input) {
    const events = [];
    state.time += dt;
    state.hitCooldown = Math.max(0, state.hitCooldown - dt);
    state.railCooldown = Math.max(0, state.railCooldown - dt);

    // ---------- авария: лежим, потом возвращаемся на тропу ----------
    if (state.crashed) {
      state.crashTimer -= dt;
      state.crashT += dt;
      state.speed = 0;
      state.latVel = 0;
      state.drift = 0;
      state.pulse = 0;
      state.pedal = 0;
      state.accelPrev = true; // после падения нужно отпустить и заново нажать газ
      state.offroad += (0.75 - state.offroad) * Math.min(1, dt * 6);
      state.suspVel += (-state.suspension * 170 - state.suspVel * 15) * dt;
      state.suspension += state.suspVel * dt;
      state.trauma = Math.max(0, state.trauma - dt * 0.9);
      state.lean += (0 - state.lean) * Math.min(1, dt * 4);
      if (state.crashTimer <= 0) {
        state.crashed = false;
        state.crashT = 0;
        placeOnTrail();
        state.speed = 0;
        state.offroad = 0;
        state.trauma = 0;
        state.hitCooldown = 0.6;
        events.push({ type: 'respawn' });
      }
      return events;
    }

    const v0 = state.speed;
    const steerTarget = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    state.steer += (steerTarget - state.steer) * Math.min(1, dt * 9);
    const steerAbs = Math.abs(state.steer);
    const wiping = state.wipeout > 0;

    // Поверхность под байком нужна уже здесь: на утоптанной тропе снег
    // держит гораздо лучше, чем в целике, поэтому и занос там слабее.
    const surf0 = getRidingSurface(state.x, state.z);
    const onTrailNow = surf0.onTrail;

    // ---------- педали (газ) ----------
    // Пока газ удерживается, байк активно педалирует; отпустил — pulse гаснет,
    // и байк едет дальше по инерции, замедляясь только от естественного
    // сопротивления (снег на тропе, глубина целика, тормоз по желанию).
    const accelDown = !!input.accel;
    state.pulse = (accelDown && !input.brake && !state.airborne && !wiping) ? 1 : 0;
    state.pedal = 0;
    state.accelPrev = accelDown;

    // ---------- занос ----------
    // На тропе обычное руление почти не срывает: сцепление высокое, занос
    // появляется только от торможения с рулём или от долгого упорного
    // поворота на скорости. В целике (и на обочине) — как раньше, снег вязкий.
    if (wiping) {
      state.wipeout = Math.max(0, state.wipeout - dt);
      state.drift = Math.max(0, state.drift - dt * 0.5);
      if (state.wipeout <= 0) state.drift = 0;
    } else if (!state.airborne) {
      const holdSteer = steerAbs > 0.55 && v0 > cfg.driftMin;
      const brakeTurn = input.brake && steerAbs > 0.32 && v0 > 6.5;
      if (brakeTurn) state.drift = Math.min(1, state.drift + (onTrailNow ? 1.45 : 2.3) * dt);
      else if (holdSteer) state.drift = Math.min(1, state.drift + (onTrailNow ? 0.42 : 1.15) * dt);
      else state.drift = Math.max(0, state.drift - (onTrailNow ? 2.6 : 1.5) * dt);
    } else {
      state.drift = Math.max(0, state.drift - 0.6 * dt);
    }

    // На большой скорости занос переходит в срыв: руль больше не слушается,
    // инерция выносит райдера наружу поворота — прямо в придорожные ели.
    // На тропе для срыва нужен уже развитый занос, а не случайное руление.
    const ejectDrift = onTrailNow ? 0.45 : 0.15;
    if (!wiping && !state.airborne && state.drift > ejectDrift && state.speed > cfg.driftEjectSpeed && steerAbs > 0.4) {
      state.wipeout = 0.95;
      state.wipeoutSide = Math.sign(state.steer) || 1;
      state.drift = 1;
      state.pulse = 0;
      state.pedal = 0;
      events.push({ type: 'bump', strength: 0.35 });
    }

    // ---------- поворот байка ----------
    let turnRate = state.steer * (3.35 - 0.058 * Math.min(v0, 30)); // рад/с
    turnRate *= 1 + 0.28 * state.drift;
    if (state.airborne) turnRate *= 0.22;
    if (state.wipeout > 0) turnRate = 0;
    state.heading = wrapAngle(state.heading + turnRate * dt);

    // ---------- направление движения догоняет курс ----------
    if (state.wipeout > 0) {
      // руль потерян: движение уходит наружу, байк продолжает лететь боком
      state.travel = wrapAngle(state.travel - state.wipeoutSide * 1.25 * dt);
    } else if (state.airborne) {
      // в полёте направление не меняется (только чуть-чуть от наклона руля)
      state.travel = wrapAngle(state.travel + state.steer * 0.12 * dt);
    } else {
      const slipNow = wrapAngle(state.heading - state.travel);
      // Сцепление: на тропе снег плотный и держит крепче, чем разрыхлённый
      // целик; в заносе сцепление падает, но на тропе — не так сильно.
      const grip = state.drift > 0.05
        ? (onTrailNow ? 7.2 : 3.4)
        : (onTrailNow ? 18.0 : 15.0);
      state.travel = wrapAngle(state.travel + slipNow * Math.min(1, grip * dt));
      // при входе в занос заднюю часть сносит наружу (на тропе — мягче)
      if (state.drift > 0.12 && state.drift < 0.32 && state.speed > cfg.driftMin) {
        state.travel = wrapAngle(state.travel - Math.sign(state.steer) * (onTrailNow ? 0.22 : 0.55) * dt);
      }
      const slip2 = wrapAngle(state.heading - state.travel);
      const maxSlip = onTrailNow
        ? 0.14 + 0.46 * state.drift
        : 0.32 + 0.62 * state.drift;
      if (slip2 > maxSlip) state.travel = wrapAngle(state.heading - maxSlip);
      else if (slip2 < -maxSlip) state.travel = wrapAngle(state.heading + maxSlip);
    }
    state.slip = wrapAngle(state.heading - state.travel);
    state.latVel = state.speed * Math.sin(state.slip) + (state.wipeout > 0 ? -state.wipeoutSide * 3.5 : 0);

    // ---------- продольная динамика ----------
    // Проезжая часть — основная тропа, выбранная колея развилки или боковая
    // тропа-сворот перекрёстка; обочина и целик — вязкий снег.
    const onTrail = surf0.onTrail;
    const onShoulder = surf0.onShoulder;
    // На утоптанной тропе — обычное сопротивление снегоукатанного полотна
    // (накат по инерции), на обочине и в целике оно в 1.7–3.1 раза больше.
    const deep = onTrail ? 1 : onShoulder ? 1.7 : 3.1;
    let v = state.speed;

    if (state.airborne) {
      // в полёте педали и тормоз не работают, только воздух
      v -= (0.05 * v * v) * dt * 0.12;
    } else if (state.wipeout > 0) {
      v -= (0.9 + 0.02 * v * v) * dt;
    } else if (input.brake) {
      v = Math.max(0, v - cfg.brakeDecel * (onTrail ? 1 : 0.55) * dt);
    } else {
      const drag = (0.45 + 0.0042 * v * v) * deep + (onTrail ? 0 : 0.35 + 0.06 * v * (deep > 2 ? 1.6 : 0.5));
      let push = 0;
      if (state.pulse > 0) {
        // педали: тяга плавно слабеет к maxPedal, но позволяет разогнаться до maxSpeed
        const vr = Math.min(1, v / cfg.maxPedal);
        push = cfg.pedalPower * Math.max(0, 1 - 0.55 * vr * vr) * (onTrail ? 1 : onShoulder ? 0.8 : 0.5);
        state.pedal = Math.max(0, cfg.maxPedal - v);
      }
      v = Math.max(0, v + (push - drag) * dt);
      // Без газа байк не тормозит специально: он катится по инерции, а drag
      // выше сам гасит скорость (на тропе медленно, в целике — почти сразу).
    }
    // дуга заноса «съедает» скорость: шина скребёт снегом (на тропе слабее)
    if (!state.airborne && state.drift > 0.01) {
      v = Math.max(0, v - state.drift * ((onTrail ? 0.35 : 0.55) + (onTrail ? 0.02 : 0.028) * v) * dt);
    }
    state.speed = Math.min(cfg.maxSpeed, Math.max(0, v));
    if (state.speed < 0.02 && state.pulse === 0 && !state.airborne) state.speed = 0;

    // ---------- перемещение с подшагами: перила мостов, стволы елей ----------
    let crashedNow = false;
    const steps = Math.max(1, Math.min(5, Math.ceil((state.speed * dt) / 0.32)));
    const sdt = dt / steps;
    for (let s = 0; s < steps; s++) {
      const stepDist = state.speed * sdt;
      let nx = state.x + Math.sin(state.travel) * stepDist;
      let nz = state.z - Math.cos(state.travel) * stepDist;

      // Перила моста — настоящий барьер вдоль настила. Байк не пролетает сквозь
      // них: скользит вдоль поручня, слегка теряя скорость; если ехал снаружи
      // (по льду), внутрь на настил через перила тоже не попасть. Перелететь
      // перила можно только по воздуху выше их верхней кромки.
      const rail = getBridgeRailAt(nz, BIKE_R);
      if (rail && state.y < rail.top) {
        const railOld = getBridgeRailAt(state.z, BIKE_R);
        const offOld = state.x - (railOld ? railOld.cx : rail.cx);
        const offNew = nx - rail.cx;
        const aOld = Math.abs(offOld), aNew = Math.abs(offNew);
        // С какой стороны от перил был байк: внутри настила или снаружи.
        const oldInside = aOld <= rail.inside + 1e-6
          ? true
          : aOld >= rail.outside - 1e-6
            ? false
            : (aOld - rail.inside) <= (rail.outside - aOld);
        const side = oldInside
          ? (Math.sign(offNew) || Math.sign(offOld) || 1)
          : (Math.sign(offOld) || 1);
        // Пересёк ли шаг запретную сторону перил.
        const blocked = oldInside
          ? (aNew > rail.inside + 1e-6 && Math.sign(offNew) === side)
          : (aNew < rail.outside - 1e-6);
        if (blocked) {
          const limit = oldInside ? rail.inside : rail.outside;
          nx = rail.cx + side * limit;
          // Запретное направление: для «изнутри» — наружу к перилам, для
          // «снаружи» — внутрь, к настилу. Нормаль учитывает изгиб настила.
          const sgn = oldInside ? 1 : -1;
          const bnx = rail.nx * side * sgn, bnz = rail.nz * side * sgn;
          let dx = Math.sin(state.travel), dz = -Math.cos(state.travel);
          const vn = dx * bnx + dz * bnz;
          if (vn > 1e-4) {
            const rest = 0.03;
            dx -= (1 + rest) * vn * bnx;
            dz -= (1 + rest) * vn * bnz;
            const len = Math.hypot(dx, dz) || 1;
            dx /= len; dz /= len;
            state.travel = wrapAngle(Math.atan2(dx, -dz));
            // Байк доворачивает вслед за отскоком, чтобы не долбиться в перила.
            // Если игрок сам рулит в перила — доворот мягче; если нет, перила
            // плавно направляют байк вдоль настила.
            const intoRail = (side > 0 && input.right) || (side < 0 && input.left);
            const toTravel = wrapAngle(state.travel - state.heading);
            state.heading = wrapAngle(state.heading + toTravel * (intoRail ? 0.45 : 0.85));
            const hitFrac = Math.min(1, vn);
            if (hitFrac > 0.08) {
              if (state.railCooldown <= 0) {
                state.railCooldown = 0.16;
                state.speed *= 1 - Math.min(0.24, 0.03 + 0.28 * hitFrac * hitFrac);
                state.trauma = Math.min(1, state.trauma + 0.04 + 0.1 * hitFrac);
                events.push({ type: 'hit', kind: 'rail', strength: Math.min(1, 0.2 + 0.55 * hitFrac), x: nx, z: nz });
              } else {
                state.speed *= 1 - 0.02 * hitFrac; // лёгкое трение при скольжении
              }
            }
          }
        }
      }

      const hit = collideAt(nx, nz, BIKE_R);
      if (!hit) {
        state.x = nx;
        state.z = nz;
        state.distance += stepDist;
        continue;
      }
      const c = hit.c;
      // нормаль от препятствия к байку
      const nxn = hit.nx, nzn = hit.nz;
      if (state.speed >= cfg.crashSpeed && state.hitCooldown <= 0) {
        const side = Math.abs(nxn) > Math.abs(nzn) ? Math.sign(nxn) || 1 : (nxn >= 0 ? 1 : -1);
        state.x = hit.px;
        state.z = hit.pz;
        startCrash(c.kind, side, c.x, c.z, events);
        crashedNow = true;
        break;
      }
      // Ниже порога аварии: выталкиваем байк из ствола и убираем из вектора
      // скорости составляющую внутрь дерева. Байк скользит вдоль ствола или
      // останавливается, но его НЕ разворачивает поперёк тропы в лес.
      const fastHit = state.speed > SOFT_HIT_SPEED && state.hitCooldown <= 0;
      state.x = hit.px + nxn * (hit.depth + 0.02);
      state.z = hit.pz + nzn * (hit.depth + 0.02);
      let dx = Math.sin(state.travel), dz = -Math.cos(state.travel);
      const dot = dx * nxn + dz * nzn;
      if (dot < 0) {
        const rest = fastHit ? 0.1 : 0;
        dx -= (1 + rest) * dot * nxn;
        dz -= (1 + rest) * dot * nzn;
      }
      const keep = Math.hypot(dx, dz);
      if (keep < 0.3) {
        // почти лобовой удар: байк глохнет у ствола, без отлёта в сторону
        state.speed = 0;
        state.travel = state.heading;
      } else {
        dx /= keep; dz /= keep;
        let newTravel = wrapAngle(Math.atan2(dx, -dz));
        // Курс не меняем: байк остаётся направлен вперёд, а скольжение вдоль
        // ствола ограничиваем малым углом (не более ~15°), чтобы касание ели
        // не уводило в лес. После ствола сцепление вернёт байк на курс.
        const diff = wrapAngle(newTravel - state.heading);
        const maxDefl = onTrailNow ? 0.22 : 0.3;
        if (diff > maxDefl) newTravel = wrapAngle(state.heading + maxDefl);
        else if (diff < -maxDefl) newTravel = wrapAngle(state.heading - maxDefl);
        state.travel = newTravel;
        state.speed *= fastHit ? 0.55 : 0.88;
      }
      if (fastHit) {
        state.trauma = Math.min(1, state.trauma + 0.22);
        state.hitCooldown = 0.35;
        events.push({ type: 'hit', kind: c.kind, strength: 0.3 + 0.3 * Math.min(1, state.speed / cfg.crashSpeed), x: c.x, z: c.z });
      } else {
        state.hitCooldown = Math.max(state.hitCooldown, 0.12);
      }
    }
    if (crashedNow) return events;

    // ---------- вертикаль: трамплины, полёт, приземление ----------
    const gNew = getHeight(state.x, state.z);
    state.airTime += dt;
    if (state.airborne) {
      state.vy -= GRAVITY * dt;
      state.y += state.vy * dt;
      if (state.y <= gNew) {
        const impact = Math.max(0, -state.vy);
        state.y = gNew;
        state.vy = 0;
        state.airborne = false;
        state.airTime = 0;
        state.suspVel += Math.min(2.6, impact * 0.2);
        state.speed *= 1 - Math.min(0.16, impact * 0.008);
        if (impact > 2.2) {
          state.trauma = Math.min(1, state.trauma + impact * 0.035);
          events.push({ type: 'land', strength: Math.min(1, impact / 9) });
        }
      }
    } else {
      // на земле: vy — это вертикальная скорость следования по рельефу.
      // Если рельеф уходит вниз быстрее, чем позволяет гравитация (гребень
      // трамплина/кочки), байк отрывается и летит по баллистике.
      const yBall = state.y + state.vy * dt - 0.5 * GRAVITY * dt * dt;
      if (yBall > gNew + 0.035 && state.vy > 0.75) {
        state.airborne = true;
        state.airTime = 0;
        state.vy -= GRAVITY * dt;
        state.y = yBall;
        events.push({ type: 'bump', strength: Math.min(1, state.vy / 8) });
      } else {
        state.y = gNew;
        state.vy = clamp((gNew - state.ground) / Math.max(dt, 1e-4), -14, 14);
      }
    }
    state.ground = gNew;

    // ---------- подвеска ----------
    state.suspVel += (-state.suspension * 170 - state.suspVel * 15) * dt;
    state.suspension += state.suspVel * dt;
    state.suspension = Math.max(-0.05, Math.min(0.14, state.suspension));

    // ---------- наклон в повороте и заносе ----------
    const leanTarget = -state.steer * Math.min(1, state.speed / 22) * (0.42 + 0.26 * state.drift) -
      state.latVel * 0.014;
    state.lean += (leanTarget - state.lean) * Math.min(1, dt * 8);

    // ---------- тангаж ----------
    let pitchTarget;
    if (state.airborne) {
      pitchTarget = clamp(Math.atan2(state.vy, Math.max(state.speed, 6)) * 0.8, -0.5, 0.5);
    } else {
      const sh = Math.sin(state.heading), ch = Math.cos(state.heading);
      const hF = getHeight(state.x + sh * 0.5, state.z - ch * 0.5);
      const hR = getHeight(state.x - sh * 0.5, state.z + ch * 0.5);
      pitchTarget = Math.atan2(hF - hR, 1.0) * 0.8;
    }
    state.pitch += (pitchTarget - state.pitch) * Math.min(1, dt * 10);

    // ---------- обочина / глубина снега ----------
    const surfNew = getRidingSurface(state.x, state.z);
    const offTarget = surfNew.offroad;
    state.offroad += (offTarget - state.offroad) * Math.min(1, dt * 6);

    // ---------- затухание тряски камеры ----------
    state.trauma = Math.max(0, state.trauma - dt * 0.9);

    return events;
  }

  return { state, step, reset, setMode, config: () => cfg };
}

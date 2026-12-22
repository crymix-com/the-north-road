// physics.js — свободная езда: W — педали, S — тормоз, A/D — руль, никаких
// невидимых стен и прилипания к тропе. Байк сам держит курс (heading), а
// направление движения (travel) догоняет его с определённым сцеплением:
// в заносе сцепление падает, байк разворачивает боком. На большой скорости
// занос срывает райдера — его уносит с тропы в деревья.
// Вертикаль честная: разгон по трамплину даёт вертикальную скорость, на
// гребне байк отрывается от земли и летит по баллистике до приземления.

import { getLaneInfo, getTrailInfo, getHeight, collideAt, getTrailCenter } from './world.js';

const GRAVITY = 15.0;        // чуть тяжелее земной — прыжки короче и плотнее
const MAX_SPEED = 30;
const MAX_PEDAL = 31;        // скорость, к которой педали перестают тянуть
const PEDAL_POWER = 8.5;     // ускорение от педалей на низкой скорости, м/с²
const BRAKE_DECEL = 15;      // замедление при торможении, м/с²
const CRASH_SPEED = 15;      // м/с (~54 км/ч): удар о ствол/валун = авария
export const CRASH_TIME = 1.7; // секунд лежим после аварии, потом возврат на тропу
const SOFT_HIT_SPEED = 5.5;  // м/с: ниже — просто отталкиваемся от препятствия
const DRIFT_MIN = 8.5;       // м/с: с этой скорости поворот срывает в занос
const DRIFT_EJECT_SPEED = 18.5; // м/с (~67 км/ч): на такой скорости занос уносит в деревья
const BIKE_R = 0.24;         // радиус байка для столкновений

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
  };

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
    state.crashed = false;
    state.crashT = 0;
    state.crashTimer = 0;
    state.crashSide = 1;
    state.crashKind = 'tree';
    state.crashX = 0;
    state.crashZ = 0;
    state.crashes = 0;
    state.lastCrashSpeed = 0;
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
    state.lean = -side * 0.4;
    state.offroad = Math.max(state.offroad, 0.5);
    events.push({
      type: 'crash', kind, strength: Math.min(1, state.lastCrashSpeed / MAX_SPEED),
      side, x, z,
    });
  }

  function step(dt, input) {
    const events = [];
    state.time += dt;
    state.hitCooldown = Math.max(0, state.hitCooldown - dt);

    // ---------- авария: лежим, потом возвращаемся на тропу ----------
    if (state.crashed) {
      state.crashTimer -= dt;
      state.crashT += dt;
      state.speed = 0;
      state.latVel = 0;
      state.drift = 0;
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

    // ---------- занос ----------
    if (wiping) {
      state.wipeout = Math.max(0, state.wipeout - dt);
      state.drift = Math.max(0, state.drift - dt * 0.5);
      if (state.wipeout <= 0) state.drift = 0;
    } else if (!state.airborne) {
      const holdSteer = steerAbs > 0.55 && v0 > DRIFT_MIN;
      const brakeTurn = input.brake && steerAbs > 0.32 && v0 > 6.5;
      if (brakeTurn) state.drift = Math.min(1, state.drift + 2.3 * dt);
      else if (holdSteer) state.drift = Math.min(1, state.drift + 1.15 * dt);
      else state.drift = Math.max(0, state.drift - 1.5 * dt);
    } else {
      state.drift = Math.max(0, state.drift - 0.6 * dt);
    }

    // На большой скорости занос переходит в срыв: руль больше не слушается,
    // инерция выносит райдера наружу поворота — прямо в придорожные ели.
    if (!wiping && !state.airborne && state.drift > 0.15 && state.speed > DRIFT_EJECT_SPEED && steerAbs > 0.4) {
      state.wipeout = 0.95;
      state.wipeoutSide = Math.sign(state.steer) || 1;
      state.drift = 1;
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
      const grip = state.drift > 0.05 ? 3.4 : 15.0;
      state.travel = wrapAngle(state.travel + slipNow * Math.min(1, grip * dt));
      // при входе в занос заднюю часть резко сносит наружу
      if (state.drift > 0.12 && state.drift < 0.32 && state.speed > DRIFT_MIN) {
        state.travel = wrapAngle(state.travel - Math.sign(state.steer) * 0.55 * dt);
      }
      const slip2 = wrapAngle(state.heading - state.travel);
      const maxSlip = 0.32 + 0.62 * state.drift;
      if (slip2 > maxSlip) state.travel = wrapAngle(state.heading - maxSlip);
      else if (slip2 < -maxSlip) state.travel = wrapAngle(state.heading + maxSlip);
    }
    state.slip = wrapAngle(state.heading - state.travel);
    state.latVel = state.speed * Math.sin(state.slip) + (state.wipeout > 0 ? -state.wipeoutSide * 3.5 : 0);

    // ---------- продольная динамика ----------
    const lane0 = getLaneInfo(state.z, state.x);
    const ao0 = Math.abs(state.x - lane0.center);
    const onTrail = ao0 <= lane0.hw;
    const onShoulder = ao0 <= lane0.hw + lane0.sw;
    const deep = onTrail ? 0 : onShoulder ? 1.7 : 3.1;
    let v = state.speed;

    if (state.airborne) {
      // в полёте педали и тормоз не работают, только воздух
      v -= (0.05 * v * v) * dt * 0.12;
    } else if (state.wipeout > 0) {
      v -= (0.9 + 0.02 * v * v) * dt;
    } else if (input.brake) {
      v = Math.max(0, v - BRAKE_DECEL * (onTrail ? 1 : 0.55) * dt);
    } else {
      const drag = (0.45 + 0.0042 * v * v) * deep + (onTrail ? 0 : 0.35 + 0.06 * v * (deep > 2 ? 1.6 : 0.5));
      let push = 0;
      if (input.accel) {
        const vr = v / MAX_PEDAL;
        push = PEDAL_POWER * Math.max(0.08, 1 - vr * vr * 0.92) * (onTrail ? 1 : onShoulder ? 0.8 : 0.5);
      }
      v = Math.max(0, v + (push - drag) * dt);
    }
    // дуга заноса «съедает» скорость: шина скребёт снег боком
    if (!state.airborne && state.drift > 0.01) {
      v = Math.max(0, v - state.drift * (0.55 + 0.028 * v) * dt);
    }
    state.speed = Math.min(MAX_SPEED, Math.max(0, v));

    // ---------- перемещение с подшагами и столкновения с реальными объектами ----------
    let crashedNow = false;
    const steps = Math.max(1, Math.min(5, Math.ceil((state.speed * dt) / 0.32)));
    const sdt = dt / steps;
    for (let s = 0; s < steps; s++) {
      const stepDist = state.speed * sdt;
      let nx = state.x + Math.sin(state.travel) * stepDist;
      let nz = state.z - Math.cos(state.travel) * stepDist;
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
      if (state.speed >= CRASH_SPEED && state.hitCooldown <= 0) {
        const side = Math.abs(nxn) > Math.abs(nzn) ? Math.sign(nxn) || 1 : (nxn >= 0 ? 1 : -1);
        state.x = hit.px;
        state.z = hit.pz;
        startCrash(c.kind, side, c.x, c.z, events);
        crashedNow = true;
        break;
      }
      if (state.speed > SOFT_HIT_SPEED && state.hitCooldown <= 0) {
        // отскок от ствола/валуна/куста с потерей скорости
        state.x = hit.px + nxn * 0.03;
        state.z = hit.pz + nzn * 0.03;
        let dx = Math.sin(state.travel), dz = -Math.cos(state.travel);
        const dot = dx * nxn + dz * nzn;
        if (dot < 0) {
          dx -= 2 * dot * nxn * 0.7;
          dz -= 2 * dot * nzn * 0.7;
          state.travel = wrapAngle(Math.atan2(dx, -dz));
          state.heading = wrapAngle(state.heading + wrapAngle(state.travel - state.heading) * 0.5);
        }
        state.speed *= 0.55;
        state.trauma = Math.min(1, state.trauma + 0.22);
        state.hitCooldown = 0.35;
        events.push({ type: 'hit', kind: c.kind, strength: 0.3 + 0.3 * Math.min(1, state.speed / CRASH_SPEED), x: c.x, z: c.z });
        state.x += Math.sin(state.travel) * stepDist * 0.1;
        state.z -= Math.cos(state.travel) * stepDist * 0.1;
      } else {
        // малая скорость: мягко выталкиваемся и скользим вдоль
        state.x = hit.px + nxn * 0.025;
        state.z = hit.pz + nzn * 0.025;
        let dx = Math.sin(state.travel), dz = -Math.cos(state.travel);
        const dot = dx * nxn + dz * nzn;
        if (dot < 0) {
          dx -= dot * nxn;
          dz -= dot * nzn;
          const len = Math.hypot(dx, dz) || 1;
          state.travel = wrapAngle(Math.atan2(dx / len, -dz / len));
        }
        state.speed *= 0.86;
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
    const laneNew = getLaneInfo(state.z, state.x);
    const aoNew = Math.abs(state.x - laneNew.center);
    const offTarget = aoNew <= laneNew.hw ? 0
      : Math.min(1, 0.35 + 0.65 * Math.min(1, (aoNew - laneNew.hw) / Math.max(0.3, laneNew.sw)));
    state.offroad += (offTarget - state.offroad) * Math.min(1, dt * 6);

    // ---------- затухание тряски камеры ----------
    state.trauma = Math.max(0, state.trauma - dt * 0.9);

    return events;
  }

  return { state, step, reset };
}

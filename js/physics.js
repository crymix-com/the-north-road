// physics.js — модель движения: ручной разгон педалями (W), тормоз (S), накат,
// свободное руление без автоподруливания, заносы, узкие колеи развилок, перекрёстки,
// кочки, стена леса и аварии с камнем / кустом / сосной.
//
// Ключевые правила:
//  • байк не едет сам: скорость растёт только пока крутишь педали (W), без педалей — накат
//    с сопротивлением качению и воздуха, S — торможение;
//  • никто не подруливает: игрок сам держит тропу рулём (A/D), смещение копится относительно колеи;
//  • на скорости удержание руля в повороте срывает байк в занос: боковая скорость растёт
//    почти вдвое, но байк «плывёт» по инерции и теряет скорость;
//  • удар о препятствие (сосна, валун, куст) на скорости >= CRASH_SPEED — авария с падением
//    и возвратом на колею; на средней скорости — отскок; на малой — просто скользим вдоль края.

import { getLaneInfo, getTrailInfo, getHeight, getWallObstacle } from './world.js';

const GRAVITY = 24;
const MAX_SPEED = 30;
const MAX_PEDAL = 31;       // скорость, к которой педали перестают тянуть
const PEDAL_POWER = 8.5;    // ускорение от педалей на низкой скорости, м/с²
const BRAKE_DECEL = 15;     // замедление при торможении, м/с²
const CRASH_SPEED = 15;     // м/с (~54 км/ч): выше — удар о препятствие = авария
export const CRASH_TIME = 1.7; // секунд лежим после аварии, потом возврат на колею
const SOFT_HIT_SPEED = 7;   // м/с (~25 км/ч): ниже — контакт с краем вообще без последствий
const DRIFT_MIN = 8.5;      // м/с (~31 км/ч): с этой скорости поворот срывает в занос
const DRIFT_BOOST = 0.9;    // насколько занос увеличивает предельную боковую скорость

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
    distance: 0,
    airborne: false,
    suspension: 0,
    suspVel: 0,
    trauma: 0,
    offroad: 0,
    lean: 0,
    pitch: 0,
    time: 0,
    hitCooldown: 0,
    airCooldown: 0,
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

  /** Поставить байк на ось выбранной колеи (на развилке — в ту, где он был). */
  function placeOnTrail() {
    const lane = getLaneInfo(state.z, state.x);
    state.x = lane.center;
    state.y = getHeight(state.x, state.z);
    state.ground = state.y;
    state.vy = 0;
    state.airborne = false;
    state.steer = 0;
    state.latVel = 0;
    state.drift = 0;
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
    state.airCooldown = 0;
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

  function step(dt, input) {
    const events = [];
    state.time += dt;
    state.hitCooldown = Math.max(0, state.hitCooldown - dt);

    // ---------- авария: лежим, потом возвращаемся на ось колеи ----------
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
        state.offroad = 0;
        state.trauma = 0;
        state.hitCooldown = 0.6;
        state.airCooldown = state.time + 0.15;
        events.push({ type: 'respawn' });
      }
      return events;
    }

    const lane = getLaneInfo(state.z, state.x);
    const info = lane.info;
    const fw = lane.forkW;
    const off = state.x - lane.center; // смещение от оси своей колеи
    const ao = Math.abs(off);
    const onTrail = ao <= lane.hw;
    const maxOff = lane.hw + lane.sw - 0.02; // предел разрешённой зоны (обочина)

    // --- руление (плавно)
    const steerTarget = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    state.steer += (steerTarget - state.steer) * Math.min(1, dt * 8);

    const v = state.speed;
    const steerAbs = Math.abs(state.steer);

    // --- занос: удержание руля на скорости срывает заднее колесо в скольжение.
    //     Тормоз с рулём в повороте срывает байк ещё быстрее.
    const wantDrift = (steerAbs > 0.5 && v > DRIFT_MIN) || (input.brake && steerAbs > 0.45 && v > 7);
    if (wantDrift) {
      state.drift = Math.min(1, state.drift + (input.brake && steerAbs > 0.45 ? 2.1 : 1.45) * dt);
    } else {
      state.drift = Math.max(0, state.drift - 1.6 * dt);
    }

    // --- продольная динамика: W — педали, S — тормоз, без нажатий — накат.
    //     Сопротивление качению и воздуха действует всегда, поэтому педали выводят на
    //     равновесие ~92 км/ч, а на обочине (вязкий снег) — примерно вдвое медленнее.
    const drag = (0.45 + 0.0042 * v * v) * (onTrail ? 1 : 3.0) + (onTrail ? 0 : v * 0.12);
    if (input.brake) {
      state.speed = Math.max(0, v - (onTrail ? BRAKE_DECEL : BRAKE_DECEL * 0.55) * dt);
    } else {
      let push = 0;
      if (input.accel) {
        const vr = v / MAX_PEDAL;
        push = PEDAL_POWER * Math.max(0.08, 1 - vr * vr * 0.92) * (onTrail ? 1 : 0.55);
      }
      state.speed = Math.max(0, v + (push - drag) * dt);
    }
    // дуга заноса «съедает» скорость: шина скребёт снег боком
    if (!input.brake && state.drift > 0.01) {
      state.speed = Math.max(0, state.speed - state.drift * (0.7 + 0.032 * state.speed) * dt);
    }
    state.speed = Math.min(MAX_SPEED, Math.max(0, state.speed));

    // --- боковое скольжение: у байка появилась инерция по поперечной оси.
    //     В обычном режиме скорость откликается на руль быстро; в заносе предел боковой
    //     скорости выше (руль + контр-смещение корпуса), но смена направления «плывёт».
    const latMax = (2.6 + state.speed * 0.13) * (onTrail ? 1 : 0.62);
    const latTarget = steerTarget * latMax * (1 + DRIFT_BOOST * state.drift);
    const growing = latTarget * state.latVel >= 0 && Math.abs(latTarget) > Math.abs(state.latVel);
    const rate = growing ? (onTrail ? 7.5 : 5.0) : (9.5 - 7.0 * state.drift);
    state.latVel += (latTarget - state.latVel) * Math.min(1, dt * rate);
    let d = off + state.latVel * dt;

    // --- край тропы / препятствие: три сценария в зависимости от скорости удара
    if (Math.abs(d) > maxOff) {
      const sgn = Math.sign(d);
      const sideWorld = sgn * (lane.sign || 1); // сторона в мировых координатах (от оси тропы)
      const obst = fw > 0.05 ? null : getWallObstacle(state.z, sideWorld);
      const kind = obst ? obst.kind : (fw > 0.04 ? 'rock' : 'tree');
      if (state.speed >= CRASH_SPEED) {
        // АВАРИЯ на большой скорости: врезался в камень, куст или сосну — падение.
        state.crashed = true;
        state.crashT = 0;
        state.crashTimer = CRASH_TIME;
        state.crashSide = sgn;
        state.crashKind = kind;
        state.crashX = obst ? obst.x : lane.center + sgn * maxOff;
        state.crashZ = obst ? obst.z : state.z;
        state.crashes += 1;
        state.lastCrashSpeed = state.speed;
        state.speed = 0;
        state.latVel = 0;
        state.drift = 0;
        state.trauma = 1;
        state.lean = -sgn * 0.4;
        state.x = lane.center + sgn * maxOff;
        state.offroad = Math.max(state.offroad, 0.6);
        events.push({
          type: 'crash', kind, strength: Math.min(1, state.lastCrashSpeed / MAX_SPEED),
          side: sgn, sideWorld, x: state.crashX, z: state.crashZ,
        });
        return events;
      } else if (state.speed >= SOFT_HIT_SPEED) {
        // Ощутимый, но не аварийный удар: отскок, лёгкая тряска, потеря скорости.
        d = sgn * (maxOff - 0.3);
        state.latVel *= -0.35;
        if (state.hitCooldown <= 0) {
          const k = (state.speed - SOFT_HIT_SPEED) / (CRASH_SPEED - SOFT_HIT_SPEED);
          state.speed *= 0.8;
          state.drift = Math.max(0, state.drift - 0.4);
          state.trauma = Math.min(1, state.trauma + 0.16 + 0.2 * k);
          state.hitCooldown = 0.4;
          events.push({
            type: 'hit', kind, strength: 0.25 + 0.35 * k,
            x: obst ? obst.x : lane.center + sgn * maxOff, z: obst ? obst.z : state.z,
          });
        }
      } else {
        // Малая скорость: коснулся края/ветвей — ничего не происходит, скользим вдоль.
        d = sgn * (maxOff - 0.04);
        state.latVel = 0;
        state.hitCooldown = 0.25;
      }
    }

    // --- вперёд по Z
    const dz = state.speed * dt;
    const zNew = state.z - dz;
    const infoNew = getTrailInfo(zNew);
    let laneC = infoNew.center;
    if (infoNew.forkW > 0.02) {
      // сохраняем сторону развилки, на которой ехал райдер
      const sg = state.x - infoNew.center >= 0 ? 1 : -1;
      laneC = infoNew.center + sg * infoNew.forkW;
    }
    state.z = zNew;
    state.x = laneC + d;
    state.distance += dz;

    // --- вертикаль: кочки подбрасывают, гравитация возвращает
    const groundNew = getHeight(state.x, state.z);

    if (state.airborne) {
      state.vy -= GRAVITY * dt;
      state.y += state.vy * dt;
      if (state.y <= groundNew) {
        const impact = Math.max(0, -state.vy);
        state.y = groundNew;
        state.vy = 0;
        state.airborne = false;
        state.airCooldown = state.time + 0.12;
        state.suspVel += impact * 0.17;
        if (impact > 2.0) {
          state.trauma = Math.min(1, state.trauma + impact * 0.05);
          events.push({ type: 'land', strength: Math.min(1, impact / 8) });
        }
      }
    } else {
      state.y = groundNew;
      // Крутизна подъёма прямо под колёсами (по уклону, а не по разнице за кадр):
      // сила подбрасывания не зависит от FPS. Чем выше скорость — тем выше полёт.
      // Стоя на месте / на маленькой скорости кочки не подбрасывают.
      if (state.time > state.airCooldown && state.speed > 7) {
        const eps = 0.3;
        const hAhead = getHeight(state.x, state.z - eps);
        const hBack = getHeight(state.x, state.z + eps);
        const rise = ((hAhead - hBack) / (2 * eps)) * state.speed;
        if (rise > 2.4) {
          state.vy = Math.min(rise * 0.38, 8.0);
          state.airborne = true;
          state.y = groundNew + 0.02;
          state.suspVel -= 0.18; // лёгкий «чих» подвески на отрыве
          events.push({ type: 'bump', strength: Math.min(1, state.vy / 8) });
        }
      }
    }
    state.ground = groundNew;

    // --- подвеска (проседает на приземлении, потом пружинит)
    state.suspVel += (-state.suspension * 170 - state.suspVel * 15) * dt;
    state.suspension += state.suspVel * dt;
    state.suspension = Math.max(-0.05, Math.min(0.14, state.suspension));

    // --- наклон в повороте и заносе
    const leanTarget = -state.steer * Math.min(1, state.speed / 22) * (0.42 + 0.22 * state.drift) -
      state.latVel * 0.012;
    state.lean += (leanTarget - state.lean) * Math.min(1, dt * 8);

    // --- тангаж: по уклону земли или по вертикальной скорости в полёте
    let pitchTarget;
    if (state.airborne) {
      pitchTarget = Math.max(-0.34, Math.min(0.34, state.vy * 0.05));
    } else {
      const hF = getHeight(state.x, state.z - 0.45);
      const hR = getHeight(state.x, state.z + 0.45);
      pitchTarget = Math.atan2(hF - hR, 0.9);
    }
    state.pitch += (pitchTarget - state.pitch) * Math.min(1, dt * 10);

    // --- «плохая обочина»: сглаженная интенсивность тряски (по новой точке и своей колее)
    const laneNew = getLaneInfo(state.z, state.x);
    const aoNew = Math.abs(state.x - laneNew.center);
    const onNew = aoNew <= laneNew.hw;
    const offTarget = onNew ? 0 : Math.max(0, Math.min(1, (aoNew - laneNew.hw) / Math.max(0.25, laneNew.sw)));
    state.offroad += (offTarget - state.offroad) * Math.min(1, dt * 6);

    // --- затухание тряски камеры
    state.trauma = Math.max(0, state.trauma - dt * 0.9);

    return events;
  }

  return { state, step, reset };
}

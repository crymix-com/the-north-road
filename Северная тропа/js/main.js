// main.js — точка входа: ввод, камера от первого лица, звук, HUD и игровой цикл.

import * as THREE from 'three';
import { createScene } from './scene.js';
import {
  createWorld, getBiomeBlend, getTrailCenter, getHeight, getLantern, getSectionTypeAt, LANTERN_SPACING,
  getTrailInfo, getLaneInfo, getLaneSignAt, getRideCenter, getExtraLanterns,
  getForkW, getCrossFeature, getObstacleAt, FORK_FIRST, FORK_PERIOD, CROSS_FIRST, CROSS_PERIOD,
} from './world.js';
import { createBike } from './bike.js';
import { createPhysics, CRASH_TIME } from './physics.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const wrapAngleNear = (a) => Math.atan2(Math.sin(a), Math.cos(a));

const SECTION_NAMES = {
  flow: 'Ровный накат',
  whoops: 'Волны-роллеры',
  kickers: 'Трамплины',
  roots: 'Корни',
  rough: 'Камни',
};

// ---------- звук (Web Audio API) ----------

class RideAudio {
  constructor() {
    this.ctx = null;
    this.enabled = false;
    this.windGain = null;
    this.windFilter = null;
    this.hissGain = null;
    this.hissFilter = null;
    this.noise = null;
  }

  start() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      const ctx = new AC();
      this.ctx = ctx;

      // Коричневатый шум для ветра и ударов.
      const len = Math.floor(ctx.sampleRate * 2);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      let last = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        last = last * 0.97 + w * 0.03;
        d[i] = last * 6;
      }
      this.noise = buf;

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;

      const filt = ctx.createBiquadFilter();
      filt.type = 'bandpass';
      filt.frequency.value = 700;
      filt.Q.value = 0.7;

      const gain = ctx.createGain();
      gain.gain.value = 0;

      src.connect(filt);
      filt.connect(gain);
      gain.connect(ctx.destination);
      src.start();

      // Шипение снега под срывающимся в занос колесом.
      const src2 = ctx.createBufferSource();
      src2.buffer = buf;
      src2.loop = true;
      const hf = ctx.createBiquadFilter();
      hf.type = 'bandpass';
      hf.frequency.value = 2300;
      hf.Q.value = 0.55;
      const hg = ctx.createGain();
      hg.gain.value = 0;
      src2.connect(hf);
      hf.connect(hg);
      hg.connect(ctx.destination);
      src2.start();

      this.windGain = gain;
      this.windFilter = filt;
      this.hissGain = hg;
      this.hissFilter = hf;
      this.enabled = true;
    } catch (err) {
      console.warn('Аудио недоступно:', err);
    }
  }

  update(speedRatio, offroad, drift = 0, slip = 0) {
    if (!this.enabled) return;
    const t = this.ctx.currentTime;
    const g = 0.012 + speedRatio * 0.085 + offroad * 0.03;
    this.windGain.gain.setTargetAtTime(g, t, 0.25);
    this.windFilter.frequency.setTargetAtTime(420 + speedRatio * 1200, t, 0.35);
    if (this.hissGain) {
      const h = Math.min(1, drift * 0.85 + slip * 0.45 + offroad * 0.12) * (0.05 + speedRatio * 0.06);
      this.hissGain.gain.setTargetAtTime(h, t, 0.08);
      this.hissFilter.frequency.setTargetAtTime(1700 + drift * 1600 + speedRatio * 500, t, 0.1);
    }
  }

  /** Короткий глухой удар колёс о землю. */
  thud(strength) {
    if (!this.enabled) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;

    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 160 + strength * 260;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.06 + strength * 0.34, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16 + strength * 0.14);
    src.connect(lp);
    lp.connect(g);
    g.connect(ctx.destination);
    src.start(t);
    src.stop(t + 0.4);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(120, t);
    osc.frequency.exponentialRampToValueAtTime(42, t + 0.14);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.001, t);
    og.gain.exponentialRampToValueAtTime(0.02 + strength * 0.22, t + 0.01);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    osc.connect(og);
    og.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.26);
  }

  /** Хруст веток при ударе о стену сосен. */
  crack() {
    if (!this.enabled) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1700;
    bp.Q.value = 0.9;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.22, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
    src.connect(bp);
    bp.connect(g);
    g.connect(ctx.destination);
    src.start(t);
    src.stop(t + 0.2);
  }
}

// ---------- запуск ----------

function boot() {
  const canvas = document.getElementById('game');
  const env = createScene(canvas);
  const { renderer, scene, camera, applyBiome } = env;

  const world = createWorld(scene);
  const physics = createPhysics();
  const bike = createBike();
  camera.add(bike.root); // кокпит рисуется в системе координат камеры (вид от первого лица)
  const audio = new RideAudio();

  const p = physics.state;

  // ---------- ввод ----------
  const keys = new Set();
  const input = { left: false, right: false, accel: false, brake: false };

  function syncInput() {
    input.left = keys.has('ArrowLeft') || keys.has('KeyA');
    input.right = keys.has('ArrowRight') || keys.has('KeyD');
    input.accel = keys.has('ArrowUp') || keys.has('KeyW');
    input.brake = keys.has('ArrowDown') || keys.has('KeyS');
  }

  // Раскладка не важна: код клавиши берём из e.code, а если браузер его не дал —
  // распознаём и русскую раскладку (Ц/Ф/Ы/В = W/A/S/D).
  const KEY_BY_KEY = {
    w: 'KeyW', a: 'KeyA', s: 'KeyS', d: 'KeyD',
    ц: 'KeyW', ф: 'KeyA', ы: 'KeyS', в: 'KeyD',
    arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown',
    ' ': 'Space', enter: 'Enter',
  };
  const codeOf = (e) => {
    const k = (e.key || '').toLowerCase();
    if (e.code && e.code !== 'Unidentified') return e.code;
    return KEY_BY_KEY[k] || e.code || k;
  };
  const HANDLED = new Set([
    'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space',
    'KeyW', 'KeyA', 'KeyS', 'KeyD',
  ]);

  window.addEventListener('keydown', (e) => {
    const code = codeOf(e);
    if (HANDLED.has(code)) e.preventDefault();
    keys.add(code);
    syncInput();
    if (!running && (code === 'Enter' || code === 'Space' || code === 'KeyW' || code === 'ArrowUp')) start();
  });
  window.addEventListener('keyup', (e) => {
    keys.delete(codeOf(e));
    syncInput();
  });
  window.addEventListener('blur', () => {
    keys.clear();
    syncInput();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      keys.clear();
      syncInput();
    }
  });

  // ---------- состояния игры ----------
  let running = false;
  const overlay = document.getElementById('overlay');

  function start() {
    if (running) return;
    running = true;
    overlay.classList.add('hidden');
    const hud = document.getElementById('hud');
    if (hud) hud.classList.add('on');
    audio.start();
    physics.reset();
    world.reset();
    world.update(p.z, 999);
    sprayBudget = 0;
    camInit = false;
    updateCamera(1 / 60, true);
  }

  document.getElementById('startBtn').addEventListener('click', start);

  // ---------- HUD ----------
  const spdEl = document.getElementById('spd');
  const spdBar = document.getElementById('spdbar');
  const distEl = document.getElementById('dist');
  const biomeEl = document.getElementById('biome');
  const sectionEl = document.getElementById('section');
  const offEl = document.getElementById('offroad');
  const driftEl = document.getElementById('drift');
  const crashesEl = document.getElementById('crashes');
  const crashEl = document.getElementById('crash');
  const crashSub = document.getElementById('crashSub');
  let crashHideTimer = 0;
  let lastBiome = '';
  let lastSection = '';

  const CRASH_TEXT = {
    rock: 'врезался в валун на ',
    bush: 'влетел в куст на ',
    tree: 'врезался в сосну на ',
  };

  function showCrash(speed, kind) {
    if (!crashEl) return;
    const prefix = CRASH_TEXT[kind] || CRASH_TEXT.tree;
    if (crashSub) crashSub.textContent = prefix + Math.round(speed * 3.6) + ' км/ч';
    crashEl.classList.remove('bush', 'rock', 'tree');
    crashEl.classList.add(kind || 'tree');
    crashEl.classList.add('show');
    clearTimeout(crashHideTimer);
    crashHideTimer = setTimeout(() => crashEl.classList.remove('show'), 1700);
  }

  function updateHUD() {
    spdEl.textContent = String(Math.round(p.speed * 3.6));
    distEl.textContent = String(Math.floor(p.distance));
    spdBar.style.width = Math.min(100, (p.speed / 30) * 100).toFixed(0) + '%';
    spdEl.classList.toggle('fast', p.speed > 22);
    offEl.classList.toggle('show', p.offroad > 0.12 && !p.crashed);
    if (driftEl) driftEl.classList.toggle('show', p.drift > 0.22 && p.speed > 5 && !p.crashed);
    if (crashesEl) crashesEl.textContent = String(p.crashes);

    const blend = getBiomeBlend(p.z);
    let name, cls;
    if (blend < 0.35) {
      name = 'Северный лес';
      cls = '';
    } else if (blend > 0.7) {
      name = 'Открытое поле';
      cls = 'field';
    } else {
      name = 'Опушка';
      cls = 'edge';
    }
    if (name !== lastBiome) {
      lastBiome = name;
      biomeEl.textContent = name;
      biomeEl.className = 'val ' + cls;
    }

    const info = getTrailInfo(p.z);
    let sec = SECTION_NAMES[getSectionTypeAt(p.z)] || '';
    if (info.forkW > 0.12) sec = 'Развилка · выбери колею';
    else if (info.crossK > 0.1) sec = 'Перекрёсток';
    if (sec !== lastSection) {
      lastSection = sec;
      if (sectionEl) sectionEl.textContent = sec;
    }
  }

  // ---------- камера от первого лица ----------
  const EYE_H = 1.52;
  let camYaw = 0;
  let camPitch = -0.1;
  let camRoll = 0;
  let camFov = 68;
  let fovKick = 0;
  let camInit = false;

  const camBase = new THREE.Vector3();

  function updateCamera(dt, instant = false) {
    const sr = clamp((p.speed - 6) / 20, 0, 1);
    // В воздухе покачивание педалирования пропадает; на обочине камеру НЕ трясёт
    // (только мягкий кивок подвески и лёгкий подскок на скорости).
    const wobble = p.airborne ? 0 : 1;
    const bob = Math.sin(p.time * (5.2 + p.speed * 0.32)) * 0.011 * sr * wobble +
      Math.sin(p.time * 2.1 + 0.8) * 0.006;
    const fwdX = Math.sin(p.heading);
    const fwdZ = -Math.cos(p.heading);
    const rightX = Math.cos(p.heading);
    const rightZ = Math.sin(p.heading);
    const latOff = clamp(p.latVel, -7, 7) * 0.006;

    camBase.set(
      p.x + fwdX * 0.1 + rightX * latOff,
      p.y + EYE_H - p.suspension * 0.72 + bob,
      p.z + fwdZ * 0.1 + rightZ * latOff,
    );

    // Взгляд — вперёд по курсу байка; в заносе камера чуть доворачивается
    // в сторону реального движения, чтобы чувствовался снос кормы.
    const lookAngle = p.heading * 0.72 + p.travel * 0.32 + p.steer * 0.05;
    const yawT = -lookAngle;
    const L = 9;
    let pitchT;
    if (p.airborne) {
      pitchT = clamp(p.pitch * 0.62 - 0.05, -0.42, 0.42);
    } else {
      const tX = p.x + Math.sin(lookAngle) * L;
      const tZ = p.z - Math.cos(lookAngle) * L;
      const tY = getHeight(tX, tZ) + 1.24;
      pitchT = Math.atan2(tY - camBase.y, L) * 0.82 - 0.035;
    }
    const rollT = p.lean * 0.72 + p.steer * 0.02 + p.drift * p.steer * 0.12;
    const fovT = 68 + sr * 22 + p.drift * 5.5 + fovKick;

    if (instant || !camInit) {
      camYaw = yawT;
      camPitch = pitchT;
      camRoll = rollT;
      camFov = fovT;
      camInit = true;
    } else {
      const k = 1 - Math.exp(-dt * 10);
      camYaw += wrapAngleNear(yawT - camYaw) * k;
      camPitch += (pitchT - camPitch) * k;
      camRoll += (rollT - camRoll) * (1 - Math.exp(-dt * 8));
      camFov += (fovT - camFov) * Math.min(1, dt * 5);
    }

    // Срыв на заносе: камеру резко заваливает набок.
    let wipeRoll = 0;
    if (p.wipeout > 0) {
      const k = Math.min(1, p.wipeout / 0.25);
      wipeRoll = (p.wipeoutSide || 1) * 0.42 * k;
      camYaw += (p.wipeoutSide || 1) * 0.1 * k * dt * 6;
    }

    // Авария: падение зависит от препятствия — о валун камера резко клюёт носом,
    // в куст — мягко проваливается и заваливается набок, в сосну — откидывается назад.
    const fall = p.crashed ? Math.sin(Math.PI * Math.min(1, p.crashT / CRASH_TIME)) : 0;
    const side = p.crashSide || 1;
    let fallPitch = 0, fallRoll = 0, back = 0, lat = 0;
    if (fall > 0) {
      const kind = p.crashKind || 'tree';
      if (kind === 'rock') {
        camBase.y -= fall * 0.5; back = fall * 0.2; lat = fall * side * 0.16;
        fallPitch = -0.34; fallRoll = side * 0.36; camFov -= fall * 6;
      } else if (kind === 'bush') {
        camBase.y -= fall * 0.28; back = -fall * 0.34; lat = fall * side * 0.06;
        fallPitch = -0.1; fallRoll = side * 0.62; camFov -= fall * 3;
      } else {
        camBase.y -= fall * 0.38; back = -fall * 0.52; lat = fall * side * 0.1;
        fallPitch = -0.2; fallRoll = side * 0.5;
      }
      camBase.x += fwdX * -back + rightX * lat;
      camBase.z += fwdZ * -back + rightZ * lat;
    }

    // Тряска только от ударов/аварий (trauma²) и от срыва; на обочине её нет.
    const sh = Math.max(p.trauma * p.trauma, fall * 0.45);
    const jYaw = (Math.sin(p.time * 47.3 + 1.1) * 0.6 + Math.sin(p.time * 81.7) * 0.4) * sh * 0.075;
    const jPitch = (Math.sin(p.time * 53.9 + 0.4) * 0.6 + Math.sin(p.time * 71.3 + 2.0) * 0.4) * sh * 0.065;
    const jRoll = (Math.sin(p.time * 39.1 + 2.2) * 0.6 + Math.sin(p.time * 67.7 + 0.9) * 0.4) * sh * 0.09;

    camera.position.copy(camBase);
    camera.rotation.set(
      camPitch + jPitch + fall * fallPitch,
      camYaw + jYaw,
      camRoll + jRoll + fall * fallRoll + wipeRoll,
      'YXZ',
    );
    if (Math.abs(camera.fov - camFov) > 0.01) {
      camera.fov = camFov;
      camera.updateProjectionMatrix();
    }
  }

  function snapCamera() {
    updateCamera(1 / 60, true);
    camera.updateMatrixWorld(true);
  }

  // ---------- ближайшие фонари: пул тёплых источников ----------
  const lanternList = [];

  function updateLanternLights() {
    lanternList.length = 0;
    const i0 = Math.floor(-p.z / LANTERN_SPACING) - 1;
    for (let i = i0; i <= i0 + 6; i++) {
      const L = getLantern(i);
      const dz = Math.abs(L.z - p.z);
      if (dz < 38) lanternList.push({ L, dz });
    }
    for (const L of getExtraLanterns(p.z, 38)) {
      lanternList.push({ L, dz: Math.abs(L.z - p.z) });
    }
    lanternList.sort((a, b) => a.dz - b.dz);
    const out = [];
    for (let i = 0; i < Math.min(5, lanternList.length); i++) out.push(lanternList[i].L);
    env.setLanterns(out, p.time);
  }

  // ---------- снежная взвесь из-под колёс ----------
  let sprayBudget = 0;
  function emitSpray(dt) {
    if (!env.spray) return;
    const sr = clamp(p.speed / 22, 0, 1);
    const slip = Math.min(1, Math.abs(p.latVel) / 7);
    const driftAmt = p.crashed ? 0 : p.drift * clamp(p.speed / 9, 0, 1);
    const brakeAmt = (!p.crashed && input.brake && p.speed > 6) ? 0.55 : 0;
    const offAmt = (!p.crashed && p.offroad > 0.12) ? p.offroad * sr * 0.8 : 0;
    const roost = (!p.crashed && input.accel && !input.brake && p.speed > 4 && p.speed < 16 && !p.airborne) ? 0.35 : 0;
    const amt = Math.max(driftAmt * (0.55 + 0.45 * slip), brakeAmt, offAmt, roost);
    sprayBudget += amt * 120 * dt;
    let n = Math.floor(sprayBudget);
    sprayBudget -= n;
    if (n <= 0) return;
    if (n > 6) n = 6;
    for (let i = 0; i < n; i++) {
      const s = (i % 2 === 0 ? 1 : -1) * (0.3 + Math.random() * 0.4);
      const x0 = p.x + s * (0.08 + Math.random() * 0.12) + (Math.random() - 0.5) * 0.16;
      const y0 = p.y + 0.08 + Math.random() * 0.12;
      const z0 = p.z + 0.28 + Math.random() * 0.2;
      const vx = -p.latVel * (0.35 + Math.random() * 0.4) + s * (0.6 + Math.random() * 1.6) + (Math.random() - 0.5) * 1.2;
      const vy = 0.9 + amt * 2.6 + Math.random() * 1.3;
      const vz = 0.8 + p.speed * (0.06 + Math.random() * 0.07) + Math.random() * 0.9;
      const size = 0.055 + Math.random() * 0.085 + amt * 0.05;
      const life = 0.45 + Math.random() * 0.5;
      env.spray.emit(x0, y0, z0, vx, vy, vz, size, life);
    }
  }

  // ---------- шаг симуляции ----------
  function tick(dt) {
    const events = physics.step(dt, input);
    for (const ev of events) {
      if (ev.type === 'land') {
        audio.thud(ev.strength);
        fovKick = Math.min(14, fovKick + 2 + ev.strength * 4.5);
        burstSpray(ev.strength);
      } else if (ev.type === 'bump') {
        fovKick = Math.min(14, fovKick + ev.strength * 2.4);
      } else if (ev.type === 'hit') {
        if (ev.kind === 'bush') {
          audio.thud(ev.strength * 0.7);
          audio.crack();
        } else if (ev.kind === 'rock') {
          audio.thud(ev.strength);
          audio.crack();
        } else {
          audio.crack();
        }
        fovKick = Math.min(14, fovKick + 1.5 + ev.strength * 3);
        burstSpray(0.4 + ev.strength * 0.6);
      } else if (ev.type === 'crash') {
        const kind = ev.kind || 'tree';
        if (kind === 'bush') {
          audio.thud(0.7);
          audio.crack();
        } else if (kind === 'rock') {
          audio.thud(1);
          audio.crack();
        } else {
          audio.crack();
          audio.thud(0.9);
        }
        fovKick = 14;
        burstSpray(1);
        showCrash(p.lastCrashSpeed, kind);
      } else if (ev.type === 'respawn') {
        fovKick = 0;
      }
    }
    fovKick *= Math.exp(-dt * 3.4);

    world.update(p.z, 2);
    applyBiome(getBiomeBlend(p.z));
    emitSpray(dt);
    bike.update(dt, {
      speed: p.speed,
      steer: p.steer,
      lean: p.lean,
      latVel: p.latVel,
      drift: p.drift,
      suspension: p.suspension,
      offroad: p.offroad,
      time: p.time,
      airborne: p.airborne,
      brake: input.brake,
      pedal: input.accel && !input.brake && !p.crashed,
    });
    updateCamera(dt, false);
    env.followSun(p.x, p.z, p.time);
    env.setSpeedFx(clamp((p.speed - 14) / 14, 0, 1));
    env.updateParticles(dt, p.time);
    updateLanternLights();
    updateHUD();
    audio.update(clamp(p.speed / 24, 0, 1), p.offroad, p.drift, Math.abs(p.latVel) / 8);
  }

  /** Разовый выброс снега при ударе/приземлении. */
  function burstSpray(power) {
    if (!env.spray) return;
    const n = Math.round(8 + power * 22);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 0.6 + Math.random() * 2.2 * power;
      env.spray.emit(
        p.x + Math.cos(a) * 0.25, p.y + 0.12 + Math.random() * 0.25, p.z - 0.2 + Math.sin(a) * 0.25,
        Math.cos(a) * r, 1.2 + Math.random() * 2.4 * power, Math.sin(a) * r + 0.8 + p.speed * 0.08,
        0.07 + Math.random() * 0.1, 0.5 + Math.random() * 0.55,
      );
    }
  }

  // ---------- игровой цикл ----------
  let last = performance.now();

  function frame(now) {
    const dt = clamp((now - last) / 1000, 0.001, 0.05);
    last = now;
    if (running) tick(dt);
    env.render();
    requestAnimationFrame(frame);
  }

  // Стартовая картинка за оверлеем: первый участок леса уже построен.
  world.update(p.z, 999);
  applyBiome(getBiomeBlend(p.z));
  snapCamera();
  updateLanternLights();
  env.followSun(p.x, p.z, 0);
  updateHUD();
  requestAnimationFrame(frame);

  // Отладочный доступ (используется для автотестов и отладки в консоли).
  window.__bikeTrail = {
    physics, world, renderer, scene, camera, env, bike,
    getInput: () => ({ ...input, keys }),
    tick, snapCamera,
    render: () => env.render(),
    get running() { return running; },
    getTrailCenter, getHeight, getLantern,
    getTrailInfo, getLaneInfo, getLaneSignAt, getRideCenter, getExtraLanterns,
    getForkW, getCrossFeature, getObstacleAt, FORK_FIRST, FORK_PERIOD, CROSS_FIRST, CROSS_PERIOD,
  };
}

try {
  boot();
} catch (err) {
  console.error(err);
  const el = document.getElementById('fatal');
  if (el) {
    el.hidden = false;
    el.textContent = 'Не удалось запустить 3D-сцену: ' + (err && err.message ? err.message : err);
  }
}

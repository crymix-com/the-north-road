// main.js — точка входа: ввод, камера от первого лица, звук, HUD и игровой цикл.

import * as THREE from 'three';
import { createScene } from './scene.js';
import {
  createWorld, getBiomeBlend, getTrailCenter, getHeight, getLantern, getSectionTypeAt, LANTERN_SPACING,
  getTrailInfo, getLaneInfo, getLaneSignAt, getRideCenter, getExtraLanterns,
  getForkW, getCrossFeature, getObstacleAt, getSidePathAt, getRidingSurface,
  getBridgeInfo, bridgeIndexAt, BRIDGE_FIRST, BRIDGE_PERIOD,
  setCalmMode, isCalmMode, isMegaBridge, getBridgesInRange,
  isBridgeClearing, inMegaLanding, getBridgeDeckY, getBridgeRailAt, getBendKindAt, BEND_GAP,
  MEGA_BRIDGE_FIRST, MEGA_BRIDGE_PERIOD, MEGA_BRIDGE_LENGTH,
  FORK_FIRST, FORK_PERIOD, CROSS_FIRST, CROSS_PERIOD,
} from './world.js';
import { createBike } from './bike.js';
import { createPhysics, CRASH_TIME } from './physics.js';
import { MusicPlayer } from './music.js';
import { createOnlineBoard } from './online.js';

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
    this.calm = false;
  }

  /** В спокойном Lo-Fi-режиме ветер и шипение снега тише и мягче. */
  setCalm(on) {
    this.calm = !!on;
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
    const calmK = this.calm ? 0.55 : 1;
    const g = (0.012 + speedRatio * 0.085 + offroad * 0.03) * calmK;
    this.windGain.gain.setTargetAtTime(g, t, 0.25);
    this.windFilter.frequency.setTargetAtTime(420 + speedRatio * 1200 * (this.calm ? 0.72 : 1), t, 0.35);
    if (this.hissGain) {
      const h = Math.min(1, drift * 0.85 + slip * 0.45 + offroad * 0.12) * (0.05 + speedRatio * 0.06) * calmK;
      this.hissGain.gain.setTargetAtTime(h, t, 0.08);
      this.hissFilter.frequency.setTargetAtTime(1700 + drift * 1600 + speedRatio * 500, t, 0.1);
    }
  }

  /** Мгновенно убрать шум ветра и шипение (пауза, выход в меню). */
  silence() {
    if (!this.enabled) return;
    const t = this.ctx.currentTime;
    this.windGain.gain.setTargetAtTime(0, t, 0.04);
    if (this.hissGain) this.hissGain.gain.setTargetAtTime(0, t, 0.04);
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
  canvas.tabIndex = 0; // canvas может держать фокус клавиатуры, даже если фокус ушёл с кнопки
  const env = createScene(canvas);
  const { renderer, scene, camera, applyBiome } = env;

  const world = createWorld(scene);
  const physics = createPhysics();
  const bike = createBike();
  camera.add(bike.root); // кокпит рисуется в системе координат камеры (вид от первого лица)
  const audio = new RideAudio();
  const music = new MusicPlayer();

  const p = physics.state;

  // ---------- ввод ----------
  // Клавиши слушаем в фазе перехвата (capture) на window: событие дойдёт, даже если
  // фокус остался на кнопке «В лес» или какой-то элемент страницы остановил всплытие.
  // Экранные кнопки (тач/мышь) кладут те же коды в отдельное множество virtual.
  const keys = new Set();
  const virtual = new Set();
  const input = { left: false, right: false, accel: false, brake: false };

  function syncInput() {
    const has = (c) => keys.has(c) || virtual.has(c);
    input.left = has('ArrowLeft') || has('KeyA');
    input.right = has('ArrowRight') || has('KeyD');
    input.accel = has('ArrowUp') || has('KeyW');
    input.brake = has('ArrowDown') || has('KeyS');
  }

  // Раскладка не важна: код клавиши берём из e.code, а если браузер его не дал —
  // распознаём и русскую раскладку (Ц/Ф/Ы/В = W/A/S/D), и устаревший e.keyCode.
  const KEY_BY_KEY = {
    w: 'KeyW', a: 'KeyA', s: 'KeyS', d: 'KeyD',
    ц: 'KeyW', ф: 'KeyA', ы: 'KeyS', в: 'KeyD',
    m: 'KeyM', p: 'KeyP', n: 'KeyN', l: 'KeyL', '[': 'BracketLeft', ']': 'BracketRight',
    ь: 'KeyM', з: 'KeyP', т: 'KeyN', д: 'KeyL', х: 'BracketLeft', ъ: 'BracketRight',
    arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown',
    ' ': 'Space', spacebar: 'Space', enter: 'Enter',
  };
  const KEY_BY_WHICH = {
    87: 'KeyW', 65: 'KeyA', 83: 'KeyS', 68: 'KeyD',
    38: 'ArrowUp', 40: 'ArrowDown', 37: 'ArrowLeft', 39: 'ArrowRight',
    32: 'Space', 13: 'Enter',
  };
  function codeOf(e) {
    const code = e.code;
    if (code && code !== 'Unidentified' && /^(Key[A-Z]|Arrow|Space|Enter)/.test(code)) return code;
    const k = (e.key || '').toLowerCase();
    if (KEY_BY_KEY[k]) return KEY_BY_KEY[k];
    const kc = e.keyCode || e.which || 0;
    return KEY_BY_WHICH[kc] || code || k;
  }
  const HANDLED = new Set([
    'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space',
    'KeyW', 'KeyA', 'KeyS', 'KeyD',
  ]);

  let sawKey = false;
  const isEditable = (t) => !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);

  window.addEventListener('keydown', (e) => {
    const code = codeOf(e);
    sawKey = true;
    if (autoTouch) { autoTouch = false; setTouch(coarse); }
    // Esc — пауза / продолжить (работает и когда фокус на ползунке громкости в паузе).
    if ((code === 'Escape' || e.key === 'Escape') && running) {
      e.preventDefault();
      if (!e.repeat) { if (paused) resumeGame(); else pauseGame(); }
      return;
    }
    // Пока игрок пишет ник (или крутит ползунок), клавиши не управляют байком
    // и не срабатывают как горячие: буквы ника могут совпадать с P/M/L/N.
    if (isEditable(e.target)) { syncInput(); return; }
    // Горячие клавиши плеера и режима (не участвуют в управлении байком).
    if (!e.repeat) {
      if (code === 'KeyM') music.toggleMute();
      else if (code === 'KeyP') music.toggle();
      else if (code === 'KeyN') music.next();
      else if (code === 'KeyL') toggleMode();
      else if (code === 'BracketLeft') music.nudgeVolume(-0.07);
      else if (code === 'BracketRight') music.nudgeVolume(0.07);
    }
    if (HANDLED.has(code)) {
      e.preventDefault();
      if (!paused) keys.add(code);
    }
    // Shift/CapsLock не должны «залипать»: всегда пересобираем состояние
    syncInput();
    // Enter/Space на кнопке (режим, вкладка таблицы) не должны запускать заезд.
    const isButton = !!e.target && (e.target.tagName === 'BUTTON' || e.target.tagName === 'A');
    const activator = code === 'Enter' || code === 'Space';
    const wantsStart = activator || code === 'KeyW' || code === 'ArrowUp';
    if (!running && wantsStart && !(isButton && activator)) start();
  }, true);
  window.addEventListener('focusin', (e) => {
    if (isEditable(e.target)) { keys.clear(); syncInput(); }
  });
  window.addEventListener('keyup', (e) => {
    const code = codeOf(e);
    keys.delete(code);
    // если keyup пришёл без нашего code (сменили раскладку) — снимаем по keyCode
    const kc = KEY_BY_WHICH[e.keyCode || e.which || 0];
    if (kc) keys.delete(kc);
    syncInput();
  }, true);
  // Страница потеряла фокус — сбрасываем зажатые клавиши (иначе байк «уедет» сам).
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

  // ---------- экранные кнопки (телефон / мышь) ----------
  // Появляются на сенсорных экранах, а также сами через 6 секунд, если после
  // старта не пришло ни одного нажатия клавиатуры — тогда играть можно мышью.
  const touchEl = document.getElementById('touch');
  const touchBtns = touchEl ? Array.from(touchEl.querySelectorAll('.tbtn')) : [];
  const coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  let autoTouch = false;
  let idleTimer = 0;
  function setTouch(on) {
    document.body.classList.toggle('touch-on', !!on);
    if (touchEl) touchEl.setAttribute('aria-hidden', on ? 'false' : 'true');
  }
  function armIdleTouch() {
    clearTimeout(idleTimer);
    if (coarse) { setTouch(true); return; }
    idleTimer = setTimeout(() => {
      if (running && !sawKey) { autoTouch = true; setTouch(true); }
    }, 6000);
  }
  for (const btn of touchBtns) {
    const code = btn.dataset.key;
    const press = (e) => {
      e.preventDefault();
      virtual.add(code);
      btn.classList.add('held');
      if (autoTouch) { autoTouch = false; } // мышью тоже можно играть, кнопки оставляем
      syncInput();
      try { btn.setPointerCapture(e.pointerId); } catch (_) { /* не критично */ }
    };
    const release = () => {
      virtual.delete(code);
      btn.classList.remove('held');
      syncInput();
    };
    btn.addEventListener('pointerdown', press);
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  window.addEventListener('touchstart', () => { if (running) setTouch(true); }, { passive: true });
  // Клик по полю игры возвращает фокус клавиатуры (если он ушёл на адресную строку и т.п.)
  canvas.addEventListener('pointerdown', () => {
    try { canvas.focus({ preventScroll: true }); } catch (_) { /* не критично */ }
  });

  // ---------- состояния игры, режимы и плеер ----------
  let running = false;
  const overlay = document.getElementById('overlay');
  const hudEl = document.getElementById('hud');
  const modeRow = document.getElementById('mode');
  const modeBtns = Array.from(document.querySelectorAll('.mode'));

  const MODE_KEY = 'severnaya-mode-v1';
  let gameMode = 'normal';
  try {
    const savedMode = localStorage.getItem(MODE_KEY);
    if (savedMode === 'lofi' || savedMode === 'normal') gameMode = savedMode;
  } catch (_) { /* localStorage недоступен */ }

  // ---------- ник и таблица лидеров ----------
  // Без ника заезд не начинается. Рекорды хранятся в localStorage этого браузера:
  // у каждого ника — лучшая дистанция отдельно в «Спуске» и «Тихом вечере».
  const NICK_KEY = 'severnaya-nick-v1';
  const LEADER_KEY = 'severnaya-leaders-v1';
  const NICK_MIN = 2;
  const NICK_MAX = 16;
  const nickForm = document.getElementById('nickForm');
  const nickInput = document.getElementById('nickInput');
  const nickHint = document.getElementById('nickHint');
  const startBtn = document.getElementById('startBtn');
  const lbList = document.getElementById('lbList');
  const lbEmpty = document.getElementById('lbEmpty');
  const lbTabs = Array.from(document.querySelectorAll('.lb-tab'));
  const hudNick = document.getElementById('hudNick');

  const NICK_HINT = 'Впиши ник (2–16 символов) — без него заезд не начнётся';
  const emptyScore = () => ({ dist: 0, crashes: 0, date: 0 });

  function nickKey(nick) {
    return String(nick || '').trim().toLowerCase();
  }

  function validateNick(raw) {
    const s = String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s) return { ok: false, error: 'Сначала впиши ник — без него заезд не начнётся' };
    if (s.length < NICK_MIN) return { ok: false, error: 'Ник слишком короткий — нужно минимум 2 символа' };
    if (s.length > NICK_MAX) return { ok: false, error: 'Ник слишком длинный — максимум 16 символов' };
    return { ok: true, nick: s };
  }

  function loadLeaders() {
    try {
      const data = JSON.parse(localStorage.getItem(LEADER_KEY) || 'null');
      const arr = data && Array.isArray(data.players) ? data.players : [];
      const clean = (s) => ({
        dist: Math.max(0, Math.floor(Number(s && s.dist) || 0)),
        crashes: Math.max(0, Math.floor(Number(s && s.crashes) || 0)),
        date: Number(s && s.date) || 0,
      });
      const seen = new Set();
      const out = [];
      for (const raw of arr) {
        if (!raw || typeof raw.nick !== 'string') continue;
        const nick = raw.nick.replace(/\s+/g, ' ').trim().slice(0, 32);
        const key = nickKey(nick);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({ key, nick, normal: clean(raw.normal), lofi: clean(raw.lofi) });
      }
      return out;
    } catch (_) { return []; }
  }

  let leaders = loadLeaders();
  let playerNick = '';
  let highlightNick = '';
  let lbBest = 0;
  let lbLastWrite = 0;
  let lbViewMode = gameMode;

  function persistLeaders() {
    try { localStorage.setItem(LEADER_KEY, JSON.stringify({ v: 1, players: leaders })); } catch (_) { /* localStorage недоступен */ }
  }

  function bestOf(nick, mode) {
    const key = nickKey(nick);
    if (!key) return 0;
    const e = leaders.find((x) => x.key === key);
    return (e && e[mode] && e[mode].dist) || 0;
  }

  function saveLeaderEntry(nick, mode, dist, crashes) {
    const v = validateNick(nick);
    const d = Math.floor(Number(dist) || 0);
    if (!v.ok || d <= 0) return false;
    const m = mode === 'lofi' ? 'lofi' : 'normal';
    let e = leaders.find((x) => x.key === nickKey(v.nick));
    if (!e) {
      e = { key: nickKey(v.nick), nick: v.nick, normal: emptyScore(), lofi: emptyScore() };
      leaders.push(e);
    }
    if (d <= e[m].dist) return false;
    // Написание ника в таблице не меняем при обновлении рекорда: «снежный волк»
    // и «Снежный Волк» — один и тот же игрок.
    e[m] = { dist: d, crashes: Math.max(0, Math.floor(Number(crashes) || 0)), date: Date.now() };
    persistLeaders();
    return true;
  }

  function boardRows(mode) {
    const m = mode === 'lofi' ? 'lofi' : 'normal';
    return leaders
      .map((e) => ({ nick: e.nick, key: e.key, dist: e[m].dist, crashes: e[m].crashes, date: e[m].date }))
      .filter((r) => r.dist > 0)
      .sort((a, b) => b.dist - a.dist || (a.date - b.date) || a.nick.localeCompare(b.nick, 'ru'));
  }

  function fmtDist(m) {
    const n = Math.floor(m);
    try { return n.toLocaleString('ru-RU') + ' м'; } catch (_) { return n + ' м'; }
  }

  function renderLeaderboard() {
    if (!lbList || !lbTabs.length) return;
    const mode = lbViewMode === 'lofi' ? 'lofi' : 'normal';
    for (const b of lbTabs) {
      const on = b.dataset.lbmode === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const rows = boardRows(mode);
    const hk = highlightNick ? nickKey(highlightNick) : '';
    const makeRow = (r, i, pinned) => {
      const li = document.createElement('li');
      const me = !!hk && r.key === hk;
      li.className = 'lb-row' + (i === 0 ? ' top1' : i === 1 ? ' top2' : i === 2 ? ' top3' : '') + (me ? ' me' : '') + (pinned ? ' pinned' : '');
      const rank = document.createElement('span');
      rank.className = 'lb-rank';
      rank.textContent = String(i + 1);
      const nick = document.createElement('span');
      nick.className = 'lb-nick';
      nick.textContent = r.nick;
      const dist = document.createElement('span');
      dist.className = 'lb-dist';
      dist.textContent = fmtDist(r.dist);
      li.append(rank, nick, dist);
      return li;
    };

    lbList.textContent = '';
    const top = rows.slice(0, 10);
    top.forEach((r, i) => lbList.appendChild(makeRow(r, i, false)));
    // Если игрок вне топ-10, его строка всё равно видна под таблицей.
    const myIdx = hk ? rows.findIndex((r) => r.key === hk) : -1;
    if (myIdx >= 10) lbList.appendChild(makeRow(rows[myIdx], myIdx, true));
    lbList.hidden = rows.length === 0;
    if (lbEmpty) lbEmpty.hidden = rows.length > 0;
  }

  /** Сохранить текущую лучшую дистанцию игрока (не чаще раза в 0.5 с в тике). */
  function flushScore() {
    lbLastWrite = performance.now();
    if (!running || !playerNick) return false;
    const d = Math.floor(p.distance);
    if (d <= lbBest) return false;
    if (saveLeaderEntry(playerNick, gameMode, d, p.crashes)) {
      lbBest = d;
      renderLeaderboard();
      queueOnline(nickKey(playerNick), gameMode, d);
      return true;
    }
    return false;
  }

  function updateNickUI(showError = false) {
    const v = validateNick(nickInput ? nickInput.value : '');
    if (startBtn) startBtn.disabled = !v.ok;
    if (nickHint) {
      if (v.ok) {
        nickHint.textContent = 'Ник принят — можно в лес';
        nickHint.className = 'nickhint ok';
      } else if (showError) {
        nickHint.textContent = v.error;
        nickHint.className = 'nickhint bad';
      } else {
        nickHint.textContent = NICK_HINT;
        nickHint.className = 'nickhint';
      }
    }
    if (nickInput) {
      nickInput.classList.remove('bad');
      if (showError && !v.ok) {
        void nickInput.offsetWidth; // перезапуск анимации «дрожания»
        nickInput.classList.add('bad');
      }
    }
    return v;
  }

  function onNickInput() {
    const v = updateNickUI(false);
    highlightNick = v.ok ? v.nick : '';
    renderLeaderboard();
  }

  if (nickForm) nickForm.addEventListener('submit', (e) => { e.preventDefault(); start(); });
  if (nickInput) {
    nickInput.addEventListener('input', onNickInput);
    nickInput.addEventListener('focus', () => { keys.clear(); syncInput(); });
    // Enter в поле ника: даже с пустым или коротким ником показываем причину,
    // по которой заезд не начался (обычный submit у заблокированной кнопки молчит).
    nickInput.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === 'Enter') {
        e.preventDefault();
        start();
      }
    });
  }
  for (const b of lbTabs) {
    b.addEventListener('click', () => {
      lbViewMode = b.dataset.lbmode === 'lofi' ? 'lofi' : 'normal';
      renderLeaderboard();
    });
  }
  window.addEventListener('pagehide', () => {
    flushScore();
    flushOnlineOnHide();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // Свернули вкладку / приложение — заезд встаёт на паузу, чтобы не разбиться без игрока.
      if (running && !paused) pauseGame();
      flushScore();
      flushOnlineOnHide();
    } else if (onlineEnabled) {
      maybeRefreshOnline(15000);
    }
  });
  window.addEventListener('online', () => {
    if (!onlineEnabled) return;
    onlineRetryAt = 0;
    onlineRetryDelay = 0;
    onlineRefreshDelay = 0;
    refreshOnline();
    if (onlinePending.size) scheduleOnlineFlush(400, true);
  });

  // ---------- общая онлайн-таблица (Firebase Realtime Database, опционально) ----------
  // Если в js/online-config.js не задан databaseURL, всё работает как раньше:
  // рекорды хранятся только в localStorage этого браузера.
  const ONLINE_PENDING_KEY = 'severnaya-online-pending-v1';
  const onlineCfg = (typeof window !== 'undefined' && window.SEVERNAYA_ONLINE_CONFIG && typeof window.SEVERNAYA_ONLINE_CONFIG === 'object')
    ? window.SEVERNAYA_ONLINE_CONFIG
    : {};
  const onlineBoard = createOnlineBoard({
    databaseURL: onlineCfg.databaseURL,
    root: onlineCfg.root,
    onChange: () => { onOnlineBoardChange(); },
  });
  const onlineEnabled = !!onlineBoard.enabled;
  const ONLINE_MODES = ['normal', 'lofi'];
  const ONLINE_DIST_MAX = 1000000;
  const ONLINE_MIN_GAP = 8000;        // как часто отправлять рекорд, пока идёт заезд
  const ONLINE_IDLE_GAP = 900;        // ...и в спокойном состоянии (старт, финиш, пауза)
  const ONLINE_RETRY_MIN = 4000;      // первая пауза после ошибки отправки
  const ONLINE_RETRY_MAX = 60000;
  const ONLINE_REFRESH_EVERY = 60000; // плановое обновление общей таблицы
  const ONLINE_REFRESH_MIN = 15000;   // пауза перед повтором, если база не ответила
  const LB_FOOT_LOCAL = 'Лучшая дистанция ника в каждом режиме. Рекорды хранятся в этом браузере.';
  const LB_FOOT_ONLINE = 'Лучшая дистанция ника в каждом режиме. Общая таблица для всех игроков.';
  const lbStatus = document.getElementById('lbStatus');
  const lbFoot = document.getElementById('lbFoot');

  let onlinePending = loadOnlinePending();
  let onlineBusy = false;
  let onlineRefreshing = false;
  let onlineLastAttemptAt = 0;
  let onlineFlushTimer = 0;
  let onlineFlushDue = 0;
  let onlineRetryAt = 0;     // performance.now(), до какого момента не повторять отправку
  let onlineRetryDelay = 0;
  let onlineRefreshTimer = 0;
  let onlineRefreshDelay = 0;

  function pendingId(key, mode) {
    return (mode === 'lofi' ? 'lofi' : 'normal') + '\u001f' + key;
  }

  function splitPendingId(id) {
    const s = String(id || '');
    const i = s.indexOf('\u001f');
    if (i <= 0) return { mode: 'normal', key: s };
    return { mode: s.slice(0, i) === 'lofi' ? 'lofi' : 'normal', key: s.slice(i + 1) };
  }

  function loadOnlinePending() {
    const out = new Map();
    try {
      const data = JSON.parse(localStorage.getItem(ONLINE_PENDING_KEY) || 'null');
      const list = data && Array.isArray(data.entries) ? data.entries : [];
      for (const raw of list) {
        if (!raw || typeof raw.key !== 'string' || !raw.key || raw.key.length > 64) continue;
        const mode = raw.mode === 'lofi' ? 'lofi' : (raw.mode === 'normal' ? 'normal' : '');
        const dist = Math.floor(Number(raw.dist));
        if (!mode || !Number.isFinite(dist) || dist <= 0 || dist > ONLINE_DIST_MAX) continue;
        const id = pendingId(raw.key, mode);
        if (dist > (out.get(id) || 0)) out.set(id, dist);
      }
    } catch (_) { /* повреждённая очередь не должна мешать заезду */ }
    return out;
  }

  function persistOnlinePending() {
    try {
      const entries = [];
      for (const [id, dist] of onlinePending) {
        const p = splitPendingId(id);
        entries.push({ key: p.key, mode: p.mode, dist });
      }
      if (entries.length) localStorage.setItem(ONLINE_PENDING_KEY, JSON.stringify({ v: 1, entries }));
      else localStorage.removeItem(ONLINE_PENDING_KEY);
    } catch (_) { /* localStorage недоступен */ }
  }

  function cleanRemoteScore(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const dist = Math.floor(Number(raw.dist));
    const crashes = Math.floor(Number(raw.crashes));
    const date = Number(raw.date);
    if (!Number.isFinite(dist) || dist <= 0 || dist > ONLINE_DIST_MAX) return null;
    if (!Number.isFinite(crashes) || crashes < 0 || crashes > ONLINE_DIST_MAX) return null;
    if (!Number.isFinite(date) || date <= 0) return null;
    return { dist, crashes, date };
  }

  /** Влить записи общей таблицы в локальную (берём максимум; написание ника из базы — каноническое). */
  function mergeRemoteRecords(records) {
    if (!Array.isArray(records)) return 0;
    let changed = 0;
    for (const rec of records) {
      if (!rec || typeof rec !== 'object') continue;
      const v = validateNick(rec.nick);
      if (!v.ok) continue;
      const key = nickKey(v.nick);
      if (rec.key && rec.key !== key) continue;
      let e = leaders.find((x) => x.key === key);
      let dirty = false;
      if (!e) {
        e = { key, nick: v.nick, normal: emptyScore(), lofi: emptyScore() };
        leaders.push(e);
        dirty = true;
      } else if (e.nick !== v.nick) {
        e.nick = v.nick;
        dirty = true;
      }
      for (const m of ONLINE_MODES) {
        const s = cleanRemoteScore(rec[m]);
        if (s && s.dist > e[m].dist) {
          e[m] = s;
          dirty = true;
        }
      }
      if (dirty) changed++;
    }
    return changed;
  }

  function applyRemote(records) {
    const changed = mergeRemoteRecords(records);
    if (changed) {
      persistLeaders();
      if (playerNick) lbBest = Math.max(lbBest, bestOf(playerNick, gameMode));
      renderLeaderboard();
    }
    return changed;
  }

  /** Поставить рекорд в очередь на отправку в общую таблицу. */
  function queueOnline(key, mode, dist) {
    if (!onlineEnabled || !key) return false;
    const m = mode === 'lofi' ? 'lofi' : 'normal';
    const d = Math.floor(Number(dist) || 0);
    if (d <= 0 || d > ONLINE_DIST_MAX) return false;
    const id = pendingId(key, m);
    if (d <= (onlinePending.get(id) || 0)) return false;
    onlinePending.set(id, d);
    persistOnlinePending();
    scheduleOnlineFlush(running ? ONLINE_MIN_GAP : ONLINE_IDLE_GAP);
    updateOnlineUI();
    return true;
  }

  /** Локальные рекорды, которых ещё нет в общей таблице (или они там меньше). */
  function enqueueLocalDiffs() {
    if (!onlineEnabled) return 0;
    let queued = 0;
    for (const e of leaders) {
      for (const m of ONLINE_MODES) {
        const d = e[m].dist;
        if (d > 0 && d > onlineBoard.remoteScore(e.key, m) && queueOnline(e.key, m, d)) queued++;
      }
    }
    return queued;
  }

  function scheduleOnlineFlush(delay, force = false) {
    if (!onlineEnabled || !onlinePending.size) return;
    const now = performance.now();
    let due = now + Math.max(0, Number(delay) || 0);
    if (onlineRetryAt > due) due = onlineRetryAt;
    // Более ранний запланированный сброс не отодвигаем.
    if (!force && onlineFlushTimer && onlineFlushDue && onlineFlushDue <= due) return;
    if (onlineFlushTimer) clearTimeout(onlineFlushTimer);
    onlineFlushDue = due;
    onlineFlushTimer = setTimeout(() => {
      onlineFlushTimer = 0;
      onlineFlushDue = 0;
      flushOnline();
    }, Math.max(0, due - now));
  }

  /** Собрать корректный результат для отправки из локальной записи и очереди. */
  function pendingScore(entry, mode, dist) {
    const rec = entry && entry[mode];
    const d = Math.max(Math.floor(Number(dist) || 0), Math.floor(Number(rec && rec.dist) || 0));
    if (!(d > 0) || d > ONLINE_DIST_MAX) return null;
    const crashes = Math.max(0, Math.floor(Number(rec && rec.crashes) || 0));
    const date = Number(rec && rec.date) || 0;
    return { dist: d, crashes, date: date > 0 ? date : Date.now() };
  }

  async function flushOnline(opts = {}) {
    if (!onlineEnabled) return { ok: false, disabled: true };
    if (onlineBusy) return { ok: false, busy: true };
    if (!onlinePending.size) {
      updateOnlineUI();
      return { ok: true, pushed: 0, remaining: 0 };
    }
    const now = performance.now();
    if (onlineRetryAt > now && !opts.force) {
      scheduleOnlineFlush(onlineRetryAt - now, true);
      return { ok: false, retry: true, retryAt: onlineRetryAt, remaining: onlinePending.size };
    }
    if (onlineFlushTimer) { clearTimeout(onlineFlushTimer); onlineFlushTimer = 0; onlineFlushDue = 0; }
    onlineBusy = true;
    updateOnlineUI();
    let pushed = 0;
    let lastError = '';
    let failed = false;
    try {
      while (onlinePending.size) {
        const first = onlinePending.entries().next().value;
        if (!first) break;
        const id = first[0];
        const want = first[1];
        const parts = splitPendingId(id);
        const mode = parts.mode === 'lofi' ? 'lofi' : 'normal';
        const key = parts.key;
        const entry = leaders.find((x) => x.key === key);
        const score = entry ? pendingScore(entry, mode, want) : null;
        if (!entry || !score) {
          // Локальной записи больше нет — отправлять нечего.
          onlinePending.delete(id);
          persistOnlinePending();
          continue;
        }
        const res = await onlineBoard.push({
          key,
          nick: entry.nick,
          mode,
          score,
          keepalive: !!opts.keepalive,
        });
        if (res && res.ok) {
          pushed++;
          onlineRetryDelay = 0;
          onlineRetryAt = 0;
          const cur = onlinePending.get(id) || 0;
          // Если, пока отправляли, рекорд успел вырасти — оставляем новое значение в очереди.
          if (cur <= score.dist) onlinePending.delete(id);
          else onlinePending.set(id, cur);
          persistOnlinePending();
          if (res.record) applyRemote([res.record]);
          continue;
        }
        lastError = (res && res.error) || 'network';
        if (res && res.retry === false) {
          // База отклонила запись навсегда (неверный формат, нет такого адреса) — не копим вечно.
          onlinePending.delete(id);
          persistOnlinePending();
          continue;
        }
        // Временная ошибка (сеть, таймаут, 401/403/5xx): оставляем в очереди и повторяем с паузой.
        onlineRetryDelay = onlineRetryDelay ? Math.min(ONLINE_RETRY_MAX, onlineRetryDelay * 2) : ONLINE_RETRY_MIN;
        onlineRetryAt = performance.now() + onlineRetryDelay;
        failed = true;
        break;
      }
    } finally {
      onlineBusy = false;
      updateOnlineUI();
    }
    if (onlinePending.size) {
      if (failed) scheduleOnlineFlush(Math.max(0, onlineRetryAt - performance.now()), true);
      else scheduleOnlineFlush(running ? ONLINE_MIN_GAP : ONLINE_IDLE_GAP);
    }
    return failed
      ? { ok: false, error: lastError, retry: true, pushed, remaining: onlinePending.size, retryAt: onlineRetryAt }
      : { ok: true, pushed, remaining: onlinePending.size };
  }

  /** Дослать очередь, когда вкладка уходит в фон / закрывается (fetch с keepalive). */
  function flushOnlineOnHide() {
    if (!onlineEnabled || !onlinePending.size || onlineBusy) return;
    flushOnline({ keepalive: true, force: true });
  }

  function onOnlineBoardChange() {
    if (!onlineEnabled) return;
    if (onlineBoard.phase === 'online') {
      applyRemote(onlineBoard.records());
      enqueueLocalDiffs();
    }
    updateOnlineUI();
  }

  function scheduleOnlineRefresh(delay) {
    if (!onlineEnabled) return;
    if (onlineRefreshTimer) clearTimeout(onlineRefreshTimer);
    onlineRefreshTimer = setTimeout(() => {
      onlineRefreshTimer = 0;
      refreshOnline();
    }, Math.max(0, Number(delay) || 0));
  }

  async function refreshOnline() {
    if (!onlineEnabled || onlineRefreshing) return { ok: false, busy: onlineRefreshing, disabled: !onlineEnabled };
    onlineRefreshing = true;
    onlineLastAttemptAt = Date.now();
    if (onlineRefreshTimer) { clearTimeout(onlineRefreshTimer); onlineRefreshTimer = 0; }
    let res;
    try {
      res = await onlineBoard.refresh();
    } finally {
      onlineRefreshing = false;
    }
    if (res && res.ok) {
      onlineRefreshDelay = 0;
      applyRemote(res.records || []);
      enqueueLocalDiffs();
      if (onlinePending.size) scheduleOnlineFlush(running ? ONLINE_MIN_GAP : ONLINE_IDLE_GAP);
      scheduleOnlineRefresh(ONLINE_REFRESH_EVERY);
    } else {
      onlineRefreshDelay = (res && res.retry === false)
        ? ONLINE_REFRESH_EVERY
        : (onlineRefreshDelay ? Math.min(ONLINE_REFRESH_EVERY, onlineRefreshDelay * 2) : ONLINE_REFRESH_MIN);
      scheduleOnlineRefresh(onlineRefreshDelay);
    }
    updateOnlineUI();
    return res;
  }

  /** Обновить таблицу, только если давно не пытались (старт заезда, возврат на вкладку). */
  function maybeRefreshOnline(staleMs = 15000) {
    if (!onlineEnabled || onlineRefreshing) return;
    const gap = Math.max(1000, Number(staleMs) || 15000);
    if (Date.now() - onlineLastAttemptAt < gap) return;
    refreshOnline();
  }

  function updateOnlineUI() {
    if (!lbStatus) return;
    if (!onlineEnabled) {
      lbStatus.hidden = true;
      lbStatus.textContent = '';
      lbStatus.className = 'lb-status';
      lbStatus.removeAttribute('title');
      if (lbFoot) lbFoot.textContent = LB_FOOT_LOCAL;
      return;
    }
    const phase = onlineBoard.phase;
    let text;
    if (phase === 'loading') {
      text = 'Подключаю общую таблицу…';
    } else if (phase === 'online') {
      text = (onlineBusy || onlinePending.size > 0)
        ? 'Общая таблица · отправляю рекорд…'
        : 'Общая таблица · онлайн';
    } else {
      text = onlinePending.size > 0
        ? 'Нет связи с таблицей · отправим позже'
        : 'Общая таблица недоступна · локальные рекорды';
    }
    lbStatus.hidden = false;
    lbStatus.className = 'lb-status ' + (phase === 'loading' || phase === 'online' ? phase : 'offline');
    lbStatus.textContent = text;
    if (onlineBoard.lastError) lbStatus.title = 'Ошибка: ' + onlineBoard.lastError;
    else if (phase === 'online') lbStatus.title = 'Общая таблица для всех игроков';
    else lbStatus.removeAttribute('title');
    if (lbFoot) lbFoot.textContent = LB_FOOT_ONLINE;
  }

  // ---------- музыкальный плеер ----------
  const musicEl = document.getElementById('music');
  const mTitle = document.getElementById('mtitle');
  const mArtist = document.getElementById('martist');
  const mPlay = document.getElementById('mPlay');
  const mPrev = document.getElementById('mPrev');
  const mNext = document.getElementById('mNext');
  const mMute = document.getElementById('mMute');
  const mVol = document.getElementById('mVol');
  const mListBtn = document.getElementById('mListBtn');
  const mList = document.getElementById('mList');
  const mTracks = document.getElementById('mTracks');
  const mListName = document.getElementById('mListName');
  const mFiles = document.getElementById('mFiles');
  let mListOpen = false;

  function renderTrackList(pl) {
    if (!mTracks) return;
    mTracks.textContent = '';
    pl.tracks.forEach((t, i) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mtrack' + (i === pl.index ? ' current' : '') + (t.custom ? ' custom' : '');
      const nm = document.createElement('span');
      nm.className = 'mtname';
      nm.textContent = t.title || 'Без названия';
      const ar = document.createElement('span');
      ar.className = 'mtart';
      ar.textContent = t.artist || '';
      b.appendChild(nm);
      b.appendChild(ar);
      b.addEventListener('click', () => { music.select(i); });
      li.appendChild(b);
      mTracks.appendChild(li);
    });
  }

  function renderMusicUI(pl) {
    if (!mTitle) return;
    if (mListName) mListName.textContent = pl.playlistName || 'Плейлист';
    const tr = pl.track || { title: '—', artist: '' };
    mTitle.textContent = tr.title || '—';
    if (mArtist) {
      mArtist.textContent = pl.error || tr.artist || '';
      mArtist.classList.toggle('err', !!pl.error);
    }
    if (mPlay) {
      mPlay.textContent = pl.playing ? '❚❚' : '▶';
      mPlay.title = pl.playing ? 'Пауза (P)' : 'Играть (P)';
      mPlay.setAttribute('aria-label', pl.playing ? 'Пауза' : 'Играть');
    }
    const silent = pl.muted || pl.volume <= 0;
    if (mMute) {
      mMute.textContent = silent ? '🔇' : '🔊';
      mMute.title = silent ? 'Включить звук (M)' : 'Без звука (M)';
      mMute.setAttribute('aria-label', silent ? 'Включить звук' : 'Выключить звук');
      mMute.classList.toggle('off', silent);
    }
    if (mVol && document.activeElement !== mVol) mVol.value = String(Math.round(pl.volume * 100));
    if (mVol) mVol.style.setProperty('--fill', Math.round(pl.volume * 100) + '%');
    if (pVol && document.activeElement !== pVol) pVol.value = String(Math.round(pl.volume * 100));
    if (pVol) pVol.style.setProperty('--fill', Math.round(pl.volume * 100) + '%');
    if (pVolVal) pVolVal.textContent = Math.round(pl.volume * 100) + '%';
    if (pMute) {
      pMute.textContent = silent ? '🔇' : '🔊';
      pMute.title = silent ? 'Включить звук' : 'Выключить звук';
      pMute.setAttribute('aria-label', silent ? 'Включить звук' : 'Выключить звук');
      pMute.classList.toggle('off', silent);
    }
    if (musicEl) musicEl.classList.toggle('playing', pl.playing);
    if (mListOpen) renderTrackList(pl);
  }

  music.onChange = renderMusicUI;
  if (mPlay) mPlay.addEventListener('click', () => { if (!music.ready) music.start(); music.toggle(); });
  if (mPrev) mPrev.addEventListener('click', () => { if (!music.ready) music.start(); music.prev(); });
  if (mNext) mNext.addEventListener('click', () => { if (!music.ready) music.start(); music.next(); });
  if (mMute) mMute.addEventListener('click', () => music.toggleMute());
  if (mVol) mVol.addEventListener('input', () => music.setVolume(Number(mVol.value) / 100));
  if (mListBtn) mListBtn.addEventListener('click', () => {
    mListOpen = !mListOpen;
    if (mList) mList.hidden = !mListOpen;
    mListBtn.classList.toggle('on', mListOpen);
    mListBtn.setAttribute('aria-expanded', mListOpen ? 'true' : 'false');
    if (mListOpen) renderTrackList(music);
  });
  if (mFiles) mFiles.addEventListener('change', () => {
    if (mFiles.files && mFiles.files.length) {
      if (!music.ready) music.start();
      music.addFiles(mFiles.files);
      if (!music.playing) music.play();
    }
    mFiles.value = '';
  });

  // ---------- пауза ----------
  // Esc или кнопка «Пауза» останавливают симуляцию (кадр продолжает рисоваться).
  // В паузе можно убавить/выключить музыку и выйти в меню — рекорд сохраняется.
  const pauseEl = document.getElementById('pause');
  const pauseBtn = document.getElementById('pauseBtn');
  const resumeBtn = document.getElementById('resumeBtn');
  const exitBtn = document.getElementById('exitBtn');
  const pVol = document.getElementById('pVol');
  const pVolVal = document.getElementById('pVolVal');
  const pMute = document.getElementById('pMute');
  const pauseStats = document.getElementById('pauseStats');
  let paused = false;

  function updatePauseStats() {
    if (!pauseStats) return;
    const modeName = gameMode === 'lofi' ? 'Тихий вечер · Lo-Fi' : 'Спуск';
    const d = Math.floor(p.distance);
    const crashes = Math.max(0, Math.floor(p.crashes));
    const who = playerNick ? playerNick + ' · ' : '';
    pauseStats.textContent = who + modeName + ' · ' + d + ' м · аварий: ' + crashes;
  }

  function pauseGame() {
    if (!running || paused) return false;
    paused = true;
    keys.clear();
    virtual.clear();
    for (const btn of touchBtns) btn.classList.remove('held');
    syncInput();
    audio.silence();
    flushScore(); // лучший результат текущего заезда сразу уходит в таблицу
    try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (_) { /* ок */ }
    document.body.classList.add('paused');
    updatePauseStats();
    renderMusicUI(music);
    if (pauseEl) pauseEl.hidden = false;
    if (resumeBtn) { try { resumeBtn.focus({ preventScroll: true }); } catch (_) { resumeBtn.focus(); } }
    if (onlineEnabled && onlinePending.size) flushOnline({ keepalive: true });
    updateOnlineUI();
    return true;
  }

  function resumeGame() {
    if (!running || !paused) return false;
    paused = false;
    document.body.classList.remove('paused');
    if (pauseEl) pauseEl.hidden = true;
    keys.clear();
    virtual.clear();
    syncInput();
    try { canvas.focus({ preventScroll: true }); } catch (_) { /* ок */ }
    return true;
  }

  function togglePause() {
    if (!running) return false;
    return paused ? resumeGame() : pauseGame();
  }

  /** Выйти из заезда в стартовое меню (рекорд и очередь онлайн-таблицы сохраняются). */
  function exitToMenu() {
    if (!running) return false;
    flushScore();
    const nick = playerNick;
    running = false;
    paused = false;
    playerNick = '';
    lbBest = 0;
    lbLastWrite = 0;
    keys.clear();
    virtual.clear();
    for (const btn of touchBtns) btn.classList.remove('held');
    syncInput();
    clearTimeout(idleTimer);
    idleTimer = 0;
    autoTouch = false;
    setTouch(false);
    clearTimeout(crashHideTimer);
    if (crashEl) crashEl.classList.remove('show');
    audio.silence();
    if (pauseEl) pauseEl.hidden = true;
    document.body.classList.remove('paused', 'riding');
    if (hudEl) hudEl.classList.remove('on');
    if (overlay) overlay.classList.remove('hidden');
    if (nick && nickInput) nickInput.value = nick;
    highlightNick = nick;
    lbViewMode = gameMode;
    updateNickUI(false);
    rebuildPreview();
    renderLeaderboard();
    if (onlineEnabled) {
      if (onlinePending.size) scheduleOnlineFlush(ONLINE_IDLE_GAP, true);
      maybeRefreshOnline(15000);
    }
    updateOnlineUI();
    try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (_) { /* ок */ }
    return true;
  }

  if (pauseBtn) pauseBtn.addEventListener('click', () => { if (running) pauseGame(); });
  if (resumeBtn) resumeBtn.addEventListener('click', () => resumeGame());
  if (exitBtn) exitBtn.addEventListener('click', () => exitToMenu());
  if (pVol) pVol.addEventListener('input', () => music.setVolume(Number(pVol.value) / 100));
  if (pMute) pMute.addEventListener('click', () => music.toggleMute());
  if (pauseEl) pauseEl.addEventListener('click', (e) => { if (e.target === pauseEl) resumeGame(); });

  /** Пересобрать стартовую картинку под выбранный режим (до старта заезда). */
  function rebuildPreview() {
    physics.reset();
    world.reset();
    world.update(p.z, 999);
    applyBiome(getBiomeBlend(p.z));
    camInit = false;
    snapCamera();
    updateLanternLights();
    env.followSun(p.x, p.z, 0);
    updateHUD();
  }

  /** Применить режим: 'normal' — быстрый спуск, 'lofi' — «Тихий вечер». */
  function applyMode(mode, skipRebuild = false) {
    // Перед сменой режима сохраняем лучший результат текущего заезда в старом режиме.
    if (running) flushScore();
    gameMode = mode === 'lofi' ? 'lofi' : 'normal';
    const calm = gameMode === 'lofi';
    world.setCalmMode(calm);
    physics.setMode(calm);
    env.setCalm(calm, true);
    audio.setCalm(calm);
    try { localStorage.setItem(MODE_KEY, gameMode); } catch (_) { /* ок */ }
    document.body.classList.toggle('lofi', calm);
    for (const btn of modeBtns) {
      const on = btn.dataset.mode === gameMode;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (modeRow) modeRow.textContent = calm ? 'Тихий вечер · Lo-Fi' : 'Спуск';
    lbViewMode = gameMode;
    renderLeaderboard();
    lastBiome = '';
    lastSection = '';
    if (!skipRebuild) {
      if (running) restartRun();
      else rebuildPreview();
    }
  }

  function toggleMode() {
    applyMode(gameMode === 'lofi' ? 'normal' : 'lofi');
  }

  for (const btn of modeBtns) {
    btn.addEventListener('click', () => {
      if (btn.dataset.mode !== gameMode) applyMode(btn.dataset.mode);
    });
  }

  /** Сброс заезда на старт (при старте и при смене режима на ходу). */
  function restartRun() {
    physics.reset();
    lbBest = playerNick ? bestOf(playerNick, gameMode) : 0;
    lbLastWrite = 0;
    world.reset();
    world.update(p.z, 999);
    applyBiome(getBiomeBlend(p.z));
    sprayBudget = 0;
    camInit = false;
    fovKick = 0;
    lastBiome = '';
    lastSection = '';
    if (hudEl) hudEl.classList.add('on');
    updateCamera(1 / 60, true);
    updateLanternLights();
    env.followSun(p.x, p.z, p.time);
    updateHUD();
  }

  function start() {
    if (running) return;
    const v = validateNick(nickInput ? nickInput.value : '');
    if (!v.ok) {
      updateNickUI(true);
      if (nickInput) { try { nickInput.focus({ preventScroll: true }); } catch (_) { nickInput.focus(); } }
      return;
    }
    playerNick = v.nick;
    highlightNick = playerNick;
    try { localStorage.setItem(NICK_KEY, playerNick); } catch (_) { /* localStorage недоступен */ }
    if (nickInput) {
      if (nickInput.value !== playerNick) nickInput.value = playerNick;
      nickInput.blur();
    }
    if (hudNick) hudNick.textContent = playerNick;
    running = true;
    paused = false;
    if (pauseEl) pauseEl.hidden = true;
    document.body.classList.remove('paused');
    overlay.classList.add('hidden');
    document.body.classList.add('riding');
    if (hudEl) hudEl.classList.add('on');
    try { canvas.focus({ preventScroll: true }); } catch (_) { /* старые браузеры */ }
    audio.start();
    music.start();
    music.resumeIfWanted();
    restartRun();
    armIdleTouch();
    maybeRefreshOnline(15000); // к началу заезда подтянуть свежие рекорды общей таблицы
  }

  // ---------- HUD ----------
  const spdEl = document.getElementById('spd');
  const spdBar = document.getElementById('spdbar');
  const distEl = document.getElementById('dist');
  const biomeEl = document.getElementById('biome');
  const sectionEl = document.getElementById('section');
  const offEl = document.getElementById('offroad');
  const driftEl = document.getElementById('drift');
  const crashesEl = document.getElementById('crashes');
  const pedalEl = document.getElementById('pedalState');
  const crashEl = document.getElementById('crash');
  const crashSub = document.getElementById('crashSub');
  let crashHideTimer = 0;
  let lastBiome = '';
  let lastSection = '';
  let lastPedal = '';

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
    if (!spdEl) return;
    const cfg = physics.config();
    const calm = gameMode === 'lofi';
    spdEl.textContent = String(Math.round(p.speed * 3.6));
    distEl.textContent = String(Math.floor(p.distance));
    spdBar.style.width = Math.min(100, (p.speed / cfg.maxSpeed) * 100).toFixed(0) + '%';
    spdEl.classList.toggle('fast', p.speed > cfg.maxSpeed * 0.74);
    offEl.classList.toggle('show', p.offroad > 0.12 && !p.crashed);
    if (driftEl) driftEl.classList.toggle('show', p.drift > 0.22 && p.speed > 5 && !p.crashed);
    if (crashesEl) crashesEl.textContent = String(p.crashes);

    // Состояние хода: педали → накат по инерции → тормоз → готов.
    let pedalText, pedalCls = '';
    if (p.crashed) pedalText = 'Авария';
    else if (p.airborne) { pedalText = 'Полёт'; pedalCls = 'coast'; }
    else if (p.wipeout > 0) { pedalText = 'Срыв · занос'; pedalCls = 'pulse'; }
    else if (input.brake && p.speed > 0.25) { pedalText = 'Тормоз'; pedalCls = 'coast'; }
    else if (p.pulse > 0) {
      pedalText = 'Педали';
      pedalCls = 'pulse';
    } else if (p.speed > 0.25) {
      pedalText = 'Накат · по инерции';
      pedalCls = 'coast';
    } else pedalText = 'Готов';
    if (pedalEl && pedalText !== lastPedal) {
      lastPedal = pedalText;
      pedalEl.textContent = pedalText;
      pedalEl.className = 'val ' + pedalCls;
    }

    const blend = getBiomeBlend(p.z);
    let name, cls;
    if (blend < 0.35) {
      name = calm ? 'Сумеречный лес' : 'Северный лес';
      cls = '';
    } else if (blend > 0.7) {
      name = calm ? 'Вечернее поле' : 'Открытое поле';
      cls = 'field';
    } else {
      name = calm ? 'Сумеречная опушка' : 'Опушка';
      cls = 'edge';
    }
    if (name !== lastBiome) {
      lastBiome = name;
      biomeEl.textContent = name;
      biomeEl.className = 'val ' + cls;
    }

    const info = getTrailInfo(p.z);
    const sp = getSidePathAt(p.x, p.z);
    let sec = SECTION_NAMES[getSectionTypeAt(p.z)] || '';
    const bk = bridgeIndexAt(p.z);
    if (bk >= 0) {
      const b = getBridgeInfo(bk);
      const onDeck = !!b && Math.abs(p.z - b.zc) <= b.half && Math.abs(p.x - getTrailCenter(p.z)) <= b.halfW;
      if (b && b.mega) {
        sec = onDeck
          ? (p.z <= b.zB + b.rampLen + 1.4 ? 'Трамплин мега-моста' : 'Мега-мост через озеро')
          : 'Замёрзшее озеро';
      } else {
        sec = onDeck ? 'Мост через реку' : 'Замёрзшая река';
      }
    } else if (inMegaLanding(p.z)) {
      sec = 'Поляна приземления';
    } else if (sp && sp.dist <= sp.hw + sp.sw + 0.05) sec = 'Сворот · боковая тропа';
    else if (info.forkW > 0.12) sec = 'Развилка · выбери колею';
    else if (info.crossK > 0.1) sec = 'Перекрёсток · можно свернуть';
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
    const cfg = physics.config();
    const sr = clamp((p.speed - 4) / (cfg.maxSpeed * 0.68), 0, 1);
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
    const fovT = (p.calm ? 64 : 68) + sr * (p.calm ? 16 : 22) + p.drift * 5.5 + fovKick;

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
    const sh = Math.max(p.trauma * p.trauma, fall * 0.45) * (p.calm ? 0.72 : 1);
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
    const sr = clamp(p.speed / Math.min(22, physics.config().maxSpeed * 0.78), 0, 1);
    const slip = Math.min(1, Math.abs(p.latVel) / 7);
    const driftAmt = p.crashed ? 0 : p.drift * clamp(p.speed / 9, 0, 1);
    const brakeAmt = (!p.crashed && input.brake && p.speed > 6) ? 0.55 : 0;
    const offAmt = (!p.crashed && p.offroad > 0.12) ? p.offroad * sr * 0.8 : 0;
    const roost = (!p.crashed && p.pulse > 0 && !input.brake && p.speed > 3 && p.speed < 16 && !p.airborne) ? 0.35 : 0;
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
        } else if (ev.kind === 'rail') {
          audio.thud(ev.strength * 0.65);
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
        flushScore(); // сразу фиксируем результат в таблице лидеров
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
      pedal: p.pulse > 0 && !input.brake && !p.crashed,
    });
    updateCamera(dt, false);
    env.followSun(p.x, p.z, p.time);
    env.setSpeedFx(p.calm
      ? clamp((p.speed - 7) / 6.5, 0, 1) * 0.55
      : clamp((p.speed - 14) / 14, 0, 1));
    env.updateParticles(dt, p.time);
    updateLanternLights();
    updateHUD();
    audio.update(clamp(p.speed / (physics.config().maxSpeed * 0.8), 0, 1), p.offroad, p.drift, Math.abs(p.latVel) / 8);

    // Лучший результат ника обновляем по ходу заезда (не чаще двух раз в секунду).
    if (playerNick && !p.crashed) {
      const d = Math.floor(p.distance);
      if (d > lbBest && performance.now() - lbLastWrite >= 500) flushScore();
    }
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
    if (running && !paused) tick(dt);
    env.render();
    requestAnimationFrame(frame);
  }

  // Стартовая картинка за оверлеем: первый участок леса уже построен.
  applyMode(gameMode, true);
  renderMusicUI(music);
  updateNickUI(false);
  renderLeaderboard();
  updateOnlineUI();
  if (onlineEnabled) refreshOnline();
  world.update(p.z, 999);
  applyBiome(getBiomeBlend(p.z));
  snapCamera();
  updateLanternLights();
  env.followSun(p.x, p.z, 0);
  updateHUD();
  requestAnimationFrame(frame);

  // Отладочный доступ (используется для автотестов и отладки в консоли).
  window.__bikeTrail = {
    physics, world, renderer, scene, camera, env, bike, audio, music,
    getInput: () => ({ ...input, keys, virtual }),
    tick, snapCamera,
    render: () => env.render(),
    get running() { return running; },
    get paused() { return paused; },
    get mode() { return gameMode; },
    setMode: (m) => applyMode(m),
    toggleMode,
    pause: pauseGame, resume: resumeGame, togglePause, exitToMenu,
    start, restartRun,
    setTouch, musicEl,
    getTrailCenter, getHeight, getLantern,
    getTrailInfo, getLaneInfo, getLaneSignAt, getRideCenter, getExtraLanterns,
    getForkW, getCrossFeature, getObstacleAt, getSidePathAt, getRidingSurface,
    getBridgeInfo, bridgeIndexAt, getBridgesInRange, isMegaBridge,
    BRIDGE_FIRST, BRIDGE_PERIOD, MEGA_BRIDGE_FIRST, MEGA_BRIDGE_PERIOD, MEGA_BRIDGE_LENGTH,
    setCalmMode, isCalmMode, isBridgeClearing, inMegaLanding, getBridgeDeckY, getBridgeRailAt,
    getBendKindAt, BEND_GAP,
    FORK_FIRST, FORK_PERIOD, CROSS_FIRST, CROSS_PERIOD,
    leaderboard: {
      KEY: LEADER_KEY, NICK_KEY,
      rows: (m) => boardRows(m === 'lofi' ? 'lofi' : 'normal'),
      bestOf: (nick, m) => bestOf(nick, m === 'lofi' ? 'lofi' : 'normal'),
      flush: flushScore,
      get current() { return { nick: playerNick, best: lbBest, mode: gameMode, view: lbViewMode }; },
      get players() { return leaders.map((e) => ({ nick: e.nick, normal: { ...e.normal }, lofi: { ...e.lofi } })); },
      online: {
        board: onlineBoard,
        get enabled() { return onlineEnabled; },
        get phase() { return onlineBoard.phase; },
        get pending() {
          return Array.from(onlinePending.entries()).map(([id, dist]) => {
            const parts = splitPendingId(id);
            return { key: parts.key, mode: parts.mode, dist };
          });
        },
        get busy() { return onlineBusy; },
        get retryAt() { return onlineRetryAt; },
        get refreshTimer() { return onlineRefreshTimer; },
        refresh: () => refreshOnline(),
        flush: (opts) => flushOnline(opts || {}),
        queue: (key, mode, dist) => queueOnline(key, mode, dist),
        merge: (records) => { const n = applyRemote(records); renderLeaderboard(); return n; },
      },
    },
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

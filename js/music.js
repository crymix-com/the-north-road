// music.js — музыкальный плеер на Web Audio API.
// • Предзагруженные треки из папки music/ (src в PLAYLIST): mp3-файлы начинают
//   подгружаться сразу при заходе на страницу и играют в обоих режимах.
// • Если файл недоступен — запасной встроенный генеративный зимний Lo-Fi-микс
//   (тёплые аккорды, плюшевые плаки, мягкий бас, шорох снега/камина).
// • Свои треки из PLAYLIST (src: 'music/...') и файлы, выбранные с диска.
// • Плавная громкость, mute, пауза, переключение треков, память в localStorage.
// Автозапуск разрешён только после жеста пользователя, поэтому start()/play()
// вызываются из клика по «В лес» или по кнопкам плеера.

import { PLAYLIST, PLAYLIST_NAME } from './playlist.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNoiseBuffer(ctx, seconds = 2) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    // мягкий розоватый шум — меньше «шипения», больше «воздуха»
    b0 = 0.99765 * b0 + white * 0.099046;
    b1 = 0.963 * b1 + white * 0.2965164;
    b2 = 0.57 * b2 + white * 1.0526913;
    d[i] = (b0 + b1 + b2 + white * 0.1848) * 0.22;
  }
  return buf;
}

// ---------- характеры встроенных треков ----------
// chords — последовательность аккордов (MIDI-ноты), бас строится от нижней ноты.
const STYLES = {
  snow: {
    bpm: 64, filter: 1050, level: 0.95, padVol: 0.04, bassVol: 0.11,
    pluck: 0.52, pluckVol: 0.052, drums: 0, delay: 0.42,
    tex: { type: 'bandpass', freq: 820, q: 0.45, gain: 0.024 },
    chords: [
      [50, 57, 60, 64, 65],          // Dm9
      [46, 53, 57, 62, 65],          // Bbmaj7
      [41, 48, 52, 55, 60, 64],      // Fmaj9
      [48, 55, 57, 62, 64],          // C6/9
    ],
  },
  hearth: {
    bpm: 58, filter: 900, level: 1.0, padVol: 0.043, bassVol: 0.115,
    pluck: 0.34, pluckVol: 0.045, drums: 0, delay: 0.5, crackle: 1,
    tex: { type: 'lowpass', freq: 420, q: 0.3, gain: 0.03 },
    chords: [
      [41, 48, 52, 57, 60],          // Fmaj7
      [38, 45, 50, 53, 57, 60],      // Dm9
      [46, 53, 57, 62, 65],          // Bbmaj7
      [48, 55, 57, 62, 64],          // C6/9
    ],
  },
  trail: {
    bpm: 74, filter: 1150, level: 0.9, padVol: 0.032, bassVol: 0.125,
    pluck: 0.44, pluckVol: 0.05, drums: 0.85, delay: 0.34,
    tex: { type: 'bandpass', freq: 1100, q: 0.4, gain: 0.015 },
    chords: [
      [45, 52, 55, 60, 64],          // Am7
      [41, 48, 52, 57, 60],          // Fmaj7
      [43, 48, 52, 55, 59],          // Cmaj7/G
      [43, 50, 55, 59, 64],          // G6
    ],
  },
  river: {
    bpm: 62, filter: 1080, level: 0.94, padVol: 0.038, bassVol: 0.12,
    pluck: 0.62, pluckVol: 0.048, drums: 0.24, delay: 0.46,
    tex: { type: 'bandpass', freq: 520, q: 0.55, gain: 0.028 },
    chords: [
      [40, 47, 52, 55, 59, 66],      // Em9
      [36, 43, 47, 52, 55, 59],      // Cmaj7
      [43, 50, 55, 59, 64],          // G6
      [38, 45, 50, 57, 64],          // Dsus2
    ],
  },
  dawn: {
    bpm: 60, filter: 1250, level: 0.9, padVol: 0.04, bassVol: 0.1,
    pluck: 0.4, pluckVol: 0.046, drums: 0, delay: 0.4,
    tex: { type: 'highpass', freq: 2200, q: 0.4, gain: 0.007 },
    chords: [
      [36, 43, 48, 52, 55, 62],      // Cmaj9
      [45, 52, 55, 60, 64],          // Am7
      [41, 48, 52, 57, 60],          // Fmaj7
      [43, 50, 55, 59, 64],          // G6
    ],
  },
};

// ---------- генеративный Lo-Fi-синтезатор ----------

class LofiSynth {
  constructor(ctx, dest, track, seed = 0) {
    this.ctx = ctx;
    const st = STYLES[track.gen] || STYLES.snow;
    this.st = st;
    this.rand = mulberry((seed + 1) * 9173 + 101);
    this.stopped = false;

    // Мягкий общий фильтр и фейд-гейн трека.
    this.out = ctx.createGain();
    this.out.gain.value = 0.0001;
    this.out.connect(dest);
    this.bus = ctx.createBiquadFilter();
    this.bus.type = 'lowpass';
    this.bus.frequency.value = st.filter;
    this.bus.Q.value = 0.35;
    this.bus.connect(this.out);

    // Тёплый «ленточный» дилей для плаков.
    const dlp = ctx.createBiquadFilter();
    dlp.type = 'lowpass';
    dlp.frequency.value = 1700;
    this.send = ctx.createGain();
    this.send.gain.value = 0.28;
    const delay = ctx.createDelay(1.5);
    delay.delayTime.value = st.delay || 0.4;
    const fb = ctx.createGain();
    fb.gain.value = 0.3;
    this.send.connect(delay);
    delay.connect(dlp);
    dlp.connect(fb);
    fb.connect(delay);
    dlp.connect(this.out);

    this.noise = makeNoiseBuffer(ctx);

    // Фоновый «воздух»: шорох снега, гул камина, ветер над рекой.
    const texSrc = ctx.createBufferSource();
    texSrc.buffer = this.noise;
    texSrc.loop = true;
    const texFilt = ctx.createBiquadFilter();
    texFilt.type = st.tex.type;
    texFilt.frequency.value = st.tex.freq;
    texFilt.Q.value = st.tex.q ?? 0.5;
    const texGain = ctx.createGain();
    texGain.gain.value = st.tex.gain;
    texSrc.connect(texFilt);
    texFilt.connect(texGain);
    texGain.connect(this.out);
    this.texSrc = texSrc;
    this.texSrc.start(ctx.currentTime);

    this.beat = 60 / st.bpm;
    this.barDur = this.beat * 4;
    this.bar = 0;
    this.nextBar = ctx.currentTime + 0.12;
    const now = ctx.currentTime;
    this.out.gain.setValueAtTime(0.0001, now);
    this.out.gain.linearRampToValueAtTime(st.level ?? 0.9, now + 1.4);
    this.timer = setInterval(() => this._tick(), 90);
    this._tick();
  }

  _tick() {
    if (this.stopped) return;
    const now = this.ctx.currentTime;
    // после паузы/фона не догоняем пропущенные такты, а продолжаем с текущего
    if (this.nextBar < now - 0.25) this.nextBar = now + 0.06;
    while (this.nextBar < now + 0.45) {
      this._scheduleBar(this.nextBar, this.bar);
      this.nextBar += this.barDur;
      this.bar++;
    }
  }

  _scheduleBar(t, n) {
    const ctx = this.ctx, st = this.st, rnd = this.rand, beat = this.beat, barDur = this.barDur;
    const chords = st.chords;
    const chord = chords[n % chords.length];

    // ---- пэд: тёплые треугольные волны с медленной атакой ----
    for (const m of chord) {
      for (const det of [-5, 4]) {
        const o = ctx.createOscillator();
        o.type = 'triangle';
        o.frequency.value = midiToHz(m);
        o.detune.value = det;
        const g = ctx.createGain();
        const vol = st.padVol * (det < 0 ? 1 : 0.66) * (m < 48 ? 0.72 : 1);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(vol, t + 1.0);
        g.gain.setTargetAtTime(vol * 0.78, t + 1.1, 0.9);
        g.gain.setTargetAtTime(0.0001, t + barDur + 0.1, 0.42);
        o.connect(g);
        g.connect(this.bus);
        o.start(t);
        o.stop(t + barDur + 2.6);
      }
    }

    // ---- саб и мягкий бас ----
    const bassM = chord[0] >= 48 ? chord[0] - 12 : chord[0];
    {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = midiToHz(bassM);
      const g = ctx.createGain();
      const vol = st.bassVol * 0.55;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(vol, t + 0.3);
      g.gain.setTargetAtTime(0.0001, t + barDur * 0.82, 0.28);
      o.connect(g);
      g.connect(this.out);
      o.start(t);
      o.stop(t + barDur + 1.4);
    }
    for (const b of [0, 2.5]) {
      if (b > 0 && st.bassVol < 0.105) continue;
      const bt = t + b * beat;
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = midiToHz(bassM + 12);
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 340;
      const g = ctx.createGain();
      const vol = st.bassVol * (b === 0 ? 0.95 : 0.6);
      g.gain.setValueAtTime(0.0001, bt);
      g.gain.linearRampToValueAtTime(vol, bt + 0.035);
      g.gain.exponentialRampToValueAtTime(0.0001, bt + beat * 1.55);
      o.connect(f);
      f.connect(g);
      g.connect(this.out);
      o.start(bt);
      o.stop(bt + beat * 1.7);
    }

    // ---- плаки: редкие «капли» в верхнем регистре с дилеем ----
    for (const b of [0.5, 1.5, 2.5, 3.25, 3.75]) {
      if (rnd() > st.pluck * (b > 3.2 ? 0.45 : 1)) continue;
      const bt = t + b * beat + (rnd() - 0.5) * 0.02;
      const note = chord[Math.floor(rnd() * chord.length)] + 12 + (rnd() < 0.28 ? 12 : 0);
      this._pluck(bt, midiToHz(note), st.pluckVol * (0.65 + rnd() * 0.55));
    }

    // ---- барабаны: приглушённый lo-fi бит ----
    if (st.drums > 0) {
      const d = st.drums;
      const kicks = st.drums >= 0.5 ? [0, 2.5] : [0, 2.5];
      for (const kb of kicks) {
        if (kb > 0 && rnd() < 0.25) continue;
        this._kick(t + kb * beat, 0.2 * d);
      }
      if (d >= 0.5) {
        this._snare(t + beat, 0.055 * d);
        this._snare(t + 3 * beat, 0.062 * d);
        for (let i = 0; i < 8; i++) {
          if (rnd() < 0.3) continue;
          const swing = (i % 2) ? beat * 0.06 : 0;
          this._hat(t + i * 0.5 * beat + swing, 0.016 * d * (0.6 + rnd() * 0.6));
        }
      }
    }

    // ---- треск камина ----
    if (st.crackle) {
      const pops = Math.floor(st.crackle * (5 + rnd() * 6));
      for (let i = 0; i < pops; i++) {
        this._crackle(t + rnd() * barDur, 0.02 + rnd() * 0.035, 1200 + rnd() * 2600);
      }
    }
  }

  _pluck(t, hz, vol) {
    const ctx = this.ctx;
    const o1 = ctx.createOscillator();
    o1.type = 'triangle';
    o1.frequency.value = hz;
    const o2 = ctx.createOscillator();
    o2.type = 'sine';
    o2.frequency.value = hz * 2.002;
    const g2 = ctx.createGain();
    g2.gain.value = 0.2;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.95);
    o1.connect(g);
    o2.connect(g2);
    g2.connect(g);
    g.connect(this.bus);
    g.connect(this.send);
    o1.start(t); o2.start(t);
    o1.stop(t + 1.05); o2.stop(t + 1.05);
  }

  _kick(t, vol) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(96, t);
    o.frequency.exponentialRampToValueAtTime(44, t + 0.16);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    o.connect(g);
    g.connect(this.out);
    o.start(t);
    o.stop(t + 0.32);
  }

  _snare(t, vol) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1700;
    bp.Q.value = 0.7;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
    src.connect(bp);
    bp.connect(g);
    g.connect(this.out);
    src.start(t, (t * 0.37) % 1.4, 0.2);
  }

  _hat(t, vol) {
    if (vol <= 0.0005) return;
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 5200;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);
    src.connect(hp);
    hp.connect(g);
    g.connect(this.out);
    src.start(t, (t * 0.53) % 1.6, 0.09);
  }

  _crackle(t, vol, freq) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = freq;
    bp.Q.value = 2.2;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
    src.connect(bp);
    bp.connect(g);
    g.connect(this.out);
    src.start(t, (t * 0.71 + freq * 0.0003) % 1.7, 0.07);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    const now = this.ctx.currentTime;
    try {
      this.out.gain.cancelScheduledValues(now);
      this.out.gain.setTargetAtTime(0.0001, now, 0.11);
      this.texSrc.stop(now + 0.9);
    } catch (_) { /* уже остановлено */ }
    setTimeout(() => { try { this.out.disconnect(); } catch (_) { /* ок */ } }, 1200);
  }
}

// ---------- плеер ----------

const STORE_KEY = 'severnaya-music-v1';

export class MusicPlayer {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.audioEl = null;
    this.fileEntry = null;
    this.fileGain = null;
    this._fileEntries = new Map(); // индекс трека → { el, node, src, error }
    this.synth = null;
    this.ready = false;
    this.playing = false;
    this.loadingFile = false;
    this.tracks = PLAYLIST.map((t) => ({ ...t }));
    this.playlistName = PLAYLIST_NAME;
    this.index = 0;
    this.volume = 0.55;
    this.muted = false;
    this.userPaused = false;
    this.error = '';
    this._pendingNote = '';
    this.onChange = null;
    this._loadedIndex = -1;
    this._lastVol = 0.55;
    this._load();
    this.preloadAll();
  }

  /** Начать подгрузку всех файловых треков плейлиста сразу при заходе. */
  preloadAll() {
    if (typeof Audio === 'undefined') return;
    this.tracks.forEach((t, i) => {
      if (!t.src || /^(blob:|data:)/i.test(t.src)) return;
      this._entryFor(i, t);
    });
  }

  /** <audio> для файлового трека: один элемент на трек, переиспользуется. */
  _entryFor(i, track) {
    let e = this._fileEntries.get(i);
    if (e && e.src === track.src) return e;
    if (e) { try { e.el.pause(); } catch (_) { /* ок */ } }
    const el = new Audio();
    el.preload = 'auto';
    el.src = track.src;
    e = { el, node: null, src: track.src, error: false };
    el.addEventListener('ended', () => {
      if (this.audioEl !== el || !this.playing) return;
      this._step(1, true);
    });
    el.addEventListener('error', () => this._onFileError(e));
    this._fileEntries.set(i, e);
    try { el.load(); } catch (_) { /* ок */ }
    return e;
  }

  _onFileError(entry) {
    if (this.audioEl !== entry.el || !this.playing) return;
    entry.error = true;
    const tr = this.track;
    if (tr && tr.gen) {
      // файл не найден/не декодируется — подхватываем встроенную версию трека
      this._pendingNote = 'файл не найден · встроенная версия';
      this._startTrack(true);
    } else {
      this.error = 'файл не найден · пропускаю';
      this._emit();
      setTimeout(() => {
        if (this.audioEl === entry.el && this.playing) this._step(1, true);
      }, 700);
    }
  }

  _load() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      if (typeof s.volume === 'number') { this.volume = clamp(s.volume, 0, 1); this._lastVol = this.volume || 0.55; }
      if (typeof s.muted === 'boolean') this.muted = s.muted;
      if (typeof s.index === 'number' && s.index >= 0 && s.index < this.tracks.length) this.index = Math.floor(s.index);
      if (typeof s.paused === 'boolean') this.userPaused = s.paused;
    } catch (_) { /* приватный режим / старый формат */ }
  }

  _save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        volume: this.volume, muted: this.muted, index: this.index, paused: this.userPaused,
      }));
    } catch (_) { /* не критично */ }
  }

  _emit() {
    if (this.onChange) {
      try { this.onChange(this); } catch (err) { console.warn('music UI:', err); }
    }
  }

  get track() {
    return this.tracks[this.index] || null;
  }

  _masterLevel() {
    return this.muted ? 0 : Math.pow(this.volume, 1.6) * 0.9;
  }

  _applyMaster() {
    if (!this.ready || !this.master) return;
    const t = this.ctx.currentTime;
    const v = this._masterLevel();
    try {
      this.master.gain.cancelScheduledValues(t);
      this.master.gain.setTargetAtTime(v, t, 0.035);
    } catch (_) { this.master.gain.value = v; }
  }

  /** Создать аудиограф. Вызывать из жеста пользователя (клик/клавиша). */
  start() {
    if (this.ready) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return true;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    try {
      const ctx = new AC();
      this.ctx = ctx;
      const master = ctx.createGain();
      master.gain.value = this._masterLevel();
      master.connect(ctx.destination);
      this.master = master;

      this.ready = true;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      this._emit();
      return true;
    } catch (err) {
      console.warn('Плеер недоступен:', err);
      this.ready = false;
      return false;
    }
  }

  /** Запустить музыку, если пользователь не ставил её на паузу. */
  resumeIfWanted() {
    if (!this.userPaused && !this.playing) this.play();
  }

  play() {
    if (!this.ready && !this.start()) return;
    const ctx = this.ctx;
    if (this.playing) return;
    this.playing = true;
    this.userPaused = false;
    this.error = '';
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const tr = this.track;
    if (!tr) { this.playing = false; return; }
    if (this.synth && this._loadedIndex === this.index) {
      // пауза была сделана через suspend — просто продолжаем
    } else if (tr.src && this._loadedIndex === this.index && this.audioEl) {
      const pr = this.audioEl.play();
      if (pr && pr.catch) pr.catch(() => {});
    } else {
      this._startTrack();
    }
    this._save();
    this._emit();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.userPaused = true;
    if (this.ctx && this.ctx.state === 'running') this.ctx.suspend().catch(() => {});
    if (this.audioEl) { try { this.audioEl.pause(); } catch (_) { /* ок */ } }
    this._save();
    this._emit();
  }

  toggle() {
    if (this.playing) this.pause(); else this.play();
  }

  _stopCurrent() {
    if (this.synth) { this.synth.stop(); this.synth = null; }
    if (this.audioEl) {
      const el = this.audioEl;
      this.audioEl = null;
      try { el.pause(); } catch (_) { /* ок */ }
      try { el.currentTime = 0; } catch (_) { /* ок */ }
    }
    // Элемент и его MediaElementSource остаются в кэше (трек можно включить
    // снова без повторной загрузки), отключаем только текущий тракт звука.
    if (this.fileEntry && this.fileEntry.node) {
      try { this.fileEntry.node.disconnect(); } catch (_) { /* ок */ }
    }
    if (this.fileGain) {
      try { this.fileGain.disconnect(); } catch (_) { /* ок */ }
      this.fileGain = null;
    }
    this.fileEntry = null;
    this._loadedIndex = -1;
  }

  _startTrack(fallback = false) {
    this._stopCurrent();
    const tr = this.track;
    if (!tr || !this.ready) return;
    const note = this._pendingNote || '';
    this._pendingNote = '';
    this._loadedIndex = this.index;
    this.error = note;
    if (tr.src && !fallback) {
      const entry = this._entryFor(this.index, tr);
      if (!entry.node) entry.node = this.ctx.createMediaElementSource(entry.el);
      const g = this.ctx.createGain();
      g.gain.value = 0.9;
      entry.node.connect(g);
      g.connect(this.master);
      this.fileEntry = entry;
      this.fileGain = g;
      this.audioEl = entry.el;
      entry.error = false;
      try { entry.el.currentTime = 0; } catch (_) { /* ок */ }
      if (entry.el.error) { try { entry.el.load(); } catch (_) { /* ок */ } }
      let pr = null;
      try { pr = entry.el.play(); } catch (_) { pr = null; }
      if (pr && pr.catch) {
        pr.catch((err) => {
          if (this.audioEl !== entry.el || !this.playing) return;
          if (err && err.name === 'NotAllowedError') {
            this.playing = false;
            this.error = 'нажмите ▶, чтобы включить звук';
            this._emit();
            return;
          }
          if (err && err.name === 'AbortError') return;
          this._onFileError(entry);
        });
      }
    } else {
      this.synth = new LofiSynth(this.ctx, this.master, tr, this.index);
      if (note) this._emit(); // показать пометку «играет встроенная версия»
    }
  }

  _step(dir, auto = false) {
    const n = this.tracks.length;
    if (!n) return;
    this.index = (this.index + dir + n) % n;
    this.error = '';
    if (this.playing) this._startTrack();
    else this._stopCurrent();
    this._save();
    this._emit();
  }

  next() { this._step(1); }
  prev() { this._step(-1); }

  select(i) {
    if (i < 0 || i >= this.tracks.length) return;
    if (i === this.index && this.playing) return;
    this.index = i;
    this.error = '';
    if (this.playing && this.ready) this._startTrack();
    else this._stopCurrent();
    this._save();
    this._emit();
  }

  setVolume(v) {
    this.volume = clamp(v, 0, 1);
    if (this.volume > 0) {
      this._lastVol = this.volume;
      if (this.muted) this.muted = false;
    } else {
      this.muted = true;
    }
    this._applyMaster();
    this._save();
    this._emit();
  }

  nudgeVolume(d) {
    this.setVolume(this.volume + d);
  }

  toggleMute() {
    if (this.muted || this.volume <= 0) {
      this.muted = false;
      if (this.volume <= 0) this.volume = this._lastVol || 0.55;
    } else {
      this._lastVol = this.volume;
      this.muted = true;
    }
    this._applyMaster();
    this._save();
    this._emit();
  }

  /** Добавить свои аудиофайлы с диска (живут до перезагрузки страницы). */
  addFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => {
      if (f.type && f.type.startsWith('audio/')) return true;
      return /\.(mp3|ogg|oga|m4a|aac|wav|flac|opus|webm)$/i.test(f.name);
    });
    if (!files.length) return 0;
    const first = this.tracks.length;
    for (const f of files) {
      const url = URL.createObjectURL(f);
      this.tracks.push({
        title: f.name.replace(/\.[^.]+$/, ''),
        artist: 'свои файлы',
        src: url,
        custom: true,
      });
    }
    if (this.playing) {
      this.index = first;
      this._startTrack();
    } else {
      this.index = first;
      this._stopCurrent();
    }
    this.error = '';
    this._save();
    this._emit();
    return files.length;
  }
}

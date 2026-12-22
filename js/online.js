// online.js — общая онлайн-таблица лидеров через Firebase Realtime Database (REST).
//
// Игра статическая (GitHub Pages), поэтому общую таблицу хранит внешняя база —
// Firebase Realtime Database (бесплатный тариф Spark). SDK не нужен: запросы
// идут обычным fetch по REST:
//
//   GET   <databaseURL>/<root>/players.json
//   GET   <databaseURL>/<root>/players/<nodeKey>.json
//   PATCH <databaseURL>/<root>/players/<nodeKey>.json         — создать игрока
//   PATCH <databaseURL>/<root>/players/<nodeKey>/<mode>.json  — улучшить рекорд
//
// nodeKey = hex(UTF-8(ник в нижнем регистре)) — безопасный ключ пути без
// запрещённых в Realtime Database символов (., $, #, [, ], /). Доступ и формат
// записей проверяют правила из firebase-rules.json.
//
// Если databaseURL пуст или некорректен, board.enabled === false: игра
// работает только с локальной таблицей в localStorage.

export const ONLINE_ROOT_DEFAULT = 'severnaya-tropa-v1';
export const ONLINE_MAX_DIST = 1000000;
export const ONLINE_MODES = ['normal', 'lofi'];

const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

/** Ключ игрока: ник без лишних пробелов, в нижнем регистре. */
export function nickKey(nick) {
  return String(nick == null ? '' : nick).replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Нормализованный ник (2–16 символов) или '' — как в validateNick в main.js. */
export function cleanNick(raw) {
  const s = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length >= 2 && s.length <= 16 ? s : '';
}

/** Ключ узла в базе: hex от UTF-8 нормализованного ника. */
export function onlineKey(nick) {
  const key = nickKey(nick);
  const bytes = [];
  if (encoder) {
    for (const b of encoder.encode(key)) bytes.push(b);
  } else {
    const s = unescape(encodeURIComponent(key));
    for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i));
  }
  let out = '';
  for (const b of bytes) out += (b < 16 ? '0' : '') + b.toString(16);
  return out;
}

export function emptyScore() {
  return { dist: 0, crashes: 0, date: 0 };
}

/** Проверить и нормализовать результат режима ({dist, crashes, date}). */
export function cleanScore(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const dist = Math.floor(Number(raw.dist));
  const crashes = Math.floor(Number(raw.crashes));
  const date = Number(raw.date);
  if (!Number.isFinite(dist) || dist <= 0 || dist > ONLINE_MAX_DIST) return null;
  if (!Number.isFinite(crashes) || crashes < 0 || crashes > 1000000) return null;
  if (!Number.isFinite(date) || date <= 0) return null;
  return { dist, crashes, date };
}

function cleanRecord(raw, nodeKey) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const nick = cleanNick(raw.nick);
  if (!nick || nodeKey !== onlineKey(nick)) return null;
  const rec = { key: nickKey(nick), nick, nodeKey, normal: emptyScore(), lofi: emptyScore() };
  let hasScore = false;
  for (const m of ONLINE_MODES) {
    const s = cleanScore(raw[m]);
    if (s) { rec[m] = s; hasScore = true; }
  }
  return hasScore ? rec : null;
}

function cloneRecord(rec) {
  return { key: rec.key, nick: rec.nick, nodeKey: rec.nodeKey, normal: { ...rec.normal }, lofi: { ...rec.lofi } };
}

function isRetryable(status, retry) {
  if (typeof retry === 'boolean') return retry;
  return status === 0 || status === 401 || status === 403 || status === 408 || status === 429 || status >= 500;
}

/**
 * Создать клиент общей таблицы.
 * @param {object} options
 * @param {string} [options.databaseURL] адрес базы, например
 *   https://severnaya-tropa-default-rtdb.europe-west1.firebasedatabase.app
 * @param {string} [options.root] корневой узел (по умолчанию severnaya-tropa-v1)
 * @param {Function} [options.fetchImpl] подмена fetch (для тестов)
 * @param {Function} [options.onChange] вызывается при смене состояния или данных
 */
export function createOnlineBoard(options = {}) {
  const fetchImpl = options.fetchImpl
    || (typeof fetch === 'function' ? fetch.bind(typeof window !== 'undefined' ? window : globalThis) : null);
  const timeoutMs = Math.max(1500, Math.min(30000, Number(options.timeoutMs) || 9000));
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
  const rawUrl = typeof options.databaseURL === 'string' ? options.databaseURL.trim() : '';
  const root = String(options.root || ONLINE_ROOT_DEFAULT)
    .split('/').map((s) => s.trim()).filter(Boolean).map(encodeURIComponent).join('/') || ONLINE_ROOT_DEFAULT;
  let enabled = false;
  if (fetchImpl && rawUrl && !/\s/.test(rawUrl)) {
    try {
      const u = new URL(rawUrl);
      enabled = (u.protocol === 'http:' || u.protocol === 'https:') && !!u.host;
    } catch (_) { enabled = false; }
  }
  const base = enabled ? rawUrl.replace(/\/+$/, '') + '/' + root + '/players' : '';

  const online = {
    enabled,
    /** 'local' — база не настроена; 'loading' — первая загрузка; 'online'; 'offline'. */
    phase: enabled ? 'loading' : 'local',
    lastError: '',
    lastOkAt: 0,
    /** nodeKey → { key, nick, nodeKey, normal, lofi } — последняя известная версия общей таблицы. */
    remote: new Map(),
    records() { return Array.from(online.remote.values()).map(cloneRecord); },
    remoteScore(key, mode) {
      const rec = online.remote.get(onlineKey(key));
      const m = mode === 'lofi' ? 'lofi' : 'normal';
      return rec && rec[m] ? rec[m].dist : 0;
    },
    refresh,
    push,
  };

  if (!enabled) {
    online.refresh = async () => ({ ok: false, error: 'disabled', retry: false, records: [] });
    online.push = async () => ({ ok: false, error: 'disabled', retry: false });
    return online;
  }

  function emit() {
    try { onChange(online); } catch (_) { /* обработчик не должен ломать синхронизацию */ }
  }

  function errorText(r) {
    const hint = (r.status === 401 || r.status === 403) ? 'Проверьте правила из firebase-rules.json' : '';
    return [r.error || (r.status ? 'HTTP ' + r.status : 'network'), hint].filter(Boolean).join(' · ');
  }

  function markOnline() {
    online.phase = 'online';
    online.lastError = '';
    online.lastOkAt = Date.now();
  }

  function markOffline(text) {
    online.phase = 'offline';
    online.lastError = text || '';
    emit();
  }

  async function request(method, path, body, opts = {}) {
    const url = base + (path ? '/' + path : '') + '.json';
    const init = { method, cache: 'no-store', headers: { Accept: 'application/json' } };
    let timer = 0;
    if (typeof AbortController !== 'undefined' && !opts.keepalive) {
      const ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(() => { try { ctrl.abort(); } catch (_) { /* ок */ } }, timeoutMs);
    }
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (opts.keepalive) init.keepalive = true;
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (err) {
      if (timer) clearTimeout(timer);
      const aborted = !!(err && (err.name === 'AbortError' || /abort/i.test(String(err))));
      return { ok: false, status: 0, data: null, error: aborted ? 'timeout' : String((err && err.message) || err || 'network') };
    }
    if (timer) clearTimeout(timer);
    let text = '';
    try { text = await res.text(); } catch (_) { text = ''; }
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (_) { data = null; } }
    return { ok: !!res.ok, status: Number(res.status) || 0, data, error: res.ok ? '' : 'HTTP ' + res.status };
  }

  function collect(data) {
    const map = new Map();
    if (!data || typeof data !== 'object' || Array.isArray(data)) return map;
    for (const [nodeKey, raw] of Object.entries(data)) {
      if (!/^[0-9a-f]{4,64}$/.test(nodeKey)) continue;
      const rec = cleanRecord(raw, nodeKey);
      if (rec) map.set(nodeKey, rec);
    }
    return map;
  }

  async function refresh() {
    const r = await request('GET', '');
    if (!r.ok) {
      const text = errorText(r);
      markOffline(text);
      return { ok: false, status: r.status, error: text, retry: isRetryable(r.status) };
    }
    online.remote = collect(r.data);
    markOnline();
    emit();
    return { ok: true, records: online.records() };
  }

  async function push(args = {}) {
    const k = nickKey(args.key || args.nick);
    const n = cleanNick(args.nick);
    const mode = args.mode === 'lofi' ? 'lofi' : (args.mode === 'normal' ? 'normal' : '');
    const sc = cleanScore(args.score);
    if (!k || !n || nickKey(n) !== k || !mode || !sc) {
      return { ok: false, retry: false, error: 'bad-input' };
    }
    const keepalive = !!args.keepalive;
    const nodeKey = onlineKey(k);
    const existing = online.remote.get(nodeKey) || null;
    const fail = (r) => {
      const text = errorText(r);
      markOffline(text);
      return { ok: false, status: r.status, error: text, retry: isRetryable(r.status) };
    };

    if (existing && existing[mode].dist >= sc.dist) {
      // В общей таблице уже есть результат не хуже — отправлять нечего.
      return { ok: true, skipped: true, nick: existing.nick, record: cloneRecord(existing) };
    }

    let created = !existing;
    let r = created
      ? await request('PATCH', nodeKey, { nick: n, [mode]: { ...sc } }, { keepalive })
      : await request('PATCH', nodeKey + '/' + mode, { ...sc }, { keepalive });

    if (!r.ok && (r.status === 401 || r.status === 403)) {
      // Правила могли отклонить запись: ник уже занят другим написанием или
      // чужой рекорд уже выше. Перечитываем запись и пробуем ещё раз без ника.
      const cur = await request('GET', nodeKey);
      if (!cur.ok) return fail(cur);
      const rec = cleanRecord(cur.data, nodeKey);
      if (!rec) return fail(r); // записи нет — дело не в гонке, а в правилах/адресе
      online.remote.set(nodeKey, rec);
      created = false;
      if (rec[mode].dist >= sc.dist) {
        markOnline();
        emit();
        return { ok: true, skipped: true, nick: rec.nick, record: cloneRecord(rec) };
      }
      r = await request('PATCH', nodeKey + '/' + mode, { ...sc }, { keepalive });
      if (!r.ok) return fail(r);
      rec[mode] = { ...sc };
      markOnline();
      emit();
      return { ok: true, nick: rec.nick, record: cloneRecord(rec) };
    }
    if (!r.ok) return fail(r);

    let rec;
    if (created) {
      const fromResp = cleanRecord(r.data, nodeKey);
      if (fromResp) rec = fromResp;
      else {
        rec = { key: k, nick: n, nodeKey, normal: emptyScore(), lofi: emptyScore() };
        rec[mode] = { ...sc };
      }
      online.remote.set(nodeKey, rec);
    } else {
      existing[mode] = { ...sc };
      rec = existing;
    }
    markOnline();
    emit();
    return { ok: true, nick: rec.nick, record: cloneRecord(rec), created };
  }

  return online;
}

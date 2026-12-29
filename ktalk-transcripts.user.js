// ==UserScript==
// @name         Толк — транскрипции занятий в Markdown
// @namespace    ktalk-transcripts
// @version      1.4.0
// @description  Сохраняет пересказ и транскрипцию записей Контур.Толк в Markdown по папкам предметов: отдельный файл на занятие, дата и название в имени файла, оглавление, инкрементальное обновление.
// @match        https://*.ktalk.ru/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  Окружение                                                          */
  /* ------------------------------------------------------------------ */

  const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  const store = {
    get(key, def) {
      try {
        if (typeof GM_getValue === 'function') return GM_getValue(key, def);
      } catch (e) { /* noop */ }
      try {
        const raw = localStorage.getItem('kt_' + key);
        return raw == null ? def : JSON.parse(raw);
      } catch (e) { return def; }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === 'function') { GM_setValue(key, value); return; }
      } catch (e) { /* noop */ }
      try { localStorage.setItem('kt_' + key, JSON.stringify(value)); } catch (e) { /* noop */ }
    },
  };

  const SETTINGS_KEY = 'settings';
  const HISTORY_KEY = 'history';

  const settings = Object.assign(
    { onlyLessons: false, skipDone: true, force: false, migrate: true, theme: 'auto', folder: 'Занятия' },
    store.get(SETTINGS_KEY, {})
  );
  let history = store.get(HISTORY_KEY, {}) || {};

  const saveSettings = () => store.set(SETTINGS_KEY, settings);
  const saveHistory = () => store.set(HISTORY_KEY, history);

  /* ------------------------------------------------------------------ */
  /*  Работа с API Толка                                                 */
  /* ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // С этой версии Толк API требует заголовок авторизации:
  // Authorization: Session <token> — токен лежит в localStorage.session.
  function authHeaders() {
    const headers = { accept: 'application/json' };
    try {
      const sess = JSON.parse(localStorage.getItem('session') || '{}');
      const token = sess && sess.data && sess.data.token;
      if (token) {
        headers['authorization'] = 'Session ' + token;
        headers['x-platform'] = 'web';
      }
    } catch (e) { /* без токена попробуем на куках */ }
    return headers;
  }

  async function fetchJson(url, attempt = 0) {
    const resp = await fetch(url, { credentials: 'include', headers: authHeaders() });
    if (resp.status === 429 && attempt < 4) {
      await sleep(2000 * (attempt + 1));
      return fetchJson(url, attempt + 1);
    }
    if (!resp.ok) {
      const body = (await resp.text().catch(() => '')).slice(0, 200);
      throw new Error(`${resp.status} ${url}${body ? ' — ' + body : ''}`);
    }
    return resp.json();
  }

  const api = {
    async listPage(skip, top = 30) {
      const data = await fetchJson(`/api/recordings?skip=${skip}&top=${top}&initiator=false`);
      return Array.isArray(data.recordings) ? data.recordings : [];
    },
    async listAll(onPage) {
      const all = [];
      const top = 30;
      for (let skip = 0; skip < 2000; skip += top) {
        const page = await api.listPage(skip, top);
        all.push(...page);
        if (onPage) onPage(all.length);
        if (page.length < top) break;
      }
      return all;
    },
    summary: (id) => fetchJson(`/api/recordings/v2/${id}/summary`),
    transcript: (id) => fetchJson(`/api/recordings/${id}/transcript`),
  };

  /* ------------------------------------------------------------------ */
  /*  Разбор метаданных и форматирование                                 */
  /* ------------------------------------------------------------------ */

  function pad(n) { return String(n).padStart(2, '0'); }

  function fmtClock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function fmtDateHuman(iso) {
    const [y, m, d] = iso.split('-');
    return `${d}.${m}.${y}`;
  }

  function parseMeta(rec) {
    const title = (rec.title || 'Без названия').trim();
    let isoDate = null;

    const dm = title.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
    if (dm) isoDate = `${dm[3]}-${pad(dm[2])}-${pad(dm[1])}`;

    if (!isoDate && rec.createdDate) {
      const dt = new Date(rec.createdDate);
      if (!isNaN(dt)) isoDate = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
    }
    if (!isoDate) isoDate = '0000-00-00';

    const lm = title.match(/(?:занятие|лекция)\s*№?\s*(\d+)/i);

    let subject = '';
    if (dm) {
      subject = title.split(',')[0].trim();
    } else {
      const sm = title.match(/^(.*?)\s+(?:лекция|занятие)/i);
      subject = (sm ? sm[1] : title).trim();
    }

    const isLesson = /занятие|лекция/i.test(title);
    const lessonWord = /лекция/i.test(title) ? 'лекция' : 'занятие';

    return {
      id: rec.id,
      title,
      isoDate,
      dateHuman: isoDate === '0000-00-00' ? '—' : fmtDateHuman(isoDate),
      subject,
      lessonNo: lm ? lm[1] : '',
      lessonWord,
      isLesson,
      durationSec: Number(rec.duration || 0),
      duration: fmtClock(Number(rec.duration || 0) * 1000),
      createdDate: rec.createdDate,
      url: `${location.origin}/recordings/${rec.id}`,
    };
  }

  function sanitizeName(name) {
    let out = String(name)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '');
    if (out.length > 110) out = out.slice(0, 110).trim();
    return out || 'Без названия';
  }

  function fileNameFor(meta) {
    const prefix = meta.isoDate === '0000-00-00' ? '' : meta.isoDate + ' — ';
    return sanitizeName(prefix + meta.title) + '.md';
  }

  /* ------------------------------------------------------------------ */
  /*  Раскладка по папкам предметов                                      */
  /* ------------------------------------------------------------------ */

  const OTHER_FOLDER = 'Прочее';

  const SUBJECT_RULES = [
    ['Введение в специальность', /введение\s+в\s+специальност/i],
    ['Информатика', /информатик/i],
    ['Физика', /физик/i],
    ['Химия', /хими/i],
    ['Биология', /биолог/i],
    ['География', /географ/i],
    ['Литература', /литератур/i],
    ['Русский язык', /русск/i],
    ['Математика', /математик/i],
    ['История', /истори/i],
    ['Обществознание', /обществ/i],
    ['Иностранный язык', /англ|иностранн/i],
  ];

  function subjectFolder(title) {
    const t = String(title || '');
    let best = null;
    for (const [folder, re] of SUBJECT_RULES) {
      const m = re.exec(t);
      if (m && (best === null || m.index < best.index)) best = { folder, index: m.index };
    }
    return best ? best.folder : OTHER_FOLDER;
  }

  /* ------------------------------------------------------------------ */
  /*  Сборка Markdown                                                    */
  /* ------------------------------------------------------------------ */

  function speakerLabel(track, anonIndex) {
    const u = track && track.speaker && track.speaker.userInfo;
    if (u && (u.firstname || u.surname)) {
      return [u.firstname, u.surname].filter(Boolean).join(' ').trim();
    }
    if (u && u.login) {
      const login = String(u.login);
      if (/^[0-9a-f]{20,}$/i.test(login)) return anonIndex > 1 ? `Гость ${anonIndex}` : 'Гость';
      return login;
    }
    return anonIndex > 1 ? `Гость ${anonIndex}` : 'Гость';
  }

  function mergeTracks(tracks) {
    const anonByTrack = new Map();
    let anonCount = 0;
    for (const t of tracks) {
      const u = t && t.speaker && t.speaker.userInfo;
      if (!u || (!u.firstname && !u.surname)) {
        anonByTrack.set(t.trackId, ++anonCount);
      }
    }

    const rows = [];
    for (const track of tracks || []) {
      const anonIdx = anonByTrack.get(track.trackId) || 0;
      const name = speakerLabel(track, anonIdx);
      for (const chunk of track.chunks || []) {
        const text = (chunk.text || '').trim();
        if (!text) continue;
        const t = Number(
          chunk.startTimeOffsetInMillis != null ? chunk.startTimeOffsetInMillis : chunk.timeOffsetInMillis || 0
        );
        rows.push({ t, name, text });
      }
    }
    rows.sort((a, b) => a.t - b.t || a.name.localeCompare(b.name));
    return rows;
  }

  function parseSummaryChunks(sum) {
    const chunks = sum && sum.shortSummaryV2 && sum.shortSummaryV2.chunks;
    if (!Array.isArray(chunks)) return [];
    return chunks
      .map((c) => {
        let headline = '';
        let body = c.text || '';
        try {
          const parsed = JSON.parse(c.text);
          headline = (parsed.headline || '').trim();
          body = (parsed.summary || parsed.text || c.text || '').trim();
        } catch (e) { /* текст не JSON — оставляем как есть */ }
        return { ts: Number(c.timestamp || 0), headline, body };
      })
      .filter((c) => c.headline || c.body);
  }

  function buildMarkdown(meta, sumChunks, transcriptRows, extra) {
    const lines = [];
    const fm = [
      '---',
      `title: "${meta.title.replace(/"/g, '\\"')}"`,
      `date: ${meta.isoDate === '0000-00-00' ? '""' : meta.isoDate}`,
      `subject: "${meta.subject.replace(/"/g, '\\"')}"`,
      meta.lessonNo ? `lesson: ${meta.lessonNo}` : null,
      `duration: "${meta.duration}"`,
      `duration_seconds: ${meta.durationSec}`,
      `recording_id: ${meta.id}`,
      `url: "${meta.url}"`,
      `transcript: ${extra.transcriptState || 'none'}`,
      `summary: ${extra.summaryState || 'none'}`,
      '---',
    ].filter(Boolean);
    lines.push(...fm, '');

    lines.push(`# ${meta.title}`, '');
    lines.push(
      `**Дата:** ${meta.dateHuman} · **Длительность:** ${meta.duration}` +
        (meta.durationSec ? ` · **Участников:** ${extra.participants || '—'}` : '') + '  '
    );
    lines.push(`**Запись:** <${meta.url}>`, '');

    lines.push('## Краткий пересказ', '');
    if (sumChunks.length) {
      sumChunks.forEach((c, i) => {
        const head = c.headline || `Часть ${i + 1}`;
        lines.push(`### ${head}`);
        if (c.ts) lines.push(`\`${fmtClock(c.ts * 1000)}\``);
        lines.push('', c.body || '_Нет текста_', '');
      });
    } else {
      lines.push('_Пересказ для этой записи недоступен._', '');
    }

    lines.push('## Транскрипция', '');
    if (transcriptRows.length) {
      transcriptRows.forEach((r) => {
        lines.push(`**[${fmtClock(r.t)}] ${r.name}:** ${r.text}`, '');
      });
    } else {
      lines.push('_Транскрипция для этой записи недоступна._', '');
    }

    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  /* ------------------------------------------------------------------ */
  /*  ZIP (без сжатия — достаточно для текста)                           */
  /* ------------------------------------------------------------------ */

  let crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildZip(files) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;

    for (const f of files) {
      const nameBytes = enc.encode(f.name);
      const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      const crc = crc32(data);

      const local = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0x21, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      local.set(nameBytes, 30);

      const cd = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x21, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      cd.set(nameBytes, 46);
      central.push(cd);

      parts.push(local, data);
      offset += local.length + data.length;
    }

    const centralSize = central.reduce((s, c) => s + c.length, 0);
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...parts, ...central, end], { type: 'application/zip' });
  }

  function downloadBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
  }

  /* ------------------------------------------------------------------ */
  /*  File System Access API                                             */
  /* ------------------------------------------------------------------ */

  function idb() {
    return new Promise((resolve, reject) => {
      const rq = indexedDB.open('ktalk-transcripts', 1);
      rq.onupgradeneeded = () => { rq.result.createObjectStore('kv'); };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
  }

  async function idbGet(key) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const g = db.transaction('kv', 'readonly').objectStore('kv').get(key);
      g.onsuccess = () => resolve(g.result);
      g.onerror = () => reject(g.error);
    });
  }

  async function idbSet(key, value) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function dirPicker() {
    const fn = (W && W.showDirectoryPicker) || (window && window.showDirectoryPicker);
    return typeof fn === 'function' ? fn : null;
  }

  async function askDir() {
    const fn = dirPicker();
    if (!fn) throw new Error('Браузер не поддерживает запись в папку (нужен Chrome/Edge). Используйте ZIP.');
    const opts = { id: 'ktalk-transcripts', mode: 'readwrite', startIn: 'documents' };
    try {
      return await fn.call(W, opts);
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.name === 'SecurityError')) throw e;
      return await fn.call(window, opts);
    }
  }

  async function pickFolder() {
    const handle = await idbGet('dir').catch(() => null);
    if (handle) {
      try {
        const p = await handle.queryPermission({ mode: 'readwrite' });
        if (p === 'granted') return handle;
        if (p === 'prompt' && (await handle.requestPermission({ mode: 'readwrite' })) === 'granted') return handle;
      } catch (e) { /* noop */ }
    }
    const picked = await askDir();
    await idbSet('dir', picked).catch(() => {});
    return picked;
  }

  async function writeFile(dir, name, text) {
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    await w.close();
  }

  function parseFrontmatter(text) {
    const out = {};
    const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return out;
    for (const line of m[1].split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim();
      let val = line.slice(idx + 1).trim();
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/\\"/g, '"');
      out[key] = val;
    }
    return out;
  }

  // Переносит уже скачанные файлы из корня выбранной папки в папки предметов.
  async function migrateExisting(dir, ui) {
    const names = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file' && /^\d{4}-\d{2}-\d{2} — .+\.md$/i.test(name)) names.push(name);
    }
    let moved = 0;
    for (const name of names) {
      try {
        const handle = await dir.getFileHandle(name);
        const text = await (await handle.getFile()).text();
        const fm = parseFrontmatter(text);
        const title = fm.title || name.replace(/^\d{4}-\d{2}-\d{2} — /, '').replace(/\.md$/i, '');
        const folder = subjectFolder(title);
        const sub = await dir.getDirectoryHandle(folder, { create: true });
        await writeFile(sub, name, text);
        await dir.removeEntry(name);
        if (fm.recording_id) {
          history[fm.recording_id] = Object.assign({}, history[fm.recording_id], {
            file: `${folder}/${name}`,
            title,
            date: fm.date || '',
            subject: fm.subject || folder,
            duration: fm.duration || '',
          });
        }
        moved++;
      } catch (e) {
        if (ui) ui.error(`Перенос «${name}»: ${e.message}`);
      }
    }
    saveHistory();
    return moved;
  }

  /* ------------------------------------------------------------------ */
  /*  Сборка оглавления                                                  */
  /* ------------------------------------------------------------------ */

  function buildIndex(allMetas) {
    const now = new Date();
    const stamp = `${fmtDateHuman(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const withFile = allMetas.filter((m) => history[m.id] && history[m.id].file).length;

    const groups = new Map();
    for (const m of allMetas) {
      const folder = subjectFolder(m.title);
      if (!groups.has(folder)) groups.set(folder, []);
      groups.get(folder).push(m);
    }
    const folders = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'ru'));

    const lines = [
      '---',
      'title: "Толк — транскрипции занятий"',
      '---',
      '',
      '# Толк — транскрипции занятий',
      '',
      `Обновлено: ${stamp} · записей: **${allMetas.length}** · файлов: **${withFile}**`,
      '',
      `Папки: ${folders.map((f) => '`' + f + '`').join(' · ')}`,
      '',
    ];

    for (const folder of folders) {
      const items = groups.get(folder).slice().sort((a, b) => (a.createdDate || '').localeCompare(b.createdDate || ''));
      lines.push(`## ${folder} (${items.length})`, '');
      lines.push('| Дата | Занятие | Длит. | Файл |');
      lines.push('|---|---|---|---|');
      for (const m of items) {
        const h = history[m.id];
        const file = h && h.file ? '`' + h.file + '`' : '—';
        const title = m.title.replace(/\|/g, '\\|');
        lines.push(`| ${m.dateHuman} | ${title} | ${m.duration} | ${file} |`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  /* ------------------------------------------------------------------ */
  /*  Основной сценарий                                                  */
  /* ------------------------------------------------------------------ */

  let aborted = false;

  async function extract(rec, ui) {
    const meta = parseMeta(rec);
    let sum = null;
    let sumErr = null;
    try {
      sum = await api.summary(meta.id);
    } catch (e) { sumErr = e; }

    let tracks = [];
    let transcriptState = 'none';

    if (sum && sum.transcriptionV2 && sum.transcriptionV2.status === 'success' && Array.isArray(sum.transcriptionV2.tracks)) {
      tracks = sum.transcriptionV2.tracks;
      transcriptState = 'complete';
    } else {
      try {
        const tr = await api.transcript(meta.id);
        if (tr && Array.isArray(tr.tracks)) {
          tracks = tr.tracks;
          transcriptState = tr.status || 'complete';
        }
      } catch (e) { ui.error(`${meta.title}: транскрипция — ${e.message}`); }
    }

    const sumChunks = sum ? parseSummaryChunks(sum) : [];
    const rows = mergeTracks(tracks);
    const md = buildMarkdown(meta, sumChunks, rows, {
      summaryState: sumChunks.length ? 'complete' : (sumErr ? 'error' : 'none'),
      transcriptState,
      participants: rec.participantsCount,
    });

    return { meta, md, hasSummary: sumChunks.length > 0, hasTranscript: rows.length > 0 };
  }

  async function run(opts, ui) {
    aborted = false;
    const startedAt = Date.now();

    ui.setBusy(true);
    ui.log('Получаю список записей…');
    const recs = await api.listAll((n) => ui.status(`Найдено записей: ${n}`));
    ui.log(`Всего записей на платформе: ${recs.length}`);

    let metasAll = recs.map(parseMeta);
    let targets = metasAll.slice();
    if (opts.onlyLessons) targets = targets.filter((m) => m.isLesson);
    targets.sort((a, b) => (a.createdDate || '').localeCompare(b.createdDate || ''));
    metasAll = metasAll.slice().sort((a, b) => (a.createdDate || '').localeCompare(b.createdDate || ''));

    const todo = targets.filter((m) => !(opts.skipDone && !opts.force && history[m.id] && history[m.id].file));
    ui.log(`К обработке: ${todo.length} из ${targets.length}${todo.length < targets.length ? ' (остальные уже скачаны)' : ''}`);

    const dir = opts.dir || null;
    const files = [];
    const todoIds = new Set(todo.map((m) => m.id));
    const usedNames = new Set(
      Object.entries(history)
        .filter(([id]) => !todoIds.has(id))
        .map(([, h]) => h.file)
        .filter(Boolean)
    );
    let done = 0, ok = 0, failed = 0;

    for (const meta of todo) {
      if (aborted) { ui.log('Остановлено пользователем.'); break; }
      ui.status(`[${done + 1}/${todo.length}] ${meta.title}`);
      try {
        const rec = recs.find((r) => r.id === meta.id) || { id: meta.id, title: meta.title, createdDate: meta.createdDate, duration: meta.durationSec };
        const { md, hasSummary, hasTranscript } = await extract(rec, ui);

        const folder = subjectFolder(meta.title);
        let name = fileNameFor(meta);
        let rel = `${folder}/${name}`;
        if (usedNames.has(rel)) {
          const base = name.replace(/\.md$/, '');
          let i = 2;
          while (usedNames.has(`${folder}/${base} (${i}).md`)) i++;
          name = `${base} (${i}).md`;
          rel = `${folder}/${name}`;
        }
        usedNames.add(rel);

        if (dir) {
          const sub = await dir.getDirectoryHandle(folder, { create: true });
          await writeFile(sub, name, md);
        } else {
          files.push({ name: rel, data: md });
        }

        history[meta.id] = {
          file: rel,
          title: meta.title,
          date: meta.isoDate,
          duration: meta.duration,
          subject: meta.subject,
          lessonNo: meta.lessonNo,
          hasSummary,
          hasTranscript,
          savedAt: new Date().toISOString(),
        };

        ok++;
        ui.log(`✓ ${name}${hasTranscript ? '' : ' (без транскрипции)'}`);
      } catch (e) {
        failed++;
        ui.error(`✗ ${meta.title}: ${e.message}`);
      }
      done++;
      ui.progress(done, todo.length);
      await sleep(120);
    }

    helpSaveHistory();

    if (dir) {
      ui.log('Пишу оглавление…');
      try {
        await writeFile(dir, '_Оглавление.md', buildIndex(targets));
        ui.log('✓ _Оглавление.md');
      } catch (e) { ui.error('Оглавление: ' + e.message); }
    } else {
      files.push({ name: '_Оглавление.md', data: buildIndex(targets) });
    }

    const secs = Math.round((Date.now() - startedAt) / 1000);
    ui.status(`Готово: ${ok} сохранено, ${failed} ошибок, ${secs} с`);
    ui.log(`Итого: ${ok} файлов${failed ? `, ошибок: ${failed}` : ''}.`);

    if (!dir && files.length) {
      ui.log('Собираю ZIP…');
      const blob = buildZip(files);
      const d = new Date();
      downloadBlob(blob, `Толк — транскрипции ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.zip`);
      ui.log('ZIP скачивается в «Загрузки».');
    }

    ui.setBusy(false);
    return { ok, failed, files: files.map((f) => f.name), metasAll };
  }

  function helpSaveHistory() { saveHistory(); }

  /* ------------------------------------------------------------------ */
  /*  Интерфейс                                                          */
  /* ------------------------------------------------------------------ */

  const CSS = `
    :host { all: initial; }
    .wrap {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
      font: 13px/1.45 "Segoe UI", system-ui, sans-serif; color: var(--kt-text);
      --kt-bg: #ffffff;
      --kt-soft: #f5f7fb;
      --kt-border: #e6e9f0;
      --kt-line: #d7dbe4;
      --kt-text: #1a1a1a;
      --kt-muted: #6b7280;
      --kt-accent: #0b6bff;
      --kt-accent-hover: #0a5ce0;
      --kt-track: #e9edf5;
      --kt-log: #f8fafc;
      --kt-log-text: #374151;
      --kt-danger: #b91c1c;
      --kt-shadow: 0 12px 48px rgba(0,0,0,.28);
    }
    .wrap[data-theme="dark"] {
      --kt-bg: #1b1f27;
      --kt-soft: #232936;
      --kt-border: #343b49;
      --kt-line: #3f4756;
      --kt-text: #e6e9ef;
      --kt-muted: #98a2b3;
      --kt-accent: #3b82f6;
      --kt-accent-hover: #2f6fe0;
      --kt-track: #2b3240;
      --kt-log: #1f242e;
      --kt-log-text: #c3cad8;
      --kt-danger: #f87171;
      --kt-shadow: 0 12px 48px rgba(0,0,0,.66);
    }
    .pill { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-radius: 999px; background: var(--kt-accent); color: #fff; cursor: pointer; box-shadow: 0 6px 24px rgba(0,0,0,.28); border: 0; font: inherit; font-weight: 600; }
    .pill:hover { background: var(--kt-accent-hover); }
    .panel { position: absolute; right: 0; bottom: 52px; width: 380px; max-height: 70vh; display: none; flex-direction: column; background: var(--kt-bg); border-radius: 14px; box-shadow: var(--kt-shadow); overflow: hidden; }
    .panel.open { display: flex; }
    .panel.pos-top { position: fixed; bottom: auto; }
    .head { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; background: var(--kt-soft); border-bottom: 1px solid var(--kt-border); font-weight: 700; color: var(--kt-text); }
    .head-actions { display: flex; align-items: center; gap: 2px; }
    .head button { border: 0; background: transparent; font-size: 18px; line-height: 1; cursor: pointer; color: var(--kt-muted); padding: 3px 5px; border-radius: 6px; }
    .head button:hover { color: var(--kt-text); background: var(--kt-border); }
    .head .theme { font-size: 15px; }
    .body { padding: 12px 14px; overflow: auto; color: var(--kt-text); }
    .row { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 8px; }
    .row input { margin-top: 3px; accent-color: var(--kt-accent); }
    .muted { color: var(--kt-muted); font-size: 12px; }
    .actions { display: flex; gap: 8px; margin: 10px 0 4px; }
    .btn { flex: 1; padding: 9px 10px; border-radius: 9px; border: 1px solid var(--kt-line); background: var(--kt-bg); color: var(--kt-text); cursor: pointer; font: inherit; }
    .btn:hover { border-color: var(--kt-accent); }
    .btn.primary { background: var(--kt-accent); border-color: var(--kt-accent); color: #fff; font-weight: 600; }
    .btn:disabled { opacity: .5; cursor: default; }
    .bar { height: 6px; border-radius: 3px; background: var(--kt-track); overflow: hidden; margin: 10px 0 6px; }
    .bar > i { display: block; height: 100%; width: 0; background: var(--kt-accent); transition: width .25s; }
    .status { font-size: 12px; color: var(--kt-muted); min-height: 16px; }
    .log { margin-top: 8px; max-height: 180px; overflow: auto; background: var(--kt-log); border-radius: 8px; padding: 8px; font: 11px/1.5 Consolas, monospace; white-space: pre-wrap; word-break: break-word; color: var(--kt-log-text); }
    .log .err { color: var(--kt-danger); }
    .foot { padding: 8px 14px 12px; border-top: 1px solid var(--kt-border); }
    .danger { color: var(--kt-danger); border-color: var(--kt-danger); }
  `;

  let ui = null;

  function createUi() {
    const host = document.createElement('div');
    host.id = 'ktalk-transcripts-root';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = `
      <div class="panel">
        <div class="head"><span>Транскрипции Толк</span><div class="head-actions"><button class="theme" title="Тема">◐</button><button class="close" title="Закрыть">×</button></div></div>
        <div class="body">
          <label class="row"><input type="checkbox" class="onlyLessons">
            <span>Только занятия<br><span class="muted">записи со словами «занятие» / «лекция» в названии</span></span></label>
          <label class="row"><input type="checkbox" class="skipDone">
            <span>Пропускать уже скачанные<br><span class="muted">докачивает только новое</span></span></label>
          <label class="row"><input type="checkbox" class="force">
            <span>Перекачать всё заново<br><span class="muted">игнорировать историю</span></span></label>
          <label class="row"><input type="checkbox" class="migrate">
            <span>Разложить по предметам<br><span class="muted">разложить уже скачанные .md из корня папки по подпапкам предметов; всё непонятное — в «Прочее»</span></span></label>

          <div class="actions">
            <button class="btn primary folder">Сохранить в папку…</button>
            <button class="btn zip">ZIP</button>
          </div>
          <div class="muted">«В папку» — пишет .md файлы напрямую (Edge/Chrome). «ZIP» — один архив в «Загрузки».</div>

          <div class="bar"><i></i></div>
          <div class="status">Готов к работе</div>
          <div class="log" hidden></div>
        </div>
        <div class="foot"><button class="btn danger cancel" hidden>Остановить</button></div>
      </div>
      <button class="pill" title="Скачать пересказ и транскрипцию занятий">
        <span>⬇</span><span>Транскрипции</span>
      </button>`;

    shadow.appendChild(wrap);

    const q = (sel) => shadow.querySelector(sel);
    const panel = q('.panel');
    const logEl = q('.log');
    const statusEl = q('.status');
    const barEl = q('.bar > i');
    const cancelBtn = q('.cancel');
    const folderBtn = q('.folder');
    const zipBtn = q('.zip');
    const onlyLessons = q('.onlyLessons');
    const skipDone = q('.skipDone');
    const force = q('.force');
    const migrate = q('.migrate');

    onlyLessons.checked = !!settings.onlyLessons;
    skipDone.checked = !!settings.skipDone;
    force.checked = !!settings.force;
    migrate.checked = !!settings.migrate;

    const persist = () => {
      settings.onlyLessons = onlyLessons.checked;
      settings.skipDone = skipDone.checked;
      settings.force = force.checked;
      settings.migrate = migrate.checked;
      saveSettings();
    };
    [onlyLessons, skipDone, force, migrate].forEach((el) => el.addEventListener('change', persist));

    // Тема: авто (как в системе) / тёмная / светлая
    const themeBtn = q('.theme');
    const darkQuery = W.matchMedia ? W.matchMedia('(prefers-color-scheme: dark)') : null;
    const resolveTheme = () => (settings.theme === 'auto'
      ? (darkQuery && darkQuery.matches ? 'dark' : 'light')
      : (settings.theme === 'dark' ? 'dark' : 'light'));

    const applyTheme = () => {
      const t = resolveTheme();
      wrap.dataset.theme = t;
      themeBtn.textContent = settings.theme === 'auto' ? '◐' : (t === 'dark' ? '☾' : '☀');
      themeBtn.title = 'Тема: ' + (settings.theme === 'auto' ? 'как в системе' : (t === 'dark' ? 'тёмная' : 'светлая')) + ' (клик — сменить)';
    };
    themeBtn.addEventListener('click', () => {
      settings.theme = settings.theme === 'auto' ? 'dark' : (settings.theme === 'dark' ? 'light' : 'auto');
      saveSettings();
      applyTheme();
    });
    if (darkQuery) {
      const onScheme = () => { if (settings.theme === 'auto') applyTheme(); };
      if (darkQuery.addEventListener) darkQuery.addEventListener('change', onScheme);
      else if (darkQuery.addListener) darkQuery.addListener(onScheme);
    }
    applyTheme();

    let busy = false;
    const apiUi = {
      log(msg, isError) {
        logEl.hidden = false;
        const div = document.createElement('div');
        if (isError) div.className = 'err';
        div.textContent = msg;
        logEl.appendChild(div);
        logEl.scrollTop = logEl.scrollHeight;
      },
      error(msg) { apiUi.log(msg, true); },
      status(msg) { statusEl.textContent = msg; },
      progress(done, total) { barEl.style.width = total ? Math.round((done / total) * 100) + '%' : '0%'; },
      setBusy(v) {
        busy = v;
        [folderBtn, zipBtn].forEach((b) => { b.disabled = v; });
        cancelBtn.hidden = !v;
        if (!v) setTimeout(() => { barEl.style.width = '0%'; }, 800);
      },
    };
    ui = apiUi;

    q('.pill').addEventListener('click', () => {
      panel.classList.remove('pos-top');
      panel.style.top = '';
      panel.style.right = '';
      panel.style.bottom = '';
      panel.classList.toggle('open');
    });
    q('.close').addEventListener('click', () => { panel.classList.remove('open'); });
    cancelBtn.addEventListener('click', () => { aborted = true; apiUi.log('Останавливаюсь после текущей записи…'); });

    const guard = (fn) => async () => {
      if (busy) return;
      try { await fn(); }
      catch (e) {
        apiUi.setBusy(false);
        if (String(e && e.name) === 'AbortError') { apiUi.status('Отменено'); return; }
        apiUi.error('Ошибка: ' + (e && e.message ? e.message : e));
        apiUi.status('Ошибка');
      }
    };

    folderBtn.addEventListener('click', guard(async () => {
      logEl.hidden = false;
      apiUi.log('Выберите папку для сохранения…');
      const root = await pickFolder();
      const dir = await root.getDirectoryHandle(settings.folder, { create: true });
      apiUi.log(`Папка: ${root.name}/${settings.folder}`);
      if (migrate.checked) {
        apiUi.status('Раскладываю по предметам…');
        const moved = await migrateExisting(dir, apiUi);
        apiUi.log(moved ? `Разложено по предметам: ${moved} файл(ов).` : 'Переносить нечего — всё уже по папкам.');
      }
      await run({ onlyLessons: onlyLessons.checked, skipDone: skipDone.checked, force: force.checked, dir }, apiUi);
    }));

    zipBtn.addEventListener('click', guard(async () => {
      logEl.hidden = false;
      await run({ onlyLessons: onlyLessons.checked, skipDone: skipDone.checked, force: force.checked, dir: null }, apiUi);
    }));

    document.documentElement.appendChild(host);
    return apiUi;
  }

  /* ------------------------------------------------------------------ */
  /*  Запуск                                                             */
  /* ------------------------------------------------------------------ */

  const ARTIFACTS_RE = /\/content\/artifacts/;

  const isArtifacts = () => ARTIFACTS_RE.test(location.pathname);

  // Маленькая кнопка рядом с системной «Загрузить» на странице артефактов
  function attachTopButton() {
    if (!isArtifacts()) {
      const old = document.getElementById('kt-top-transcripts-btn');
      if (old) old.remove();
      return;
    }
    if (document.getElementById('kt-top-transcripts-btn')) return;

    const loadBtn = [...document.querySelectorAll('button')]
      .find((b) => (b.textContent || '').trim() === 'Загрузить' && b.closest('.filter'));
    if (!loadBtn) return;

    const btn = document.createElement('button');
    btn.id = 'kt-top-transcripts-btn';
    btn.title = 'Транскрипции занятий';
    btn.textContent = '⬇';
    btn.style.cssText = 'width:36px;height:36px;margin-left:8px;border-radius:10px;border:0;' +
      'background:#0b6bff;color:#fff;font-size:16px;line-height:1;cursor:pointer;' +
      'display:flex;align-items:center;justify-content:center;transition:background .15s;';
    btn.addEventListener('mouseenter', () => { btn.style.background = '#0a5ce0'; });
    btn.addEventListener('mouseleave', () => { btn.style.background = '#0b6bff'; });
    btn.addEventListener('click', () => {
      const host = document.getElementById('ktalk-transcripts-root');
      if (!host) return;
      const panel = host.shadowRoot.querySelector('.panel');
      if (panel.classList.contains('open')) { panel.classList.remove('open'); return; }
      const r = btn.getBoundingClientRect();
      panel.classList.add('open', 'pos-top');
      panel.style.top = (r.bottom + 8) + 'px';
      panel.style.right = Math.max(12, window.innerWidth - r.right) + 'px';
      panel.style.bottom = 'auto';
    });
    loadBtn.insertAdjacentElement('afterend', btn);
  }

  function boot() {
    if (!isArtifacts()) {
      const existing = document.getElementById('ktalk-transcripts-root');
      if (existing) existing.remove();
      const topBtn = document.getElementById('kt-top-transcripts-btn');
      if (topBtn) topBtn.remove();
      return;
    }
    if (!document.getElementById('ktalk-transcripts-root')) createUi();
    attachTopButton();
  }

  boot();

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('Транскрипции: открыть панель', () => {
      boot();
      const root = document.getElementById('ktalk-transcripts-root');
      if (root) root.shadowRoot.querySelector('.panel').classList.add('open');
    });
  }

  // SPA-навигация внутри Толка
let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname !== lastPath || !document.getElementById('kt-top-transcripts-btn')) {
      lastPath = location.pathname;
      boot();
    }
  }, 1500);

  // Отладочный доступ из консоли
  W.__KT = { run, extract, parseMeta, buildMarkdown, buildZip, buildIndex, subjectFolder, migrateExisting, fileNameFor, api, get settings() { return settings; }, get history() { return history; } };
})();
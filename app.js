(function () {
  'use strict';

  const DEFAULT_DOC_ID = '1TN74tj97SLnw1BxeuqXdbRkjQadCYb42mW59qdJBM7Y';
  const PDF_URL = 'data/konspekt-pdf.txt';
  // вычитанные предложения: id → [азерб., рус.] — исправлено, 1 — проверено, 0 — не подходит
  const FIXES_URL = 'data/sentences-fixes.json';
  const KEY_STATE = 'soz.state.v1';
  const KEY_DOC = 'soz.doc.v1';
  // интервалы повторения по «коробкам» Лейтнера, в днях
  const INTERVALS = [0, 1, 2, 4, 7, 14, 30, 60, 120];
  const LEARNED_BOX = 4;
  const MAX_BOX = INTERVALS.length - 1;
  const AUTO_SYNC_MS = 3 * 3600 * 1000;

  const $app = document.getElementById('app');
  const $toast = document.getElementById('toast');
  const $sheet = document.getElementById('sheet');

  /* ---------- состояние ---------- */

  function today() {
    const d = new Date();
    return Math.floor((d.getTime() - d.getTimezoneOffset() * 60000) / 86400000);
  }

  function defaultState() {
    return {
      settings: {
        docId: DEFAULT_DOC_ID,
        newPerDay: 10,
        dailyGoal: 20,
        direction: 'auto',
        includeEn: true,
        includePdf: true,
        includeBase: true,
        order: 'fresh',
        autoSync: true,
      },
      progress: {},   // слово id → { b: коробка, d: день повтора, s: показов, c: верно, w: ошибок, f: день знакомства, l: последний день }
      sprogress: {},  // предложения из уроков (раньше была отдельная тренировка)
      exSeen: {},     // id слова → день, когда последний раз собрана фраза-пример
      exHidden: {},   // id слова → пример с ошибкой, не давать собирать
      pprogress: {},  // id фразы из разговорника → как у слов
      drillStats: {}, // вид задания на окончания → { c: верно, w: ошибок }
      units: {},      // id блока курса → { n: пройдено уроков, d: день последнего урока }
      path: {},       // шаги этапов вне блоков (предложения, история, проверка): id → { n, d }
      xp: null,       // очки опыта; null — ещё не посчитаны по прежнему прогрессу
      hidden: {},     // скрытые слова
      shidden: {},    // скрытые предложения
      overrides: {},  // id слова → исправленный перевод
      discovered: {}, // id → когда слово впервые появилось в источниках (для «сначала свежие»)
      known: {},      // id → 1, все когда-либо виденные слова
      knownInit: false,
      days: {},       // день → { a: ответов, c: верных }
      lastSync: 0,
      lastAdded: 0,
    };
  }

  function loadState() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY_STATE));
      if (raw && typeof raw === 'object') {
        const d = defaultState();
        return Object.assign(d, raw, { settings: Object.assign(d.settings, raw.settings || {}) });
      }
    } catch (e) { /* пустое или недоступное хранилище */ }
    return defaultState();
  }

  let S = loadState();
  let docText = null;
  let pdfText = null;
  let FIXES = null;
  // готовые примеры для слов, которых нет в предложениях конспекта: az → [пример, перевод, форма слова]
  const EXAMPLES_URL = 'data/examples.json';
  // разметка предложений: id → [уровень 1–3, тема]
  const META_URL = 'data/sentences-meta.json';
  let META = null;
  // разговорник (магазин, такси, курьер) и слова для заданий на окончания
  const PHRASES_URL = 'data/phrases.json';
  const DRILLS_URL = 'data/drill-words.json';
  let PHRASES = [];
  let pById = new Map();
  let DRILLS = null;
  // курс: темы слов (az → код темы) и базовый словарь A1, которого нет в конспекте
  const TOPICS_URL = 'data/word-topics.json';
  const BASE_URL = 'data/base.json';
  let WORD_TOPICS = {};
  let BASE = [];
  // истории для этапов курса: id → { title, titleRu, steps }
  const STORIES_URL = 'data/stories.txt';
  let STORIES = new Map();
  // простые предложения носителей языка для первых уроков: [{ az, ru, src }]
  const BASE_SENTS_URL = 'data/base-sents.txt';
  let BASE_SENTS = [];
  const TOPIC_NAMES = { shop: 'Магазин', taxi: 'Такси', courier: 'Курьер' };
  let EXAMPLES = null;
  try { docText = localStorage.getItem(KEY_DOC); } catch (e) { /* нет доступа */ }

  function save() {
    try { localStorage.setItem(KEY_STATE, JSON.stringify(S)); }
    catch (e) { toast('Не удалось сохранить прогресс'); }
  }

  let ALL = [];
  let byId = new Map();
  let ACTIVE = [];
  let SENTS = [];
  let sById = new Map();
  let SACTIVE = [];
  let LEX = null;

  function normM(s) {
    return s.toLowerCase().replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
  }

  function splitMeanings(g) {
    return g.split(/\s*[;,]\s*|\s+\/\s+|\s+=\s+/).map((x) => x.trim()).filter(Boolean);
  }

  // Слова из PDF дополняют слова из документа: совпавшие пары получают новые значения
  function mergeCards(docCards, pdfCards) {
    const map = new Map();
    for (const c of docCards) map.set(c.id, Object.assign(c, { origin: 'doc' }));
    for (const c of pdfCards) {
      const have = map.get(c.id);
      if (!have) { map.set(c.id, Object.assign(c, { origin: 'pdf' })); continue; }
      const seen = new Set(have.meanings);
      for (const g of [c.gloss].concat(c.alts)) {
        for (const m of splitMeanings(g)) {
          const k = normM(m);
          if (!seen.has(k)) { seen.add(k); have.alts.push(m); }
        }
      }
      have.meanings = [...seen];
      have.alts = have.alts.slice(0, 6);
      if (!have.examples.length) have.examples = c.examples;
      have.inPdf = true;
    }
    return [...map.values()];
  }

  function patchOverride(c) {
    const o = S.overrides[c.id];
    if (c.origGloss == null) c.origGloss = c.gloss;
    c.gloss = o || c.origGloss;
    c.edited = !!o;
    if (o) {
      const seen = new Set(c.meanings);
      for (const m of splitMeanings(o)) seen.add(normM(m));
      c.meanings = [...seen];
      c.alts = c.alts.filter((a) => normM(a) !== normM(o));
    }
  }

  // Базовый словарь начального уровня — только слова, которых нет в конспекте.
  // В тренировку дня они попадают после знакомства в уроках.
  function addBaseCards(cards) {
    const have = new Set(cards.map((c) => c.id));
    const added = new Map(); // написание → базовые карточки с ним
    BASE.forEach((b, i) => {
      const az = AzParser.azLower(b.az);
      const meanings = splitMeanings(b.ru).map(normM);
      const key = AzParser.util.hashKey('ru|' + normM(az));
      let id = key;
      if (have.has(id)) {
        // слово из конспекта важнее; омоним внутри базового словаря (çay — «чай» и «река») — отдельная карточка
        const same = added.get(key);
        if (!same || same.some((c) => c.meanings.some((m) => meanings.includes(m)))) return;
        id = AzParser.util.hashKey('ru|' + normM(az) + '|' + b.t);
        if (have.has(id)) return;
      }
      have.add(id);
      const first = b.ru.split(/[,;]/)[0].trim();
      const card = {
        // названия стран остаются с заглавной буквы
        id, az: /^[A-ZƏĞİÖÜŞÇ]/.test(b.az) ? b.az : az, gloss: b.ru, alts: [], meanings, lang: 'ru', src: 'base', line: i,
        type: /(maq|mək)$/.test(az) ? 'verb' : az.split(/\s+/).length >= 3 ? 'phrase' : /(ый|ий|ой)$/.test(first) ? 'adj' : 'word',
        examples: [], notes: [], origin: 'base', topic: b.t, baseEx: b.ex || null,
      };
      cards.push(card);
      if (!added.has(key)) added.set(key, []);
      added.get(key).push(card);
    });
  }

  function rebuild() {
    const docCards = docText ? AzParser.parse(docText) : [];
    const pdfCards = pdfText ? AzParser.parse(pdfText) : [];
    ALL = mergeCards(docCards, pdfCards);
    addBaseCards(ALL);
    for (const c of ALL) if (!c.topic) c.topic = WORD_TOPICS[c.az] || 'misc';
    ALL.forEach(patchOverride);
    byId = new Map(ALL.map((c) => [c.id, c]));

    const sents = new Map();
    for (const s of AzGrammar.extract(docText, 'doc').concat(AzGrammar.extract(pdfText, 'pdf'))) {
      const fix = FIXES ? FIXES[s.id] : undefined;
      if (fix === 0) continue;
      if (Array.isArray(fix)) { s.az = fix[0]; s.ru = fix[1]; }
      // новые предложения из документа ещё никто не вычитывал
      s.checked = fix !== undefined || s.origin === 'pdf';
      const meta = META ? META[s.id] : null;
      if (meta) { s.level = meta[0]; s.topic = meta[1]; }
      else Object.assign(s, AzGrammar.classify(s.az));
      if (!sents.has(s.id)) sents.set(s.id, s);
    }
    // базовые предложения — после конспекта: совпавшее с ним по тексту не дублируем
    const have = new Set([...sents.values()].map((s) => fold(s.az).replace(/[^a-z0-9]+/g, ' ').trim()));
    BASE_SENTS.forEach((b, i) => {
      const key = fold(b.az).replace(/[^a-z0-9]+/g, ' ').trim();
      if (have.has(key)) return;
      have.add(key);
      // units — блоки курса, размеченные при вычитке: для базовых предложений они точнее догадки по окончаниям
      const s = { id: 'sb' + AzParser.util.hashKey(key), az: b.az, ru: b.ru, origin: 'base', line: i, checked: true, src: b.src, units: b.units };
      // тема для списка — по окончаниям, уровень — по длине: до пяти слов — лёгкое
      s.topic = AzGrammar.classify(s.az).topic;
      s.level = AzGrammar.tokens(s.az).length <= 5 ? 1 : 2;
      sents.set(s.id, s);
    });
    SENTS = [...sents.values()];
    sById = new Map(SENTS.map((s) => [s.id, s]));
    // примеры к словам вычитаны — их слова тоже идут в словарь лишних плиток и имён собственных
    const exSents = EXAMPLES ? Object.values(EXAMPLES).filter(Array.isArray).map((g) => ({ az: g[0], checked: true })) : [];
    LEX = AzGrammar.buildLexicon(SENTS.concat(exSents), ALL);
    EX_INDEX = null;
    exCache.clear();
    refreshActive();
  }

  function refreshActive() {
    ACTIVE = ALL.filter((c) => !S.hidden[c.id] &&
      (S.settings.includeEn || c.lang === 'ru') &&
      (S.settings.includePdf || c.origin !== 'pdf') &&
      (S.settings.includeBase || c.origin !== 'base'));
    SACTIVE = SENTS.filter((s) => !S.shidden[s.id] && (S.settings.includePdf || s.origin !== 'pdf') &&
      (S.settings.includeBase || s.origin !== 'base'));
    unitCache.clear();
  }

  // Новые слова (которых раньше не было ни в одном источнике) идут в тренировку первыми
  function markKnown() {
    const now = Date.now();
    let added = 0;
    if (!S.knownInit) {
      // первое знакомство с источниками; у тех, кто уже занимался, слова из PDF считаем новыми
      const veteran = S.lastSync > 0;
      for (const c of ALL) {
        if (c.origin === 'base') continue;
        S.known[c.id] = 1;
        if (veteran && c.origin === 'pdf') { S.discovered[c.id] = now; added++; }
      }
      S.knownInit = true;
    } else {
      for (const c of ALL) {
        if (S.known[c.id] || c.origin === 'base') continue;
        S.known[c.id] = 1;
        S.discovered[c.id] = now;
        added++;
      }
    }
    save();
    return added;
  }

  function statusOf(item, store) {
    const p = store[item.id];
    if (!p) return 'new';
    return p.b >= LEARNED_BOX ? 'learned' : 'learning';
  }

  // сколько новых начато сегодня — в пределах набора (у каждого уровня предложений свой лимит)
  function newToday(store, list) {
    const t = today();
    let n = 0;
    if (list) { for (const c of list) if (store[c.id] && store[c.id].f === t) n++; }
    else { for (const id in store) if (store[id].f === t) n++; }
    return n;
  }

  function countsFor(list, store, perDay, usedToday) {
    const t = today();
    let due = 0, fresh = 0, learning = 0, learned = 0;
    for (const c of list) {
      const p = store[c.id];
      if (!p) { fresh++; continue; }
      if (p.d <= t) due++;
      if (p.b >= LEARNED_BOX) learned++; else learning++;
    }
    const used = usedToday != null ? usedToday : newToday(store, list);
    const newLeft = Math.min(fresh, Math.max(0, perDay - used));
    return { due, fresh, learning, learned, newLeft, total: list.length };
  }

  // базовый словарь идёт в тренировку дня только после знакомства в уроках
  const dailyWords = () => ACTIVE.filter((c) => c.origin !== 'base' || S.progress[c.id]);
  // новые слова, начатые сегодня в тренировке дня (уроки курса в этот лимит не входят)
  const newWordsToday = () => (S.days[today()] || {}).n || 0;
  const counts = () => countsFor(dailyWords(), S.progress, S.settings.newPerDay, newWordsToday());

  function dayStat(d) { return S.days[d] || { a: 0, c: 0 }; }

  function streak() {
    const goal = S.settings.dailyGoal;
    const met = (d) => dayStat(d).a >= goal;
    const t = today();
    let d = met(t) ? t : t - 1;
    let n = 0;
    while (met(d)) { n++; d--; }
    return { n, todayDone: met(t) };
  }

  /* ---------- утилиты ---------- */

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function plural(n, one, few, many) {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  }

  function lev(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m || !n) return Math.max(m, n);
    let prev = new Array(n + 1), cur = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
      cur[0] = i;
      for (let j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      [prev, cur] = [cur, prev];
    }
    return prev[n];
  }

  function suffixLen(a, b) {
    let i = 0;
    while (i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
    return i;
  }

  // строчные буквы без диакритики; длина строки сохраняется (нужно для подсветки найденного)
  function fold(s) {
    return AzParser.azLower(s)
      .replace(/ə/g, 'e').replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ç/g, 'c')
      .replace(/ğ/g, 'g').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ё/g, 'е');
  }

  function wc(s) { return s.trim().split(/\s+/).length; }

  let toastTimer = 0;
  function toast(msg, ms) {
    $toast.textContent = msg;
    $toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $toast.classList.remove('show'), ms || 2800);
  }

  function ago(ts) {
    if (!ts) return 'никогда';
    const min = Math.round((Date.now() - ts) / 60000);
    if (min < 1) return 'только что';
    if (min < 60) return `${min} мин назад`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} ч назад`;
    const d = Math.round(h / 24);
    return `${d} ${plural(d, 'день', 'дня', 'дней')} назад`;
  }

  /* ---------- источники ---------- */

  function parseDocId(input) {
    const s = String(input || '').trim();
    const m = /\/d\/([a-zA-Z0-9_-]{20,})/.exec(s);
    if (m) return m[1];
    if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s;
    return null;
  }

  async function fetchDoc(id) {
    const url = `https://docs.google.com/document/d/${encodeURIComponent(id)}/export?format=txt`;
    let res;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45000);
    try {
      res = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
    } catch (e) {
      clearTimeout(timer);
      throw new Error(navigator.onLine ? 'Не удалось связаться с Google Docs' : 'Нет интернета');
    }
    if (!res.ok) throw new Error(res.status === 404 ? 'Документ не найден' : `Google Docs ответил ошибкой ${res.status}`);
    let text;
    try { text = await res.text(); }
    catch (e) { throw new Error('Документ загружался слишком долго, попробуйте ещё раз'); }
    finally { clearTimeout(timer); }
    if (/^\s*<(!doctype|html)/i.test(text)) {
      throw new Error('Документ закрыт. Откройте доступ «Все, у кого есть ссылка».');
    }
    return text;
  }

  // Распознанный рукописный конспект лежит рядом с приложением и кешируется вместе с ним
  async function loadPdf() {
    try {
      const res = await fetch(PDF_URL);
      if (res.ok) pdfText = await res.text();
    } catch (e) { /* без PDF работаем только с документом */ }
  }

  async function loadPhrasesAndDrills() {
    try {
      const res = await fetch(PHRASES_URL);
      if (res.ok) {
        PHRASES = (await res.json()).map((p, i) => Object.assign({ line: i }, p));
        pById = new Map(PHRASES.map((p) => [p.id, p]));
      }
    } catch (e) { /* без разговорника */ }
    try {
      const res = await fetch(DRILLS_URL);
      if (res.ok) DRILLS = await res.json();
    } catch (e) { /* без заданий на окончания */ }
  }

  async function loadCourse() {
    try {
      const res = await fetch(TOPICS_URL);
      if (res.ok) WORD_TOPICS = await res.json();
    } catch (e) { /* без тем все слова окажутся в блоке «Новое из конспекта» */ }
    try {
      const res = await fetch(BASE_URL);
      if (res.ok) BASE = await res.json();
    } catch (e) { /* без базового словаря */ }
    try {
      const res = await fetch(STORIES_URL);
      if (res.ok) STORIES = parseStories(await res.text());
    } catch (e) { /* без историй этапы обходятся остальными шагами */ }
    try {
      // строки «азербайджанское | перевод | источник | блоки курса»; # — комментарий
      const res = await fetch(BASE_SENTS_URL);
      if (res.ok) {
        BASE_SENTS = (await res.text()).split('\n').map((l) => l.trim()).filter((l) => l && l[0] !== '#')
          .map((l) => l.split(/\s+\|\s*/)).filter((f) => f.length >= 2 && f[0] && f[1])
          .map((f) => ({ az: f[0], ru: f[1], src: f[2] || '', units: (f[3] || '').split(',').map((x) => x.trim()).filter(Boolean) }));
      }
    } catch (e) { /* без базовых предложений уроки берут фразы только из конспекта */ }
  }

  /*
   * Истории этапов лежат простым текстом (data/stories.txt), поля разделены « | »:
   *   # st1 | Azərbaycanca başlıq | Русское название
   *   Anar: Реплика. | Перевод.            -: Слова автора. | Перевод.
   *   ? Вопрос? | верный ответ | неверный | неверный
   *   _ Leyla: Реплика с [пропуском]. | Перевод. | неверное | неверное | неверное
   */
  function parseStories(text) {
    const map = new Map();
    let cur = null;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const f = line.split(/\s+\|\s+/).map((x) => x.trim());
      if (line[0] === '#') {
        cur = { id: f[0].slice(1).trim(), title: f[1] || '', titleRu: f[2] || '', steps: [] };
        map.set(cur.id, cur);
        continue;
      }
      if (!cur) continue;
      if (line[0] === '?') {
        if (f.length >= 3) cur.steps.push({ t: 'q', q: f[0].slice(1).trim(), a: f[1], w: f.slice(2) });
        continue;
      }
      const m = /^(_\s*)?([^:]{1,24}):\s*(.+)$/.exec(f[0]);
      if (!m || f.length < 2) continue;
      const step = { t: 'l', who: m[2].trim() === '-' ? '' : m[2].trim(), ru: f[1] };
      const g = /^(.*)\[([^\]]+)\](.*)$/.exec(m[3]);
      if (m[1] && g && f.length >= 4) Object.assign(step, { pre: g[1], gap: g[2], post: g[3], w: f.slice(2) });
      step.az = m[3].replace(/[[\]]/g, '').trim();
      cur.steps.push(step);
    }
    return map;
  }

  async function loadMeta() {
    try {
      const res = await fetch(META_URL);
      if (res.ok) META = await res.json();
    } catch (e) { /* без разметки уровень и тема определяются по окончаниям */ }
  }

  async function loadExamples() {
    try {
      const res = await fetch(EXAMPLES_URL);
      if (res.ok) EXAMPLES = await res.json();
    } catch (e) { /* примеры будут только из конспекта */ }
  }

  async function loadFixes() {
    try {
      const res = await fetch(FIXES_URL);
      if (res.ok) FIXES = await res.json();
    } catch (e) { /* без исправлений предложения берутся как есть */ }
  }

  let syncing = false;
  let syncError = '';

  function applyDocText(text) {
    const hadDoc = !!docText;
    docText = text;
    try { localStorage.setItem(KEY_DOC, text); } catch (e) { /* текст документа просто не закешируется */ }
    rebuild();
    const added = markKnown();
    S.lastSync = Date.now();
    S.lastAdded = hadDoc ? added : 0;
    save();
    return { hadDoc, added };
  }

  async function sync(opts) {
    opts = opts || {};
    if (syncing) return;
    syncing = true;
    if (view !== 'quiz') render();
    try {
      const text = await fetchDoc(S.settings.docId);
      const r = applyDocText(text);
      if (!r.hadDoc) toast(`Загружено ${ALL.length} ${plural(ALL.length, 'слово', 'слова', 'слов')}`);
      else if (r.added) toast(`Новых слов из документа: ${r.added}`);
      else if (!opts.silent) toast('Документ проверен — новых слов нет');
      syncError = '';
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    } catch (e) {
      if (!opts.silent) toast(e.message, 4500);
      syncError = e.message;
    } finally {
      syncing = false;
      if (view !== 'quiz') render();
      updateBadge();
    }
  }

  /* ---------- тренировка ---------- */

  let view = 'home';
  let session = null;
  let q = null;
  let wordsUi = { tab: 'words', query: '', filter: 'all', topic: 'all', limit: 150 };

  // в одной тренировке: до 20 слов, примерно каждое четвёртое — сборка примера (не больше 5),
  // плюс фразы из разговорника (3 новые в день и повторения) и 3 задания на окончания
  const WORDS_PER_SESSION = 20;
  const SENT_EVERY = 4;
  const SENT_MAX = 5;
  const PHRASES_PER_DAY = 3;
  const PHRASES_DUE_MAX = 6;
  const DRILLS_PER_SESSION = 3;

  // уровни предложений из уроков — только для справочного списка в разделе «Слова»
  const SENT_LEVELS = {
    easy: { label: 'Лёгкий', n: 1 },
    medium: { label: 'Средний', n: 2 },
    hard: { label: 'Сложный', n: 3 },
  };
  const LEVEL_BY_N = { 1: 'easy', 2: 'medium', 3: 'hard' };

  function orderNew(list) {
    const o = S.settings.order;
    if (o === 'random') return shuffle(list.slice());
    if (o === 'doc') return list.slice().sort((a, b) => (a.origin === b.origin ? a.line - b.line : a.origin === 'doc' ? -1 : 1));
    return list.slice().sort((a, b) => (S.discovered[b.id] || 0) - (S.discovered[a.id] || 0) || b.line - a.line);
  }

  // повторения по сроку и новые слова, новые — равномерно между повторениями
  function buildWordQueue(extraNew, max) {
    const t = today();
    const store = S.progress;
    const due = ACTIVE
      .filter((c) => { const p = store[c.id]; return p && p.d <= t; })
      .sort((a, b) => store[a.id].d - store[b.id].d || store[a.id].b - store[b.id].b);
    const quota = extraNew != null ? extraNew : Math.max(0, S.settings.newPerDay - newWordsToday());
    const fresh = orderNew(ACTIVE.filter((c) => !store[c.id] && c.origin !== 'base')).slice(0, Math.min(quota, max));
    const reviews = due.slice(0, Math.max(0, max - fresh.length));
    const out = [];
    const step = fresh.length ? Math.max(1, Math.floor(reviews.length / fresh.length)) : 0;
    let ri = 0;
    for (const f of fresh) {
      for (let k = 0; k < step && ri < reviews.length; k++) out.push(reviews[ri++].id);
      out.push(f.id);
    }
    while (ri < reviews.length) out.push(reviews[ri++].id);
    return out;
  }

  // новые фразы по очереди из каждой темы и вперемешку «говорите вы / говорят вам»
  function mixByTopic(list) {
    const groups = {};
    for (const p of list) (groups[p.t + p.who] = groups[p.t + p.who] || []).push(p);
    const queues = Object.values(groups);
    const out = [];
    while (queues.some((g) => g.length)) for (const g of queues) if (g.length) out.push(g.shift());
    return out;
  }

  function buildPhraseQueue(topic, extraNew) {
    const t = today();
    const store = S.pprogress;
    const list = PHRASES.filter((p) => !topic || p.t === topic);
    const due = list
      .filter((p) => store[p.id] && store[p.id].d <= t)
      .sort((a, b) => store[a.id].d - store[b.id].d || store[a.id].b - store[b.id].b);
    const quota = extraNew != null ? extraNew : Math.max(0, PHRASES_PER_DAY - newToday(store, list));
    const fresh = mixByTopic(list.filter((p) => !store[p.id])).slice(0, quota);
    return shuffle(due.slice(0, topic ? 30 : PHRASES_DUE_MAX)).concat(fresh).map((p) => ({ t: 'p', id: p.id }));
  }

  const phraseCounts = () => countsFor(PHRASES, S.pprogress, PHRASES_PER_DAY);

  // равномерно вставляет дополнительные задания между основными
  function spread(base, extra) {
    if (!extra.length) return base;
    const out = base.slice();
    const step = (base.length + 1) / (extra.length + 1);
    extra.forEach((x, k) => out.splice(Math.min(out.length, Math.round(step * (k + 1)) + k), 0, x));
    return out;
  }

  // пример к слову, из которого можно собрать фразу: с переводом и не длиннее 8 слов
  function buildableExample(card) {
    if (!card || S.exHidden[card.id]) return null;
    const ex = exampleFor(card);
    if (!ex || !ex.ru) return null;
    const n = AzGrammar.tokens(ex.az).length;
    return n >= 3 && n <= 8 ? ex : null;
  }

  /*
   * Тренировка дня: слова в обе стороны, примерно каждый четвёртый шаг — сборка примера
   * к одному из слов этой же тренировки, а между ними — фразы из разговорника
   * и задания на окончания.
   */
  function buildSession(extraNew) {
    const words = buildWordQueue(extraNew, WORDS_PER_SESSION);
    const items = words.map((id) => ({ t: 'w', id }));
    const t = today();
    const cands = [];
    words.forEach((id, i) => {
      if (!buildableExample(byId.get(id))) return;
      const recent = S.exSeen[id] != null && t - S.exSeen[id] < 3;
      // сначала уже знакомые слова, недавно собранные — в последнюю очередь
      cands.push({ id, i, score: (S.progress[id] ? 2 : 1) - (recent ? 3 : 0) + Math.random() });
    });
    const want = Math.min(SENT_MAX, Math.round(words.length / SENT_EVERY), cands.length);
    const picked = [];
    if (want > 0) {
      // равномерно по тренировке: на каждом отрезке берём лучшего кандидата
      const span = words.length / want;
      for (let k = 0; k < want; k++) {
        const best = cands
          .filter((x) => x.i >= k * span && x.i < (k + 1) * span)
          .sort((a, b) => b.score - a.score)[0];
        if (best) picked.push(best);
      }
    }
    // вставляем с конца, чтобы позиции раньше по очереди не сдвигались
    picked.sort((a, b) => b.i - a.i).forEach((x) => {
      const pos = Math.min(items.length, x.i + 3 + Math.floor(Math.random() * 2));
      items.splice(pos, 0, { t: 's', id: x.id });
    });
    const extras = buildPhraseQueue(null, extraNew != null ? 0 : null);
    if (DRILLS && items.length) for (let k = 0; k < DRILLS_PER_SESSION; k++) extras.push({ t: 'e', id: 'e' + k });
    return spread(items, shuffle(extras));
  }

  function buildHardQueue() {
    return ACTIVE
      .filter((c) => { const p = S.progress[c.id]; return p && p.w > 0; })
      .sort((a, b) => {
        const pa = S.progress[a.id], pb = S.progress[b.id];
        return pb.w / pb.s - pa.w / pa.s || pb.w - pa.w;
      })
      .slice(0, 20)
      .map((c) => ({ t: 'w', id: c.id }));
  }

  // тренировка одной темы разговорника; если всё выучено — просто повторить 10 фраз
  function buildTopicSession(topic) {
    const items = buildPhraseQueue(topic, 8);
    if (items.length) return items;
    return shuffle(PHRASES.filter((p) => p.t === topic)).slice(0, 10).map((p) => ({ t: 'p', id: p.id }));
  }

  /* ---------- курс: блоки и уроки ---------- */

  const UNITS = (window.AzUnits && AzUnits.UNITS) || [];
  const uById = new Map(UNITS.map((u) => [u.id, u]));
  const LESSON_WORDS = 5;       // новых слов в уроке смыслового блока
  const QUIZ_PER_LESSON = 6;
  // после стольких уроков смыслового блока «следующий урок» ведёт дальше по курсу,
  // а оставшиеся слова блока можно доучить позже
  const PATH_LESSONS = 4;
  const ORIGIN_RANK = { base: 0, doc: 1, pdf: 2 };
  const unitCache = new Map();

  function cached(key, fn) {
    if (!unitCache.has(key)) unitCache.set(key, fn());
    return unitCache.get(key);
  }

  // слова смыслового блока: сначала базовые, потом из конспекта в порядке появления
  function unitWords(u) {
    if (u.kind !== 's' || !u.topic) return [];
    return cached('w:' + u.id, () => {
      const list = ACTIVE.filter((c) => c.topic === u.topic);
      const ru = new Set(list.filter((c) => c.lang === 'ru').map((c) => c.az));
      // пара с английским переводом не нужна, если у слова есть русский
      return list
        .filter((c) => c.lang === 'ru' || !ru.has(c.az))
        .sort((a, b) => ORIGIN_RANK[a.origin] - ORIGIN_RANK[b.origin] || a.line - b.line);
    });
  }

  // вычитанные предложения конспекта, подходящие блоку по теме разметки или по форме
  function unitSents(u) {
    if (!u.sent) return [];
    return cached('s:' + u.id, () => {
      const { topics, re, maxLevel } = u.sent;
      return SACTIVE.filter((s) => {
        if (!s.checked || !s.ru || (maxLevel && s.level > maxLevel)) return false;
        const n = AzGrammar.tokens(s.az).length;
        if (n < 3 || n > 9) return false;
        if (s.units && s.units.length) return s.units.includes(u.id);
        return (!topics && !re) || (topics && topics.includes(s.topic)) || (re && re.test(s.az));
      });
    });
  }

  const unitDrills = (u) => (DRILLS && u.drills && u.drills.length ? u.drills : null);

  function unitLessons(u) {
    if (u.kind === 's') return Math.max(1, Math.ceil(unitWords(u).length / LESSON_WORDS));
    const ns = unitSents(u).length;
    if (u.quiz && !ns && !unitDrills(u)) return Math.ceil(u.quiz.length / QUIZ_PER_LESSON);
    if (!ns) return 3;
    return Math.max(2, Math.min(6, Math.ceil(ns / 6)));
  }

  // Прогресс блока. Смысловой считается по словам (знакомые по тренировке дня тоже в счёт),
  // грамматический — по пройденным урокам.
  function unitInfo(u) {
    const st = S.units[u.id] || { n: 0, d: 0 };
    const lessons = unitLessons(u);
    if (u.kind === 's') {
      const words = unitWords(u);
      let seen = 0, learned = 0;
      for (const c of words) {
        const p = S.progress[c.id];
        if (p) { seen++; if (p.b >= LEARNED_BOX) learned++; }
      }
      const total = words.length;
      return {
        lessons, done: lessons - Math.ceil((total - seen) / LESSON_WORDS), total, seen, learned,
        pct: total ? seen / total : 0, complete: total > 0 && seen === total, empty: !total, n: st.n, d: st.d,
      };
    }
    const done = Math.min(st.n, lessons);
    return {
      lessons, done, pct: done / lessons, complete: done >= lessons,
      empty: !unitSents(u).length && !unitDrills(u) && !u.quiz, n: st.n, d: st.d,
    };
  }

  function lessonLabel(info) {
    return info.complete ? 'Повторить' : `Урок ${Math.min(info.done + 1, info.lessons)} из ${info.lessons}`;
  }

  function unitProgressText(u, info) {
    if (u.kind === 's') return `${info.seen} из ${info.total} ${plural(info.total, 'слова', 'слов', 'слов')}${info.learned ? ` · выучено ${info.learned}` : ''}`;
    return info.complete ? 'все уроки пройдены' : `пройдено уроков: ${info.done} из ${info.lessons}`;
  }

  function overlap(a, b) {
    return fold(a.az) === fold(b.az) || a.gloss === b.gloss || a.meanings.some((m) => b.meanings.includes(m));
  }

  // слова для одного урока не должны совпадать по смыслу — иначе в «парах» два верных ответа
  function pickDistinct(list, n, picked) {
    const out = picked || [];
    for (const c of list) {
      if (out.length >= n) break;
      if (!out.some((x) => x.id === c.id || overlap(x, c))) out.push(c);
    }
    return out;
  }

  // при равной сложности простые предложения носителей идут раньше фраз из конспекта
  const baseFirst = (s) => (s.origin === 'base' ? 0 : 1);

  // предложения блока: сначала те, что ещё не встречались, среди них — от простых к сложным
  function lessonSents(u) {
    const seen = (s) => (S.sprogress[s.id] ? S.sprogress[s.id].s : 0);
    return shuffle(unitSents(u).slice()).sort((a, b) => seen(a) - seen(b) || a.level - b.level || baseFirst(a) - baseFirst(b));
  }

  function lessonPhrases(topic) {
    const t = today();
    const list = PHRASES.filter((p) => p.t === topic);
    const fresh = mixByTopic(list.filter((p) => !S.pprogress[p.id])).slice(0, 2);
    const due = shuffle(list.filter((p) => S.pprogress[p.id] && S.pprogress[p.id].d <= t)).slice(0, fresh.length ? 1 : 2);
    return fresh.concat(due).map((p) => ({ t: 'p', id: p.id }));
  }

  /*
   * Урок блока. Виды заданий:
   *   g — шпаргалка (в первом уроке), i — новые слова, w — слово с вариантами (dir — направление),
   *   m — найти пары, s — собрать пример к слову, p — фраза из разговорника, e — окончания (only — виды),
   *   z — вопрос из блока, c — вставить слово, u — собрать предложение из конспекта.
   */
  function buildUnitLesson(u) {
    const st = S.units[u.id] || { n: 0 };
    const items = [];
    if (u.guide && !st.n) items.push({ t: 'g', u: u.id });
    const sents = lessonSents(u);
    const lvl = st.n ? 'medium' : 'easy';
    const drills = unitDrills(u);

    if (u.kind === 's') {
      const words = unitWords(u);
      const fresh = words.filter((c) => !S.progress[c.id]);
      // когда новых не осталось — повторяем те, что знаем хуже всего
      const weak = words.filter((c) => S.progress[c.id])
        .sort((a, b) => S.progress[a.id].b - S.progress[b.id].b || S.progress[a.id].d - S.progress[b.id].d);
      const ids = pickDistinct(weak, LESSON_WORDS, pickDistinct(fresh, LESSON_WORDS)).map((c) => c.id);
      const newIds = ids.filter((id) => !S.progress[id]);
      if (newIds.length) items.push({ t: 'i', ids: newIds });
      for (const id of shuffle(ids.slice())) items.push({ t: 'w', id, dir: 'fwd' });
      if (ids.length >= 3) items.push({ t: 'm', ids });
      const rev = shuffle(ids.slice()).map((id) => ({ t: 'w', id, dir: 'rev' }));
      const extra = shuffle(ids.filter((id) => buildableExample(byId.get(id)))).slice(0, 2).map((id) => ({ t: 's', id }));
      if (drills) for (let k = 0; k < 3; k++) extra.push({ t: 'e', only: drills });
      for (const s of sents.slice(0, 2)) extra.push({ t: 'u', id: s.id, lvl });
      if (u.phrases) extra.push(...lessonPhrases(u.phrases));
      return items.concat(spread(rev, extra));
    }

    if (u.quiz) {
      const per = u.quizPer || QUIZ_PER_LESSON;
      const n = Math.min(per, u.quiz.length);
      const start = (st.n * per) % u.quiz.length;
      for (let k = 0; k < n; k++) items.push({ t: 'z', u: u.id, i: (start + k) % u.quiz.length });
    }
    // «вставьте слово»: в первую очередь предложения, где пропуск приходится на форму этой темы
    const want = sents.length && !u.noCloze ? (drills ? 3 : 4) : 0;
    const cands = [];
    const gaps = new Set();
    for (const s of want ? sents.slice(0, 60) : []) {
      const cz = AzGrammar.makeCloze(s, u.focus, LEX, u.variants);
      if (!cz) continue;
      // одно и то же слово не пропускаем дважды за урок
      const gap = AzParser.azLower(cz.word);
      if (gaps.has(gap)) continue;
      gaps.add(gap);
      cands.push({ s, cz, hit: cz.hit });
      if (cands.filter((x) => x.hit).length >= want) break;
    }
    cands.sort((a, b) => b.hit - a.hit);
    const body = cands.slice(0, want).map((x) => ({ t: 'c', id: x.s.id, cz: x.cz, u: u.id }));
    const used = new Set(body.map((x) => x.id));
    if (drills) for (let k = 0; k < (sents.length ? 5 : 8); k++) body.push({ t: 'e', only: drills });
    const builds = sents.filter((s) => !used.has(s.id)).slice(0, u.noCloze ? 7 : drills ? 3 : 4).map((s) => ({ t: 'u', id: s.id, lvl }));
    return items.concat(shuffle(body), builds);
  }

  /* ---------- этапы: дорожка на главном экране ---------- */

  const STAGES = (window.AzUnits && AzUnits.STAGES) || [];
  const CHECK_PASS = 0.8;   // доля верных ответов, с которой проверка этапа засчитывается

  const stageUnits = (st) => st.units.map((id) => uById.get(id)).filter((u) => u && !unitInfo(u).empty);

  // предложения конспекта по грамматике этапа, без повторов
  function stageSents(st) {
    return cached('ss:' + st.id, () => {
      const seen = new Set();
      const out = [];
      for (const u of stageUnits(st)) {
        for (const s of unitSents(u)) if (!seen.has(s.id)) { seen.add(s.id); out.push({ s, u }); }
      }
      return out;
    });
  }

  const stageWords = (st) => cached('sw:' + st.id, () => [].concat(...stageUnits(st).map((u) => unitWords(u))));

  /*
   * Шаги этапа: два блока, «Составляем предложения», остальные блоки, история и проверка.
   * Блок считается пройденным после PATH_LESSONS уроков (или когда в нём всё пройдено);
   * слова темы, уже знакомые по тренировке дня, идут в зачёт как пройденные уроки.
   */
  function stageNodes(st) {
    const units = stageUnits(st).map((u) => {
      const info = unitInfo(u);
      const need = Math.min(PATH_LESSONS, info.lessons);
      const got = u.kind === 's' ? Math.max(info.n, Math.floor(info.seen / LESSON_WORDS)) : info.done;
      const n = info.complete ? need : Math.min(need, got);
      return {
        id: 'u:' + u.id, kind: 'unit', stage: st, unit: u, title: u.title,
        sub: `${u.kind === 'g' ? 'грамматика' : 'слова'} · ${u.sub}`, need, n, done: n >= need,
      };
    });
    if (!units.length) return [];
    const extra = (kind, title, sub) => {
      const id = st.id + ':' + kind;
      const n = S.path[id] && S.path[id].n ? 1 : 0;
      return { id, kind, stage: st, title, sub, need: 1, n, done: n >= 1 };
    };
    const nodes = units.slice(0, 2);
    if (stageSents(st).length >= 4) nodes.push(extra('sent', 'Составляем предложения', 'собрать фразы из слов этапа'));
    nodes.push(...units.slice(2));
    const story = STORIES.get(st.story);
    if (story) nodes.push(extra('story', `История: ${story.titleRu || story.title}`, 'прочитать и ответить на вопросы'));
    nodes.push(extra('check', 'Проверка этапа', `слова и грамматика этапа, нужно ${Math.round(CHECK_PASS * 100)}% верных`));
    return nodes;
  }

  function pathInfo() {
    const stages = STAGES.map((st) => {
      const nodes = stageNodes(st);
      const done = nodes.filter((n) => n.done).length;
      return { st, nodes, done, complete: nodes.length > 0 && done === nodes.length };
    }).filter((x) => x.nodes.length);
    let current = null;
    for (const x of stages) {
      current = x.nodes.find((n) => !n.done) || null;
      if (current) break;
    }
    return { stages, current };
  }

  function findNode(id) {
    for (const st of STAGES) {
      const n = stageNodes(st).find((x) => x.id === id);
      if (n) return n;
    }
    return null;
  }

  // «Составляем предложения»: фразы конспекта по грамматике этапа и примеры к его словам
  function buildStageSent(st, node) {
    const lvl = node.done ? 'medium' : 'easy';
    const practice = (x) => (S.sprogress[x.s.id] ? S.sprogress[x.s.id].s : 0);
    const sents = shuffle(stageSents(st).slice())
      .sort((a, b) => practice(a) - practice(b) || a.s.level - b.s.level || baseFirst(a.s) - baseFirst(b.s)).slice(0, 5);
    const words = stageWords(st).filter((c) => buildableExample(c));
    // сначала примеры к уже знакомым словам
    const cards = shuffle(words.filter((c) => S.progress[c.id])).concat(shuffle(words.filter((c) => !S.progress[c.id]))).slice(0, 8 - sents.length);
    return shuffle(sents.map((x) => ({ t: 'u', id: x.s.id, lvl })).concat(cards.map((c) => ({ t: 's', id: c.id }))));
  }

  // История: реплики открываются по одной, между ними вопросы и пропуски, в конце — собрать две реплики
  function buildStory(st) {
    const story = STORIES.get(st.story);
    if (!story) return [];
    const items = story.steps.map((step, i) => ({ t: 'y', sid: story.id, i }));
    const lines = story.steps.filter((x) => {
      if (x.t !== 'l') return false;
      const n = AzGrammar.tokens(x.az).length;
      return n >= 3 && n <= 7;
    });
    for (const x of shuffle(lines.slice()).slice(0, 2)) {
      items.push({ t: 'b', id: 'y' + AzParser.util.hashKey(x.az), az: x.az, ru: x.ru, label: 'Соберите реплику из истории' });
    }
    return items;
  }

  // Проверка этапа: слова в обе стороны, пары, окончания, вставка слова и сборка — всё из материала этапа
  function buildStageCheck(st) {
    const words = stageWords(st);
    const box = (c) => S.progress[c.id];
    const seen = words.filter(box).sort((a, b) => box(a).b - box(b).b || box(a).d - box(b).d);
    const ids = pickDistinct(words.filter((c) => !box(c)), 6, pickDistinct(seen, 6)).map((c) => c.id);
    const items = [];
    ids.forEach((id, k) => items.push({ t: 'w', id, dir: k % 2 ? 'rev' : 'fwd' }));
    if (ids.length >= 3) items.push({ t: 'm', ids: ids.slice(0, 5) });
    const units = stageUnits(st);
    const drills = DRILLS ? [...new Set([].concat(...units.map((u) => u.drills || [])))] : [];
    if (drills.length) for (let k = 0; k < 4; k++) items.push({ t: 'e', only: drills });
    for (const u of units.filter((x) => x.quiz)) {
      for (const i of shuffle(u.quiz.map((_, k) => k)).slice(0, 2)) items.push({ t: 'z', u: u.id, i });
    }
    const used = new Set();
    // для проверки берём самые простые предложения блока: сначала лёгкие, из них — базовые
    const easiest = (list, n) => shuffle(shuffle(list.slice()).sort((a, b) => a.level - b.level || baseFirst(a) - baseFirst(b)).slice(0, n));
    // в этапе без блоков слов (одна грамматика) заданий на предложения больше
    const wantCloze = ids.length ? 3 : 6;
    for (let pass = 0; pass < 3 && used.size < wantCloze; pass++) {
      for (const u of shuffle(units.filter((x) => !x.noCloze && unitSents(x).length))) {
        if (used.size >= wantCloze) break;
        for (const s of easiest(unitSents(u), 16)) {
          if (used.has(s.id)) continue;
          const cz = AzGrammar.makeCloze(s, u.focus, LEX, u.variants);
          if (!cz || !cz.hit) continue;
          used.add(s.id);
          items.push({ t: 'c', id: s.id, cz, u: u.id });
          break;
        }
      }
    }
    const builds = easiest(stageSents(st).map((x) => x.s).filter((s) => !used.has(s.id)), 14)
      .slice(0, ids.length ? 2 : 4).map((s) => ({ t: 'u', id: s.id, lvl: 'easy' }));
    return shuffle(items).concat(builds);
  }

  function startNode(node) {
    if (!node) return;
    if (node.kind === 'unit') { startLesson(node.unit); return; }
    const st = node.stage;
    const items = node.kind === 'sent' ? buildStageSent(st, node) : node.kind === 'story' ? buildStory(st) : buildStageCheck(st);
    startSession(items, node.kind, null, null, node);
  }

  function startLesson(u) {
    const items = buildUnitLesson(u);
    if (!items.some((it) => it.t !== 'g')) { toast('В этом блоке пока нет заданий'); return; }
    startSession(items, 'unit', null, u, findNode('u:' + u.id));
  }

  // очки опыта за пройденное: урок 10, история 15, проверка этапа 20; +5 за почти безошибочное прохождение
  const XP_BASE = { story: 15, check: 20 };

  function startSession(items, mode, topic, unit, node) {
    if (!items.length) { toast('Нечего тренировать'); return; }
    const stage = node ? node.stage : null;
    session = {
      queue: items, idx: 0, answered: 0, correct: 0, sentences: 0, phrases: 0,
      failed: new Set(), graded: new Set(), requeued: {}, newIds: new Set(), mode: mode || 'daily', topic: topic || null,
      unit: unit ? unit.id : null, completed: false,
      // шаг дорожки: урок блока, предложения, история или проверка
      node: node ? node.id : null, lesson: !!(unit || node),
      stageDone: stage ? pathInfo().stages.some((x) => x.st === stage && x.complete) : false,
      storyOpen: new Set(), xp: 0, passed: true,
      // в уроке неправильные варианты берутся из слов этого же блока или этапа
      pool: unit && unit.kind === 's' ? unitWords(unit) : stage && mode === 'check' ? stageWords(stage) : null,
    };
    view = 'quiz';
    window.scrollTo(0, 0);
    nextQuestion();
  }

  function countAnswer(ok) {
    const t = today();
    const ds = S.days[t] || (S.days[t] = { a: 0, c: 0 });
    ds.a++;
    if (ok) ds.c++;
    session.answered++;
    if (ok) session.correct++;
  }

  // интервальное повторение для слов (store = S.progress) и фраз (S.pprogress)
  function gradeSrs(store, id, ok, t) {
    const day = today();
    let p = store[id];
    const isNew = !p;
    if (!p) p = store[id] = { b: 0, d: day, s: 0, c: 0, w: 0, f: day, l: day };
    p.s++;
    p.l = day;
    if (ok) {
      p.c++;
      // в уроке слово спрашивают дважды — «коробка» растёт только за первый верный ответ
      if (!session.failed.has(id) && !session.graded.has(id)) {
        // сразу ответил верно на новое — скорее всего, уже знакомо; в уроке слово только что показали
        p.b = isNew ? (session.lesson ? 1 : 2) : Math.min(MAX_BOX, p.b + 1);
        p.d = day + INTERVALS[p.b];
      }
    } else {
      p.w++;
      p.b = p.b >= LEARNED_BOX ? 2 : 1;
      p.d = day + 1;
      session.failed.add(id);
      // вернуть через несколько шагов, не больше двух раз за тренировку
      const n = session.requeued[id] || 0;
      if (n < 2) {
        session.requeued[id] = n + 1;
        const pos = Math.min(session.queue.length, session.idx + 3 + Math.floor(Math.random() * 3));
        session.queue.splice(pos, 0, { t, id });
      }
    }
    session.graded.add(id);
    if (isNew && t === 'w') session.newIds.add(id);
    countAnswer(ok);
    // дневной лимит новых слов расходует только тренировка дня
    if (isNew && t === 'w' && !session.lesson) {
      const ds = S.days[day];
      ds.n = (ds.n || 0) + 1;
    }
    save();
  }

  // предложения из конспекта в уроках: сколько раз встречалось и насколько хорошо получается
  function noteSent(id, ok) {
    const day = today();
    const p = S.sprogress[id] || (S.sprogress[id] = { b: 0, d: day, s: 0, c: 0, w: 0, f: day, l: day });
    p.s++;
    p.l = day;
    if (ok) { p.c++; p.b = Math.min(MAX_BOX, p.b + 1); }
    else { p.w++; p.b = Math.max(0, p.b - 1); }
    p.d = day + INTERVALS[p.b];
  }

  function itemValid(it) {
    if (it.t === 'p') return pById.has(it.id);
    if (it.t === 'e') return !!DRILLS;
    if (it.t === 'g' || it.t === 'z') return uById.has(it.u);
    if (it.t === 'i' || it.t === 'm' || it.t === 'b') return true;
    if (it.t === 'y') return STORIES.has(it.sid);
    if (it.t === 'c' || it.t === 'u') return sById.has(it.id) && !S.shidden[it.id];
    const card = byId.get(it.id);
    if (!card || S.hidden[card.id]) return false;
    return it.t === 'w' || !!buildableExample(card);
  }

  // готовит задание; false — задание собрать не из чего, его нужно пропустить
  function makeQuestion(it) {
    if (it.t === 's') nextSentence(byId.get(it.id));
    else if (it.t === 'p') nextPhrase(pById.get(it.id));
    else if (it.t === 'e') return nextDrill(it.only);
    else if (it.t === 'g') q = { kind: 'guide', unit: uById.get(it.u), picked: 0 };
    else if (it.t === 'i') return nextIntro(it.ids);
    else if (it.t === 'm') return nextPairs(it.ids);
    else if (it.t === 'z') nextQuiz(it);
    else if (it.t === 'c') q = { kind: 'cloze', sent: sById.get(it.id), cz: it.cz, options: it.cz.options, picked: null };
    else if (it.t === 'u') nextUnitSentence(it);
    else if (it.t === 'y') nextStoryStep(it);
    else if (it.t === 'b') {
      const sent = { id: it.id, az: it.az, ru: it.ru };
      q = { kind: 'sent', lesson: true, free: true, label: it.label, sent, task: AzGrammar.makeTask(sent, 'easy', LEX), chosen: [], result: null };
    } else nextWord(byId.get(it.id), it.dir);
    return true;
  }

  // шаг истории: новая реплика, реплика с пропуском или вопрос по прочитанному
  function nextStoryStep(it) {
    const story = STORIES.get(it.sid);
    const step = story.steps[it.i];
    q = { kind: 'story', story, i: it.i, step, picked: 0 };
    const wrong = step.t === 'q' || step.gap ? shuffle(step.w.slice()).slice(0, 3).map((w) => ({ text: w, correct: false })) : null;
    if (wrong) {
      q.options = shuffle([{ text: step.t === 'q' ? step.a : step.gap, correct: true }].concat(wrong));
      q.picked = null;
    }
  }

  function finishSession() {
    if (!session.completed) {
      session.completed = true;
      const day = today();
      const rate = session.answered ? session.correct / session.answered : 1;
      if (session.unit) {
        const st = S.units[session.unit] || (S.units[session.unit] = { n: 0, d: 0 });
        st.n++;
        st.d = day;
      } else if (session.node) {
        // проверка этапа засчитывается только при достаточной доле верных ответов
        session.passed = session.mode !== 'check' || rate >= CHECK_PASS;
        if (session.passed) {
          const p = S.path[session.node] || (S.path[session.node] = { n: 0, d: 0 });
          p.n++;
          p.d = day;
        }
      }
      session.xp = session.passed ? (XP_BASE[session.mode] || 10) + (session.answered >= 5 && rate >= 0.9 ? 5 : 0) : 5;
      S.xp = (S.xp || 0) + session.xp;
      save();
    }
    view = 'summary';
    q = null;
    render();
  }

  function nextQuestion() {
    for (; session.idx < session.queue.length; session.idx++) {
      const it = session.queue[session.idx];
      if (itemValid(it) && makeQuestion(it)) { render(); return; }
    }
    finishSession();
  }

  function advance() {
    if (!q) return;
    if (q.kind === 'sent' ? !q.result : q.picked === null) return;
    session.idx++;
    window.scrollTo(0, 0);
    nextQuestion();
  }

  /* ---------- слова ---------- */

  // Новое слово и повтор после ошибки — с азербайджанского (узнать проще),
  // остальные — в обе стороны поровну
  function chooseDir(card, level) {
    const m = S.settings.direction;
    if (m === 'az') return 'fwd';
    if (m === 'ru') return 'rev';
    if (m === 'mix') return Math.random() < 0.5 ? 'fwd' : 'rev';
    if (level === 0 || session.failed.has(card.id)) return 'fwd';
    return Math.random() < 0.5 ? 'fwd' : 'rev';
  }

  /*
   * Подбор неправильных вариантов: того же языка, без пересечения по смыслу,
   * той же части речи и похожей длины. Похожие по написанию варианты появляются
   * только у хорошо выученных слов, чтобы базовая тренировка оставалась простой.
   */
  const PROPER = /^[A-ZƏĞİÖÜŞÇ]/;

  function pickDistractors(card, dir, level, pool) {
    const text = (c) => (dir === 'fwd' ? c.gloss : c.az);
    const target = text(card);
    const tMean = new Set(card.meanings);
    const tLen = target.length, tWc = wc(target);
    const tLast = fold(target.split(/[\s,;\/]+/).filter(Boolean).pop() || target);
    const hard = level >= 5;
    const scored = [];
    // в уроке — слова того же блока, в тренировке дня — всё, кроме ещё не начатых базовых слов
    let from = pool && pool.filter((c) => c.lang === card.lang).length >= 8 ? pool : dailyWords();
    // для названия страны добавляем остальные названия, даже ещё не начатые
    if (PROPER.test(card.az)) from = from.concat(ACTIVE.filter((c) => PROPER.test(c.az) && !from.includes(c)));
    for (const c of from) {
      if (c.id === card.id || c.lang !== card.lang) continue;
      const t = text(c);
      if (t === target || c.meanings.some((m) => tMean.has(m))) continue;
      // то же написание с другим значением (çay — «чай» и «река») неправильным вариантом быть не может
      if (fold(c.az) === fold(card.az)) continue;
      let s = 0;
      // к названию страны в варианты — тоже названия, иначе заглавная буква выдаёт ответ
      if (PROPER.test(card.az) && PROPER.test(c.az)) s += 6;
      if (c.type === card.type) s += 3;
      if (wc(t) === tWc) s += 1;
      s += 1.5 * Math.min(t.length, tLen) / Math.max(t.length, tLen);
      if (hard) {
        const last = fold(t.split(/[\s,;\/]+/).filter(Boolean).pop() || t);
        const suf = Math.min(3, suffixLen(last, tLast));
        if (suf >= 2) s += suf * 0.5;
        s += 2 * (1 - lev(fold(t), fold(target)) / Math.max(t.length, tLen));
      }
      s += Math.random() * (hard ? 1 : 2.5);
      scored.push({ c, s, t });
    }
    scored.sort((a, b) => b.s - a.s);
    const window = hard ? 8 : 14;
    let top = shuffle(scored.slice(0, window));
    if (PROPER.test(card.az)) top = shuffle(scored.filter((x) => PROPER.test(x.c.az))).concat(top);
    const picked = [];
    const seen = new Set([target]);
    for (const x of top.concat(scored.slice(window))) {
      if (picked.length >= 3) break;
      if (seen.has(x.t)) continue;
      seen.add(x.t);
      picked.push(x.c);
    }
    return picked;
  }

  function nextWord(card, forcedDir) {
    const p = S.progress[card.id];
    const level = session.failed.has(card.id) ? 0 : (p ? p.b : 0);
    const dir = forcedDir || chooseDir(card, level);
    const options = shuffle([card].concat(pickDistractors(card, dir, level, session.pool))).map((c) => ({ id: c.id, correct: c.id === card.id }));
    q = { kind: 'word', card, dir, options, picked: null, isNew: !p };
  }

  function optionText(o) {
    const c = byId.get(o.id);
    return q.dir === 'fwd' ? c.gloss : c.az;
  }

  // ответ на вопрос с вариантами: слово, фраза из разговорника или окончание
  function answer(i) {
    if (!q || !q.options || q.picked !== null) return;
    q.picked = i;
    const ok = i >= 0 && q.options[i].correct;
    if (q.kind === 'word') gradeSrs(S.progress, q.card.id, ok, 'w');
    else if (q.kind === 'pmc') { session.phrases++; gradeSrs(S.pprogress, q.phrase.id, ok, 'p'); }
    else {
      if (q.kind === 'drill') {
        const st = S.drillStats[q.drill.type] || (S.drillStats[q.drill.type] = { c: 0, w: 0 });
        if (ok) st.c++; else st.w++;
      } else if (q.kind === 'cloze') {
        noteSent(q.sent.id, ok);
      } else if (q.kind === 'quiz' && !ok && !q.it.again) {
        // вопрос с ошибкой ещё раз в конце урока
        session.queue.push(Object.assign({}, q.it, { again: true }));
      }
      countAnswer(ok);
      save();
    }
    if (!ok && navigator.vibrate) navigator.vibrate(60);
    render();
  }

  /* ---------- задания уроков ---------- */

  function nextIntro(ids) {
    const cards = ids.map((id) => byId.get(id)).filter((c) => c && !S.hidden[c.id] && !S.progress[c.id]);
    if (!cards.length) return false;
    q = { kind: 'intro', cards, picked: 0 };
    return true;
  }

  // найти пары: слева азербайджанские слова, справа переводы
  function nextPairs(ids) {
    const cards = ids.map((id) => byId.get(id)).filter((c) => c && !S.hidden[c.id]);
    if (cards.length < 3) return false;
    q = {
      kind: 'pairs', picked: null, mistakes: 0, done: new Set(), selL: null, selR: null, bad: null,
      left: shuffle(cards.map((c) => ({ id: c.id, text: c.az }))),
      right: shuffle(cards.map((c) => ({ id: c.id, text: c.gloss }))),
    };
    return true;
  }

  function pairPick(side, i) {
    if (!q || q.kind !== 'pairs' || q.picked !== null) return;
    const it = (side === 'l' ? q.left : q.right)[i];
    if (!it || q.done.has(it.id)) return;
    q.bad = null;
    if (side === 'l') q.selL = q.selL === i ? null : i;
    else q.selR = q.selR === i ? null : i;
    if (q.selL != null && q.selR != null) {
      const a = q.left[q.selL], b = q.right[q.selR];
      if (a.id === b.id) {
        q.done.add(a.id);
        if (q.done.size === q.left.length) {
          q.picked = 0;
          countAnswer(q.mistakes <= 1);
          save();
        }
      } else {
        q.mistakes++;
        // слово, в котором ошиблись, в этом уроке уже не считается «знакомым с первого раза»
        session.failed.add(a.id);
        q.bad = { l: q.selL, r: q.selR };
        if (navigator.vibrate) navigator.vibrate(40);
        const cur = q;
        setTimeout(() => { if (q === cur && cur.bad) { cur.bad = null; render(); } }, 700);
      }
      q.selL = q.selR = null;
    }
    render();
  }

  function nextQuiz(it) {
    const unit = uById.get(it.u);
    const item = unit.quiz[it.i];
    const wrong = shuffle(item.w.slice()).slice(0, 3).map((w) => ({ text: w, correct: false }));
    q = { kind: 'quiz', unit, item, it, options: shuffle([{ text: item.a, correct: true }].concat(wrong)), picked: null };
  }

  // предложение из конспекта по теме блока: в первом уроке попроще, дальше — с похожими лишними словами
  function nextUnitSentence(it) {
    const sent = sById.get(it.id);
    q = { kind: 'sent', lesson: true, sent, task: AzGrammar.makeTask(sent, it.lvl || 'easy', LEX), chosen: [], result: null };
  }

  /* ---------- фразы из разговорника ---------- */

  /*
   * Чужие фразы (их говорят вам) — на понимание: азербайджанский → русский.
   * Свои — сначала выбрать, как сказать по-азербайджански, а когда фраза уже знакома,
   * собрать её из плиток.
   */
  function nextPhrase(p) {
    const pr = S.pprogress[p.id];
    const level = session.failed.has(p.id) ? 0 : (pr ? pr.b : 0);
    const n = AzGrammar.tokens(p.az).length;
    if (p.who === 'me' && level >= 1 && n >= 3 && n <= 9) {
      const sent = { az: p.az, ru: p.ru };
      q = { kind: 'sent', phrase: p, sent, task: AzGrammar.makeTask(sent, 'easy', LEX), chosen: [], result: null };
      return;
    }
    const dir = p.who === 'them' ? 'fwd' : 'rev';
    const text = (x) => (dir === 'fwd' ? x.ru : x.az);
    const pool = PHRASES.filter((x) => x.id !== p.id && x.who === p.who);
    const wrong = [];
    const seen = new Set([text(p)]);
    for (const x of shuffle(pool.filter((y) => y.t === p.t)).concat(shuffle(pool.filter((y) => y.t !== p.t)))) {
      if (wrong.length >= 3) break;
      if (seen.has(text(x))) continue;
      seen.add(text(x));
      wrong.push(x);
    }
    const options = shuffle([p].concat(wrong)).map((x) => ({ text: text(x), correct: x.id === p.id }));
    q = { kind: 'pmc', phrase: p, dir, options, picked: null, isNew: !pr };
  }

  /* ---------- окончания ---------- */

  const BASIC_DRILLS = ['loc', 'dat', 'abl', 'pl', 'my', 'pres', 'past', 'negp', 'negd', 'fut', 'cop'];

  // в тренировке дня — основные окончания и те, что уже начаты в уроках (падежи «кого? чей?», числа)
  function dailyDrillTypes() {
    const types = BASIC_DRILLS.slice();
    for (const u of UNITS) {
      if (!u.drills || !S.units[u.id] || !S.units[u.id].n) continue;
      for (const t of u.drills) if (!types.includes(t)) types.push(t);
    }
    return types;
  }

  function nextDrill(only) {
    const drill = AzDrills.make(DRILLS, S.drillStats, only || dailyDrillTypes());
    if (!drill) return false;
    q = { kind: 'drill', drill, options: drill.options, picked: null };
    return true;
  }

  /* ---------- сборка примера ---------- */

  // простой режим: 2–3 непохожих лишних слова и видно, сколько слов в предложении
  function nextSentence(card) {
    const ex = buildableExample(card);
    const sent = { id: 'x' + card.id, az: ex.az, ru: ex.ru, form: ex.form };
    q = { kind: 'sent', card, sent, task: AzGrammar.makeTask(sent, 'easy', LEX), chosen: [], result: null };
  }

  function addTile(id, at) {
    if (!q || q.kind !== 'sent' || q.result || q.chosen.includes(id)) return;
    if (at == null || at > q.chosen.length) q.chosen.push(id);
    else q.chosen.splice(at, 0, id);
    render();
  }

  function removeTile(pos) {
    if (!q || q.kind !== 'sent' || q.result) return;
    q.chosen.splice(pos, 1);
    render();
  }

  function moveTile(from, to) {
    if (!q || q.kind !== 'sent' || q.result) return;
    const [id] = q.chosen.splice(from, 1);
    q.chosen.splice(Math.min(to, q.chosen.length), 0, id);
    render();
  }

  function checkSentence(giveUp) {
    if (!q || q.kind !== 'sent' || q.result) return;
    if (!giveUp && !q.chosen.length) return;
    const keys = q.chosen.map((id) => q.task.tiles[id].key);
    q.result = giveUp ? { ok: false, gaveUp: true } : AzGrammar.check(keys, q.task.answer, false);
    if (q.phrase) {
      session.phrases++;
      gradeSrs(S.pprogress, q.phrase.id, q.result.ok, 'p');
    } else if (q.lesson) {
      // реплика из истории (free) в статистику предложений конспекта не идёт
      if (!q.free) noteSent(q.sent.id, q.result.ok);
      session.sentences++;
      countAnswer(q.result.ok);
      save();
    } else {
      if (q.result.ok) S.exSeen[q.card.id] = today();
      session.sentences++;
      countAnswer(q.result.ok);
      save();
    }
    if (!q.result.ok && navigator.vibrate) navigator.vibrate(60);
    render();
  }

  /*
   * Перетаскивание плиток, как в Duolingo: плитку из ответа можно поставить в другое место
   * или утащить обратно, плитку из запаса — вставить в нужное место ответа.
   * Простое нажатие по-прежнему добавляет или убирает плитку.
   */
  let drag = null;
  let dragEndedAt = 0;

  function dragTiles(zone) {
    return [...zone.querySelectorAll('.tile[data-drag="a"]')].filter((t) => !drag || t !== drag.el);
  }

  function startDrag(e) {
    const el = drag.el;
    const r = el.getBoundingClientRect();
    const ghost = el.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.removeAttribute('data-act');
    ghost.style.width = r.width + 'px';
    ghost.style.height = r.height + 'px';
    document.body.appendChild(ghost);
    const ph = document.createElement('span');
    ph.className = 'tile-ph';
    ph.style.width = r.width + 'px';
    drag.ghost = ghost;
    drag.ph = ph;
    drag.dx = drag.x0 - r.left;
    drag.dy = drag.y0 - r.top;
    drag.active = true;
    drag.insertAt = null;
    document.body.classList.add('dragging');
    if (drag.from === 'a') {
      // плитка из ответа: её место сразу занимает пустая ячейка
      el.parentNode.insertBefore(ph, el);
      el.style.display = 'none';
      drag.insertAt = drag.pos;
    } else {
      el.classList.add('drag-src');
    }
    moveDrag(e);
  }

  function moveDrag(e) {
    const { ghost, ph } = drag;
    ghost.style.left = (e.clientX - drag.dx) + 'px';
    ghost.style.top = (e.clientY - drag.dy) + 'px';
    const zone = document.querySelector('.answer-zone');
    if (!zone) return;
    const zr = zone.getBoundingClientRect();
    const inside = e.clientX > zr.left - 24 && e.clientX < zr.right + 24 && e.clientY > zr.top - 32 && e.clientY < zr.bottom + 24;
    if (!inside) {
      ph.remove();
      drag.insertAt = null;
      return;
    }
    const tiles = dragTiles(zone);
    let at = tiles.length;
    for (let i = 0; i < tiles.length; i++) {
      const r = tiles[i].getBoundingClientRect();
      if (e.clientY < r.top || (e.clientY <= r.bottom && e.clientX < r.left + r.width / 2)) { at = i; break; }
    }
    const before = tiles[at] || zone.querySelector('.slot');
    if (before) zone.insertBefore(ph, before); else zone.appendChild(ph);
    const hint = zone.querySelector('.placeholder');
    if (hint) hint.remove();
    drag.insertAt = at;
  }

  function finishDrag(apply) {
    const d = drag;
    drag = null;
    document.body.classList.remove('dragging');
    if (!d || !d.active) return;
    d.ghost.remove();
    dragEndedAt = Date.now();
    if (!apply) { render(); return; }
    if (d.from === 'a') {
      if (d.insertAt == null) removeTile(d.pos);
      else moveTile(d.pos, d.insertAt);
    } else if (d.insertAt != null) {
      addTile(d.id, d.insertAt);
    } else {
      render();
    }
  }

  $app.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('.tile[data-drag]');
    if (!el || !q || q.kind !== 'sent' || q.result || e.button > 0) return;
    drag = { el, from: el.dataset.drag, pos: +el.dataset.pos, id: +el.dataset.id, x0: e.clientX, y0: e.clientY, pid: e.pointerId, active: false };
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pid) return;
    if (!drag.active) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 8) return;
      startDrag(e);
      return;
    }
    e.preventDefault();
    moveDrag(e);
  }, { passive: false });
  window.addEventListener('pointerup', (e) => { if (drag && e.pointerId === drag.pid) finishDrag(true); });
  window.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.pid) finishDrag(false); });

  function updateBadge() {
    if (!('setAppBadge' in navigator)) return;
    const c = counts();
    const n = c.due + c.newLeft;
    (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
  }

  /* ---------- примеры употребления ---------- */

  // окончания существительных: множественное число, принадлежность, падеж (qonşu → qonşularımızdan)
  const NOUN_REST = /^(lar|lər)?(ım|im|um|üm|m|ın|in|un|ün|n|ı|i|u|ü|sı|si|su|sü|ımız|imiz|umuz|ümüz|mız|miz|muz|müz|ınız|iniz|unuz|ünüz|nız|niz|nuz|nüz|ları|ləri)?(n)?(da|də|dan|dən|a|ə|ya|yə|na|nə|ı|i|u|ü|nı|ni|nu|nü|ın|in|un|ün|nın|nin|nun|nün|la|lə|dır|dir|dur|dür)?$/;
  // окончания глагола после основы (tələs → tələsir, tələsmə, tələsdi, tələsəcək…)
  const VERB_REST = /^(y?[ıiuü]r|m[aə]|m[ıiuü]r|d[ıiuü]|t[ıiuü]|y?[aə]c[aə][kqğy]|[aə]r|y?[ıiuü]b|y?[aə]r[aə]k|y?[aə]n|d[ıiuü][kqğy]|m[ıiuü]ş|s[aə]|y?[ıiuü]n|y?[aə]k|y?[aə]q|y?[aə]$|y?[ıiuü]m|y?[ıiuü]z)/;
  let EX_INDEX = null;
  const exCache = new Map();

  // слово → вычитанные предложения, где оно встречается
  function exampleIndex() {
    if (EX_INDEX) return EX_INDEX;
    const byToken = new Map();
    for (const s of SENTS) {
      if (!s.checked || S.shidden[s.id]) continue;
      for (const t of new Set(AzGrammar.tokens(s.az).map((x) => AzParser.azLower(x)))) {
        if (!byToken.has(t)) byToken.set(t, []);
        byToken.get(t).push(s);
      }
    }
    EX_INDEX = { byToken, tokens: [...byToken.keys()] };
    return EX_INDEX;
  }

  // форма слова в предложении: «tələsmək» → «tələsir», «qonşu» → «qonşumuz».
  // Короткие слова — только целиком, чтобы «il» не находилось в «ilə».
  function formMatches(t, w) {
    if (t === w) return true;
    if (/(maq|mək)$/.test(w)) {
      const stem = w.slice(0, -3);
      return stem.length >= 3 && t.startsWith(stem) && VERB_REST.test(t.slice(stem.length));
    }
    return w.length >= 4 && t.startsWith(w) && NOUN_REST.test(t.slice(w.length));
  }

  function sentenceExample(card) {
    const idx = exampleIndex();
    let best = null;
    for (const alt of card.az.split(/\s*[\/=,;]\s*/)) {
      const words = AzParser.azLower(alt.replace(/\([^)]*\)/g, '')).trim().split(/\s+/).filter(Boolean);
      if (!words.length) continue;
      const last = words[words.length - 1];
      const head = words.slice(0, -1);
      for (const t of idx.tokens) {
        if (!formMatches(t, last)) continue;
        for (const s of idx.byToken.get(t)) {
          const toks = AzGrammar.tokens(s.az).map((x) => AzParser.azLower(x));
          if (head.length) {
            // во фразе «qəbul etmək» все слова, кроме последнего, должны стоять перед ним как есть
            const i = toks.indexOf(t);
            if (i < head.length || !head.every((w, j) => toks[i - head.length + j] === w)) continue;
          }
          const score = Math.abs(toks.length - 6) + (s.ru.length > 70 ? 3 : 0);
          if (!best || score < best.score) best = { az: s.az, ru: s.ru, form: head.concat(t).join(' '), score };
        }
      }
    }
    return best;
  }

  /*
   * Пример для слова:
   *   1) проверенный пример из data/examples.json (предложение из конспекта или написанное заново);
   *   2) для слов, появившихся позже, — вычитанное предложение конспекта с этим словом;
   *   3) пример из той же строки конспекта, без перевода.
   */
  function exampleFor(card) {
    if (exCache.has(card.id)) return exCache.get(card.id);
    let ex = null;
    const g = EXAMPLES ? EXAMPLES[card.az] : undefined;
    if (card.baseEx) ex = { az: card.baseEx[0], ru: card.baseEx[1], form: card.baseEx[2] || '' };
    else if (Array.isArray(g)) ex = { az: g[0], ru: g[1], form: g[2] || '' };
    else if (g === undefined) ex = sentenceExample(card);
    if (!ex && card.examples.length) ex = { az: card.examples[0], ru: '', form: '' };
    exCache.set(card.id, ex);
    return ex;
  }

  function markForm(text, form) {
    if (!form) return esc(text);
    const at = AzParser.azLower(text).indexOf(AzParser.azLower(form));
    if (at < 0) return esc(text);
    return esc(text.slice(0, at)) + '<mark>' + esc(text.slice(at, at + form.length)) + '</mark>' + esc(text.slice(at + form.length));
  }

  /* ---------- поиск перевода в источниках ---------- */

  function sources() {
    const out = [];
    if (docText) out.push({ name: 'Google Docs', text: docText, pdf: false });
    if (pdfText) out.push({ name: 'PDF-конспект', text: pdfText, pdf: true });
    return out;
  }

  // «tələsmək» ищем по основе «tələs», чтобы найти и «tələsir», и «tələsmə»
  function azAlts(az) {
    return az.split(/\s*[\/=,;]\s*/).map((a) => fold(a.replace(/\([^)]*\)/g, '')).trim()).filter(Boolean);
  }

  // Ключи поиска. У глаголов ищем по основе, у остальных слов — целиком
  function searchKeys(card) {
    const keys = new Map();
    for (const k of azAlts(card.az)) {
      const stem = k.replace(/(maq|mek)$/, '');
      if (stem !== k && stem.length >= 4) keys.set(stem, true);
      else if (k.length >= 2) keys.set(k, false);
    }
    return [...keys].map(([k, stem]) => ({ k, stem }));
  }

  function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function searchSources(card) {
    const keys = searchKeys(card);
    const res = { hits: [], cands: [] };
    if (!keys.length) return res;
    const re = new RegExp('(^|[^a-zа-я0-9])(' + keys.map((x) => escRe(x.k)).join('|') + ')', 'g');
    // в контексте показываем и формы слова, а переводы берём только у самого слова
    const keyMatch = (az) => azAlts(az).some((f) => keys.some((x) => f === x.k || (x.stem && f.startsWith(x.k) && /^(mek|maq)$/.test(f.slice(x.k.length)))));
    const cur = new Set(splitMeanings(card.gloss).map(normM));
    const tally = new Map();
    const wantCyr = card.lang === 'ru';
    const addCand = (g, src) => {
      g = g.replace(/^[\s,.;:—–-]+|[\s,.;:—–-]+$/g, '').trim();
      if (!g || g.length > 60 || g.replace(/[^\p{L}]/gu, '').length < 3) return;
      const cyr = /[Ѐ-ӿ]/.test(g), lat = /[A-Za-z]/.test(g);
      if (wantCyr ? (!cyr || lat) : (!lat || cyr)) return;
      const k = normM(g);
      if (cur.has(k)) return;
      const t = tally.get(k) || { text: g, n: 0, src: new Set() };
      t.n++;
      t.src.add(src);
      tally.set(k, t);
    };

    for (const src of sources()) {
      const lines = src.text.split('\n');
      let page = '';
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const pm = /^#\s*p(\d+)/.exec(raw);
        if (pm) { page = String(+pm[1]); continue; }
        if (!raw.trim() || raw.length > 1500) continue;
        const f = fold(raw);
        re.lastIndex = 0;
        const m = re.exec(f);
        if (!m) continue;
        const pos = m.index + m[1].length;
        const found = [];

        // 1) пары «слово - перевод» в этой строке
        for (const c of AzParser.parse(raw.replace(/^\s*>.*$/, ''))) {
          if (keyMatch(c.az)) {
            found.push(c.gloss);
            for (const g of [c.gloss].concat(c.alts)) addCand(g, src.name);
          }
        }
        // само слово, а не однокоренное: «qonşu», но не «qonşuluqda»
        const word = (f.slice(pos).match(/^[a-zа-яё-]+/) || [''])[0];
        const exact = keyMatch(word);
        // 2) перевод в скобках сразу после слова: «hündür (высокий)»
        const after = raw.slice(pos).match(/^[^\s()]*\s*\(([^()]{1,40})\)/);
        if (exact && after) { found.push(after[1]); addCand(after[1], src.name); }
        // 3) столбики: слово на одной строке, перевод на соседней
        const short = (s, sc) => s && s.trim() && AzParser.util.wordCount(s) <= 4 && AzParser.util.script(s.trim()) === sc;
        if (exact && short(raw, 'l')) {
          for (const nb of [lines[i + 1], lines[i - 1]]) {
            if (short(nb, 'c')) { found.push(nb.trim()); addCand(nb.trim(), src.name); break; }
          }
        }
        // 4) предложение «> az | ru» из PDF — покажем как контекст
        let text = raw.trim().replace(/^>\s*/, '');
        let hl = pos - (raw.length - raw.trimStart().length) - (raw.trim().startsWith('>') ? raw.trim().match(/^>\s*/)[0].length : 0);
        let start = 0;
        if (text.length > 170) {
          start = Math.max(0, hl - 70);
          text = (start ? '…' : '') + text.slice(start, start + 170) + (start + 170 < text.length ? '…' : '');
          hl = hl - start + (start ? 1 : 0);
        }
        res.hits.push({
          src: src.name + (src.pdf && page ? `, стр. ${page}` : src.pdf ? '' : `, строка ${i + 1}`),
          text, hl, len: m[2].length, found: found.length,
        });
      }
    }
    res.hits.sort((a, b) => b.found - a.found);
    res.hits = res.hits.slice(0, 25);
    res.cands = [...tally.values()].sort((a, b) => b.n - a.n).slice(0, 10).map((t) => ({ text: t.text, n: t.n, src: [...t.src].join(', ') }));
    return res;
  }

  let sheet = null;

  function openFix(id) {
    const card = byId.get(id);
    if (!card) return;
    sheet = { card, res: searchSources(card), value: card.gloss };
    renderSheet();
  }

  function closeSheet() {
    sheet = null;
    $sheet.hidden = true;
    $sheet.innerHTML = '';
    document.body.classList.remove('sheet-open');
  }

  function setOverride(card, value) {
    value = (value || '').trim();
    if (!value || value === card.origGloss) delete S.overrides[card.id];
    else S.overrides[card.id] = value;
    save();
    patchOverride(card);
  }

  function highlight(text, at, len) {
    if (at < 0 || at >= text.length) return esc(text);
    let end = at + len;
    while (end < text.length && /[\p{L}-]/u.test(text[end])) end++;
    return esc(text.slice(0, at)) + '<mark>' + esc(text.slice(at, end)) + '</mark>' + esc(text.slice(end));
  }

  function renderSheet() {
    if (!sheet) return;
    const c = sheet.card;
    const { hits, cands } = sheet.res;
    const hidden = !!S.hidden[c.id];
    $sheet.innerHTML = `
      <div class="sheet-panel" role="dialog" aria-modal="true" aria-label="Перевод слова">
        <div class="sheet-head">
          <div>
            <div class="muted small">Перевод слова</div>
            <h2 lang="az">${esc(c.az)}</h2>
          </div>
          <button class="icon" data-sact="close" aria-label="Закрыть"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
        </div>
        <div class="sheet-body">
          <div class="cur muted">Сейчас: <b>${esc(c.gloss)}</b>${c.edited ? ` <em class="chip">исправлено</em>` : ''}${c.edited && c.origGloss ? `<br>Было в конспекте: ${esc(c.origGloss)}` : ''}</div>
          <div class="sheet-sec">
            <h3>Варианты из конспекта</h3>
            ${cands.length
              ? `<div class="cands">${cands.map((x, i) => `<button class="cand" data-sact="cand" data-i="${i}">${esc(x.text)}${x.n > 1 ? ` <span class="muted">×${x.n}</span>` : ''}</button>`).join('')}</div>`
              : '<p class="muted small">Других переводов в документах не нашлось — можно вписать свой.</p>'}
          </div>
          <label class="field">
            <span>Правильный перевод</span>
            <input id="fixval" type="text" value="${esc(sheet.value)}" autocomplete="off" spellcheck="false">
          </label>
          <div class="row">
            <button class="btn primary" data-sact="save">Сохранить</button>
            ${c.edited ? '<button class="btn" data-sact="reset">Вернуть исходный</button>' : ''}
            <button class="btn ${hidden ? '' : 'danger'}" data-sact="hide">${hidden ? 'Вернуть в тренировку' : 'Скрыть карточку'}</button>
          </div>
          <div class="sheet-sec">
            <h3>Где встречается <span class="muted">${hits.length}</span></h3>
            ${hits.length
              ? `<ul class="hits">${hits.map((h) => `<li><div class="hit-src muted">${esc(h.src)}</div><div class="hit-text">${highlight(h.text, h.hl, h.len)}</div></li>`).join('')}</ul>`
              : '<p class="muted small">Слово не найдено в тексте источников.</p>'}
          </div>
        </div>
      </div>`;
    $sheet.hidden = false;
    document.body.classList.add('sheet-open');
  }

  function sheetAction(act, el) {
    if (!sheet) return;
    const c = sheet.card;
    const input = document.getElementById('fixval');
    if (input) sheet.value = input.value;
    if (act === 'close') { closeSheet(); render(); return; }
    if (act === 'cand') {
      sheet.value = sheet.res.cands[+el.dataset.i].text;
      renderSheet();
      const inp = document.getElementById('fixval');
      if (inp) inp.focus();
      return;
    }
    if (act === 'save') {
      setOverride(c, sheet.value);
      toast(S.overrides[c.id] ? 'Перевод исправлен' : 'Перевод как в конспекте');
      closeSheet();
      render();
      return;
    }
    if (act === 'reset') {
      setOverride(c, '');
      toast('Вернул перевод из конспекта');
      closeSheet();
      render();
      return;
    }
    if (act === 'hide') {
      const wasHidden = !!S.hidden[c.id];
      if (wasHidden) delete S.hidden[c.id]; else S.hidden[c.id] = true;
      save();
      refreshActive();
      closeSheet();
      if (!wasHidden && view === 'quiz' && q && q.kind === 'word' && q.card.id === c.id) {
        toast('Карточка скрыта. Вернуть можно в разделе «Слова».');
        if (q.picked === null) { q.picked = -2; }
        advance();
        return;
      }
      render();
    }
  }

  /* ---------- экраны ---------- */

  const ICONS = {
    home: '<svg viewBox="0 0 24 24"><path d="M4 11.5 12 5l8 6.5V20a1 1 0 0 1-1 1h-4.5v-5.5h-5V21H5a1 1 0 0 1-1-1z"/></svg>',
    words: '<svg viewBox="0 0 24 24"><path d="M5 4h11l3 3v13H5zM8 9h8M8 13h8M8 17h5"/></svg>',
    units: '<svg viewBox="0 0 24 24"><path d="M3 19h5v-5h5V9h5V4h3"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
    phrases: '<svg viewBox="0 0 24 24"><path d="M4 5h16v10H9l-4 4v-4H4zM8 9h8M8 12h5"/></svg>',
    settings: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    hide: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 22 12a14 14 0 0 1-3 3.7M6.6 6.6A14 14 0 0 0 2 12s3.5 7 10 7a9.6 9.6 0 0 0 4.4-1"/></svg>',
    unhide: '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.6M4 4v4.6h4.6"/></svg>',
    sync: '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/></svg>',
    flame: '<svg viewBox="0 0 24 24"><path d="M12 2c1 4 5 5.5 5 11a5 5 0 0 1-10 0c0-2.5 1.2-4 2.5-5 .2 2 1 3 2 3.5C11 9 11 5 12 2z"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    bolt: '<svg viewBox="0 0 24 24"><path d="M13 2 5 13.5h6L10 22l9-12.5h-6z"/></svg>',
    bricks: '<svg viewBox="0 0 24 24"><path d="M3.5 6h8v5h-8zM12.5 6h8v5h-8zM8 13h8v5H8z"/></svg>',
    tiles: '<svg viewBox="0 0 24 24"><path d="M4 7h6M13 7h7M4 12h9M16 12h4M4 17h4M11 17h7"/></svg>',
    story: '<svg viewBox="0 0 24 24"><path d="M12 6.5C10 5 7 4.6 4 5v13c3-.4 6 0 8 1.5 2-1.5 5-1.9 8-1.5V5c-3-.4-6 0-8 1.5zM12 6.5v13"/></svg>',
    flag: '<svg viewBox="0 0 24 24"><path d="M6 21V4M6 5h12l-2.5 4L18 13H6"/></svg>',
  };

  // «Уроки» теперь на главной в виде этапов; страница блока открывается из шага
  function tabbar(active) {
    if (active === 'units' || active === 'unit') active = 'home';
    const tab = (id, label) =>
      `<button class="tab ${active === id ? 'on' : ''}" data-act="go" data-view="${id}" aria-label="${label}">${ICONS[id]}<span>${label}</span></button>`;
    return `<nav class="tabbar">${tab('home', 'Обучение')}${tab('words', 'Слова')}${PHRASES.length ? tab('phrases', 'Фразы') : ''}${tab('settings', 'Настройки')}</nav>`;
  }

  function weekDots() {
    const t = today();
    const names = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
    let html = '';
    for (let d = t - 6; d <= t; d++) {
      const st = dayStat(d);
      const pct = Math.min(1, st.a / S.settings.dailyGoal);
      const dow = new Date(d * 86400000).getUTCDay();
      html += `<div class="day ${pct >= 1 ? 'met' : st.a ? 'some' : ''} ${d === t ? 'today' : ''}" title="${st.a} ${plural(st.a, 'ответ', 'ответа', 'ответов')}">
        <div class="dot" style="--p:${pct}"></div><span>${names[dow]}</span></div>`;
    }
    return html;
  }

  function renderHome() {
    const c = counts();
    const st = streak();
    const td = dayStat(today());
    const goal = S.settings.dailyGoal;
    const pct = Math.min(100, Math.round((td.a / goal) * 100));
    const pc = phraseCounts();
    const planned = Math.min(c.due, WORDS_PER_SESSION) + Math.min(c.newLeft, WORDS_PER_SESSION) +
      Math.min(pc.due, PHRASES_DUE_MAX) + pc.newLeft;
    // тренировка дня — одной строкой: повторения по сроку и новые слова из конспекта
    let main;
    if (!ALL.length) {
      main = `<div class="card hero"><h2>Слов пока нет</h2><p class="muted">${syncError ? esc(syncError) : 'Загрузите документ, чтобы начать.'}</p>
        <button class="btn primary" data-act="sync">Загрузить из Google Docs</button></div>`;
    } else if (planned > 0) {
      const due = c.due + Math.min(pc.due, PHRASES_DUE_MAX);
      main = `<section class="card daily">
        <div class="daily-main"><b>Тренировка дня</b>
          <span class="muted">${due} ${plural(due, 'повторение', 'повторения', 'повторений')} · ${c.newLeft} ${plural(c.newLeft, 'новое слово', 'новых слова', 'новых слов')} из конспекта</span></div>
        <button class="btn primary" data-act="start">Начать</button>
      </section>`;
    } else {
      const hard = buildHardQueue().length;
      main = `<section class="card daily done">
        <div class="daily-main"><b>Тренировка дня сделана</b><span class="muted">Следующие повторения появятся завтра.</span></div>
        ${c.fresh ? '<button class="btn" data-act="more">Ещё 10 новых</button>' : hard ? '<button class="btn" data-act="hard">Трудные слова</button>' : ''}
      </section>`;
    }
    $app.innerHTML = `
      <header class="top">
        <div class="brand"><span class="logo">ə</span><div><h1>Söz</h1><p>азербайджанский по шагам</p></div></div>
        <div class="top-stats">
          <div class="xp" title="Очки опыта">${ICONS.bolt}<b>${S.xp || 0}</b></div>
          <div class="streak ${st.todayDone ? 'lit' : ''}" title="Дней подряд с выполненной целью">${ICONS.flame}<b>${st.n}</b></div>
        </div>
      </header>
      <section class="card goal">
        <div class="goal-head"><span>Цель на сегодня</span><b>${td.a} / ${goal}</b></div>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <div class="week">${weekDots()}</div>
      </section>
      ${main}
      ${ALL.length ? pathHtml() : ''}
      <section class="stats">
        <div><b>${c.learned}</b><span>выучено</span></div>
        <div><b>${c.learning}</b><span>изучаю</span></div>
        <div><b>${c.fresh}</b><span>новых</span></div>
      </section>
      <section class="card sync">
        <div>
          <b>Google Docs</b>
          <span class="muted">${syncing ? 'Проверяю документ…' : `обновлено ${ago(S.lastSync)}${S.lastAdded ? ` · +${S.lastAdded} новых` : ''}`}</span>
        </div>
        <button class="btn small ${syncing ? 'spin' : ''}" data-act="sync" ${syncing ? 'disabled' : ''} aria-label="Обновить слова из документа">${ICONS.sync}Обновить</button>
      </section>
      ${tabbar('home')}`;
  }

  /*
   * Блок с результатом ответа (и кнопка «Дальше» в истории) закреплён внизу экрана,
   * чтобы продолжать без прокрутки. Снизу у задания — отступ на его высоту,
   * чтобы варианты ответа можно было докрутить и увидеть над ним.
   */
  function pinFeedback() {
    const quiz = $app.querySelector('.quiz');
    if (!quiz) return;
    const fb = quiz.querySelector('.feedback, .story-next');
    quiz.classList.toggle('pinned', !!fb);
    quiz.style.paddingBottom = fb ? `${fb.offsetHeight + 12}px` : '';
  }

  function quizTop() {
    const done = session.idx;
    const total = session.queue.length;
    return `<header class="quiz-top">
      <button class="icon" data-act="quit" aria-label="Закончить">${ICONS.close}</button>
      <div class="bar"><i style="width:${Math.round((done / total) * 100)}%"></i></div>
      <span class="count">${Math.min(done + 1, total)}/${total}</span>
    </header>`;
  }

  // вопрос с вариантами для фразы из разговорника или задания на окончания
  function renderChoice() {
    const answered = q.picked !== null;
    const ok = answered && q.picked >= 0 && q.options[q.picked].correct;
    const correctText = (q.options.find((o) => o.correct) || {}).text;
    let label, prompt, sub = '', body, azOptions;
    if (q.kind === 'pmc') {
      const p = q.phrase;
      label = `<em class="chip topic">${TOPIC_NAMES[p.t]}</em> ${p.who === 'them' ? 'Вам говорят:' : 'Как сказать по-азербайджански?'}${q.isNew ? ' <em class="chip new">новое</em>' : ''}`;
      prompt = q.dir === 'fwd' ? `<div class="word phrase" lang="az">${esc(p.az)}</div>` : `<div class="word phrase">${esc(p.ru)}</div>`;
      azOptions = q.dir === 'rev';
      body = `<div class="fb-pair" lang="az"><b>${esc(p.az)}</b></div><div class="fb-line muted">${esc(p.ru)}</div>`;
    } else if (q.kind === 'quiz') {
      label = esc(q.unit.title);
      prompt = `<div class="word quiz-q">${esc(q.item.q)}</div>`;
      azOptions = false;
      body = `<div class="fb-pair">${esc(correctText)}</div>`;
    } else if (q.kind === 'cloze') {
      const z = q.cz;
      const gap = answered ? `<mark>${esc(z.word)}</mark>` : '<span class="gap"></span>';
      label = 'Вставьте слово';
      prompt = `<div class="word sent cloze" lang="az">${esc(z.before)} ${esc(z.lead)}${gap}${esc(z.trail)} ${esc(z.after)}</div>`;
      sub = `<div class="drill-sub">${esc(q.sent.ru)}</div>`;
      azOptions = true;
      body = `<div class="fb-pair" lang="az">${markForm(q.sent.az, z.word)}</div><div class="fb-line muted">${esc(q.sent.ru)}</div>`;
    } else {
      const d = q.drill;
      if (d.number) {
        label = 'Числа';
        prompt = `<div class="word" ${d.type === 'numr' ? 'lang="az"' : ''}>${esc(d.word)}</div>`;
        sub = `<div class="drill-sub">${esc(d.ru)}</div>`;
        azOptions = d.type === 'numw';
      } else {
        label = d.type === 'opt' ? 'Magic table' : 'Окончания';
        prompt = d.person
          ? `<div class="word" lang="az">${esc(d.person)} …</div>`
          : `<div class="word"><span lang="az">${esc(d.word)}</span> <span class="plus">+</span> <span class="ask">${esc(d.ask)}</span></div>`;
        sub = d.person
          ? `<div class="drill-sub"><b lang="az">${esc(d.word)}</b> — ${esc(d.ru)} · <span class="ask">${esc(d.ask)}</span></div>`
          : `<div class="drill-sub">${esc(d.ru)}</div>`;
        azOptions = true;
      }
      body = `<div class="fb-line rule">${esc(d.rule)}</div>
        <table class="forms">${d.table.map(([k, f]) => `<tr class="${f === correctText ? 'hit' : ''}"><td class="muted">${esc(k)}</td><td lang="az">${esc(f)}</td></tr>`).join('')}</table>`;
    }
    const opts = q.options.map((o, i) => {
      let cls = 'opt';
      if (answered) cls += o.correct ? ' right' : i === q.picked ? ' wrong' : ' dim';
      return `<button class="${cls}" data-act="${answered ? (o.correct ? 'next' : 'noop') : 'pick'}" data-i="${i}" ${azOptions ? 'lang="az"' : ''}>
        <kbd>${i + 1}</kbd><span>${esc(o.text)}</span></button>`;
    }).join('');
    const fb = answered ? `<div class="feedback ${ok ? 'ok' : 'bad'}" role="status">
        <div class="fb-title">${ok ? 'Верно' : q.picked < 0 ? 'Запомните' : 'Неверно'}</div>
        ${body}
        <div class="fb-actions"><span></span><button class="btn primary" data-act="next">Дальше</button></div>
      </div>` : '';
    $app.innerHTML = `
      <div class="quiz">
        ${quizTop()}
        <div class="prompt">
          <div class="label">${label}</div>
          ${prompt}
          ${sub}
        </div>
        <div class="opts">${opts}</div>
        ${answered ? fb : '<button class="link idk" data-act="idk">Не знаю</button>'}
      </div>`;
    const btn = $app.querySelector('.feedback .btn.primary');
    if (btn) btn.focus({ preventScroll: true });
  }

  // шпаргалка блока: абзацы с правилами и таблицы примеров
  function guideHtml(u) {
    return (u.guide || []).map((g) => (g.p
      ? `<p>${esc(g.p)}</p>`
      : `<table class="guide-ex">${g.ex.map(([az, ru]) => `<tr><td lang="az">${esc(az)}</td><td>${esc(ru)}</td></tr>`).join('')}</table>`)).join('');
  }

  // страница без вопроса: шпаргалка перед первым уроком или новые слова урока
  function renderPage() {
    let label, title = '', body, btn;
    if (q.kind === 'guide') {
      label = 'Шпаргалка';
      title = q.unit.title;
      body = `<div class="guide">${guideHtml(q.unit)}</div>`;
      btn = 'К заданиям';
    } else {
      label = 'Новые слова';
      body = `<ul class="intro">${q.cards.map((c) => {
        const ex = exampleFor(c);
        return `<li><b lang="az">${esc(c.az)}</b><span>${esc(c.gloss)}</span>${ex && ex.ru
          ? `<small><span lang="az">${markForm(ex.az, ex.form || c.az)}</span><br>${esc(ex.ru)}</small>` : ''}</li>`;
      }).join('')}</ul>`;
      btn = 'Начать';
    }
    $app.innerHTML = `
      <div class="quiz">
        ${quizTop()}
        <div class="prompt page-prompt"><div class="label">${label}</div>${title ? `<h2>${esc(title)}</h2>` : ''}</div>
        ${body}
        <div class="page-actions"><button class="btn primary big" data-act="next">${btn}</button></div>
      </div>`;
  }

  function renderPairs() {
    const finished = q.picked !== null;
    const col = (items, side, sel) => items.map((it, i) => {
      const done = q.done.has(it.id);
      const cls = done ? ' done' : sel === i ? ' sel' : q.bad && q.bad[side] === i ? ' wrong' : '';
      return `<button class="pair${cls}" data-act="pair" data-side="${side}" data-i="${i}" ${side === 'l' ? 'lang="az"' : ''} ${done ? 'disabled' : ''}>${esc(it.text)}</button>`;
    }).join('');
    $app.innerHTML = `
      <div class="quiz">
        ${quizTop()}
        <div class="prompt"><div class="label">Найдите пары</div></div>
        <div class="pairs"><div class="pcol">${col(q.left, 'l', q.selL)}</div><div class="pcol">${col(q.right, 'r', q.selR)}</div></div>
        ${finished ? `<div class="feedback ok" role="status">
          <div class="fb-title">${q.mistakes ? `Готово · ошибок: ${q.mistakes}` : 'Все пары верны'}</div>
          <div class="fb-actions"><span></span><button class="btn primary" data-act="next">Дальше</button></div>
        </div>` : ''}
      </div>`;
    const btn = $app.querySelector('.feedback .btn.primary');
    if (btn) btn.focus({ preventScroll: true });
  }

  /*
   * История: слева и справа — реплики двух собеседников, по центру — слова автора.
   * Нажатие на реплику открывает перевод. Под текстом — кнопка «Дальше», вопрос или варианты для пропуска.
   */
  function renderStory() {
    const { story, i, step } = q;
    const answered = q.picked !== null;
    const ok = !!q.options && answered && q.picked >= 0 && q.options[q.picked].correct;
    const speakers = [];
    for (const s of story.steps) if (s.t === 'l' && s.who && !speakers.includes(s.who)) speakers.push(s.who);
    const lines = [];
    story.steps.forEach((s, k) => {
      if (s.t !== 'l' || k > i) return;
      const cur = k === i;
      // пока пропуск не выбран, в реплике стоит прочерк
      const text = cur && s.gap && !answered
        ? `${esc(s.pre)}<span class="gap"></span>${esc(s.post)}`
        : cur && s.gap ? `${esc(s.pre)}<mark>${esc(s.gap)}</mark>${esc(s.post)}` : esc(s.az);
      // у реплики с пропуском перевод виден сразу: выбирать нужно форму слова, а не угадывать смысл
      const open = session.storyOpen.has(k) || (cur && !!s.gap);
      const side = !s.who ? 'narr' : speakers.indexOf(s.who) % 2 ? 'right' : 'left';
      lines.push(`<li class="sl ${side}${cur ? ' new' : ''}" data-act="sline" data-i="${k}">
        ${s.who ? `<b class="who">${esc(s.who)}</b>` : ''}<span lang="az">${text}</span>
        ${open ? `<small class="tr">${esc(s.ru)}</small>` : ''}</li>`);
    });
    let task = '';
    if (q.options) {
      const opts = q.options.map((o, k) => {
        let cls = 'opt';
        if (answered) cls += o.correct ? ' right' : k === q.picked ? ' wrong' : ' dim';
        return `<button class="${cls}" data-act="${answered ? (o.correct ? 'next' : 'noop') : 'pick'}" data-i="${k}"><kbd>${k + 1}</kbd><span>${esc(o.text)}</span></button>`;
      }).join('');
      task = `<div class="story-task">
        <div class="story-q">${step.t === 'q' ? esc(step.q) : 'Какое слово пропущено?'}</div>
        <div class="opts">${opts}</div>
        ${answered ? `<div class="story-res ${ok ? 'ok' : 'bad'}">${ok ? 'Верно' : q.picked < 0 ? 'Запомните' : 'Неверно'}</div>` : '<button class="link idk" data-act="idk">Не знаю</button>'}
      </div>`;
    }
    $app.innerHTML = `
      <div class="quiz story">
        ${quizTop()}
        <div class="story-head">
          <div class="label">История</div>
          <h2 lang="az">${esc(story.title)}</h2>
          <div class="muted small">${esc(story.titleRu)} · нажмите на реплику, чтобы увидеть перевод</div>
        </div>
        <ol class="story-lines">${lines.join('')}</ol>
        ${task}
        ${answered ? '<div class="page-actions story-next"><button class="btn primary big" data-act="next">Дальше</button></div>' : ''}
      </div>`;
    // новая реплика и задание — внизу: прокручиваем до конца, кнопка «Дальше» закреплена под ними
    pinFeedback();
    window.scrollTo(0, document.documentElement.scrollHeight);
    const btn = $app.querySelector('.story-next .btn');
    if (btn) btn.focus({ preventScroll: true });
  }

  function renderQuiz() {
    if (q.kind === 'sent') return renderSentence();
    if (q.kind === 'story') return renderStory();
    if (q.kind === 'guide' || q.kind === 'intro') return renderPage();
    if (q.kind === 'pairs') return renderPairs();
    if (q.kind !== 'word') return renderChoice();
    const card = q.card;
    const answered = q.picked !== null;
    const ok = answered && q.picked >= 0 && q.options[q.picked].correct;
    const isEn = card.lang === 'en';
    const prompt = q.dir === 'fwd' ? card.az : card.gloss;
    const label = q.dir === 'fwd'
      ? (isEn ? 'Перевод на английский?' : 'Как переводится?')
      : 'Как это по-азербайджански?';

    const opts = q.options.map((o, i) => {
      let cls = 'opt';
      if (answered) {
        if (o.correct) cls += ' right';
        else if (i === q.picked) cls += ' wrong';
        else cls += ' dim';
      }
      return `<button class="${cls}" data-act="${answered ? (o.correct ? 'next' : 'noop') : 'pick'}" data-i="${i}" ${q.dir === 'rev' ? 'lang="az"' : ''}>
        <kbd>${i + 1}</kbd><span>${esc(optionText(o))}</span></button>`;
    }).join('');

    let fb = '';
    if (answered) {
      const wrongPick = !ok && q.picked >= 0 ? byId.get(q.options[q.picked].id) : null;
      fb = `<div class="feedback ${ok ? 'ok' : 'bad'}" role="status">
        <div class="fb-title">${ok ? 'Верно' : q.picked < 0 ? 'Запомните' : 'Неверно'}</div>
        <div class="fb-pair"><b lang="az">${esc(card.az)}</b> — ${esc(card.gloss)}${card.edited ? ' <em class="chip">исправлено</em>' : ''}</div>
        ${card.alts.length ? `<div class="fb-line"><span class="muted">ещё:</span> ${esc(card.alts.join(', '))}</div>` : ''}
        ${card.notes.length ? `<div class="fb-line"><span class="muted">заметка:</span> ${esc(card.notes.join('; '))}</div>` : ''}
        ${(() => {
          const ex = exampleFor(card);
          if (!ex) return '';
          return `<div class="fb-ex"><div class="fb-ex-label">Пример</div><div lang="az">${markForm(ex.az, ex.form || card.az)}</div>${ex.ru ? `<div class="fb-ex-ru">${esc(ex.ru)}</div>` : ''}</div>`;
        })()}
        ${wrongPick ? `<div class="fb-line wrong-pick"><span class="muted">вы выбрали:</span> <b lang="az">${esc(wrongPick.az)}</b> — ${esc(wrongPick.gloss)}</div>` : ''}
        <div class="fb-actions">
          <button class="link" data-act="fix" title="Найти правильный перевод в конспекте">Неверный перевод?</button>
          <button class="btn primary" data-act="next">Дальше</button>
        </div>
      </div>`;
    }

    $app.innerHTML = `
      <div class="quiz">
        ${quizTop()}
        <div class="prompt">
          <div class="label">${label}${q.isNew ? ' <em class="chip new">новое</em>' : ''}${isEn ? ' <em class="chip">EN</em>' : ''}</div>
          <div class="word" ${q.dir === 'fwd' ? 'lang="az"' : ''}>${esc(prompt)}</div>
        </div>
        <div class="opts">${opts}</div>
        ${answered ? fb : '<button class="link idk" data-act="idk">Не знаю</button>'}
      </div>`;
    const btn = $app.querySelector('.feedback .btn.primary');
    if (btn) btn.focus({ preventScroll: true });
  }

  function renderSentence() {
    const { card, sent, task, chosen, result } = q;
    const chosenSet = new Set(chosen);
    let answerTiles;
    if (result) {
      answerTiles = chosen.map((id, i) => {
        const t = task.tiles[id];
        const cls = t.key === task.answer[i] ? 'good' : task.answer.includes(t.key) ? 'moved' : 'bad';
        return `<span class="tile ${result.ok && result.exact ? 'good' : cls}" lang="az">${esc(t.text)}</span>`;
      }).join('');
    } else {
      answerTiles = chosen.map((id, i) =>
        `<button class="tile" data-act="untile" data-drag="a" data-pos="${i}" lang="az">${esc(task.tiles[id].text)}</button>`).join('');
      // пустые ячейки показывают, сколько слов в предложении
      for (let i = chosen.length; i < task.answer.length; i++) answerTiles += '<span class="slot" aria-hidden="true"></span>';
    }
    const bank = task.tiles.map((t) => chosenSet.has(t.id)
      ? `<span class="tile ghost" aria-hidden="true">${esc(t.text)}</span>`
      : `<button class="tile" data-act="tile" data-drag="b" data-id="${t.id}" lang="az" ${result ? 'disabled' : ''}>${esc(t.text)}</button>`).join('');

    let fb = '';
    if (result) {
      const title = result.ok
        ? (result.exact ? 'Верно' : 'Верно, но в оригинале порядок другой')
        : result.gaveUp ? 'Запомните' : result.order ? 'Слова верные, но порядок другой' : 'Неверно';
      fb = `<div class="feedback ${result.ok ? 'ok' : 'bad'}" role="status">
        <div class="fb-title">${title}</div>
        <div class="fb-pair" lang="az">${card ? markForm(sent.az, sent.form || card.az) : esc(sent.az)}</div>
        <div class="fb-line muted">${esc(sent.ru)}</div>
        ${card ? `<div class="fb-line"><span class="muted">слово:</span> <b lang="az">${esc(card.az)}</b> — ${esc(card.gloss)}</div>` : ''}
        <div class="fb-actions">
          ${card || (q.lesson && !q.free) ? '<button class="link" data-act="hide-sent" title="Если во фразе ошибка">Ошибка во фразе?</button>' : '<span></span>'}
          <button class="btn primary" data-act="next">Дальше</button>
        </div>
      </div>`;
    }

    $app.innerHTML = `
      <div class="quiz">
        ${quizTop()}
        <div class="prompt sent-prompt">
          <div class="label">${card
            ? `Соберите фразу со словом <b lang="az">${esc(card.az)}</b>`
            : q.lesson ? esc(q.label || 'Соберите предложение')
              : `<em class="chip topic">${TOPIC_NAMES[q.phrase.t]}</em> Скажите по-азербайджански`}</div>
          <div class="word sent">${esc(sent.ru)}</div>
        </div>
        <div class="answer-zone ${result ? (result.ok ? 'ok' : 'bad') : ''}">${answerTiles}</div>
        <div class="bank">${bank}</div>
        ${result ? fb : `<p class="drag-hint muted small">Нажмите на слово или перетащите его. Слова в ответе тоже можно двигать.</p>
        <div class="sent-actions">
          <button class="link" data-act="idk-sent">Не знаю</button>
          ${chosen.length ? '<button class="link" data-act="clear-sent">Сбросить</button>' : ''}
          <button class="btn primary" data-act="check" ${chosen.length ? '' : 'disabled'}>Проверить</button>
        </div>`}
      </div>`;
    const btn = $app.querySelector('.feedback .btn.primary');
    if (btn) btn.focus({ preventScroll: true });
  }

  function renderSummary() {
    const pct = session.answered ? Math.round((session.correct / session.answered) * 100) : 0;
    const c = counts();
    const st = streak();
    const unit = session.unit ? uById.get(session.unit) : null;
    const node = session.node ? findNode(session.node) : null;
    const more = unit || node ? 0 : session.topic ? buildPhraseQueue(session.topic, 8).length : buildWordQueue(null, WORDS_PER_SESSION).length;
    const left = Math.max(0, S.settings.dailyGoal - dayStat(today()).a);
    let title = session.completed ? 'Тренировка завершена' : 'Тренировка прервана';
    let unitLine = '', unitBtns = '';
    if (node) {
      const info = pathInfo();
      const stage = info.stages.find((x) => x.st === node.stage);
      const idx = info.stages.indexOf(stage) + 1;
      const stageNow = !!stage && stage.complete && !session.stageDone && session.completed;
      const DONE = { unit: 'Урок пройден', sent: 'Предложения собраны', story: 'История прочитана', check: 'Проверка пройдена' };
      title = !session.completed ? 'Шаг прерван'
        : !session.passed ? 'Проверка не пройдена'
          : stageNow ? `Этап ${idx} пройден!` : DONE[node.kind];
      const note = session.completed && !session.passed
        ? `<br><span class="muted">Нужно ${Math.round(CHECK_PASS * 100)}% верных ответов — повторите шаги этапа и попробуйте ещё раз.</span>` : '';
      unitLine = stage ? `<div class="sum-stage">
          <div class="sum-stage-head"><b>Этап ${idx} · ${esc(stage.st.title)}</b><span class="muted">${stage.done} из ${stage.nodes.length} шагов</span></div>
          <div class="bar"><i style="width:${Math.round((stage.done / stage.nodes.length) * 100)}%"></i></div>
          <p class="unit-line"><span>${esc(node.title)}</span>${unit ? `<br><span class="muted">${unitProgressText(unit, unitInfo(unit))}</span>` : ''}${note}</p>
        </div>` : '';
      // дальше — тот же блок, пока он не пройден, иначе следующий шаг по дорожке
      const next = !node.done ? node : info.current;
      unitBtns = next ? `<button class="btn primary big" data-act="nstart" data-n="${next.id}">${next === node
        ? (node.kind === 'unit' ? 'Следующий урок' : 'Попробовать ещё раз') : `Дальше: ${esc(next.title)}`}</button>` : '';
    }
    // праздничный итог: эмодзи по типу шага и конфетти, если шаг засчитан
    const win = session.completed && session.passed;
    const SUM_EMOJI = { unit: '🎉', sent: '🧱', story: '📖', check: '🏁' };
    const emoji = !session.completed ? '⏸️' : !session.passed ? '💪'
      : /Этап \d+ пройден/.test(title) ? '🏆' : (node && SUM_EMOJI[node.kind]) || '🎉';
    // конфетти в оттенках основного цвета
    const COLORS = ['#6c47ff', '#9179ff', '#b9a8ff', '#5231d6'];
    const confetti = !win ? '' : `<div class="confetti" aria-hidden="true">${Array.from({ length: 28 }, (_, k) =>
      `<i style="left:${Math.round(Math.random() * 96) + 2}%;background:${COLORS[k % COLORS.length]};animation-delay:${(Math.random() * 0.9).toFixed(2)}s;animation-duration:${(2 + Math.random() * 1.4).toFixed(2)}s"></i>`).join('')}</div>`;
    $app.innerHTML = `
      ${confetti}
      <div class="summary${win ? '' : ' dim'}">
        <div class="sum-emoji" aria-hidden="true">${emoji}</div>
        <h2>${title}</h2>
        ${session.xp ? `<div class="xp-gain">${ICONS.bolt}<b>+${session.xp}</b> очков опыта</div>` : ''}
        ${unitLine}
        <div class="stats">
          <div><b>${session.answered}</b><span>${plural(session.answered, 'ответ', 'ответа', 'ответов')}</span></div>
          <div><b>${pct}%</b><span>верно</span></div>
          <div><b>${session.newIds.size}</b><span>новых слов</span></div>
          ${session.sentences + session.phrases ? `<div><b>${session.sentences + session.phrases}</b><span>${plural(session.sentences + session.phrases, 'фраза', 'фразы', 'фраз')}</span></div>` : ''}
        </div>
        <p class="muted">${st.todayDone ? `Цель дня выполнена. Серия: ${st.n} ${plural(st.n, 'день', 'дня', 'дней')}.` : `До цели дня: ${left} ${plural(left, 'ответ', 'ответа', 'ответов')}.`}
        Выучено слов: ${c.learned}.</p>
        <div class="col">
          ${unitBtns}
          ${more ? (session.topic ? `<button class="btn primary big" data-act="pstart" data-t="${session.topic}">Продолжить</button>` : '<button class="btn primary big" data-act="start">Продолжить</button>') : ''}
          <button class="btn ${more || unitBtns ? '' : 'primary big'}" data-act="go" data-view="home">На главную</button>
        </div>
      </div>`;
  }

  function renderWords() {
    const isSent = wordsUi.tab === 'sents';
    const fq = fold(wordsUi.query.trim());
    const f = wordsUi.filter;
    const t = today();
    const store = isSent ? S.sprogress : S.progress;
    const hiddenMap = isSent ? S.shidden : S.hidden;
    const src = isSent ? SENTS : ALL;
    let list = src.filter((c) => {
      if (f === 'hidden') { if (!hiddenMap[c.id]) return false; }
      else {
        if (hiddenMap[c.id]) return false;
        if (!isSent && !S.settings.includeEn && c.lang === 'en') return false;
        if (!S.settings.includePdf && c.origin === 'pdf') return false;
        if (!S.settings.includeBase && c.origin === 'base') return false;
        if (f === 'edited') { if (isSent || !c.edited) return false; }
        else if (/^l[123]$/.test(f)) { if (c.level !== +f[1]) return false; }
        else if (f !== 'all' && statusOf(c, store) !== f) return false;
      }
      if (isSent && wordsUi.topic && wordsUi.topic !== 'all' && c.topic !== wordsUi.topic) return false;
      if (fq) {
        const hay = isSent ? [c.az, c.ru] : [c.az, c.gloss].concat(c.alts);
        if (!hay.some((h) => fold(h).includes(fq))) return false;
      }
      return true;
    });
    if (!isSent) list.sort((a, b) => a.az.localeCompare(b.az, 'az'));
    const total = list.length;
    const shown = list.slice(0, wordsUi.limit);
    const chip = (id, label) => `<button class="chip-btn ${f === id ? 'on' : ''}" data-act="wfilter" data-f="${id}">${label}</button>`;
    const rows = shown.map((c) => {
      const hidden = !!hiddenMap[c.id];
      const st = hidden ? 'hidden' : statusOf(c, store);
      const p = store[c.id];
      const dueTxt = p ? (p.d <= t ? 'сегодня' : `через ${p.d - t} дн.`) : '';
      const main = isSent
        ? `<b lang="az">${esc(c.az)}</b><span>${esc(c.ru)}</span>
           <span class="tags"><em class="chip lvl-${LEVEL_BY_N[c.level]}">${SENT_LEVELS[LEVEL_BY_N[c.level]].label.toLowerCase()}</em> <em class="chip topic">${esc(AzGrammar.TOPICS[c.topic] || '')}</em>${c.origin === 'base' ? ' <em class="chip">база</em>' : ''}</span>`
        : `<b lang="az">${esc(c.az)}</b><span>${esc(c.gloss)}${c.lang === 'en' ? ' <em class="chip">EN</em>' : ''}${c.origin === 'pdf' ? ' <em class="chip">PDF</em>' : ''}${c.origin === 'base' ? ' <em class="chip">база</em>' : ''}${c.edited ? ' <em class="chip new">исправлено</em>' : ''}</span>`;
      return `<li class="w ${st} ${isSent ? 'sentence' : ''}" ${isSent ? '' : `data-act="card" data-id="${c.id}"`}>
        <i class="st"></i>
        <div class="w-main">${main}</div>
        <span class="w-due">${dueTxt}</span>
        <button class="icon" data-act="${isSent ? 'toggle-shide' : 'toggle-hide'}" data-id="${c.id}" aria-label="${hidden ? 'Вернуть' : 'Скрыть'}">${hidden ? ICONS.unhide : ICONS.hide}</button>
      </li>`;
    }).join('');
    $app.innerHTML = `
      <header class="top"><h1 class="page">${isSent ? 'Предложения' : 'Слова'} <span class="muted">${src.length}</span></h1></header>
      <div class="seg top-seg">
        <button class="${isSent ? '' : 'on'}" data-act="wtab" data-tab="words">Слова</button>
        <button class="${isSent ? 'on' : ''}" data-act="wtab" data-tab="sents">Предложения</button>
      </div>
      <div class="search">
        <input type="search" id="wq" placeholder="${isSent ? 'Поиск по предложениям…' : 'Поиск: söz, слово…'}" value="${esc(wordsUi.query)}" autocomplete="off" autocapitalize="off" spellcheck="false">
      </div>
      <div class="chips">${isSent
        ? chip('all', 'Все') + chip('l1', 'Лёгкие') + chip('l2', 'Средние') + chip('l3', 'Сложные') + chip('hidden', 'Скрытые')
        : chip('all', 'Все') + chip('new', 'Новые') + chip('learning', 'Изучаю') + chip('learned', 'Выучено') + chip('edited', 'Исправленные') + chip('hidden', 'Скрытые')}</div>
      ${isSent ? `<div class="list-topic">${topicSelect()}</div>` : ''}
      ${isSent ? `<p class="muted small list-count">Показано: ${total}</p>` : ''}
      <ul class="wlist">${rows || '<li class="empty muted">Ничего не найдено</li>'}</ul>
      ${total > shown.length ? `<button class="btn wide" data-act="wmore">Показать ещё (${total - shown.length})</button>` : ''}
      <p class="hint muted">${isSent
        ? 'Предложения берутся из пар «русское — азербайджанское» в конспекте. Неудачные можно скрыть.'
        : 'Нажмите на слово, чтобы найти другой перевод в конспекте, исправить его или скрыть карточку.'}</p>
      ${tabbar('words')}`;
    const inp = document.getElementById('wq');
    inp.addEventListener('input', () => {
      wordsUi.query = inp.value;
      wordsUi.limit = 150;
      const pos = inp.selectionStart;
      renderWords();
      const again = document.getElementById('wq');
      again.focus();
      try { again.setSelectionRange(pos, pos); } catch (e) { /* type=search в некоторых браузерах */ }
    });
  }

  /* ---------- уроки ---------- */

  let unitUi = { id: null, limit: 60 };

  // какие этапы развёрнуты на главной: по умолчанию только текущий
  const pathUi = { open: {} };
  // значки шагов: слова, грамматика, предложения, история, проверка
  const NODE_EMOJI = { s: '📘', g: '🧩', sent: '🧱', story: '💬', check: '🏁' };

  function nodeStartLabel(node) {
    if (node.kind === 'unit') return node.done ? 'Повторить' : `Начать урок ${node.n + 1} из ${node.need}`;
    if (node.kind === 'story') return node.done ? 'Перечитать' : 'Читать историю';
    if (node.kind === 'check') return node.done ? 'Пройти ещё раз' : 'Пройти проверку';
    return node.done ? 'Ещё раз' : 'Начать';
  }

  /*
   * Дорожка курса: этапы один под другим, в каждом — шаги. Пройденные шаги отмечены,
   * текущий выделен и с кнопкой. Свернуть или развернуть этап — нажатием на заголовок.
   */
  function pathHtml() {
    const info = pathInfo();
    if (!info.stages.length) return '';
    const curStage = info.current ? info.current.stage : null;
    const total = info.stages.reduce((a, x) => a + x.nodes.length, 0);
    const doneAll = info.stages.reduce((a, x) => a + x.done, 0);
    return `<div class="path">
      <div class="path-head"><b>Курс</b><span class="muted">пройдено шагов: ${doneAll} из ${total}</span></div>
      <div class="bar thin path-bar"><i style="width:${Math.round((doneAll / total) * 100)}%"></i></div>
      ${info.stages.map((x, k) => {
      const st = x.st;
      const isCur = st === curStage;
      const open = pathUi.open[st.id] != null ? pathUi.open[st.id] : isCur;
      const nodes = !open ? '' : `<ol class="nodes">${x.nodes.map((n) => {
        const cur = n === info.current;
        const icon = n.done ? ICONS.check : NODE_EMOJI[n.kind === 'unit' ? n.unit.kind : n.kind];
        return `<li class="node n-${n.kind}${n.done ? ' done' : ''}${cur ? ' cur' : ''}">
          <button class="node-row" data-act="node" data-n="${n.id}">
            <span class="n-ico">${icon}</span>
            <span class="n-main"><b>${esc(n.title)}</b><span class="muted">${esc(n.sub)}</span></span>
            ${n.kind === 'unit' && !n.done ? `<span class="n-prog muted">${n.n}/${n.need}</span>` : ''}
          </button>
          ${cur ? `<button class="btn primary big node-go" data-act="nstart" data-n="${n.id}">${nodeStartLabel(n)}</button>` : ''}
        </li>`;
      }).join('')}</ol>`;
      return `<section class="stage${x.complete ? ' done' : ''}${isCur ? ' cur' : ''}${open ? ' open' : ''}">
        <button class="stage-head" data-act="stoggle" data-s="${st.id}" aria-expanded="${open}">
          <span class="stage-num" aria-hidden="true">${st.icon || k + 1}</span>
          <span class="stage-main"><span class="stage-kicker">Этап ${k + 1}${x.complete ? ' · пройден ⭐' : isCur ? ' · сейчас' : ''}</span>
            <b>${esc(st.title)}</b><span class="stage-sub">${esc(st.sub)}</span></span>
          <span class="stage-count">${x.done}/${x.nodes.length}</span>
        </button>
        <div class="bar thin stage-bar"><i style="width:${Math.round((x.done / x.nodes.length) * 100)}%"></i></div>
        ${nodes}
      </section>`;
    }).join('')}</div>`;
  }

  // страница блока: прогресс, шпаргалка и материал, из которого собираются уроки
  function renderUnit() {
    const u = uById.get(unitUi.id);
    if (!u) { view = 'home'; return renderHome(); }
    const info = unitInfo(u);
    let material = '';
    if (u.kind === 's') {
      const words = unitWords(u);
      const rows = words.slice(0, unitUi.limit).map((c) =>
        `<li class="w ${statusOf(c, S.progress)}" data-act="card" data-id="${c.id}"><i class="st"></i>
          <div class="w-main"><b lang="az">${esc(c.az)}</b><span>${esc(c.gloss)}${c.origin === 'base' ? ' <em class="chip">база</em>' : ''}</span></div></li>`).join('');
      material = `<h3 class="list-head">Слова блока <span class="muted small">${words.length}</span></h3>
        <ul class="wlist">${rows}</ul>
        ${words.length > unitUi.limit ? `<button class="btn wide" data-act="umore">Показать ещё (${words.length - unitUi.limit})</button>` : ''}`;
    }
    const sents = unitSents(u);
    if (sents.length) {
      material += `<h3 class="list-head">Предложения из конспекта <span class="muted small">${sents.length}</span></h3>
        <ul class="wlist">${sents.slice(0, 10).map((s) =>
          `<li class="w sentence"><div class="w-main"><b lang="az">${esc(s.az)}</b><span>${esc(s.ru)}</span></div></li>`).join('')}</ul>`;
    }
    $app.innerHTML = `
      <header class="top back">
        <button class="icon" data-act="go" data-view="home" aria-label="К этапам">${ICONS.back}</button>
        <h1 class="page">${esc(u.title)}</h1>
      </header>
      <section class="card unit-card">
        <div class="muted small">${u.kind === 'g' ? 'Грамматика' : 'Слова'} · ${esc(u.sub)}</div>
        <div class="unit-progress">${unitProgressText(u, info)}</div>
        <div class="bar"><i style="width:${Math.round(info.pct * 100)}%"></i></div>
        <button class="btn primary big" data-act="ustart" data-u="${u.id}">${lessonLabel(info)}</button>
      </section>
      ${u.guide ? `<section class="card guide"><h3>Шпаргалка</h3>${guideHtml(u)}</section>` : ''}
      ${material}
      ${tabbar('home')}`;
  }

  // выбор грамматической темы; в списке — темы, которые есть на этом уровне, с количеством
  let phrasesUi = { topic: 'shop' };

  // разговорник: темы, прогресс и все фразы, разделённые на «вы говорите» и «вам говорят»
  function renderPhrases() {
    const topic = TOPIC_NAMES[phrasesUi.topic] ? phrasesUi.topic : 'shop';
    const list = PHRASES.filter((p) => p.t === topic);
    const cnt = countsFor(list, S.pprogress, 0);
    const t = today();
    const row = (p) => {
      const st = statusOf(p, S.pprogress);
      const pr = S.pprogress[p.id];
      const due = pr ? (pr.d <= t ? 'сегодня' : `через ${pr.d - t} дн.`) : '';
      return `<li class="w ${st}"><i class="st"></i><div class="w-main"><b lang="az">${esc(p.az)}</b><span>${esc(p.ru)}</span></div><span class="w-due">${due}</span></li>`;
    };
    const group = (who, title, hint) => {
      const items = list.filter((p) => p.who === who);
      return items.length ? `<h3 class="list-head">${title} <span class="muted small">${hint}</span></h3><ul class="wlist">${items.map(row).join('')}</ul>` : '';
    };
    $app.innerHTML = `
      <header class="top"><h1 class="page">Фразы <span class="muted">${PHRASES.length}</span></h1></header>
      <div class="seg top-seg">${Object.entries(TOPIC_NAMES).map(([k, v]) =>
        `<button class="${k === topic ? 'on' : ''}" data-act="ptopic" data-t="${k}">${v}</button>`).join('')}</div>
      <section class="card phrase-card">
        <div><b>${cnt.learned}</b> из ${list.length} выучено${cnt.due ? ` · <b>${cnt.due}</b> к повторению` : ''}</div>
        <p class="muted small">В тренировку дня каждый день добавляются 3 новые фразы. Здесь можно позаниматься одной темой.</p>
        <button class="btn primary big" data-act="pstart" data-t="${topic}">Тренировать: ${TOPIC_NAMES[topic].toLowerCase()}</button>
      </section>
      ${group('me', 'Вы говорите', '— учимся говорить')}
      ${group('them', 'Вам говорят', '— учимся понимать')}
      ${tabbar('phrases')}`;
  }

  // выбор темы в справочном списке предложений из уроков
  function topicSelect() {
    const cnt = {};
    for (const s of SACTIVE) cnt[s.topic] = (cnt[s.topic] || 0) + 1;
    const cur = wordsUi.topic || 'all';
    const opts = [`<option value="all">Все темы (${SACTIVE.length})</option>`].concat(
      Object.entries(AzGrammar.TOPICS)
        .filter(([k]) => cnt[k] || k === cur)
        .map(([k, label]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${esc(label)} (${cnt[k] || 0})</option>`));
    return `<label class="topic-pick"><span>Тема</span><select data-act="wtopic">${opts.join('')}</select></label>`;
  }

  function seg(name, value, options) {
    return `<div class="seg" role="radiogroup">${options.map(([v, label]) =>
      `<button role="radio" aria-checked="${String(value) === String(v)}" class="${String(value) === String(v) ? 'on' : ''}" data-act="set" data-k="${name}" data-v="${v}">${label}</button>`).join('')}</div>`;
  }

  function renderSettings() {
    const s = S.settings;
    const pdfWords = ALL.filter((c) => c.origin === 'pdf' || c.inPdf).length;
    $app.innerHTML = `
      <header class="top"><h1 class="page">Настройки</h1></header>
      <section class="card form">
        <label class="field">
          <span>Документ Google Docs</span>
          <input id="doc" type="url" value="https://docs.google.com/document/d/${esc(s.docId)}/edit" autocomplete="off" spellcheck="false">
          <small class="muted">Доступ по ссылке должен быть открыт. Слова подтягиваются автоматически при запуске и по кнопке «Обновить».</small>
        </label>
        <div class="row"><button class="btn" data-act="save-doc">Сохранить и загрузить</button></div>
        <label class="toggle"><span>Слова из PDF-конспекта <span class="muted">(${pdfWords})</span></span><input type="checkbox" data-act="toggle" data-k="includePdf" ${s.includePdf ? 'checked' : ''}></label>
        <small class="muted">Рукописный «Az lessons.pdf» распознан один раз и встроен в приложение. Появятся новые страницы — его нужно распознать заново.</small>
        ${BASE.length ? `<label class="toggle"><span>Базовый словарь <span class="muted">(${ALL.filter((c) => c.origin === 'base').length})</span></span><input type="checkbox" data-act="toggle" data-k="includeBase" ${s.includeBase ? 'checked' : ''}></label>
        <small class="muted">Простые слова и предложения начального уровня, которых нет в конспекте: числа, дни недели, семья, еда. Слова изучаются в этапах курса, а потом повторяются в тренировке дня. Предложения (${SENTS.filter((x) => x.origin === 'base').length}) написаны носителями азербайджанского и взяты из открытого корпуса Tatoeba (лицензия CC BY 2.0 FR).</small>` : ''}
      </section>

      <section class="card form">
        <div class="field"><span>Новых слов в день</span>${seg('newPerDay', s.newPerDay, [[5, '5'], [10, '10'], [15, '15'], [20, '20'], [30, '30']])}</div>
        <div class="field"><span>Цель на день (ответов)</span>${seg('dailyGoal', s.dailyGoal, [[10, '10'], [20, '20'], [30, '30'], [50, '50']])}</div>
        <div class="field"><span>Направление</span>${seg('direction', s.direction, [['auto', 'Авто'], ['az', 'AZ→RU'], ['ru', 'RU→AZ'], ['mix', 'Микс']])}
          <small class="muted">«Авто»: новое слово и повтор после ошибки — с азербайджанского, остальные — в обе стороны поровну.</small></div>
        <div class="field"><span>Порядок новых слов</span>${seg('order', s.order, [['fresh', 'Сначала свежие'], ['doc', 'По документу'], ['random', 'Случайно']])}
          <small class="muted">«Сначала свежие» — слова, недавно добавленные в источники (или ближе к концу документа).</small></div>
        <label class="toggle"><span>Пары с английским переводом</span><input type="checkbox" data-act="toggle" data-k="includeEn" ${s.includeEn ? 'checked' : ''}></label>
        <label class="toggle"><span>Проверять документ при запуске</span><input type="checkbox" data-act="toggle" data-k="autoSync" ${s.autoSync ? 'checked' : ''}></label>
      </section>

      <section class="card form">
        <div class="field"><span>Резервная копия прогресса</span>
          <small class="muted">Включает исправленные переводы и скрытые карточки.</small>
          <div class="row">
            <button class="btn" data-act="export">Скачать</button>
            <label class="btn">Восстановить<input type="file" accept="application/json,.json" id="imp" hidden></label>
          </div>
        </div>
        <div class="field"><span>Загрузить текст вручную</span>
          <small class="muted">Если Google Docs недоступен: «Файл → Скачать → Обычный текст (.txt)» и выберите файл.</small>
          <div class="row"><label class="btn">Выбрать .txt<input type="file" accept=".txt,text/plain" id="txt" hidden></label></div>
        </div>
        <div class="row"><button class="btn danger" data-act="reset">Сбросить прогресс</button></div>
      </section>
      <p class="hint muted">Söz · слов: ${ALL.length} · предложений: ${SENTS.length} · парсер v${AzParser.PARSER_VERSION}</p>
      ${tabbar('settings')}`;

    document.getElementById('imp').addEventListener('change', (e) => importProgress(e.target.files[0]));
    document.getElementById('txt').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const r = applyDocText(await f.text());
      toast(r.hadDoc ? `Новых слов: ${r.added}` : `Загружено слов: ${ALL.length}`);
      render();
    });
  }

  function renderWelcome() {
    $app.innerHTML = `
      <div class="welcome">
        <span class="logo xl">ə</span>
        <h1>Söz</h1>
        <p class="muted">${syncing ? 'Загружаю слова из вашего документа…' : esc(syncError || 'Тренажёр слов по конспекту в Google Docs')}</p>
        ${syncing ? '<div class="loader"></div>' : '<button class="btn primary big" data-act="sync">Загрузить слова</button>'}
      </div>`;
  }

  function render() {
    document.body.dataset.view = view;
    if (!docText && view === 'home') return renderWelcome();
    if (view === 'quiz' && q) { renderQuiz(); pinFeedback(); return; }
    if (view === 'summary' && session) return renderSummary();
    if (view === 'words') return renderWords();
    if (view === 'settings') return renderSettings();
    if (view === 'phrases') return renderPhrases();
    if (view === 'unit') return renderUnit();
    view = 'home';
    renderHome();
  }

  /* ---------- резервная копия ---------- */

  function exportProgress() {
    const data = JSON.stringify({ app: 'soz', version: 2, exportedAt: new Date().toISOString(), state: S });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    a.download = `soz-progress-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  async function importProgress(file) {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || data.app !== 'soz' || !data.state || typeof data.state.progress !== 'object') throw new Error('bad');
      const d = defaultState();
      S = Object.assign(d, data.state, { settings: Object.assign(d.settings, data.state.settings || {}) });
      save();
      rebuild();
      toast('Прогресс восстановлен');
      render();
    } catch (e) {
      toast('Это не файл резервной копии Söz');
    }
  }

  /* ---------- действия ---------- */

  const ACTIONS = {
    go(el) { view = el.dataset.view; if (view === 'home') session = null; render(); window.scrollTo(0, 0); },
    start() { startSession(buildSession(), 'daily'); },
    more() { startSession(buildSession(10), 'extra'); },
    pstart(el) { startSession(buildTopicSession(el.dataset.t), 'phrases', el.dataset.t); },
    ptopic(el) { phrasesUi.topic = el.dataset.t; render(); },
    hard() { startSession(buildHardQueue(), 'hard'); },
    unit(el) { unitUi = { id: el.dataset.u, limit: 60 }; view = 'unit'; render(); window.scrollTo(0, 0); },
    ustart(el) { const u = uById.get(el.dataset.u); if (u) startLesson(u); },
    umore() { unitUi.limit += 200; render(); },
    pair(el) { pairPick(el.dataset.side, +el.dataset.i); },
    // шаг дорожки: блок открывает свою страницу, остальные шаги запускаются сразу
    node(el) {
      const n = findNode(el.dataset.n);
      if (!n) return;
      if (n.kind === 'unit') { unitUi = { id: n.unit.id, limit: 60 }; view = 'unit'; render(); window.scrollTo(0, 0); } else startNode(n);
    },
    nstart(el) { startNode(findNode(el.dataset.n)); },
    stoggle(el) {
      const id = el.dataset.s;
      const cur = pathInfo().current;
      const open = pathUi.open[id] != null ? pathUi.open[id] : !!cur && cur.stage.id === id;
      pathUi.open[id] = !open;
      render();
    },
    // перевод реплики в истории
    sline(el) {
      if (!q || q.kind !== 'story') return;
      const i = +el.dataset.i;
      if (session.storyOpen.has(i)) session.storyOpen.delete(i); else session.storyOpen.add(i);
      const y = window.scrollY;
      render();
      window.scrollTo(0, y);
    },
    sync() { sync({ silent: false }); },
    pick(el) { answer(+el.dataset.i); },
    idk() { answer(-1); },
    next() { advance(); },
    noop() {},
    tile(el) { addTile(+el.dataset.id); },
    untile(el) { removeTile(+el.dataset.pos); },
    check() { checkSentence(false); },
    'idk-sent'() { checkSentence(true); },
    'clear-sent'() { if (q && q.kind === 'sent' && !q.result) { q.chosen = []; render(); } },
    quit() {
      if (session && session.answered) { view = 'summary'; q = null; }
      else { view = 'home'; session = null; }
      render();
    },
    fix() { if (q && q.kind === 'word') openFix(q.card.id); },
    card(el) { openFix(el.dataset.id); },
    'hide-sent'() {
      if (!q || q.kind !== 'sent' || q.phrase) return;
      if (q.lesson) {
        // предложение из конспекта: убрать из уроков и из примеров к словам
        S.shidden[q.sent.id] = true;
        refreshActive();
        EX_INDEX = null;
        exCache.clear();
      } else {
        S.exHidden[q.card.id] = true;
        exCache.delete(q.card.id);
      }
      save();
      toast('Эту фразу больше не будет в тренировке.');
      advance();
    },
    'toggle-hide'(el) {
      const id = el.dataset.id;
      if (S.hidden[id]) delete S.hidden[id]; else S.hidden[id] = true;
      save();
      refreshActive();
      render();
    },
    'toggle-shide'(el) {
      const id = el.dataset.id;
      if (S.shidden[id]) delete S.shidden[id]; else S.shidden[id] = true;
      save();
      refreshActive();
      render();
    },
    wtab(el) { wordsUi = { tab: el.dataset.tab, query: '', filter: 'all', topic: 'all', limit: 150 }; render(); },
    wfilter(el) { wordsUi.filter = el.dataset.f; wordsUi.limit = 150; render(); },
    wmore() { wordsUi.limit += 300; render(); },
    set(el) {
      const v = el.dataset.v;
      S.settings[el.dataset.k] = /^\d+$/.test(v) ? +v : v;
      save();
      render();
      updateBadge();
    },
    toggle(el) {
      S.settings[el.dataset.k] = el.checked;
      save();
      refreshActive();
      updateBadge();
      if (el.dataset.k === 'includePdf' || el.dataset.k === 'includeBase') render();
    },
    'save-doc'() {
      const id = parseDocId(document.getElementById('doc').value);
      if (!id) { toast('Не похоже на ссылку Google Docs'); return; }
      if (id !== S.settings.docId) {
        S.settings.docId = id;
        docText = null;
        try { localStorage.removeItem(KEY_DOC); } catch (e) { /* ignore */ }
        rebuild();
        save();
      }
      sync({ silent: false });
    },
    export() { exportProgress(); },
    reset() {
      if (!confirm('Сбросить весь прогресс? Слова останутся, но статистика, повторения и исправления обнулятся.')) return;
      S.progress = {};
      S.sprogress = {};
      S.pprogress = {};
      S.units = {};
      S.path = {};
      S.xp = 0;
      S.drillStats = {};
      S.exSeen = {};
      S.days = {};
      S.hidden = {};
      S.shidden = {};
      S.overrides = {};
      save();
      rebuild();
      toast('Прогресс сброшен');
      render();
    },
  };

  $app.addEventListener('click', (e) => {
    // клик, который браузер присылает сразу после перетаскивания плитки, не считается нажатием
    if (Date.now() - dragEndedAt < 350) return;
    const el = e.target.closest('[data-act]');
    if (!el || el.tagName === 'INPUT') return;
    const fn = ACTIONS[el.dataset.act];
    if (fn) fn(el, e);
  });
  $app.addEventListener('change', (e) => {
    const el = e.target;
    if (el.matches('input[type=checkbox][data-act]')) ACTIONS[el.dataset.act](el, e);
    if (el.matches('select[data-act="wtopic"]')) {
      wordsUi.topic = el.value;
      wordsUi.limit = 150;
      render();
    }
  });

  $sheet.addEventListener('click', (e) => {
    if (e.target === $sheet) { closeSheet(); render(); return; }
    const el = e.target.closest('[data-sact]');
    if (el) sheetAction(el.dataset.sact, el);
  });

  document.addEventListener('keydown', (e) => {
    if (sheet) {
      if (e.key === 'Escape') { closeSheet(); render(); }
      else if (e.key === 'Enter' && e.target.id === 'fixval') sheetAction('save');
      return;
    }
    if (view !== 'quiz' || !q || e.metaKey || e.ctrlKey || e.altKey) return;
    if (q.kind === 'sent') {
      if (e.key === 'Enter') { e.preventDefault(); if (q.result) advance(); else checkSentence(false); }
      else if (e.key === 'Backspace' && !q.result && q.chosen.length) { e.preventDefault(); removeTile(q.chosen.length - 1); }
      return;
    }
    if (q.picked === null) {
      if (!q.options) return;
      const n = parseInt(e.key, 10);
      if (n >= 1 && n <= q.options.length) { e.preventDefault(); answer(n - 1); }
      else if (e.key === '0' || e.key === '?') { e.preventDefault(); answer(-1); }
    } else if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowRight') {
      e.preventDefault();
      advance();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (view === 'home') render();
    if (S.settings.autoSync && Date.now() - S.lastSync > AUTO_SYNC_MS && navigator.onLine) sync({ silent: true });
  });

  /* ---------- PWA ---------- */

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    // при самой первой установке баннер «новая версия» не нужен
    const hadController = !!navigator.serviceWorker.controller;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').then((reg) => {
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'activated' && hadController) {
              const b = document.getElementById('update');
              if (b) b.hidden = false;
            }
          });
        });
      }).catch(() => {});
    });
  }
  const upd = document.getElementById('update');
  if (upd) upd.addEventListener('click', () => location.reload());

  /* ---------- запуск ---------- */

  (async function boot() {
    // очки опыта тем, кто уже занимался: за пройденные уроки и верные ответы
    if (S.xp == null) {
      const lessons = Object.values(S.units).reduce((a, u) => a + (u.n || 0), 0);
      const correct = Object.values(S.days).reduce((a, d) => a + (d.c || 0), 0);
      S.xp = lessons * 10 + Math.round(correct / 4);
    }
    rebuild();
    render();
    await Promise.all([loadPdf(), loadFixes(), loadExamples(), loadMeta(), loadPhrasesAndDrills(), loadCourse()]);
    rebuild();
    if (docText) {
      const added = markKnown();
      if (added) { S.lastAdded = added; save(); toast(`Новых слов из PDF-конспекта: ${added}`); }
    }
    if (view !== 'quiz') render();
    updateBadge();
    if (!docText) sync({ silent: false });
    else if (S.settings.autoSync && Date.now() - S.lastSync > AUTO_SYNC_MS && navigator.onLine) sync({ silent: true });
  })();

  // для отладки в консоли
  window.soz = {
    get cards() { return ALL; },
    get sentences() { return SENTS; },
    get state() { return S; },
    get lex() { return LEX; },
    get session() { return session; },
    get q() { return q; },
    distractors: pickDistractors,
    units: () => UNITS.map((u) => Object.assign({ id: u.id, words: unitWords(u).length, sents: unitSents(u).length }, unitInfo(u))),
    lesson: (id) => buildUnitLesson(uById.get(id)),
    path: () => pathInfo(),
    stories: () => STORIES,
    startNode: (id) => startNode(findNode(id)),
    example: (c) => exampleFor(c),
    search: (az, lang) => searchSources(ALL.find((c) => c.az === az && (!lang || c.lang === lang))),
  };
})();

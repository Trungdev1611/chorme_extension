(function () {
  StudyTime.start('sentences');
  const $ = (id) => document.getElementById(id);
  const local = chrome.storage.local;
  const sget = (k) => new Promise((r) => local.get(k, r));
  const sset = (o) => new Promise((r) => local.set(o, r));

  const DAY = 86400000;
  const CFG_KEY = 'sent.cfg';
  const DAY_KEY = 'sentDay';
  const MAX_LEVEL = 5;
  const NEW_STEP = 10;
  const AHEAD_DAYS = 3; // sentences due within the next 3 days can be reviewed early
  const AHEAD_BATCH = 10;
  const LANG_NAME = { en: 'Tiếng Anh', vi: 'Tiếng Việt', zh: 'Tiếng Trung' };
  const SRC_LABEL = { A: 'HSK 3.0', B: 'Bộ câu cũ' };

  const DEFAULT_CFG = { dir: 'zh', lang: 'en', src: ['A'], levels: [1], perDay: 10, autospeak: false };
  let cfg = Object.assign({}, DEFAULT_CFG);
  try {
    cfg = Object.assign(cfg, JSON.parse(localStorage.getItem(CFG_KEY) || '{}'));
  } catch (e) {
    /* keep defaults */
  }
  const saveCfg = () => localStorage.setItem(CFG_KEY, JSON.stringify(cfg));

  // ---------- data ----------
  let index = null;
  const cache = {};

  async function getIndex() {
    if (!index) index = await (await fetch('../data/index.json')).json();
    return index;
  }

  // Loads one source; returns normalised items. Vietnamese is optional: data/index.json -> sources.X.vi = "file.json" ({id: text}).
  function loadSource(k) {
    if (!cache[k]) {
      cache[k] = (async () => {
        const ix = (await getIndex()).sources[k];
        const data = await (await fetch('../data/' + ix.file)).json();
        const vi = ix.vi ? await (await fetch('../data/' + ix.vi)).json() : {};
        return data.items.map((it) => ({
          key: k + ':' + it[0], src: k, id: it[0], level: it[1], zh: it[2], py: it[3], en: it[4], tokens: it[5] || [], vi: vi[it[0]] || ''
        }));
      })();
    }
    return cache[k];
  }

  const hasLang = (it) => (cfg.lang === 'en' ? !!it.en : cfg.lang === 'vi' ? !!it.vi : !!(it.en || it.vi));

  async function getPool() {
    const lists = await Promise.all(cfg.src.map(loadSource));
    const lv = new Set(cfg.levels);
    return [].concat(...lists).filter((it) => lv.has(it.level) && hasLang(it));
  }

  const pyCache = new Map();
  function pinyinOf(it) {
    if (it.py) return it.py;
    if (!pyCache.has(it.key)) {
      let p = '';
      try {
        p = self.pinyinPro.pinyin(it.zh, { nonZh: 'consecutive' });
      } catch (e) {
        /* no pinyin */
      }
      pyCache.set(it.key, p);
    }
    return pyCache.get(it.key);
  }

  // ---------- progress (separate per direction; not synced between machines) ----------
  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  };
  const startOfToday = () => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };

  async function loadProgress(dir) {
    const all = await sget(null);
    const pre = `sent:${dir}:`;
    const p = {};
    for (const k of Object.keys(all)) if (k.startsWith(pre)) p[k.slice(pre.length)] = all[k];
    return p;
  }

  async function getDay() {
    const d = (await sget(DAY_KEY))[DAY_KEY];
    const blank = { date: todayStr(), zh: { count: 0, extra: 0 }, tr: { count: 0, extra: 0 }, lz: { count: 0, extra: 0 }, lt: { count: 0, extra: 0 } };
    return d && d.date === blank.date ? Object.assign(blank, d) : blank;
  }

  // Same intervals as the word flashcards: 0 Forgot, 1 Hard, 2 Good, 3 Easy (days).
  function nextInterval(srs, grade) {
    const iv = (srs && srs.interval) || 0;
    if (grade === 0) return 0;
    if (grade === 1) return Math.max(1, Math.round(Math.max(iv, 1) * 1.2));
    if (grade === 2) return iv < 1 ? 1 : iv < 2 ? 3 : Math.min(180, Math.round(iv * 2.2));
    return iv < 1 ? 4 : Math.min(365, Math.round(iv * 3));
  }
  function fmtDays(d) {
    if (d <= 0) return 'lại ngay';
    if (d < 30) return d + ' ngày';
    if (d < 365) return Math.round(d / 30) + ' tháng';
    return (d / 365).toFixed(1) + ' năm';
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  async function getState() {
    const pool = await getPool();
    const prog = await loadProgress(cfg.dir);
    const day = await getDay();
    const now = Date.now();
    for (const it of pool) it.srs = prog[it.key]; // the card needs its saved progress, or grading would treat it as a new sentence
    const due = pool.filter((it) => prog[it.key] && prog[it.key].nextReview <= now).sort((a, b) => prog[a.key].nextReview - prog[b.key].nextReview);
    const fresh = pool.filter((it) => !prog[it.key]);
    const horizon = now + AHEAD_DAYS * DAY;
    const today0 = startOfToday();
    const ahead = pool
      .filter((it) => prog[it.key] && prog[it.key].nextReview > now && prog[it.key].nextReview <= horizon && (prog[it.key].last || 0) < today0)
      .sort((a, b) => prog[a.key].nextReview - prog[b.key].nextReview);
    const d = day[cfg.dir];
    const allowed = Math.max(0, cfg.perDay + (d.extra || 0) - (d.count || 0));
    return { pool, prog, day, due, ahead, fresh, allowed, today: shuffle(fresh.slice()).slice(0, allowed) };
  }

  // zh = type Chinese, listen = the Chinese is heard (not shown), showZh = the Chinese sentence is the prompt
  const MODES = {
    zh: { typeZh: true, listen: false, showZh: false },
    tr: { typeZh: false, listen: false, showZh: true },
    lz: { typeZh: true, listen: true, showZh: false },
    lt: { typeZh: false, listen: true, showZh: false }
  };

  // ---------- speech ----------
  // Browser voice. rate 0.6 = slow.
  let audioEl = null;
  const AUDIO_BASE = 'https://huggingface.co/datasets/no7z/hsk-sentences-audio/resolve/main/audio/';

  function stopAudio() {
    if (audioEl) {
      audioEl.pause();
      audioEl = null;
    }
  }

  // The dataset's own recording of ONE sentence (source A only, ~10-20 KB, needs internet). Nothing is stored.
  function playOriginal(it, slow) {
    if (!it || it.src !== 'A') return;
    stopAudio();
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    $('audio-msg').textContent = '';
    const a = new Audio(AUDIO_BASE + it.id + (slow ? '_slow' : '') + '.mp3');
    audioEl = a;
    const fail = () => {
      $('audio-msg').textContent = 'Không phát được giọng gốc (cần có mạng).';
    };
    a.addEventListener('error', fail);
    const p = a.play();
    if (p && p.catch) p.catch(fail);
  }

  async function speak(text, rate) {
    stopAudio();
    if (!('speechSynthesis' in window)) return;
    let voices = speechSynthesis.getVoices();
    if (!voices.length) {
      voices = await new Promise((resolve) => {
        speechSynthesis.addEventListener('voiceschanged', () => resolve(speechSynthesis.getVoices()), { once: true });
        setTimeout(() => resolve(speechSynthesis.getVoices()), 1000);
      });
    }
    const settings = await VocabStorage.getSettings();
    const zh = voices.filter((v) => v.lang.toLowerCase().startsWith('zh'));
    const exact = zh.filter((v) => v.lang.replace('_', '-').toLowerCase() === 'zh-cn');
    const pool = exact.length ? exact : zh;
    if (!pool.length) {
      $('audio-msg').textContent = 'Máy chưa có giọng tiếng Trung. Với nguồn A, dùng nút Giọng gốc.';
      return;
    }
    const voice =
      (settings.zhVoice && pool.find((v) => v.name === settings.zhVoice)) ||
      pool.find((v) => /google|natural|online/i.test(v.name)) ||
      pool[0];
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'zh-CN';
    if (rate) utter.rate = rate;
    if (voice) utter.voice = voice;
    speechSynthesis.cancel();
    speechSynthesis.speak(utter);
  }

  // ---------- setup screen ----------
  async function viAvailable() {
    const ix = (await getIndex()).sources;
    return cfg.src.some((k) => ix[k] && ix[k].vi);
  }

  function renderLevels() {
    const box = $('levels');
    box.innerHTML = '';
    for (let l = 1; l <= MAX_LEVEL; l++) {
      const lab = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = cfg.levels.includes(l);
      cb.addEventListener('change', () => {
        cfg.levels = [...box.querySelectorAll('input')].map((c, i) => (c.checked ? i + 1 : 0)).filter(Boolean);
        saveCfg();
        refreshCounts();
      });
      lab.append(cb, ' HSK ' + l);
      box.appendChild(lab);
    }
  }

  async function refreshCounts() {
    const ok = cfg.src.length && cfg.levels.length;
    $('start').disabled = !ok;
    $('start-ahead').hidden = true;
    if (!ok) {
      $('counts').textContent = 'Chọn ít nhất 1 nguồn và 1 cấp.';
      return;
    }
    const vi = await viAvailable();
    $('lang').querySelector('option[value="vi"]').disabled = !vi;
    $('lang').querySelector('option[value="mix"]').disabled = !vi;
    $('lang-note').textContent = vi ? '' : 'Chưa có bản dịch tiếng Việt cho nguồn đã chọn.';
    if (!vi && cfg.lang !== 'en') {
      cfg.lang = 'en';
      $('lang').value = 'en';
      saveCfg();
    }
    const st = await getState();
    $('counts').innerHTML =
      `Theo bộ lọc có <b>${st.pool.length}</b> câu. ` +
      `Đến hạn ôn: <b>${st.due.length}</b> · Câu mới hôm nay: <b>${st.today.length}</b> ` +
      `(còn ${st.fresh.length} câu chưa học).`;
    $('start').disabled = !(st.due.length || st.today.length);
    if (!(st.due.length || st.today.length)) $('counts').innerHTML += '<br>Hôm nay không còn câu nào theo bộ lọc này.';
    if (st.ahead.length) {
      $('start-ahead').hidden = false;
      $('start-ahead').textContent = `Ôn trước ${Math.min(AHEAD_BATCH, st.ahead.length)} câu sắp đến hạn (còn ${st.ahead.length} câu trong ${AHEAD_DAYS} ngày tới)`;
    }
  }

  async function initSetup() {
    const ix = (await getIndex()).sources;
    $('countA').textContent = `(${ix.A.count} câu)`;
    $('countB').textContent = `(${ix.B.count} câu)`;
    $('dir').value = cfg.dir;
    $('lang').value = cfg.lang;
    $('srcA').checked = cfg.src.includes('A');
    $('srcB').checked = cfg.src.includes('B');
    $('perday').value = cfg.perDay;
    $('autospeak').checked = !!cfg.autospeak;
    renderLevels();
    $('dir').addEventListener('change', () => {
      cfg.dir = $('dir').value;
      saveCfg();
      refreshCounts();
    });
    $('lang').addEventListener('change', () => {
      cfg.lang = $('lang').value;
      saveCfg();
      refreshCounts();
    });
    const srcChange = () => {
      cfg.src = ['A', 'B'].filter((k) => $('src' + k).checked);
      saveCfg();
      refreshCounts();
    };
    $('srcA').addEventListener('change', srcChange);
    $('srcB').addEventListener('change', srcChange);
    $('perday').addEventListener('change', () => {
      cfg.perDay = Math.max(1, Math.min(200, parseInt($('perday').value, 10) || 10));
      $('perday').value = cfg.perDay;
      saveCfg();
      refreshCounts();
    });
    $('autospeak').addEventListener('change', () => {
      cfg.autospeak = $('autospeak').checked;
      saveCfg();
    });
    await refreshCounts();
  }

  // ---------- practice ----------
  let queue = [];
  let current = null;
  let cardLang = 'en';
  let revealed = false;
  let busy = false;
  const stats = { reviewed: 0, forgot: 0 };

  function show(id) {
    for (const s of ['setup', 'card', 'done']) $(s).hidden = s !== id;
  }

  async function start() {
    const st = await getState();
    queue = st.due.concat(st.today);
    stats.reviewed = 0;
    stats.forgot = 0;
    next();
  }

  async function startAhead() {
    const st = await getState();
    queue = st.ahead.slice(0, AHEAD_BATCH);
    stats.reviewed = 0;
    stats.forgot = 0;
    next();
  }

  function next() {
    if (queue.length) showCard();
    else showDone();
  }

  function pickLang(it) {
    if (cfg.lang === 'mix') {
      const opts = ['en', 'vi'].filter((l) => it[l]);
      return opts[Math.floor(Math.random() * opts.length)];
    }
    return cfg.lang;
  }

  function showCard() {
    current = queue[0];
    revealed = false;
    cardLang = pickLang(current);
    show('card');
    $('result').hidden = true;
    SpeakPractice.stop();
    $('reveal').hidden = false;
    $('input').hidden = false;
    $('input').value = '';
    $('py-hint').hidden = true;
    $('meta').textContent = `${SRC_LABEL[current.src]} · cấp ${current.level}`;
    $('progress').textContent = `Còn ${queue.length} câu`;

    const m = MODES[cfg.dir];
    const target = m.typeZh ? 'zh' : cardLang; // the language the user must type in
    $('badge').textContent = 'Gõ bằng: ' + LANG_NAME[target];
    $('badge').className = 'badge ' + target;
    const how = m.typeZh ? 'chữ Hán' : LANG_NAME[cardLang].toLowerCase();
    $('badge-sub').textContent = m.listen
      ? `Nghe câu tiếng Trung — ${m.typeZh ? 'chép lại thành chữ Hán' : 'gõ nghĩa bằng ' + how}`
      : m.typeZh
        ? `Đề bài là câu ${LANG_NAME[cardLang].toLowerCase()} — dịch sang chữ Hán`
        : 'Đề bài là câu tiếng Trung — dịch sang ' + how;
    $('prompt').textContent = m.listen ? '🎧 Nghe câu rồi gõ' : m.showZh ? current.zh : current[cardLang];
    $('prompt').className = 'prompt' + (m.listen ? ' listen' : m.showZh ? ' zh' : '');
    setTools(m.listen || m.showZh, true);
    $('input').placeholder = m.typeZh ? 'Gõ câu tiếng Trung (chữ Hán), Enter để xem đáp án' : `Gõ bản dịch ${how}, Enter để xem đáp án`;
    $('input').lang = m.typeZh ? 'zh-CN' : cardLang;
    $('input').focus();
    if (m.listen) speak(current.zh); // the user already pressed Start, so the browser allows autoplay
  }

  // Row of listening buttons. withPy = the pinyin-hint button (hidden once the answer is shown).
  function setTools(visible, withPy) {
    $('prompt-tools').hidden = !visible;
    $('py-toggle').hidden = !withPy;
    // The original-voice buttons are always shown; they are greyed out when the sentence has no recording (source B).
    const has = !!current && current.src === 'A';
    for (const id of ['orig', 'orig-slow']) {
      $(id).disabled = !has;
      $(id).title = has ? 'Giọng gốc của bộ dữ liệu, tải riêng câu này (cần mạng)' : 'Câu này thuộc nguồn B, không có giọng gốc. Chỉ nguồn A mới có.';
    }
    $('audio-msg').textContent = visible && !has ? 'Câu thuộc nguồn B nên không có giọng gốc (chỉ nguồn A có). Dùng 🔊 giọng trình duyệt.' : '';
  }

  function renderTokens(box, tokens, cls) {
    box.innerHTML = '';
    for (const t of tokens) {
      const s = document.createElement('span');
      if (cls && t.key !== null) s.className = t.ok ? '' : cls;
      s.textContent = t.text;
      box.appendChild(s);
    }
  }

  function reveal() {
    if (revealed || !current) return;
    revealed = true;
    const typeZh = MODES[cfg.dir].typeZh;
    const typed = $('input').value.trim();
    const ref = typeZh ? current.zh : current[cardLang];
    const d = SentDiff.diff(typed, ref, typeZh ? 'char' : 'word');

    if (typed) renderTokens($('res-user'), d.user, 'bad');
    else $('res-user').textContent = '(bỏ trống)';
    renderTokens($('res-ref'), d.ref, 'miss');
    $('sim').textContent = typed
      ? `Giống ${Math.round(d.similarity * 100)}% · bạn gõ thừa/khác ${d.bad} · thiếu ${d.missing}`
      : 'Bạn chưa gõ gì.';

    const extra = $('extra');
    extra.innerHTML = '';
    const add = (label, text, cls) => {
      const div = document.createElement('div');
      div.append(label + ': ');
      const sp = document.createElement('span');
      if (cls) sp.className = cls;
      sp.textContent = text;
      div.appendChild(sp);
      extra.appendChild(div);
    };
    if (!typeZh) add('Câu tiếng Trung', current.zh); // when typing Chinese it is already shown as the answer line
    add('Pinyin', pinyinOf(current), 'py');
    for (const l of ['en', 'vi']) if (current[l] && !(!typeZh && l === cardLang)) add(LANG_NAME[l], current[l]);

    const tk = $('tokens');
    tk.innerHTML = '';
    for (const [w, g] of current.tokens) {
      const s = document.createElement('span');
      const b = document.createElement('b');
      b.textContent = w;
      s.append(b, g);
      tk.appendChild(s);
    }

    const gradesEl = $('grades');
    gradesEl.innerHTML = '';
    ['Quên', 'Khó', 'Được', 'Dễ'].forEach((label, g) => {
      const b = document.createElement('button');
      b.className = 'g' + g;
      b.innerHTML = `<span>${g + 1}. ${label}</span><small>${fmtDays(nextInterval(current.srs, g))}</small>`;
      b.addEventListener('click', () => grade(g));
      gradesEl.appendChild(b);
    });

    $('reveal').hidden = true;
    $('input').hidden = true;
    $('result').hidden = false;
    $('input').blur();
    setTools(true, false); // after the answer, the sentence can be played in every mode
    SpeakPractice.reset(current.zh, current.src === 'A' ? AUDIO_BASE + current.id + '.mp3' : null);
    if (cfg.autospeak && !MODES[cfg.dir].listen) speak(current.zh);
  }

  async function grade(g) {
    if (!revealed || !current || busy) return;
    busy = true;
    const rec = current;
    const before = rec.srs;
    // Reviewed before it was due: grow the interval from the time that really passed (never more than a normal review).
    const early = !!before && before.nextReview > Date.now() && g !== 0;
    const basis = early
      ? Object.assign({}, before, { interval: Math.max(1, Math.min(before.interval || 1, Math.round((Date.now() - (before.last || Date.now())) / DAY))) })
      : before;
    const iv = nextInterval(basis, g);
    const srs = {
      interval: iv,
      nextReview: g === 0 ? Date.now() : startOfToday() + iv * DAY,
      lapses: ((before && before.lapses) || 0) + (g === 0 ? 1 : 0),
      hards: ((before && before.hards) || 0) + (g === 1 ? 1 : 0),
      reps: ((before && before.reps) || 0) + 1,
      streak: g === 0 ? 0 : ((before && before.streak) || 0) + 1,
      last: Date.now()
    };
    await sset({ [`sent:${cfg.dir}:${rec.key}`]: srs });
    rec.srs = srs;
    if (!before) {
      const day = await getDay();
      day[cfg.dir].count = (day[cfg.dir].count || 0) + 1;
      await sset({ [DAY_KEY]: day });
    }
    stats.reviewed++;
    if (g === 0) stats.forgot++;
    queue.shift();
    if (g === 0) queue.splice(Math.min(3, queue.length), 0, rec); // see it again in a few cards
    busy = false;
    next();
  }

  async function showDone() {
    current = null;
    show('done');
    const st = await getState();
    $('done-title').textContent = stats.reviewed ? 'Xong rồi! 🎉' : 'Hôm nay không còn câu nào';
    $('done-stats').textContent = stats.reviewed ? `Đã ôn ${stats.reviewed} lượt, quên ${stats.forgot}.` : 'Quay lại sau nhé.';
    const box = $('done-actions');
    box.innerHTML = '';
    if (st.ahead.length) {
      const ab = document.createElement('button');
      ab.textContent = `Ôn trước ${Math.min(AHEAD_BATCH, st.ahead.length)} câu sắp đến hạn (còn ${st.ahead.length} câu trong ${AHEAD_DAYS} ngày tới)`;
      ab.addEventListener('click', () => {
        queue = st.ahead.slice(0, AHEAD_BATCH);
        next();
      });
      box.appendChild(ab);
    }
    if (st.fresh.length) {
      const more = Math.min(NEW_STEP, st.fresh.length);
      const b = document.createElement('button');
      b.className = 'primary';
      b.textContent = `Học thêm ${more} câu mới (còn ${st.fresh.length} câu chưa học)`;
      b.addEventListener('click', async () => {
        const day = await getDay();
        day[cfg.dir].extra = (day[cfg.dir].extra || 0) + NEW_STEP;
        await sset({ [DAY_KEY]: day });
        start();
      });
      box.appendChild(b);
    }
    const back = document.createElement('button');
    back.textContent = '← Cài đặt';
    back.addEventListener('click', toSetup);
    box.appendChild(back);
  }

  function toSetup() {
    show('setup');
    refreshCounts();
  }

  // ---------- events ----------
  $('start').addEventListener('click', start);
  $('start-ahead').addEventListener('click', startAhead);
  $('back').addEventListener('click', toSetup);
  $('reveal').addEventListener('click', reveal);
  $('speak').addEventListener('click', () => current && speak(current.zh));
  $('slow').addEventListener('click', () => current && speak(current.zh, 0.6));
  $('orig').addEventListener('click', () => playOriginal(current, false));
  $('orig-slow').addEventListener('click', () => playOriginal(current, true));
  $('py-toggle').addEventListener('click', () => {
    if (!current) return;
    $('py-hint').textContent = pinyinOf(current);
    $('py-hint').hidden = !$('py-hint').hidden;
  });
  // Enter reveals, but never while the Chinese IME is composing (Enter there only commits the typed letters).
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      reveal();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (!current || busy || !revealed || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key >= '1' && e.key <= '4') grade(Number(e.key) - 1);
    else if (e.key.toLowerCase() === 'p') speak(current.zh);
    else if (e.key.toLowerCase() === 'o') playOriginal(current, false);
  });

  initSetup();
})();

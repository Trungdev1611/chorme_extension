(function () {
  StudyTime.start('game');
  const $ = (id) => document.getElementById(id);
  const local = chrome.storage.local;
  const sget = (k) => new Promise((r) => local.get(k, r));
  const sset = (o) => new Promise((r) => local.set(o, r));

  const STATS_KEY = 'game:stats'; // words:     {word: {seen, wrong, last}}
  const SSTATS_KEY = 'game:sstats'; // sentences: {"A:hsk1-0001": {seen, wrong, last}}
  const PAIRS_KEY = 'game:pairs'; // word pairs you confuse: {"answer|chosen": times}   (per machine, not synced)
  const CJK = /[\u4e00-\u9fff]/;
  const MAX_LEVEL = 5;
  const AUDIO_BASE = 'https://huggingface.co/datasets/no7z/hsk-sentences-audio/resolve/main/audio/';

  let cfg = { count: 10, kind: 'word', src: ['A'], levels: [1] };
  try {
    cfg = Object.assign(cfg, JSON.parse(localStorage.getItem('game.cfg') || '{}'));
  } catch (e) {
    /* defaults */
  }
  const saveCfg = () => localStorage.setItem('game.cfg', JSON.stringify(cfg));

  // ---------- helpers ----------
  const TONE_VOWELS = /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/i;
  const PINYIN_CHARS = /^[a-zü\sāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ'’]+$/i;
  // The saved meaning is "xǐ huan - v. thích": split off the leading pinyin when it really looks like pinyin.
  function parseMeaning(meaning) {
    meaning = (meaning || '').trim().replace(/\s*-\s*$/, '');
    const idx = meaning.indexOf(' - ');
    const head = idx >= 0 ? meaning.slice(0, idx) : meaning;
    const rest = idx >= 0 ? meaning.slice(idx + 3) : '';
    if (head && PINYIN_CHARS.test(head) && TONE_VOWELS.test(head)) return { pinyin: head.trim(), text: rest.trim() };
    return { pinyin: '', text: meaning };
  }

  const pyCache = new Map();
  function pinyinOf(text) {
    if (!pyCache.has(text)) {
      let p = '';
      try {
        p = self.pinyinPro.pinyin(text, { nonZh: 'consecutive' });
      } catch (e) {
        /* none */
      }
      pyCache.set(text, p);
    }
    return pyCache.get(text);
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  const len = (w) => Array.from(w).length;
  const sharesChar = (a, b) => Array.from(a).some((c) => b.includes(c));

  // ---------- audio ----------
  let audioEl = null;
  function stopAudio() {
    if (audioEl) {
      audioEl.pause();
      audioEl = null;
    }
  }

  async function speak(text) {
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
      $('audio-msg').textContent = 'Máy chưa có giọng tiếng Trung.' + (current && current.audioId ? ' Dùng nút Giọng gốc.' : '');
      return;
    }
    const voice =
      (settings.zhVoice && pool.find((v) => v.name === settings.zhVoice)) ||
      pool.find((v) => /google|natural|online/i.test(v.name)) ||
      pool[0];
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'zh-CN';
    if (voice) utter.voice = voice;
    speechSynthesis.cancel();
    speechSynthesis.speak(utter);
  }

  // The dataset's own recording of this one sentence (source A only, ~10-20 KB, needs internet).
  function playOriginal() {
    if (!current || !current.audioId) return;
    stopAudio();
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    $('audio-msg').textContent = '';
    const a = new Audio(AUDIO_BASE + current.audioId + '.mp3');
    audioEl = a;
    const fail = () => {
      $('audio-msg').textContent = 'Không phát được giọng gốc (cần có mạng).';
    };
    a.addEventListener('error', fail);
    const p = a.play();
    if (p && p.catch) p.catch(fail);
  }

  // ---------- data: words ----------
  let questionWords = []; // saved Chinese words that have a meaning: [{word, pinyin, text}]
  let hskWords = null;

  async function getIndex() {
    return (await (await fetch('../data/index.json')).json()).sources;
  }

  const sourceCache = {};
  function loadSource(k) {
    if (!sourceCache[k]) {
      sourceCache[k] = (async () => {
        const ix = (await getIndex())[k];
        const data = await (await fetch('../data/' + ix.file)).json();
        return data.items.map((it) => ({ key: k + ':' + it[0], src: k, id: it[0], level: it[1], zh: it[2], en: it[4], tokens: it[5] || [] }));
      })();
    }
    return sourceCache[k];
  }

  // Words that appear in the HSK sentences, with the first sense of their meaning (to tell real alternatives from synonyms).
  async function loadHskWords() {
    if (!hskWords) {
      hskWords = (async () => {
        const map = new Map();
        try {
          for (const it of await loadSource('A')) {
            for (const [w, g] of it.tokens) {
              if (CJK.test(w) && len(w) <= 4 && !map.has(w)) map.set(w, (g || '').split(';')[0].trim().toLowerCase());
            }
          }
        } catch (e) {
          /* the game still works with saved words only */
        }
        return map;
      })();
    }
    return hskWords;
  }

  async function loadWords() {
    const all = Object.values(await VocabStorage.getAllVocab()).filter(VocabStorage.isChinese);
    questionWords = [];
    for (const r of all) {
      const p = parseMeaning(r.meaning);
      if (p.text && r.word.trim() && len(r.word) <= 6) questionWords.push({ kind: 'word', word: r.word.trim(), pinyin: p.pinyin || pinyinOf(r.word), text: p.text });
    }
    const hsk = await loadHskWords();
    let zhs = [];
    try {
      zhs = (await loadSource('A')).map((it) => it.zh);
    } catch (e) {
      /* chars come from saved words only */
    }
    buildHomophones(all.map((r) => r.word.trim()).concat([...hsk.keys()]), zhs);
  }

  // ---------- homophones ----------
  const toneless = (t) => {
    try {
      return self.pinyinPro.pinyin(t, { toneType: 'none', type: 'array' }).join(' ');
    } catch (e) {
      return '';
    }
  };
  const toned = (t) => {
    try {
      return self.pinyinPro.pinyin(t, { type: 'array' }).join(' ');
    } catch (e) {
      return '';
    }
  };

  let homoWords = new Map(); // toneless pinyin -> words (real words: saved + HSK)
  let homoChars = new Map(); // toneless pinyin of one character -> characters
  function buildHomophones(words, sentences) {
    homoWords = new Map();
    homoChars = new Map();
    const addW = (w) => {
      const k = toneless(w);
      if (!k) return;
      if (!homoWords.has(k)) homoWords.set(k, new Set());
      homoWords.get(k).add(w);
    };
    const chars = new Set();
    for (const w of words) {
      if (CJK.test(w)) addW(w);
      for (const c of w) if (CJK.test(c)) chars.add(c);
    }
    for (const z of sentences) for (const c of z) if (CJK.test(c)) chars.add(c);
    for (const c of chars) {
      const k = toneless(c);
      if (!homoChars.has(k)) homoChars.set(k, new Set());
      homoChars.get(k).add(c);
    }
  }

  // ---------- data: sentences ----------
  let sentencePool = [];

  async function loadSentences() {
    const lv = new Set(cfg.levels);
    const lists = await Promise.all(cfg.src.map(loadSource));
    sentencePool = [].concat(...lists).filter((it) => lv.has(it.level));
  }

  // Character start positions of each token inside the sentence, or null if the tokens do not line up with the text.
  function tokenSpans(it) {
    const spans = [];
    let pos = 0;
    for (const [w] of it.tokens) {
      const i = it.zh.indexOf(w, pos);
      if (i < 0) return null;
      spans.push([i, i + w.length]);
      pos = i + w.length;
    }
    return spans;
  }

  // ---------- questions: one piece of the word/sentence is blanked out and you pick the right real character/word ----------
  // This is what a pinyin IME does: you typed the sound and must choose the right one among real homophones.
  const MASK = '＿';

  // 3 real characters that sound like c (same tone first, then other tones), or null when there are fewer than 3.
  function charCandidates(c) {
    const group = [...(homoChars.get(toneless(c)) || [])].filter((x) => x !== c);
    const t = toned(c);
    const list = shuffle(group.filter((x) => toned(x) === t)).concat(shuffle(group.filter((x) => toned(x) !== t)));
    return list.length >= 3 ? list.slice(0, 3) : null;
  }

  // 3 real words (same length) that sound like w (same tones first), or null.
  function wordCandidates(w) {
    const group = [...(homoWords.get(toneless(w)) || [])].filter((x) => x !== w && len(x) === len(w));
    const t = toned(w);
    const list = shuffle(group.filter((x) => toned(x) === t)).concat(shuffle(group.filter((x) => toned(x) !== t)));
    return list.length >= 3 ? list.slice(0, 3) : null;
  }

  function maskedAt(text, start, end) {
    return text.slice(0, start) + MASK.repeat(Math.max(1, Array.from(text.slice(start, end)).length)) + text.slice(end);
  }

  // A saved word: single character -> options are its homophones; longer word -> blank one character.
  function wordQuestion(q) {
    const chars = Array.from(q.word);
    if (chars.length === 1) {
      const c = charCandidates(q.word);
      if (!c) return null;
      return { kind: 'word', id: q.word, full: q.word, mask: '', answer: q.word, options: shuffle([q.word].concat(c)), meaning: q.text, pinyin: q.pinyin };
    }
    const pos = shuffle(chars.map((c, i) => i).filter((i) => CJK.test(chars[i]) && charCandidates(chars[i])));
    if (!pos.length) return null;
    const i = pos[0];
    return {
      kind: 'word', id: q.word, full: q.word, answer: chars[i], options: shuffle([chars[i]].concat(charCandidates(chars[i]))),
      mask: chars.map((c, j) => (j === i ? MASK : c)).join(''), meaning: q.text, pinyin: q.pinyin,
    };
  }

  // A sentence: blank one word (when real homophone words exist) or one character.
  function sentenceQuestion(it) {
    const pieces = [];
    const spans = it.tokens.length ? tokenSpans(it) : null;
    if (spans) {
      it.tokens.forEach(([w], i) => {
        if (len(w) >= 2 && CJK.test(w)) {
          const c = wordCandidates(w);
          if (c) pieces.push({ big: true, answer: w, cands: c, start: spans[i][0], end: spans[i][1] });
        }
      });
    }
    const chars = Array.from(it.zh);
    let off = 0;
    chars.forEach((c) => {
      if (CJK.test(c)) {
        const cands = charCandidates(c);
        if (cands) pieces.push({ big: false, answer: c, cands, start: off, end: off + c.length });
      }
      off += c.length;
    });
    if (!pieces.length) return null;
    const big = pieces.filter((p) => p.big);
    const p = big.length && Math.random() < 0.5 ? shuffle(big)[0] : shuffle(pieces)[0];
    return {
      kind: 'sent', key: it.key, id: it.key, full: it.zh, answer: p.answer, options: shuffle([p.answer].concat(p.cands)),
      mask: maskedAt(it.zh, p.start, p.end), meaning: it.en, pinyin: pinyinOf(it.zh), audioId: it.src === 'A' ? it.id : '',
    };
  }

  // ---------- stats ----------
  async function getStats() {
    const d = await sget([STATS_KEY, SSTATS_KEY, PAIRS_KEY]);
    return { stats: d[STATS_KEY] || {}, sstats: d[SSTATS_KEY] || {}, pairs: d[PAIRS_KEY] || {} };
  }

  let recordChain = Promise.resolve(); // writes run one after another so fast clicks cannot overwrite each other
  function record(question, chosen) {
    recordChain = recordChain.then(() => doRecord(question, chosen)).catch(() => {});
    return recordChain;
  }

  async function doRecord(question, chosen) {
    const { stats, sstats, pairs } = await getStats();
    const isWord = question.kind === 'word';
    const table = isWord ? stats : sstats;
    const id = question.id;
    const s = table[id] || { seen: 0, wrong: 0 };
    s.seen++;
    s.last = Date.now();
    if (chosen !== question.answer) {
      s.wrong++;
      const k = question.answer + '|' + chosen;
      pairs[k] = (pairs[k] || 0) + 1;
    }
    table[id] = s;
    await sset({ [STATS_KEY]: stats, [SSTATS_KEY]: sstats, [PAIRS_KEY]: pairs });
  }

  // ---------- start screen ----------
  function show(id) {
    for (const s of ['start', 'play', 'end']) $(s).hidden = s !== id;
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
        refreshInfo();
      });
      lab.append(cb, ' HSK ' + l);
      box.appendChild(lab);
    }
  }

  function diffNote() {
    return 'Một chữ (hoặc một từ) bị che thành ＿. Các lựa chọn là chữ/từ THẬT đọc giống nhau (cùng pinyin, có thể khác thanh), giống danh sách ứng viên khi bạn gõ pinyin. Hãy chọn theo nghĩa. Từ nhiều chữ sẽ bị che một chữ.';
  }

  async function refreshInfo() {
    $('diff-note').textContent = diffNote();
    $('sent-opts').hidden = cfg.kind !== 'sent';
    $('start-hint') && ($('start-hint').textContent = '');
    if (cfg.kind === 'word') {
      await loadWords();
      const n = questionWords.length;
      $('info').innerHTML = n
        ? `Bạn có <b>${n}</b> từ tiếng Trung đã lưu và có nghĩa để ra câu hỏi.` + (n < 4 ? ' (Ít từ, các lựa chọn sai sẽ lấy thêm từ danh sách HSK.)' : '')
        : 'Bạn chưa có từ tiếng Trung nào kèm nghĩa. Hãy bôi đen chữ Hán trên trang web, lưu và điền nghĩa, rồi quay lại chơi.';
      $('play-btn').disabled = !n;
    } else {
      if (!cfg.src.length || !cfg.levels.length) {
        $('info').textContent = 'Chọn ít nhất 1 nguồn và 1 cấp.';
        $('play-btn').disabled = true;
        return;
      }
      await loadSentences();
      const n = sentencePool.length;
      $('info').innerHTML = `Có <b>${n}</b> câu theo bộ lọc.`;
      $('play-btn').disabled = n < 4;
    }
  }

  async function renderStart() {
    show('start');
    $('kind').value = cfg.kind;
    $('count').value = cfg.count;
    $('srcA').checked = cfg.src.includes('A');
    $('srcB').checked = cfg.src.includes('B');
    renderLevels();
    await refreshInfo();
    const { pairs } = await getStats();
    const top = Object.entries(pairs).sort((a, b) => b[1] - a[1]).slice(0, 8);
    const box = $('confusions');
    box.innerHTML = '';
    if (!top.length) box.textContent = 'Chưa có dữ liệu. Chơi vài lượt, các cặp chữ hay nhầm sẽ hiện ở đây.';
    for (const [k, n2] of top) {
      const [a, b] = k.split('|');
      const row = document.createElement('div');
      row.className = 'conf';
      const pair = document.createElement('span');
      pair.className = 'pair';
      pair.textContent = `${a} ↔ ${b}`;
      const py = document.createElement('span');
      py.className = 'py';
      py.textContent = `${pinyinOf(a)} / ${pinyinOf(b)}`;
      const cnt = document.createElement('span');
      cnt.className = 'n';
      cnt.textContent = `${n2} lần`;
      row.append(pair, py, cnt);
      box.appendChild(row);
    }
  }

  // ---------- game ----------
  let round = [];
  let idx = 0;
  let score = 0;
  let streak = 0;
  let bestStreak = 0;
  let answered = false;
  let current = null;
  let wrongs = [];
  let autoNext = null;

  async function startGame() {
    cfg.count = Math.max(3, Math.min(50, parseInt($('count').value, 10) || 10));
    saveCfg();
    const { stats, sstats } = await getStats();
    const isWord = cfg.kind === 'word';
    if (!homoChars.size) await loadWords();
    if (!isWord) await loadSentences();
    const candidates = isWord ? questionWords : sentencePool;
    const table = isWord ? stats : sstats;
    // items you got wrong before and items not seen yet come first, with some randomness
    const ranked = candidates
      .map((q) => {
        const s = table[isWord ? q.word : q.key];
        return { q, score: Math.random() + (s && s.wrong ? 1 : 0) + (!s ? 0.5 : 0) };
      })
      .sort((a, b) => b.score - a.score)
      .map((x) => x.q);
    round = [];
    for (const q of ranked) {
      if (round.length >= cfg.count) break;
      const item = isWord ? wordQuestion(q) : sentenceQuestion(q);
      if (item) round.push(item);
    }
    if (!round.length) {
      $('info').textContent = 'Không đủ chữ đồng âm để ra câu hỏi với bộ lọc này.';
      return;
    }
    idx = 0;
    score = 0;
    streak = 0;
    bestStreak = 0;
    wrongs = [];
    show('play');
    showQuestion();
  }

  function showQuestion() {
    clearTimeout(autoNext);
    current = round[idx];
    answered = false;
    $('progress').textContent = `Câu ${idx + 1}/${round.length} · đúng ${score}`;
    $('streak').textContent = streak >= 2 ? `🔥 ${streak} liên tiếp` : '';
    $('meaning').textContent = current.meaning;
    $('mask').textContent = current.mask;
    $('mask').hidden = !current.mask;
    $('mask').className = 'mask' + (current.kind === 'sent' ? ' long' : '');
    $('py-hint').hidden = true;
    $('feedback').hidden = true;
    $('audio-msg').textContent = '';
    $('orig').hidden = !current.audioId;
    const box = $('options');
    box.innerHTML = '';
    box.className = 'options';
    current.options.forEach((w, i) => {
      const b = document.createElement('button');
      b.className = 'opt';
      b.dataset.word = w;
      const hz = document.createElement('span');
      hz.className = 'hz';
      hz.textContent = w;
      const py = document.createElement('span');
      py.className = 'opy';
      py.textContent = pinyinOf(w);
      b.append(hz, py);
      const k = document.createElement('span');
      k.className = 'key';
      k.textContent = i + 1;
      b.appendChild(k);
      b.addEventListener('click', () => choose(w));
      box.appendChild(b);
    });
    speak(current.full);
  }

  async function choose(option) {
    if (answered) return;
    answered = true;
    const ok = option === current.answer;
    for (const b of $('options').children) {
      b.disabled = true;
      if (b.dataset.word === current.answer) b.classList.add('right');
      else if (b.dataset.word === option) b.classList.add('wrong');
    }
    if (ok) {
      score++;
      streak++;
      bestStreak = Math.max(bestStreak, streak);
    } else {
      streak = 0;
      wrongs.push({ full: current.full, mask: current.mask, answer: current.answer, chosen: option, text: current.meaning });
    }
    $('progress').textContent = `Câu ${idx + 1}/${round.length} · đúng ${score}`;
    $('streak').textContent = streak >= 2 ? `🔥 ${streak} liên tiếp` : '';
    await record(current, option);

    // reveal the full word/sentence in the blank
    if (current.mask) $('mask').textContent = current.full;
    $('verdict').textContent = ok ? '✓ Đúng!' : '✗ Chưa đúng';
    $('verdict').className = 'verdict ' + (ok ? 'ok' : 'no');
    const cmp = $('compare');
    cmp.innerHTML = '';
    const col = (w, cap, cls) => {
      const d = document.createElement('div');
      d.className = 'col ' + cls;
      const big = document.createElement('div');
      big.className = 'big';
      big.textContent = w;
      const c = document.createElement('div');
      c.className = 'cap';
      c.textContent = `${cap} · ${pinyinOf(w)}`;
      d.append(big, c);
      cmp.appendChild(d);
    };
    col(current.answer, 'Đáp án', 'right');
    if (!ok) col(option, 'Bạn chọn', 'wrong');
    $('fb-info').textContent = `${current.full} — ${current.pinyin}` + (current.kind === 'word' ? ` — ${current.meaning}` : '');
    $('feedback').hidden = false;
    if (ok) autoNext = setTimeout(next, 900); // right answers move on by themselves; wrong ones wait so you can look at the difference
  }

  function next() {
    clearTimeout(autoNext);
    if (!answered) return;
    idx++;
    if (idx < round.length) showQuestion();
    else showEnd();
  }

  function showEnd() {
    show('end');
    stopAudio();
    const total = round.length;
    $('end-title').textContent = score === total ? 'Tuyệt vời! 🎉' : 'Xong một lượt';
    $('end-score').textContent = `Đúng ${score}/${total} · chuỗi đúng dài nhất ${bestStreak}.`;
    const box = $('end-wrong');
    box.innerHTML = '';
    if (wrongs.length) {
      const h = document.createElement('h2');
      h.textContent = 'Những câu nhầm';
      box.appendChild(h);
      for (const w of wrongs) {
        const row = document.createElement('div');
        row.className = 'conf';
        const pair = document.createElement('span');
        pair.className = 'pair';
        pair.textContent = `${w.answer} ↔ ${w.chosen}`;
        const py = document.createElement('span');
        py.className = 'py';
        py.textContent = `${w.full} (${w.text}) · ${pinyinOf(w.answer)} / ${pinyinOf(w.chosen)}`;
        row.append(pair, py);
        box.appendChild(row);
      }
    }
  }

  // ---------- events ----------
  $('kind').addEventListener('change', () => {
    cfg.kind = $('kind').value;
    saveCfg();
    refreshInfo();
  });
  const srcChange = () => {
    cfg.src = ['A', 'B'].filter((k) => $('src' + k).checked);
    saveCfg();
    refreshInfo();
  };
  $('srcA').addEventListener('change', srcChange);
  $('srcB').addEventListener('change', srcChange);
  $('play-btn').addEventListener('click', startGame);
  $('again').addEventListener('click', startGame);
  $('home').addEventListener('click', renderStart);
  $('quit').addEventListener('click', () => {
    clearTimeout(autoNext);
    stopAudio();
    renderStart();
  });
  $('next').addEventListener('click', next);
  $('speak').addEventListener('click', () => current && speak(current.full));
  $('orig').addEventListener('click', playOriginal);
  $('py-toggle').addEventListener('click', () => {
    if (!current) return;
    $('py-hint').textContent = current.pinyin;
    $('py-hint').hidden = !$('py-hint').hidden;
  });
  document.addEventListener('keydown', (e) => {
    if ($('play').hidden || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key >= '1' && e.key <= '4' && !answered) {
      const w = current.options[Number(e.key) - 1];
      if (w) choose(w);
    } else if (e.key === 'Enter' && answered) {
      e.preventDefault();
      next();
    } else if (e.key.toLowerCase() === 'p') speak(current.full);
    else if (e.key.toLowerCase() === 'o') playOriginal();
  });

  renderStart();
})();

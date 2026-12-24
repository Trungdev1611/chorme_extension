(function () {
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

  let cfg = { count: 10, kind: 'word', diff: 'easy', src: ['A'], levels: [1] };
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
  let distractorWords = []; // every Chinese word that may appear as a wrong option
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
    distractorWords = [...new Set(all.map((r) => r.word.trim()).concat([...(await loadHskWords()).keys()]))];
  }

  // Wrong options for a word. Easy: same length, no shared character (clearly different).
  // Mid: same length and sharing at least one character (looks similar).
  function wordDistractors(answer) {
    const L = len(answer);
    const tiers =
      cfg.diff === 'mid'
        ? [(w) => len(w) === L && sharesChar(answer, w), (w) => len(w) === L && !sharesChar(answer, w), (w) => Math.abs(len(w) - L) <= 1]
        : [(w) => len(w) === L && !sharesChar(answer, w), (w) => len(w) === L, (w) => Math.abs(len(w) - L) <= 1 && !sharesChar(answer, w)];
    const chosen = [];
    for (const ok of tiers) {
      for (const w of shuffle(distractorWords.filter((x) => x !== answer && !chosen.includes(x) && ok(x)))) {
        if (chosen.length >= 3) break;
        chosen.push(w);
      }
      if (chosen.length >= 3) break;
    }
    return chosen;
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

  // Mid level: the same sentence with ONE word swapped for a different word of the same length and a different meaning,
  // so the options differ by a single word. Needs the word tokens (source A).
  function swapVariants(it, wordMeaning) {
    const spans = it.tokens.length ? tokenSpans(it) : null;
    if (!spans) return [];
    const byLen = new Map();
    for (const [w, g] of wordMeaning) {
      const L = len(w);
      if (!byLen.has(L)) byLen.set(L, []);
      byLen.get(L).push([w, g]);
    }
    const order = shuffle(it.tokens.map((t, i) => i).filter((i) => CJK.test(it.tokens[i][0])));
    const out = [];
    const seen = new Set([it.zh]);
    for (let round = 0; round < 2 && out.length < 3; round++) { // first one swap per position, then a second try
      for (const i of order) {
        if (out.length >= 3) break;
        const [w, g0] = it.tokens[i];
        const gloss = (g0 || '').split(';')[0].trim().toLowerCase();
        for (const [r, rg] of shuffle((byLen.get(len(w)) || []).slice(0, 4000)).slice(0, 60)) {
          if (r === w || !rg || !gloss || rg === gloss || rg.includes(gloss) || gloss.includes(rg)) continue;
          const v = it.zh.slice(0, spans[i][0]) + r + it.zh.slice(spans[i][1]);
          if (seen.has(v)) continue;
          seen.add(v);
          out.push(v);
          break;
        }
      }
    }
    return out;
  }

  // Easy level (and filler): other sentences of similar length.
  function otherSentences(it, exclude) {
    const L = len(it.zh);
    const tol = Math.max(3, Math.round(L * 0.3));
    const taken = new Set(exclude);
    const out = [];
    for (const tolerance of [tol, tol * 3, 100]) {
      for (const o of shuffle(sentencePool.filter((x) => x.zh !== it.zh && !taken.has(x.zh) && Math.abs(len(x.zh) - L) <= tolerance))) {
        if (out.length >= 3) break;
        out.push(o.zh);
        taken.add(o.zh);
      }
      if (out.length >= 3) break;
    }
    return out;
  }

  async function sentenceDistractors(it) {
    let out = [];
    if (cfg.diff === 'mid') out = swapVariants(it, await loadHskWords());
    if (out.length < 3) out = out.concat(otherSentences(it, [it.zh].concat(out)).slice(0, 3 - out.length));
    return out.slice(0, 3);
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
    const id = isWord ? question.answer : question.key;
    const s = table[id] || { seen: 0, wrong: 0 };
    s.seen++;
    s.last = Date.now();
    if (chosen !== question.answer) {
      s.wrong++;
      if (isWord) {
        const k = question.answer + '|' + chosen;
        pairs[k] = (pairs[k] || 0) + 1;
      }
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
    if (cfg.kind === 'word') return cfg.diff === 'mid' ? 'Các lựa chọn sai là từ cùng độ dài và có chung ít nhất 1 chữ với đáp án (trông giống hơn).' : 'Các lựa chọn sai là từ cùng độ dài nhưng không chung chữ nào (khác hẳn).';
    return cfg.diff === 'mid'
      ? 'Các lựa chọn sai là chính câu đó nhưng đổi MỘT từ (cần nguồn A). Hãy đọc kỹ từng chữ. Thử nghiệm: hiếm khi từ thay vẫn hợp nghĩa.'
      : 'Các lựa chọn sai là những câu khác có độ dài gần giống.';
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
      const needA = cfg.diff === 'mid' && !cfg.src.includes('A');
      $('info').innerHTML = `Có <b>${n}</b> câu theo bộ lọc.` + (needA ? ' <br>Mức "Vừa" cần nguồn A để thay từ, nguồn B sẽ dùng câu khác thay thế.' : '');
      $('play-btn').disabled = n < 4;
    }
  }

  async function renderStart() {
    show('start');
    $('kind').value = cfg.kind;
    $('diff').value = cfg.diff;
    $('count').value = cfg.count;
    $('srcA').checked = cfg.src.includes('A');
    $('srcB').checked = cfg.src.includes('B');
    renderLevels();
    await refreshInfo();
    const { pairs } = await getStats();
    const top = Object.entries(pairs).sort((a, b) => b[1] - a[1]).slice(0, 8);
    const box = $('confusions');
    box.innerHTML = '';
    if (!top.length) box.textContent = 'Chưa có dữ liệu. Chơi vài lượt với chế độ Từ, các cặp chữ hay nhầm sẽ hiện ở đây.';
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
    if (!isWord) await loadSentences();
    const candidates = isWord ? questionWords : sentencePool;
    const table = isWord ? stats : sstats;
    // items you got wrong before and items not seen yet come first, with some randomness
    const picked = candidates
      .map((q) => {
        const s = table[isWord ? q.word : q.key];
        return { q, score: Math.random() + (s && s.wrong ? 1 : 0) + (!s ? 0.5 : 0) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, cfg.count)
      .map((x) => x.q);
    round = [];
    for (const q of picked) {
      if (isWord) {
        round.push({ kind: 'word', answer: q.word, speakText: q.word, meaning: q.text, pinyin: q.pinyin, options: shuffle([q.word].concat(wordDistractors(q.word))) });
      } else {
        const options = shuffle([q.zh].concat(await sentenceDistractors(q)));
        round.push({ kind: 'sent', key: q.key, answer: q.zh, speakText: q.zh, meaning: q.en, pinyin: pinyinOf(q.zh), audioId: q.src === 'A' ? q.id : '', options });
      }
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
    $('py-hint').hidden = true;
    $('feedback').hidden = true;
    $('audio-msg').textContent = '';
    $('orig').hidden = !current.audioId;
    const box = $('options');
    box.innerHTML = '';
    box.className = 'options' + (current.kind === 'sent' ? ' sent' : '');
    current.options.forEach((w, i) => {
      const b = document.createElement('button');
      b.className = 'opt';
      b.dataset.word = w;
      b.textContent = w;
      const k = document.createElement('span');
      k.className = 'key';
      k.textContent = i + 1;
      b.appendChild(k);
      b.addEventListener('click', () => choose(w));
      box.appendChild(b);
    });
    speak(current.speakText);
  }

  function diffLine(label, tokens, cls) {
    const line = document.createElement('div');
    line.className = 'sdiff';
    const l = document.createElement('span');
    l.className = 'lbl';
    l.textContent = label;
    line.appendChild(l);
    for (const t of tokens) {
      const s = document.createElement('span');
      if (t.key !== null && !t.ok) s.className = cls;
      s.textContent = t.text;
      line.appendChild(s);
    }
    return line;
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
      wrongs.push({ kind: current.kind, answer: current.answer, chosen: option, text: current.meaning });
    }
    $('progress').textContent = `Câu ${idx + 1}/${round.length} · đúng ${score}`;
    $('streak').textContent = streak >= 2 ? `🔥 ${streak} liên tiếp` : '';
    await record(current, option);

    $('verdict').textContent = ok ? '✓ Đúng!' : '✗ Chưa đúng';
    $('verdict').className = 'verdict ' + (ok ? 'ok' : 'no');
    const cmp = $('compare');
    cmp.innerHTML = '';
    if (current.kind === 'word') {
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
      $('fb-info').textContent = `${current.pinyin} — ${current.meaning}`;
    } else {
      // sentences: show exactly which characters differ between your choice and the right sentence
      cmp.style.display = 'block';
      if (ok) {
        cmp.appendChild(diffLine('Đáp án', SentDiff.diff(current.answer, current.answer, 'char').user, 'bad'));
      } else {
        const d = SentDiff.diff(option, current.answer, 'char');
        cmp.appendChild(diffLine('Bạn chọn', d.user, 'bad'));
        cmp.appendChild(diffLine('Đáp án', d.ref, 'miss'));
      }
      $('fb-info').textContent = current.pinyin;
    }
    if (current.kind === 'word') cmp.style.display = '';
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
        if (w.kind === 'word') {
          const row = document.createElement('div');
          row.className = 'conf';
          const pair = document.createElement('span');
          pair.className = 'pair';
          pair.textContent = `${w.answer} ↔ ${w.chosen}`;
          const py = document.createElement('span');
          py.className = 'py';
          py.textContent = `${pinyinOf(w.answer)} (${w.text}) / ${pinyinOf(w.chosen)}`;
          row.append(pair, py);
          box.appendChild(row);
        } else {
          const d = SentDiff.diff(w.chosen, w.answer, 'char');
          const wrap = document.createElement('div');
          wrap.className = 'conf';
          const inner = document.createElement('div');
          const meaning = document.createElement('div');
          meaning.className = 'py';
          meaning.textContent = w.text;
          inner.append(meaning, diffLine('Bạn chọn', d.user, 'bad'), diffLine('Đáp án', d.ref, 'miss'));
          wrap.appendChild(inner);
          box.appendChild(wrap);
        }
      }
    }
  }

  // ---------- events ----------
  $('kind').addEventListener('change', () => {
    cfg.kind = $('kind').value;
    saveCfg();
    refreshInfo();
  });
  $('diff').addEventListener('change', () => {
    cfg.diff = $('diff').value;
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
  $('speak').addEventListener('click', () => current && speak(current.speakText));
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
    } else if (e.key.toLowerCase() === 'p') speak(current.speakText);
    else if (e.key.toLowerCase() === 'o') playOriginal();
  });

  renderStart();
})();

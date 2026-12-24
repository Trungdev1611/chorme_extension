(function () {
  const DAY = 86400000;
  const $ = (id) => document.getElementById(id);
  const strictEl = $('strict');
  const autoEl = $('autospeak');
  const answerEl = $('answer');
  const meaningInEl = $('meaning-input');

  let queue = [];
  let includeOld = false; // true after the user asks for cards overdue by more than RECENT_DAYS days
  let current = null;
  let revealed = false;
  let busy = false;
  let settings = VocabStorage.DEFAULT_SETTINGS;
  const stats = { reviewed: 0, forgot: 0 };

  strictEl.checked = localStorage.getItem('review.strict') === '1';
  autoEl.checked = localStorage.getItem('review.autospeak') === '1';
  strictEl.addEventListener('change', () => localStorage.setItem('review.strict', strictEl.checked ? '1' : '0'));
  autoEl.addEventListener('change', () => localStorage.setItem('review.autospeak', autoEl.checked ? '1' : '0'));

  // ---------- scheduling ----------
  function startOfToday() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  // Days until the next review for a grade: 0 Forgot, 1 Hard, 2 Good, 3 Easy.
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

  // ---------- pinyin ----------
  const TONE_VOWELS = /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/i;
  const PINYIN_CHARS = /^[a-zü\sāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ'’]+$/i;
  const UMLAUT_TONES = { ǖ: 'ū', ǘ: 'ú', ǚ: 'ǔ', ǜ: 'ù', ü: 'u', v: 'u' };

  // The meaning field is "xǐ huan - v. thích": split the leading pinyin (only when it really looks like pinyin).
  function parseMeaning(meaning) {
    meaning = (meaning || '').trim().replace(/\s*-\s*$/, '');
    const idx = meaning.indexOf(' - ');
    const head = idx >= 0 ? meaning.slice(0, idx) : meaning;
    const rest = idx >= 0 ? meaning.slice(idx + 3) : '';
    if (head && PINYIN_CHARS.test(head) && TONE_VOWELS.test(head)) return { pinyin: head.trim(), text: rest.trim() };
    return { pinyin: '', text: meaning };
  }

  // Ignores tones, spaces, digits, Vietnamese diacritics; v / ü / u are the same.
  function lenientCanon(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/v/g, 'u')
      .replace(/[^a-z]/g, '');
  }

  // Keeps tones (tone marks or digits); neutral tone = no digit / 5.
  function strictCanon(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFC')
      .replace(/[ǖǘǚǜüv]/g, (c) => UMLAUT_TONES[c])
      .replace(/[\s'’5]/g, '');
  }

  function expectedPinyin(rec) {
    const P = self.pinyinPro.pinyin;
    const opt = { nonZh: 'consecutive' };
    const parsed = parseMeaning(rec.meaning);
    return {
      shown: parsed.pinyin || P(rec.word, opt),
      stored: parsed.pinyin,
      symbol: P(rec.word, opt),
      none: P(rec.word, Object.assign({ toneType: 'none' }, opt)),
      num: P(rec.word, Object.assign({ toneType: 'num' }, opt)),
      text: parsed.text
    };
  }

  // 'bad' | 'tone' (right sounds, wrong tones; only in strict mode) | 'ok'
  function checkAnswer(input, exp) {
    const user = lenientCanon(input);
    const accepted = [exp.none, exp.stored].filter(Boolean).map(lenientCanon);
    if (!user || !accepted.includes(user)) return 'bad';
    if (!strictEl.checked) return 'ok';
    const strictAccepted = [exp.symbol, exp.num, exp.stored].filter(Boolean).map(strictCanon);
    return strictAccepted.includes(strictCanon(input)) ? 'ok' : 'tone';
  }

  // ---------- meaning (loose "contains" check) ----------
  const POS_TAGS = /\b(n|v|vt|vi|adj|adv|prep|conj|pron|num|det|aux|int|mw|m|pl)\.?(?=\s|$)/gi;

  function plain(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/[^a-z0-9\u4e00-\u9fff\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // "v. thích; yêu thích" -> ["thich", "yeu thich"]. Part-of-speech tags are ignored. Accent-insensitive.
  function meaningPhrases(text) {
    return String(text || '')
      .replace(POS_TAGS, ' ')
      .split(/[,;/()\n]+|\.\s/)
      .map(plain)
      .filter((p) => p.length >= 2);
  }

  // Right if what you typed contains a saved phrase, or one of your phrases (3+ letters) is inside the saved meaning.
  function checkMeaning(input, savedText) {
    const saved = meaningPhrases(savedText);
    if (!saved.length) return null; // nothing saved to compare with
    const typed = meaningPhrases(input);
    if (!typed.length) return 'bad';
    const typedAll = ' ' + typed.join(' ') + ' ';
    const savedAll = ' ' + saved.join(' ') + ' ';
    if (saved.some((p) => typedAll.includes(' ' + p + ' '))) return 'ok';
    if (typed.some((p) => p.length >= 3 && savedAll.includes(' ' + p + ' '))) return 'ok';
    return 'bad';
  }

  // ---------- speech ----------
  async function speak(text) {
    if (!('speechSynthesis' in window)) return;
    let voices = speechSynthesis.getVoices();
    if (!voices.length) {
      voices = await new Promise((resolve) => {
        speechSynthesis.addEventListener('voiceschanged', () => resolve(speechSynthesis.getVoices()), { once: true });
        setTimeout(() => resolve(speechSynthesis.getVoices()), 1000);
      });
    }
    const zh = voices.filter((v) => v.lang.toLowerCase().startsWith('zh'));
    const exact = zh.filter((v) => v.lang.replace('_', '-').toLowerCase() === 'zh-cn');
    const pool = exact.length ? exact : zh;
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

  // ---------- hard words ----------
  const HARD_LIMIT = 10;

  // Weighted miss rate: a Quên counts 1, a Khó counts 0.5, over all reviews.
  function hardScore(srs) {
    return ((srs.lapses || 0) + 0.5 * (srs.hards || 0)) / Math.max(1, srs.reps || 0);
  }

  // Needs 3+ reviews and 2+ forgets. Leaves the list after 3 reviews in a row without forgetting, or when cleared by hand.
  function isHard(rec) {
    const s = rec.srs;
    return !!s && !s.cleared && (s.reps || 0) >= 3 && (s.lapses || 0) >= 2 && (s.streak || 0) < 3 && hardScore(s) >= 0.25;
  }

  async function getHardWords() {
    const all = Object.values(await VocabStorage.getAllVocab()).filter(VocabStorage.isChinese);
    return all.filter(isHard).sort((a, b) => hardScore(b.srs) - hardScore(a.srs)).slice(0, HARD_LIMIT);
  }

  async function showHard() {
    current = null;
    $('card').hidden = true;
    $('done').hidden = true;
    $('hard').hidden = false;
    $('progress').textContent = '';
    const words = await getHardWords();
    $('hard-note').textContent = words.length
      ? `Tối đa ${HARD_LIMIT} từ hay quên nhất. Một từ rời danh sách sau 3 lần ôn liên tiếp không quên.`
      : 'Chưa có từ nào hay quên. Một từ vào danh sách khi đã ôn từ 3 lần và quên từ 2 lần.';
    $('hard-practice').hidden = !words.length;
    const ul = $('hard-items');
    ul.innerHTML = '';
    for (const r of words) {
      const parsed = parseMeaning(r.meaning);
      const li = document.createElement('li');
      const w = document.createElement('span');
      w.className = 'hw';
      w.textContent = r.word;
      const info = document.createElement('span');
      info.className = 'hi';
      info.textContent = parsed.pinyin ? `${parsed.pinyin} - ${parsed.text}` : parsed.text || '(chưa có nghĩa)';
      const small = document.createElement('small');
      small.textContent = `quên ${r.srs.lapses} · khó ${r.srs.hards || 0} / ${r.srs.reps} lần ôn`;
      info.appendChild(small);
      const btn = document.createElement('button');
      btn.textContent = 'Bỏ khỏi danh sách';
      btn.addEventListener('click', async () => {
        await VocabStorage.saveSrs(r.word, Object.assign({}, r.srs, { cleared: true }));
        showHard();
      });
      li.append(w, info, btn);
      ul.appendChild(li);
    }
    $('hard-practice').onclick = () => {
      queue = words.slice();
      stats.reviewed = 0;
      stats.forgot = 0;
      $('hard').hidden = true;
      next();
    };
  }

  // ---------- UI ----------
  function updateProgress() {
    $('progress').textContent = queue.length ? `Còn ${queue.length} thẻ` : '';
  }

  function showCard() {
    current = queue[0];
    revealed = false;
    $('done').hidden = true;
    $('hard').hidden = true;
    $('card').hidden = false;
    $('hanzi').textContent = current.word;
    $('front').hidden = false;
    $('back').hidden = true;
    answerEl.value = '';
    meaningInEl.value = '';
    meaningInEl.focus();
    updateProgress();
  }

  function reveal() {
    if (revealed || !current) return;
    revealed = true;
    const exp = expectedPinyin(current);
    const typed = answerEl.value.trim();
    const typedMeaning = meaningInEl.value.trim();
    const rm = $('result-meaning');
    const rp = $('result-pinyin');
    rm.className = 'result';
    rm.textContent = '';
    rp.className = 'result';
    rp.textContent = '';
    if (typedMeaning) {
      const m = checkMeaning(typedMeaning, exp.text);
      if (m) {
        rm.className = 'result ' + (m === 'ok' ? 'ok' : 'bad');
        rm.textContent = m === 'ok' ? '✓ Nghĩa đúng' : `✗ Nghĩa chưa khớp (bạn gõ: ${typedMeaning})`;
      }
    }
    if (typed) {
      const r = checkAnswer(typed, exp);
      rp.className = 'result ' + (r === 'ok' ? 'ok' : r === 'tone' ? 'part' : 'bad');
      rp.textContent =
        r === 'ok' ? '✓ Pinyin đúng' : r === 'tone' ? '≈ Pinyin đúng âm, sai thanh điệu' : `✗ Pinyin chưa đúng (bạn gõ: ${typed})`;
    }
    $('pinyin').textContent = exp.shown;
    $('meaning').textContent = exp.text || (exp.stored ? '(chưa có nghĩa)' : (current.meaning || '').trim() || '(chưa có nghĩa)');

    const gradesEl = $('grades');
    gradesEl.innerHTML = '';
    ['Quên', 'Khó', 'Được', 'Dễ'].forEach((label, g) => {
      const b = document.createElement('button');
      b.className = 'g' + g;
      b.innerHTML = `<span>${g + 1}. ${label}</span><small>${fmtDays(nextInterval(current.srs, g))}</small>`;
      b.addEventListener('click', () => grade(g));
      gradesEl.appendChild(b);
    });

    $('front').hidden = true;
    $('back').hidden = false;
    answerEl.blur();
    meaningInEl.blur();
    if (autoEl.checked) speak(current.word);
  }

  async function grade(g) {
    if (!revealed || !current || busy) return;
    busy = true;
    const rec = current;
    const before = rec.srs;
    const iv = nextInterval(before, g);
    const srs = {
      interval: iv,
      nextReview: g === 0 ? Date.now() : startOfToday() + iv * DAY,
      lapses: ((before && before.lapses) || 0) + (g === 0 ? 1 : 0),
      hards: ((before && before.hards) || 0) + (g === 1 ? 1 : 0),
      reps: ((before && before.reps) || 0) + 1,
      streak: g === 0 ? 0 : ((before && before.streak) || 0) + 1, // reviews in a row without forgetting
      cleared: g === 0 ? false : !!(before && before.cleared), // forgetting again puts a cleared word back
      last: Date.now()
    };
    await VocabStorage.saveSrs(rec.word, srs);
    rec.srs = srs;
    if (!before) await VocabStorage.updateReviewDay((cur) => ({ count: (cur.count || 0) + 1 }));
    stats.reviewed++;
    if (g === 0) stats.forgot++;
    queue.shift();
    if (g === 0) queue.splice(Math.min(3, queue.length), 0, rec); // see it again in a few cards
    busy = false;
    next();
  }

  function next() {
    if (queue.length) showCard();
    else showDone();
  }

  async function showDone() {
    current = null;
    $('card').hidden = true;
    $('done').hidden = false;
    $('progress').textContent = '';
    const state = await VocabStorage.getReviewState();

    if (!state.total) {
      $('done-title').textContent = 'Chưa có từ tiếng Trung nào';
      $('done-stats').textContent = 'Hãy bôi đen chữ Hán trên trang web và thêm vào Extension Vocab.';
    } else if (stats.reviewed) {
      $('done-title').textContent = 'Xong rồi! 🎉';
      $('done-stats').textContent = `Đã ôn ${stats.reviewed} lượt, quên ${stats.forgot}.`;
    } else {
      $('done-title').textContent = 'Hôm nay không còn thẻ nào';
      $('done-stats').textContent = 'Quay lại sau nhé.';
    }

    const actions = $('done-actions');
    actions.innerHTML = '';
    if (state.dueOld.length && !includeOld) {
      const ob = document.createElement('button');
      ob.className = 'primary';
      ob.style.marginRight = '8px';
      ob.textContent = `Ôn thêm ${state.dueOld.length} thẻ cũ (quá hạn hơn ${VocabStorage.RECENT_DAYS} ngày)`;
      ob.addEventListener('click', () => {
        includeOld = true;
        start();
      });
      actions.appendChild(ob);
    }
    if (state.fresh.length) {
      const more = Math.min(VocabStorage.NEW_PER_DAY, state.fresh.length);
      const b = document.createElement('button');
      b.className = 'primary';
      b.textContent = `Học thêm ${more} từ mới (còn ${state.fresh.length} từ chưa học)`;
      b.addEventListener('click', async () => {
        await VocabStorage.updateReviewDay((cur) => ({ extra: (cur.extra || 0) + VocabStorage.NEW_PER_DAY }));
        start();
      });
      actions.appendChild(b);
    }

    const hardCount = (await getHardWords()).length;
    if (hardCount) {
      const hb = document.createElement('button');
      hb.textContent = `Xem ${hardCount} từ hay quên`;
      hb.style.marginLeft = '8px';
      hb.addEventListener('click', showHard);
      actions.appendChild(hb);
    }
  }

  async function start() {
    settings = await VocabStorage.getSettings();
    const state = await VocabStorage.getReviewState();
    queue = (includeOld ? state.due : state.dueRecent).concat(state.freshToday);
    next();
  }

  // ---------- events ----------
  $('reveal').addEventListener('click', reveal);
  $('hard-btn').addEventListener('click', showHard);
  $('hard-back').addEventListener('click', () => {
    $('hard').hidden = true;
    start();
  });
  $('speak').addEventListener('click', () => current && speak(current.word));
  document.addEventListener('keydown', (e) => {
    if (!current || busy || e.ctrlKey || e.altKey || e.metaKey) return;
    if (!revealed) {
      if (e.key === 'Enter') {
        e.preventDefault();
        reveal();
      }
      return;
    }
    if (e.key >= '1' && e.key <= '4') grade(Number(e.key) - 1);
    else if (e.key.toLowerCase() === 'p') speak(current.word);
  });

  start();
})();

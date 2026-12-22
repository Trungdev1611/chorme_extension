(function () {
  const HIGHLIGHT_CLASS = 'vocab-highlight-ext';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT']);

  let vocabMap = {}; // wordLower -> record
  let regex = null;
  let settings = VocabStorage.DEFAULT_SETTINGS;
  let scheduled = false;

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function buildRegex(words) {
    if (!words.length) return null;
    const sorted = [...words].sort((a, b) => b.length - a.length);
    // \b only works next to [A-Za-z0-9_]. Use it for edges that are Latin/digit (same behaviour as before),
    // and skip it for edges that are CJK, otherwise Chinese words can never match.
    const isWordChar = (ch) => /\w/.test(ch);
    const pattern = sorted
      .map((w) => {
        const head = isWordChar(w[0]) ? '\\b' : '';
        const tail = isWordChar(w[w.length - 1]) ? '\\b' : '';
        return head + escapeRegExp(w) + tail;
      })
      .join('|');
    return new RegExp(`(${pattern})`, 'gi');
  }

  function isDomainDisabled() {
    const host = location.hostname;
    return (settings.disabledDomains || []).some((d) => d && host.includes(d.trim()));
  }

  function shouldSkip(node) {
    let el = node.parentElement;
    while (el) {
      if (SKIP_TAGS.has(el.tagName)) return true;
      if (el.classList && el.classList.contains(HIGHLIGHT_CLASS)) return true;
      if (el.isContentEditable) return true;
      el = el.parentElement;
    }
    return false;
  }

  function highlightRoot(root) {
    if (!root || !regex || isDomainDisabled()) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (shouldSkip(node)) return NodeFilter.FILTER_REJECT;
        regex.lastIndex = 0;
        return regex.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });

    const targets = [];
    let n;
    while ((n = walker.nextNode())) targets.push(n);

    for (const textNode of targets) {
      const text = textNode.nodeValue;
      regex.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let lastIndex = 0;
      let match;
      let matched = false;

      while ((match = regex.exec(text))) {
        matched = true;
        const full = match[0];
        const start = match.index;
        if (start > lastIndex) frag.appendChild(document.createTextNode(text.slice(lastIndex, start)));

        const mark = document.createElement('mark');
        mark.className = HIGHLIGHT_CLASS;
        mark.style.backgroundColor = settings.highlightColor;
        mark.textContent = full;
        const record = vocabMap[full.toLowerCase()];
        if (record && record.meaning) mark.title = record.meaning;
        frag.appendChild(mark);

        lastIndex = start + full.length;
        if (match.index === regex.lastIndex) regex.lastIndex++;
      }

      if (matched) {
        if (lastIndex < text.length) frag.appendChild(document.createTextNode(text.slice(lastIndex)));
        textNode.parentNode.replaceChild(frag, textNode);
      }
    }
  }

  // Roots waiting to be scanned. Remember every one: on busy pages (Gemini, ChatGPT...) a small mutation
  // is often already queued, and a later full-page rescan (e.g. after saving a word) must not be dropped.
  const pendingRoots = new Set();

  function scheduleHighlight(root) {
    pendingRoots.add(root || document.body);
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      const roots = [...pendingRoots];
      pendingRoots.clear();
      if (roots.includes(document.body)) {
        highlightRoot(document.body);
        return;
      }
      for (const r of roots) if (r.isConnected) highlightRoot(r);
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 1000 });
    } else {
      setTimeout(run, 200);
    }
  }

  async function refreshVocab() {
    settings = await VocabStorage.getSettings();
    vocabMap = await VocabStorage.getAllVocab();
    regex = buildRegex(Object.keys(vocabMap));
  }

  async function init() {
    await refreshVocab();
    if (!regex || isDomainDisabled()) return;

    scheduleHighlight(document.body);

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        // Streaming pages (Gemini, ChatGPT) append text to an existing text node instead of adding nodes.
        if (m.type === 'characterData') {
          if (m.target.parentElement) scheduleHighlight(m.target.parentElement);
          continue;
        }
        for (const node of m.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            scheduleHighlight(node);
          } else if (node.nodeType === Node.TEXT_NODE && node.parentElement) {
            scheduleHighlight(node.parentElement);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  chrome.storage.onChanged.addListener(async (changes, area) => {
    const relevant =
      (area === 'local' && VocabStorage.isVocabChange(changes)) || (area === 'sync' && changes.settings);
    if (!relevant) return;
    await refreshVocab();
    if (regex && !isDomainDisabled()) scheduleHighlight(document.body);
  });

  // ---- Pronunciation (Web Speech API, uses the voices installed in Chrome / Windows) ----
  const CJK_RE = /[\u4e00-\u9fff]/;
  let toastHost = null;

  function showToast(text, bg) {
    if (toastHost) toastHost.remove();
    toastHost = document.createElement('div');
    toastHost.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;pointer-events:none;';
    const box = document.createElement('div');
    box.style.cssText =
      'max-width:320px;padding:8px 12px;background:' + (bg || '#b26a00') + ';color:#fff;border-radius:6px;font:13px/1.4 system-ui,sans-serif';
    box.textContent = text;
    toastHost.attachShadow({ mode: 'open' }).appendChild(box);
    document.documentElement.appendChild(toastHost);
    setTimeout(() => {
      if (toastHost) toastHost.remove();
      toastHost = null;
    }, 5000);
  }

  // Chrome often returns an empty voice list on the first call, so wait briefly for it to load.
  function loadVoices() {
    return new Promise((resolve) => {
      const have = speechSynthesis.getVoices();
      if (have.length) return resolve(have);
      const done = () => resolve(speechSynthesis.getVoices());
      speechSynthesis.addEventListener('voiceschanged', done, { once: true });
      setTimeout(done, 1000);
    });
  }

  async function speak(text) {
    text = (text || '').trim();
    if (!text || !('speechSynthesis' in window)) return;
    const chinese = CJK_RE.test(text);
    const lang = chinese ? 'zh-CN' : 'en-US';
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = lang;
    const voices = await loadVoices();
    const sameLang = voices.filter((v) => v.lang.toLowerCase().startsWith(lang.slice(0, 2)));
    const exact = sameLang.filter((v) => v.lang.replace('_', '-').toLowerCase() === lang.toLowerCase());
    const pool = exact.length ? exact : sameLang;
    // Chinese: the voice picked in Options, else prefer better-sounding Google / Online / Natural voices.
    const chosen = chinese && settings.zhVoice ? pool.find((v) => v.name === settings.zhVoice) : null;
    const voice = chosen || (chinese && pool.find((v) => /google|natural|online/i.test(v.name))) || pool[0];
    if (voice) utter.voice = voice;
    else if (chinese) {
      return showToast(
        'Máy chưa có giọng đọc tiếng Trung. Windows: Settings > Time & Language > Language > thêm Chinese (Simplified), cài Speech.'
      );
    }
    showToast('🔊 Giọng: ' + (voice ? voice.name + ' (' + voice.lang + ')' : 'mặc định của trình duyệt'), '#2d7ff9');
    speechSynthesis.cancel();
    speechSynthesis.speak(utter);
  }

  // The sentence around a highlighted word: cut at 。！？!?.; or a line break on both sides.
  function sentenceAround(mark) {
    const block = mark.closest('p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,div') || mark.parentElement;
    if (!block) return mark.textContent;
    const before = document.createRange();
    before.selectNodeContents(block);
    before.setEndBefore(mark);
    const after = document.createRange();
    after.selectNodeContents(block);
    after.setStartAfter(mark);
    const END = /[。！？；!?;.\n]/;
    const b = before.toString();
    let i = b.length - 1;
    while (i >= 0 && !END.test(b[i])) i--;
    const a = after.toString();
    let j = 0;
    while (j < a.length && !END.test(a[j])) j++;
    return (b.slice(i + 1) + mark.textContent + a.slice(0, j + 1)).trim();
  }

  // Hotkey: select text, press Alt+X to hear it.
  document.addEventListener(
    'keydown',
    (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.code !== 'KeyX') return;
      const text = String(window.getSelection() || '').trim();
      if (!text) return;
      e.preventDefault();
      speak(text);
    },
    true
  );

  // ---- Non-modal "add word" panel (Shadow DOM so page CSS can't break it) ----
  let panelHost = null;

  function closePanel() {
    if (panelHost) panelHost.remove();
    panelHost = null;
  }

  // Bounding rect of the current selection (or the focused input), in viewport coordinates.
  function getSelectionRect() {
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      const r = active.getBoundingClientRect();
      if (r.width || r.height) return r;
    }
    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (r.width || r.height) return r;
    }
    return null;
  }

  // Put the panel just under the selected word; flip above if there is no room; fall back to top-right.
  function positionPanel(host, rect) {
    const GAP = 8;
    const MARGIN = 8;
    const doc = document.documentElement;
    if (!rect) {
      host.style.position = 'fixed';
      host.style.top = '16px';
      host.style.right = '16px';
      return;
    }
    host.style.position = 'absolute';
    const width = host.offsetWidth;
    const height = host.offsetHeight;
    const scrollX = window.pageXOffset;
    const scrollY = window.pageYOffset;
    const maxLeft = Math.max(MARGIN, doc.clientWidth - width - MARGIN);
    const left = Math.min(Math.max(rect.left, MARGIN), maxLeft);
    const fitsBelow = rect.bottom + GAP + height <= window.innerHeight;
    const top = fitsBelow ? rect.bottom + GAP : Math.max(MARGIN, rect.top - GAP - height);
    host.style.left = left + scrollX + 'px';
    host.style.top = top + scrollY + 'px';
  }

  // Keep the page in sync after an edit/delete without a full re-scan.
  function marksFor(key) {
    return [...document.querySelectorAll('.' + HIGHLIGHT_CLASS)].filter((m) => m.textContent.toLowerCase() === key);
  }
  function applyEditToPage(key, meaning) {
    for (const m of marksFor(key)) {
      if (meaning) m.title = meaning;
      else m.removeAttribute('title');
    }
  }
  function removeFromPage(key) {
    // update the local list first, otherwise the page observer would re-highlight the restored text immediately
    delete vocabMap[key];
    regex = buildRegex(Object.keys(vocabMap));
    for (const m of marksFor(key)) m.replaceWith(document.createTextNode(m.textContent));
  }

  // `existing` = the saved record when editing a word that is already in the vocab list.
  function showAddPanel(word, sourceUrl, anchorRect, existing) {
    closePanel();
    const editing = !!existing;
    panelHost = document.createElement('div');
    panelHost.style.cssText = 'all:initial;position:absolute;top:0;left:0;z-index:2147483647;';
    const root = panelHost.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        .box{width:300px;box-sizing:border-box;padding:12px;background:#fff;color:#222;border:1px solid #ccc;
          border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.25);font:13px system-ui,sans-serif}
        .title{font-weight:600;margin-bottom:8px}
        label{display:block;font-size:12px;color:#555;margin:6px 0 2px}
        input,textarea{width:100%;box-sizing:border-box;padding:6px;border:1px solid #bbb;border-radius:4px;
          font:13px system-ui,sans-serif;color:#222;background:#fff}
        textarea{resize:vertical;min-height:60px}
        .row{display:flex;gap:6px;justify-content:flex-end;margin-top:10px}
        button{padding:6px 12px;border:1px solid #bbb;border-radius:4px;background:#f5f5f5;color:#222;cursor:pointer;font:13px system-ui,sans-serif}
        button.primary{background:#2d7ff9;border-color:#2d7ff9;color:#fff}
        .msg{margin-top:8px;font-size:12px}
        .ok{color:#2e7d32}.err{color:#c62828}.warn{color:#b26a00}
        .hint{font-size:11px;color:#888;margin-top:6px}
      </style>
      <div class="box">
        <div class="title">${editing ? 'Sửa từ đã lưu' : 'Thêm vào Extension Vocab'}</div>
        <label>Từ <button id="spk" type="button" title="Đọc (nội dung ô Từ)" style="padding:0 6px;margin-left:4px">🔊</button></label>
        <input id="w" type="text" />
        <label>Nghĩa</label>
        <textarea id="m" placeholder="Dán nghĩa vào đây (bạn có thể chuyển tab để copy)"></textarea>
        <div class="row">${editing ? '<button id="del" style="margin-right:auto;color:#c62828">Xoá từ</button>' : ''}<button id="cancel">Huỷ</button><button id="save" class="primary">Lưu</button></div>
        <div id="msg" class="msg"></div>
        <div class="hint">Enter: lưu · Shift+Enter: xuống dòng · Esc: huỷ</div>
      </div>`;

    const $ = (id) => root.getElementById(id);
    const wordEl = $('w');
    const meaningEl = $('m');
    const msgEl = $('msg');
    wordEl.value = word;
    if (editing) meaningEl.value = existing.meaning || '';

    // Chinese word with no meaning yet: prefill the pinyin (computed by the background worker, offline).
    let prefill = '';
    if (CJK_RE.test(word) && !meaningEl.value) {
      try {
        chrome.runtime.sendMessage({ type: 'PINYIN', text: word }, (res) => {
          if (chrome.runtime.lastError || !res || !res.pinyin || meaningEl.value) return; // user already typing
          prefill = res.pinyin + ' - ';
          meaningEl.value = prefill;
          meaningEl.setSelectionRange(prefill.length, prefill.length);
        });
      } catch (err) {
        /* extension reloaded: panel still works without pinyin */
      }
    }

    // Keep keystrokes away from page shortcuts.
    for (const type of ['keydown', 'keyup', 'keypress']) {
      panelHost.addEventListener(type, (e) => e.stopPropagation());
    }

    function setMsg(text, cls) {
      msgEl.textContent = text;
      msgEl.className = 'msg ' + (cls || '');
    }

    async function save() {
      const w = wordEl.value.trim();
      if (!w) return setMsg('Từ không được để trống.', 'err');
      try {
        let meaning = meaningEl.value.trim();
        // only the prefilled pinyin was left: drop the dangling " -"
        if (prefill && meaning === prefill.trim()) meaning = prefill.replace(/\s*-\s*$/, '');
        await VocabStorage.saveVocab({
          word: w,
          meaning,
          // when editing, keep the original note, source page and created date
          note: editing ? existing.note : '',
          sourceUrl: editing ? existing.sourceUrl || sourceUrl : sourceUrl,
          createdAt: editing ? existing.createdAt : undefined
        });
        if (editing) {
          const oldKey = existing.word.trim().toLowerCase();
          if (w.toLowerCase() !== oldKey) {
            await VocabStorage.deleteVocab(existing.word); // renamed: drop the old entry
            removeFromPage(oldKey);
          } else {
            applyEditToPage(oldKey, meaning);
          }
        }
      } catch (err) {
        const text = String((err && err.message) || err);
        return setMsg(/quota/i.test(text) ? 'Hết dung lượng. Hãy xuất JSON rồi xoá bớt từ.' : 'Lỗi: ' + text, 'err');
      }
      const usage = await VocabStorage.getUsage();
      if (usage.warn) {
        setMsg(`Đã lưu. Bộ nhớ ${Math.round(usage.ratio * 100)}%, hãy xuất JSON sao lưu.`, 'warn');
        setTimeout(closePanel, 2500);
      } else {
        setMsg('Đã lưu.', 'ok');
        setTimeout(closePanel, 700);
      }
    }

    $('spk').addEventListener('click', () => speak(wordEl.value));
    $('save').addEventListener('click', save);
    $('cancel').addEventListener('click', closePanel);
    if (editing) {
      $('del').addEventListener('click', async () => {
        if (!confirm(`Xoá từ "${existing.word}" khỏi danh sách?`)) return;
        try {
          await VocabStorage.deleteVocab(existing.word);
        } catch (err) {
          return setMsg('Lỗi: ' + String((err && err.message) || err), 'err');
        }
        removeFromPage(existing.word.trim().toLowerCase());
        closePanel();
      });
    }
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closePanel();
      else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        save();
      }
    });

    document.documentElement.appendChild(panelHost);
    positionPanel(panelHost, anchorRect);
    meaningEl.focus({ preventScroll: true });
  }

  // Click a saved (highlighted) word to edit it. Ignored while selecting text and inside links/buttons/inputs,
  // so normal navigation and text selection are not disturbed.
  // Find the saved word under the pointer. Normally that is the clicked element; but on some pages the text has
  // pointer-events:none or an overlay sits on top (so the click never reaches the <mark>), so fall back to
  // checking where the click landed against each mark's on-screen rectangles.
  function markAtPoint(e) {
    const direct = e.target && e.target.closest && e.target.closest('.' + HIGHLIGHT_CLASS);
    if (direct) return direct;
    for (const m of document.querySelectorAll('.' + HIGHLIGHT_CLASS)) {
      for (const r of m.getClientRects()) {
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return m;
      }
    }
    return null;
  }

  // Capture phase, so a page that stops click propagation can't swallow it.
  document.addEventListener(
    'click',
    (e) => {
      if (e.button !== 0 || (panelHost && e.composedPath().includes(panelHost))) return;
      const mark = markAtPoint(e);
      if (!mark) return;
      // Alt+click: read the word; Ctrl+Alt+click: read the whole sentence. Does not open the edit panel.
      // (Shift is avoided on purpose: Yomitan uses it, and Shift+click also selects text.)
      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        speak(e.ctrlKey ? sentenceAround(mark) : mark.textContent);
        return;
      }
      if (mark.closest('a[href], button, input, textarea, select, [contenteditable="true"]')) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && String(sel).trim()) return;
      const record = vocabMap[mark.textContent.trim().toLowerCase()];
      if (!record) return;
      showAddPanel(record.word, location.href, mark.getBoundingClientRect(), record);
    },
    true
  );

  // ---- Hover tooltip for pages that block the native one ----
  // The native `title` tooltip needs the pointer to hit the <mark>. When an overlay / pointer-events:none covers the
  // text it never shows, so in that case (and only then, to avoid a double tooltip) show our own near the word.
  let tipHost = null;
  let tipMark = null;
  let hoverQueued = false;

  function hideTip() {
    if (tipHost) tipHost.remove();
    tipHost = null;
    tipMark = null;
  }

  function showTip(mark, record) {
    if (tipMark === mark && tipHost) return;
    hideTip();
    tipMark = mark;
    tipHost = document.createElement('div');
    tipHost.style.cssText = 'all:initial;position:fixed;z-index:2147483647;pointer-events:none;';
    const root = tipHost.attachShadow({ mode: 'open' });
    const box = document.createElement('div');
    box.style.cssText =
      'max-width:320px;padding:6px 10px;background:#222;color:#fff;border-radius:6px;box-shadow:0 2px 10px rgba(0,0,0,.35);' +
      'font:13px/1.4 system-ui,sans-serif;white-space:pre-wrap;word-break:break-word';
    box.textContent = record.meaning || '(chưa có nghĩa, bấm để thêm)';
    root.appendChild(box);
    document.documentElement.appendChild(tipHost);
    const r = mark.getBoundingClientRect();
    const h = tipHost.offsetHeight;
    const w = tipHost.offsetWidth;
    const below = r.bottom + 6 + h <= window.innerHeight;
    tipHost.style.top = (below ? r.bottom + 6 : Math.max(4, r.top - 6 - h)) + 'px';
    tipHost.style.left = Math.min(Math.max(4, r.left), Math.max(4, document.documentElement.clientWidth - w - 4)) + 'px';
  }

  document.addEventListener(
    'mousemove',
    (e) => {
      if (hoverQueued) return;
      hoverQueued = true;
      requestAnimationFrame(() => {
        hoverQueued = false;
        // native tooltip works when the pointer really is on a mark; only step in when something blocks it
        if (e.target && e.target.closest && e.target.closest('.' + HIGHLIGHT_CLASS)) return hideTip();
        const mark = document.querySelector('.' + HIGHLIGHT_CLASS) ? markAtPoint(e) : null;
        const record = mark && vocabMap[mark.textContent.trim().toLowerCase()];
        if (mark && record && !(panelHost && panelHost.isConnected)) showTip(mark, record);
        else hideTip();
      });
    },
    { capture: true, passive: true }
  );
  window.addEventListener('scroll', hideTip, { capture: true, passive: true });

  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'SHOW_ADD_PANEL') {
      showAddPanel(message.word, message.sourceUrl || location.href, getSelectionRect());
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

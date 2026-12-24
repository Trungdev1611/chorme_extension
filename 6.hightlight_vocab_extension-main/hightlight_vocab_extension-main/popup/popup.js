const listEl = document.getElementById('vocab-list');
const emptyState = document.getElementById('empty-state');
const searchEl = document.getElementById('search');
const exportBtn = document.getElementById('export-btn');
const clearBtn = document.getElementById('clear-btn');
const optionsLink = document.getElementById('options-link');
const importBtn = document.getElementById('import-btn');
const importFile = document.getElementById('import-file');
const quotaEl = document.getElementById('quota-warning');
const countEl = document.getElementById('count');
const reviewBtn = document.getElementById('review-btn');

let vocabEntries = [];

function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Reads a Chinese word with the voice chosen in options (same rules as the review page).
async function speakChinese(text) {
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

// Big view of a word so the strokes are readable. Click anywhere / Esc / ✕ closes it.
const zoomEl = document.getElementById('zoom');
const zoomWordEl = document.getElementById('zoom-word');
const zoomMeaningEl = document.getElementById('zoom-meaning');

function openZoom(entry) {
  const n = Math.max(1, Array.from(entry.word).length);
  // ~290px usable width: 1-2 chars very large, long phrases shrink and wrap
  zoomWordEl.style.fontSize = Math.max(28, Math.min(140, Math.floor(290 / Math.min(n, 8)))) + 'px';
  zoomWordEl.textContent = entry.word;
  zoomMeaningEl.textContent = entry.meaning || '';
  document.getElementById('zoom-speak').onclick = () => speakChinese(entry.word);
  document.body.classList.add('zoomed');
  zoomEl.hidden = false;
}

function closeZoom() {
  zoomEl.hidden = true;
  document.body.classList.remove('zoomed');
}

document.getElementById('zoom-close').addEventListener('click', closeZoom);
zoomEl.addEventListener('click', (e) => {
  if (e.target === zoomEl || e.target === zoomWordEl || e.target === zoomMeaningEl) closeZoom();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !zoomEl.hidden) closeZoom();
});

function render(filter = '') {
  const q = filter.trim().toLowerCase();
  const filtered = vocabEntries.filter(
    (e) => !q || e.word.toLowerCase().includes(q) || (e.meaning || '').toLowerCase().includes(q)
  );

  listEl.innerHTML = '';
  emptyState.hidden = vocabEntries.length > 0;
  countEl.textContent = q
    ? `(${filtered.length}/${vocabEntries.length} từ)`
    : `(${vocabEntries.length} từ)`;

  for (const entry of filtered) {
    const li = document.createElement('li');
    li.className = 'vocab-item';

    const info = document.createElement('div');
    info.className = 'vocab-info';

    const wordEl = document.createElement('strong');
    wordEl.textContent = entry.word;

    const meaningEl = document.createElement('div');
    meaningEl.className = 'meaning';
    meaningEl.textContent = entry.meaning || '(chưa có nghĩa)';

    const dateEl = document.createElement('span');
    dateEl.className = 'date';
    dateEl.textContent = formatDate(entry.createdAt);

    const wordRow = document.createElement('div');
    wordRow.className = 'word-row';
    const wordWrap = document.createElement('span');
    wordWrap.className = 'word-wrap';
    wordWrap.appendChild(wordEl);
    if (VocabStorage.isChinese(entry)) {
      const spk = document.createElement('button');
      spk.className = 'speak-btn';
      spk.textContent = '🔊';
      spk.title = 'Nghe phát âm';
      spk.addEventListener('click', () => speakChinese(entry.word));
      wordWrap.appendChild(spk);
      const zoomBtn = document.createElement('button');
      zoomBtn.className = 'speak-btn';
      zoomBtn.textContent = '🔍';
      zoomBtn.title = 'Phóng to chữ';
      zoomBtn.addEventListener('click', () => openZoom(entry));
      wordWrap.appendChild(zoomBtn);
    }
    wordRow.appendChild(wordWrap);
    wordRow.appendChild(dateEl);

    info.appendChild(wordRow);
    info.appendChild(meaningEl);

    const delBtn = document.createElement('button');
    delBtn.textContent = 'Xoá';
    delBtn.className = 'delete-btn';
    delBtn.addEventListener('click', async () => {
      await VocabStorage.deleteVocab(entry.word);
      await loadAndRender();
    });

    li.appendChild(info);
    li.appendChild(delBtn);
    listEl.appendChild(li);
  }
}

async function loadAndRender() {
  const map = await VocabStorage.getAllVocab();
  vocabEntries = Object.values(map).sort((a, b) => b.createdAt - a.createdAt);
  render(searchEl.value);
  updateReviewButton();

  const usage = await VocabStorage.getUsage();
  quotaEl.hidden = !usage.warn;
  if (usage.warn) {
    quotaEl.textContent = `Đã dùng ${Math.round(usage.ratio * 100)}% bộ nhớ. Hãy bấm "Xuất JSON" để sao lưu.`;
  }
}

async function updateReviewButton() {
  const st = await VocabStorage.getReviewState();
  const n = st.count;
  reviewBtn.textContent = n ? `Học ngay ${n} thẻ` : 'Ôn tập tiếng Trung';
  reviewBtn.disabled = !st.total;
  reviewBtn.title = st.total ? '' : 'Chưa có từ tiếng Trung nào';
}

document.getElementById('game-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('game/game.html') });
  window.close();
});

document.getElementById('stats-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('stats/stats.html') });
  window.close();
});

document.getElementById('sent-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('sentences/sentences.html') });
  window.close();
});

reviewBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('review/review.html') });
  window.close();
});

searchEl.addEventListener('input', () => render(searchEl.value));

exportBtn.addEventListener('click', async () => {
  const map = await VocabStorage.getAllVocab();
  const blob = new Blob([JSON.stringify(Object.values(map), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'extension-vocab.json';
  a.click();
  URL.revokeObjectURL(url);
});

importBtn.addEventListener('click', () => importFile.click());

importFile.addEventListener('change', async () => {
  const file = importFile.files[0];
  importFile.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : Object.values(data.words || {});
    const n = await VocabStorage.importList(list);
    alert(`Đã nhập ${n} từ.`);
    await loadAndRender();
  } catch (e) {
    alert('File JSON không hợp lệ: ' + e.message);
  }
});

clearBtn.addEventListener('click', async () => {
  if (!confirm('Xoá toàn bộ từ vựng đã lưu? Hành động này không thể hoàn tác.')) return;
  await VocabStorage.clearAllVocab();
  await loadAndRender();
});

optionsLink.addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && VocabStorage.isVocabChange(changes)) loadAndRender();
});

loadAndRender();

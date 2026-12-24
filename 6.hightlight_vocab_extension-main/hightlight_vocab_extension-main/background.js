// lib/config.js holds a private GitHub token and is not in git, so a fresh clone does not have it.
// Without it the extension still works; the Gist is then set in the options page instead.
try {
  importScripts('lib/config.js');
} catch (e) {
  /* no default Gist config */
}
importScripts('lib/storage.js', 'lib/gist-sync.js', 'lib/pinyin-pro.js');

// Pinyin is computed here (not in the content script) so the 300 KB library is not injected into every web page.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'PINYIN') return;
  try {
    const text = String(message.text || '').slice(0, 200);
    sendResponse({ pinyin: self.pinyinPro.pinyin(text, { nonZh: 'consecutive' }) });
  } catch (e) {
    sendResponse({ pinyin: '' });
  }
});

const MENU_ID = 'add-to-extension-vocab';

const ALARM_PUSH = 'vocab-push';
const ALARM_PERIODIC = 'vocab-periodic';

function runSync() {
  return GistSync.sync().catch(() => {
    /* error is recorded in syncStatus and shown in options */
  });
}

function setupAlarms() {
  chrome.alarms.create(ALARM_PERIODIC, { delayInMinutes: 1, periodInMinutes: 15 });
}

// Badge on the toolbar icon = number of Chinese cards to study right now (recent due + new words for today).
async function updateBadge() {
  try {
    const n = (await VocabStorage.getReviewState()).count;
    await chrome.action.setBadgeText({ text: n ? (n > 99 ? '99+' : String(n)) : '' });
    if (n) await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  } catch (e) {
    /* storage not ready; the next trigger will retry */
  }
}

let badgeTimer = null;
function scheduleBadge() {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(updateBadge, 500); // many writes in a row (a review session) = one update
}

async function boot() {
  try {
    await VocabStorage.migrateFromSync();
  } catch (e) {
    /* retried on next start */
  }
  setupAlarms();
  updateBadge();
  runSync().then(updateBadge); // sync may bring in words/progress from the other machine
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: MENU_ID,
    title: 'Thêm vào Extension Vocab',
    contexts: ['selection']
  });
  boot();
});

chrome.runtime.onStartup.addListener(boot);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_PUSH || alarm.name === ALARM_PERIODIC) runSync().then(updateBadge);
});

// Debounced push: any vocab change restarts a 30s timer, so a burst of saves = one request.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (VocabStorage.isVocabChange(changes) || VocabStorage.isSentChange(changes)) chrome.alarms.create(ALARM_PUSH, { delayInMinutes: 0.5 });
  if (VocabStorage.isVocabChange(changes) || changes.reviewDay) scheduleBadge();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || !info.selectionText) return;

  const word = info.selectionText.trim();
  if (!word) return;
  const sourceUrl = tab && tab.url ? tab.url : '';

  // Preferred: non-modal panel inside the page; the content script saves the word itself.
  if (tab && tab.id !== undefined) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'SHOW_ADD_PANEL', word, sourceUrl });
      return;
    } catch (e) {
      // content script not available on this page (e.g. chrome:// or webstore); save without meaning
    }
  }

  await saveWord(word, '', sourceUrl);
});

async function saveWord(word, meaning, sourceUrl) {
  try {
    await VocabStorage.saveVocab({ word, meaning, sourceUrl, createdAt: Date.now() });
    notify('Đã lưu từ vựng', `"${word}" đã được thêm vào Extension Vocab.`);
  } catch (err) {
    if (isQuotaError(err)) {
      notify('Hết dung lượng', 'Không thể lưu thêm từ mới. Hãy xuất JSON để sao lưu rồi xoá bớt từ.');
    } else {
      notify('Lỗi lưu từ vựng', String((err && err.message) || err));
    }
  }
}

function isQuotaError(err) {
  const msg = String((err && err.message) || err || '');
  return /QUOTA_BYTES|MAX_ITEMS|quota/i.test(msg);
}

function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message
  });
}

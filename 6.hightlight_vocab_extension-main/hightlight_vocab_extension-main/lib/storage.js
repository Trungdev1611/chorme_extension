// Shared storage wrapper.
//  - Vocab lives in chrome.storage.local (10 MB) as one item per word: "word:<lowercase>".
//  - Deleting a word writes a tombstone ({deleted:true, updatedAt}) so deletions can sync across devices.
//  - Settings + Gist config live in chrome.storage.sync (tiny, follows the Google account).
// Used by background, content script, popup, and options pages (classic script, not a module).
(function (global) {
  const VOCAB_PREFIX = 'word:';
  const SETTINGS_KEY = 'settings';
  const GIST_KEY = 'gistConfig';
  const SYNC_STATUS_KEY = 'syncStatus';
  const MIGRATED_KEY = 'migratedFromSync';
  const WARN_RATIO = 0.8;

  const DEFAULT_SETTINGS = {
    highlightColor: '#ffe066',
    disabledDomains: [],
    zhVoice: '' // name of the preferred Chinese voice; '' = automatic
  };

  function area(name) {
    const a = chrome.storage[name];
    return {
      get: (keys) =>
        new Promise((resolve, reject) =>
          a.get(keys, (r) => (chrome.runtime.lastError ? reject(chrome.runtime.lastError) : resolve(r)))
        ),
      set: (items) =>
        new Promise((resolve, reject) =>
          a.set(items, () => (chrome.runtime.lastError ? reject(chrome.runtime.lastError) : resolve()))
        ),
      remove: (keys) =>
        new Promise((resolve, reject) =>
          a.remove(keys, () => (chrome.runtime.lastError ? reject(chrome.runtime.lastError) : resolve()))
        ),
      bytesInUse: () =>
        new Promise((resolve, reject) =>
          a.getBytesInUse(null, (n) => (chrome.runtime.lastError ? reject(chrome.runtime.lastError) : resolve(n)))
        )
    };
  }

  const local = area('local');
  const sync = area('sync');

  function toKey(word) {
    return VOCAB_PREFIX + word.trim().toLowerCase();
  }

  function stamp(record) {
    return (record && (record.updatedAt || record.createdAt)) || 0;
  }

  // Every record including tombstones, keyed by lowercase word.
  async function getAllRecords() {
    const all = await local.get(null);
    const result = {};
    for (const key of Object.keys(all)) {
      if (key.startsWith(VOCAB_PREFIX)) result[key.slice(VOCAB_PREFIX.length)] = all[key];
    }
    return result;
  }

  // Live (non-deleted) vocab only.
  async function getAllVocab() {
    const records = await getAllRecords();
    const result = {};
    for (const k of Object.keys(records)) {
      if (!records[k].deleted) result[k] = records[k];
    }
    return result;
  }

  async function saveVocab(record) {
    const key = toKey(record.word);
    const existing = (await local.get(key))[key];
    const now = Date.now();
    const payload = {
      word: record.word.trim(),
      meaning: record.meaning || '',
      note: record.note || '',
      sourceUrl: record.sourceUrl || '',
      createdAt: record.createdAt || (existing && existing.createdAt) || now,
      updatedAt: now
    };
    const srs = record.srs !== undefined ? record.srs : existing && existing.srs;
    if (srs) payload.srs = srs; // flashcard progress survives edits
    await local.set({ [key]: payload });
    return payload;
  }

  async function deleteVocab(word) {
    await local.set({ [toKey(word)]: { word: word.trim(), deleted: true, updatedAt: Date.now() } });
  }

  async function clearAllVocab() {
    const live = await getAllVocab();
    const now = Date.now();
    const items = {};
    for (const k of Object.keys(live)) {
      items[VOCAB_PREFIX + k] = { word: live[k].word, deleted: true, updatedAt: now };
    }
    if (Object.keys(items).length) await local.set(items);
  }

  // Write already-formed records (used by sync / import). map: lowercaseWord -> record.
  async function putRecords(map) {
    const items = {};
    for (const k of Object.keys(map)) items[VOCAB_PREFIX + k] = map[k];
    if (Object.keys(items).length) await local.set(items);
  }

  // Import a list of {word, meaning, ...}; keeps whichever copy is newer. Returns number written.
  async function importList(list) {
    const current = await getAllRecords();
    const toWrite = {};
    for (const r of list) {
      if (!r || typeof r.word !== 'string' || !r.word.trim()) continue;
      const k = r.word.trim().toLowerCase();
      const incoming = {
        word: r.word.trim(),
        meaning: r.meaning || '',
        note: r.note || '',
        sourceUrl: r.sourceUrl || '',
        createdAt: r.createdAt || Date.now(),
        updatedAt: r.updatedAt || r.createdAt || Date.now()
      };
      if (r.srs) incoming.srs = r.srs;
      if (!current[k] || stamp(incoming) > stamp(current[k])) toWrite[k] = incoming;
    }
    await putRecords(toWrite);
    return Object.keys(toWrite).length;
  }

  // ---- Flashcards (Chinese words only). Progress lives on the record: record.srs = {interval, nextReview, lapses, reps} ----
  const CJK_RE = /[\u4e00-\u9fff]/;
  const NEW_PER_DAY = 10;
  const NEW_WRITE_PER_DAY = 5; // writing from memory is slower, so fewer new words per day
  const AHEAD_DAYS = 3; // "review ahead": cards that become due within the next 3 days may be reviewed early
  const AHEAD_BATCH = 10; // ... a batch of 10 at a time, soonest first
  const RECENT_DAYS = 2; // only cards from today + yesterday count as "to study now"; older ones are opt-in
  const REVIEW_DAY_KEY = 'reviewDay';

  function isChinese(record) {
    return !!record && CJK_RE.test(record.word || '');
  }

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  }

  async function getReviewDay() {
    const saved = (await local.get(REVIEW_DAY_KEY))[REVIEW_DAY_KEY];
    return saved && saved.date === todayStr() ? saved : { date: todayStr(), count: 0, extra: 0 };
  }

  async function updateReviewDay(patch) {
    const cur = await getReviewDay();
    const next = Object.assign({}, cur, patch(cur));
    await local.set({ [REVIEW_DAY_KEY]: next });
    return next;
  }

  // Start of the oldest day that still counts as "recent" (RECENT_DAYS = 2 -> start of yesterday).
  function recentCutoff() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - (RECENT_DAYS - 1));
    return d.getTime();
  }

  // Cards to study now: due = already learned and due; fresh = never studied, limited per day.
  // To keep the backlog small only "recent" cards are queued (dueRecent / freshToday, counted in `count`):
  //  - dueRecent: due with nextReview in the last RECENT_DAYS days. dueOld = older overdue cards, never dropped,
  //    the review page offers them behind a button.
  //  - freshToday: new words saved in the last RECENT_DAYS days. After the user asks for "more" (day.extra > 0)
  //    older never-studied words are used too, so they stay reachable.
  //
  // field 'srs' (default) = recognising the word; field 'srsW' = writing it from memory, progress kept separately.
  // Writing only offers words already started in recognition (r.srs), because you cannot write what you never learned.
  async function getReviewState(field) {
    field = field === 'srsW' ? 'srsW' : 'srs';
    const w = field === 'srsW';
    const all = Object.values(await getAllVocab()).filter(isChinese);
    const now = Date.now();
    const cutoff = recentCutoff();
    const prog = (r) => r[field];
    const due = all.filter((r) => prog(r) && prog(r).nextReview <= now).sort((a, b) => prog(a).nextReview - prog(b).nextReview);
    const dueRecent = due.filter((r) => prog(r).nextReview >= cutoff);
    const dueOld = due.filter((r) => prog(r).nextReview < cutoff);
    const horizon = now + AHEAD_DAYS * 86400000;
    const today0 = new Date().setHours(0, 0, 0, 0);
    // not offered again if it was already reviewed today, otherwise an early review would be offered over and over
    const ahead = all
      .filter((r) => prog(r) && prog(r).nextReview > now && prog(r).nextReview <= horizon && (prog(r).last || 0) < today0)
      .sort((a, b) => prog(a).nextReview - prog(b).nextReview);
    const fresh = all
      .filter((r) => (w ? r.srs && !r.srsW : !r.srs))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const freshRecent = w ? fresh : fresh.filter((r) => (r.createdAt || 0) >= cutoff);
    const day = await getReviewDay();
    const used = (w ? day.wcount : day.count) || 0;
    const extra = (w ? day.wextra : day.extra) || 0;
    const allowed = Math.max(0, (w ? NEW_WRITE_PER_DAY : NEW_PER_DAY) + extra - used);
    const pool = extra && !w ? freshRecent.concat(fresh.filter((r) => (r.createdAt || 0) < cutoff)) : freshRecent;
    const freshToday = pool.slice(0, allowed);
    return {
      due, dueRecent, dueOld, ahead, fresh, allowed, freshToday,
      count: dueRecent.length + freshToday.length,
      total: all.length
    };
  }

  // Save progress on an existing live record only.
  async function saveSrs(word, srs, field) {
    field = field === 'srsW' ? 'srsW' : 'srs';
    const key = toKey(word);
    const existing = (await local.get(key))[key];
    if (!existing || existing.deleted) return null;
    await local.set({ [key]: Object.assign({}, existing, { [field]: srs, updatedAt: Date.now() }) });
    return srs;
  }

  async function getUsage() {
    const bytes = await local.bytesInUse();
    const quota = chrome.storage.local.QUOTA_BYTES || 10485760;
    const ratio = bytes / quota;
    return { bytes, quota, ratio, warn: ratio >= WARN_RATIO };
  }

  // One-time copy of vocab from the old chrome.storage.sync location into local.
  async function migrateFromSync() {
    const flag = (await local.get(MIGRATED_KEY))[MIGRATED_KEY];
    if (flag) return 0;
    const all = await sync.get(null);
    const old = {};
    for (const key of Object.keys(all)) {
      if (key.startsWith(VOCAB_PREFIX) && all[key] && all[key].word) {
        old[key.slice(VOCAB_PREFIX.length)] = all[key];
      }
    }
    const current = await getAllRecords();
    const toWrite = {};
    for (const k of Object.keys(old)) {
      if (!current[k] || stamp(old[k]) > stamp(current[k])) toWrite[k] = old[k];
    }
    await putRecords(toWrite);
    await local.set({ [MIGRATED_KEY]: true });
    return Object.keys(toWrite).length;
  }

  // Remove old word:* items from chrome.storage.sync, but only ones already safe in local.
  // Preconditions: migration done and last Gist sync succeeded. Words not matching local are kept.
  async function cleanupOldSyncWords() {
    const flag = (await local.get(MIGRATED_KEY))[MIGRATED_KEY];
    if (!flag) throw new Error('Migration chưa chạy xong, chưa thể dọn.');
    const st = await getSyncStatus();
    if (!st || !st.ok) throw new Error('Lần đồng bộ Gist gần nhất chưa thành công, chưa thể dọn.');
    const old = await sync.get(null);
    const current = await getAllRecords();
    const removable = [];
    let kept = 0;
    for (const key of Object.keys(old)) {
      if (!key.startsWith(VOCAB_PREFIX)) continue;
      const cur = current[key.slice(VOCAB_PREFIX.length)];
      if (cur && stamp(cur) >= stamp(old[key])) removable.push(key);
      else kept++;
    }
    if (removable.length) await sync.remove(removable);
    return { removed: removable.length, kept };
  }

  async function getSettings() {
    const stored = await sync.get(SETTINGS_KEY);
    return Object.assign({}, DEFAULT_SETTINGS, stored[SETTINGS_KEY] || {});
  }

  async function saveSettings(partial) {
    const current = await getSettings();
    const merged = Object.assign({}, current, partial);
    await sync.set({ [SETTINGS_KEY]: merged });
    return merged;
  }

  async function getGistConfig() {
    const stored = await sync.get(GIST_KEY);
    const saved = stored[GIST_KEY] || {};
    const def = global.VOCAB_DEFAULT_GIST || {};
    return {
      gistId: saved.gistId || def.gistId || '',
      token: saved.token || def.token || ''
    };
  }

  async function saveGistConfig(cfg) {
    const clean = { gistId: (cfg.gistId || '').trim(), token: (cfg.token || '').trim() };
    await sync.set({ [GIST_KEY]: clean });
    return clean;
  }

  async function getSyncStatus() {
    return (await local.get(SYNC_STATUS_KEY))[SYNC_STATUS_KEY] || null;
  }

  async function setSyncStatus(status) {
    await local.set({ [SYNC_STATUS_KEY]: status });
  }

  function isVocabChange(changes) {
    return Object.keys(changes).some((k) => k.startsWith(VOCAB_PREFIX));
  }

  // ---- Sentence-practice progress: keys "sent:<dir>:<source>:<id>" -> {interval, nextReview, lapses, reps, last, ...}.
  // Synced through the Gist (file sentences.json) with the newest `last` winning. The daily counter (sentDay) is per machine.
  const SENT_PREFIX = 'sent:';

  async function getSentProgress() {
    const all = await local.get(null);
    const result = {};
    for (const key of Object.keys(all)) {
      if (key.startsWith(SENT_PREFIX)) result[key.slice(SENT_PREFIX.length)] = all[key];
    }
    return result;
  }

  async function putSentProgress(map) {
    const items = {};
    for (const k of Object.keys(map)) items[SENT_PREFIX + k] = map[k];
    if (Object.keys(items).length) await local.set(items);
  }

  function isSentChange(changes) {
    return Object.keys(changes).some((k) => k.startsWith(SENT_PREFIX));
  }

  global.VocabStorage = {
    VOCAB_PREFIX,
    getAllVocab,
    getAllRecords,
    saveVocab,
    deleteVocab,
    clearAllVocab,
    putRecords,
    importList,
    getUsage,
    migrateFromSync,
    cleanupOldSyncWords,
    getSettings,
    saveSettings,
    getGistConfig,
    saveGistConfig,
    getSyncStatus,
    setSyncStatus,
    isVocabChange,
    isSentChange,
    getSentProgress,
    putSentProgress,
    isChinese,
    getReviewState,
    updateReviewDay,
    saveSrs,
    NEW_PER_DAY,
    NEW_WRITE_PER_DAY,
    RECENT_DAYS,
    AHEAD_DAYS,
    AHEAD_BATCH,
    stamp,
    DEFAULT_SETTINGS
  };
})(typeof self !== 'undefined' ? self : this);

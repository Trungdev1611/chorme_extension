// Counts the time you really spend studying on the extension's own pages.
// A second only counts when the tab is visible, the window has focus AND you did something (mouse/keys) in the last minute,
// so leaving a tab open in the background adds nothing. Stored per machine under "study:days" (not synced).
(function (root) {
  const KEY = 'study:days';
  const TICK_MS = 5000;
  const FLUSH_MS = 15000;
  const IDLE_MS = 60000;

  let feature = null;
  let lastAct = 0;
  let pending = 0;
  let chain = Promise.resolve();

  const dayKey = (d) => {
    const x = d || new Date();
    return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
  };

  function flush() {
    if (!pending || !feature) return chain;
    const add = pending;
    const f = feature;
    const day = dayKey();
    pending = 0;
    chain = chain
      .then(
        () =>
          new Promise((resolve) => {
            chrome.storage.local.get(KEY, (d) => {
              const all = (d && d[KEY]) || {};
              const rec = all[day] || {};
              rec[f] = (rec[f] || 0) + add;
              all[day] = rec;
              chrome.storage.local.set({ [KEY]: all }, resolve);
            });
          })
      )
      .catch(() => {});
    return chain;
  }

  function ping() {
    lastAct = Date.now();
  }

  function start(name) {
    if (feature) return;
    feature = name;
    ping();
    for (const ev of ['mousemove', 'mousedown', 'keydown', 'pointerdown', 'wheel', 'touchstart', 'input']) {
      document.addEventListener(ev, ping, { capture: true, passive: true });
    }
    setInterval(() => {
      if (document.visibilityState === 'visible' && document.hasFocus() && Date.now() - lastAct < IDLE_MS) pending += TICK_MS / 1000;
    }, TICK_MS);
    setInterval(flush, FLUSH_MS);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush();
    });
  }

  async function getDays() {
    return new Promise((resolve) => chrome.storage.local.get(KEY, (d) => resolve((d && d[KEY]) || {})));
  }

  root.StudyTime = { start, ping, flush, getDays, dayKey, KEY };
})(typeof self !== 'undefined' ? self : this);

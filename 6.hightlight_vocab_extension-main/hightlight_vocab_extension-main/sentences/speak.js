// Speaking practice for one sentence: record yourself, hear it next to the original, and let Chrome's own speech
// recognition (zh-CN) tell you what it understood. Recording stays in memory only. The recognition is done by Chrome,
// which sends the audio to Google's speech service.
(function () {
  const $ = (id) => document.getElementById(id);
  const Recog = window.SpeechRecognition || window.webkitSpeechRecognition;
  const MAX_MS = 20000;

  let target = '';
  let origUrl = null;
  let stream = null;
  let recorder = null;
  let chunks = [];
  let recog = null;
  let heard = '';
  let recogErr = '';
  let recording = false;
  let ownUrl = null;
  let timer = null;
  let player = null;
  let pendingParts = 0;

  function stopPlayer() {
    if (player) {
      player.pause();
      player = null;
    }
  }

  function play(url) {
    return new Promise((resolve) => {
      stopPlayer();
      if ('speechSynthesis' in window) speechSynthesis.cancel();
      const a = new Audio(url);
      player = a;
      a.addEventListener('ended', resolve);
      a.addEventListener('error', () => {
        $('rec-msg').textContent = 'Không phát được âm thanh (giọng gốc cần có mạng).';
        resolve();
      });
      const p = a.play();
      if (p && p.catch) p.catch(() => resolve());
    });
  }

  function renderTokens(box, tokens, cls) {
    box.innerHTML = '';
    for (const t of tokens) {
      const s = document.createElement('span');
      if (t.key !== null && !t.ok) s.className = cls;
      s.textContent = t.text;
      box.appendChild(s);
    }
  }

  function releaseMic() {
    if (stream) {
      for (const t of stream.getTracks()) t.stop();
      stream = null;
    }
  }

  function clearOwn() {
    if (ownUrl) URL.revokeObjectURL(ownUrl);
    ownUrl = null;
  }

  function reset(zh, url) {
    stop(true);
    stopPlayer();
    clearOwn();
    target = zh;
    origUrl = url || null;
    heard = '';
    recogErr = '';
    $('speak-box').hidden = !zh;
    $('rec-btn').textContent = '🎤 Ghi âm & chấm';
    $('rec-btn').disabled = false;
    $('rec-msg').textContent = Recog ? '' : 'Chrome này không có nhận dạng giọng nói, chỉ ghi âm để tự nghe.';
    $('rec-result').hidden = true;
    $('own-btn').hidden = true;
    $('cmp-btn').hidden = true;
  }

  function stop(silent) {
    clearTimeout(timer);
    if (!recording) return;
    recording = false;
    try {
      if (recog) recog.stop();
    } catch (e) {
      /* already stopped */
    }
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    } catch (e) {
      /* already stopped */
    }
    if (silent) {
      recog = null;
      recorder = null;
      releaseMic();
    }
  }

  function finish() {
    if (pendingParts > 0) return;
    releaseMic();
    $('rec-btn').textContent = '🎤 Ghi âm lại';
    $('rec-btn').disabled = false;
    $('own-btn').hidden = !ownUrl;
    $('cmp-btn').hidden = !ownUrl || !origUrl;
    const box = $('rec-result');
    if (!Recog) return;
    box.hidden = false;
    if (recogErr) {
      $('rec-heard').textContent = '—';
      $('rec-ref').textContent = target;
      $('rec-sim').textContent = recogErr;
      return;
    }
    if (!heard) {
      $('rec-heard').textContent = '(không nghe ra chữ nào)';
      $('rec-ref').textContent = target;
      $('rec-sim').textContent = 'Chrome không nhận ra gì. Thử nói to, rõ hơn, gần micro hơn, rồi ghi lại.';
      return;
    }
    const d = SentDiff.diff(heard, target, 'char');
    renderTokens($('rec-heard'), d.user, 'bad');
    renderTokens($('rec-ref'), d.ref, 'miss');
    $('rec-sim').textContent = `Chrome nghe giống ${Math.round(d.similarity * 100)}% · nghe khác ${d.bad} · thiếu ${d.missing}`;
  }

  async function start() {
    stopPlayer();
    $('rec-msg').textContent = '';
    $('rec-result').hidden = true;
    clearOwn();
    heard = '';
    recogErr = '';
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      $('rec-msg').textContent =
        e && e.name === 'NotAllowedError'
          ? 'Chưa được cấp quyền micro. Bấm vào biểu tượng ổ khóa trên thanh địa chỉ, cho phép micro, rồi thử lại.'
          : 'Không mở được micro: ' + ((e && e.message) || e);
      return;
    }
    chunks = [];
    pendingParts = 1;
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (ev) => ev.data && ev.data.size && chunks.push(ev.data);
    recorder.onstop = () => {
      if (chunks.length) ownUrl = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
      pendingParts--;
      finish();
    };
    recorder.start();
    if (Recog) {
      pendingParts++;
      recog = new Recog();
      recog.lang = 'zh-CN';
      recog.interimResults = false;
      recog.maxAlternatives = 1;
      recog.continuous = false;
      recog.onresult = (ev) => {
        heard = Array.from(ev.results)
          .map((r) => r[0].transcript)
          .join('');
      };
      recog.onerror = (ev) => {
        if (ev.error === 'no-speech') return; // handled as "heard nothing"
        recogErr =
          ev.error === 'not-allowed' || ev.error === 'service-not-allowed'
            ? 'Chrome không cho dùng nhận dạng giọng nói ở trang này (quyền micro).'
            : ev.error === 'network'
              ? 'Không gọi được dịch vụ nhận dạng của Chrome (cần có mạng).'
              : 'Lỗi nhận dạng: ' + ev.error;
      };
      recog.onend = () => {
        pendingParts--;
        if (recording) stop(); // recognition ended by itself (you stopped talking) -> stop recording too
        finish();
      };
      try {
        recog.start();
      } catch (e) {
        pendingParts--;
        recogErr = 'Không bật được nhận dạng: ' + e.message;
      }
    }
    recording = true;
    $('rec-btn').textContent = '⏹ Dừng';
    $('rec-msg').textContent = '🔴 Đang ghi... hãy đọc câu trên, dừng nói là tự dừng.';
    timer = setTimeout(stop, MAX_MS);
  }

  $('rec-btn').addEventListener('click', () => {
    if (recording) stop();
    else start();
  });
  $('own-btn').addEventListener('click', () => ownUrl && play(ownUrl));
  $('cmp-btn').addEventListener('click', async () => {
    if (!ownUrl || !origUrl) return;
    $('rec-msg').textContent = 'Nghe giọng gốc, rồi đến giọng của bạn...';
    await play(origUrl);
    await new Promise((r) => setTimeout(r, 400));
    if (ownUrl) await play(ownUrl);
    $('rec-msg').textContent = '';
  });

  window.SpeakPractice = { reset, stop: () => stop(true) };
})();

// Compares what the user typed with the reference text and marks what differs.
// mode 'char' (Chinese): every letter/hanzi is one unit.  mode 'word' (English/Vietnamese): words are units.
// Punctuation and spaces never count as a difference.
(function (root) {
  const CONTENT = /[\p{L}\p{N}]/u;

  function charKey(ch) {
    const n = ch.normalize('NFKC');
    return CONTENT.test(n) ? n.toLowerCase() : null;
  }

  function wordKey(w) {
    const k = w.normalize('NFKC').toLowerCase().replace(/[’‘`´]/g, "'").replace(/^'+|'+$/g, '');
    return k && CONTENT.test(k) ? k : null;
  }

  // Display tokens keep the original text; `key` is what is compared (null = punctuation/space, ignored).
  function tokenize(str, mode) {
    const s = String(str || '');
    if (mode === 'char') return Array.from(s).map((ch) => ({ text: ch, key: charKey(ch) }));
    const out = [];
    const re = /[\p{L}\p{N}'’‘`´]+|[^\p{L}\p{N}'’‘`´]+/gu;
    let m;
    while ((m = re.exec(s))) {
      out.push({ text: m[0], key: CONTENT.test(m[0]) ? wordKey(m[0]) : null });
    }
    return out;
  }

  // Longest common subsequence on two key arrays -> which positions matched.
  function lcs(a, b) {
    const n = a.length;
    const m = b.length;
    const w = m + 1;
    const dp = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    const ma = new Array(n).fill(false);
    const mb = new Array(m).fill(false);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ma[i] = mb[j] = true;
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
      else j++;
    }
    return { ma, mb, len: dp[0] };
  }

  // Returns {user, ref, similarity, bad, missing}. Each token gets ok:true/false (null-key tokens are always ok).
  function diff(userStr, refStr, mode) {
    const user = tokenize(userStr, mode);
    const ref = tokenize(refStr, mode);
    const ui = [];
    const ri = [];
    user.forEach((t, i) => t.key !== null && ui.push(i));
    ref.forEach((t, i) => t.key !== null && ri.push(i));
    const { ma, mb, len } = lcs(ui.map((i) => user[i].key), ri.map((i) => ref[i].key));
    user.forEach((t) => (t.ok = true));
    ref.forEach((t) => (t.ok = true));
    ui.forEach((i, k) => (user[i].ok = ma[k]));
    ri.forEach((i, k) => (ref[i].ok = mb[k]));
    const total = ui.length + ri.length;
    return {
      user,
      ref,
      similarity: total ? (2 * len) / total : 1,
      bad: ui.length - len,
      missing: ri.length - len
    };
  }

  const api = { tokenize, diff };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SentDiff = api;
})(typeof self !== 'undefined' ? self : this);

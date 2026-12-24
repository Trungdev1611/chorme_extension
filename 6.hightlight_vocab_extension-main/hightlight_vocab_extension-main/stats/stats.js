(function () {
  const $ = (id) => document.getElementById(id);
  const FEATS = [['review', 'Ôn tập', 'c-review', '#3b82f6'], ['sentences', 'Luyện câu', 'c-sentences', '#10b981'], ['game', 'Game', 'c-game', '#f59e0b']];

  const total = (rec) => FEATS.reduce((a, f) => a + ((rec && rec[f[0]]) || 0), 0);
  function fmt(sec) {
    sec = Math.round(sec);
    if (sec < 60) return sec + ' giây';
    const m = Math.round(sec / 60);
    if (m < 60) return m + ' phút';
    const h = Math.floor(m / 60);
    return h + ' giờ ' + String(m % 60).padStart(2, '0') + ' phút';
  }
  const dayAgo = (n) => StudyTime.dayKey(new Date(Date.now() - n * 86400000));

  async function render() {
    const days = JSON.parse(JSON.stringify(await StudyTime.getDays())); // copy: the other machines are only added for display
    // add the other machines' time (pulled by Gist sync)
    const others = await new Promise((r) => chrome.storage.local.get('study:others', (d) => r((d && d['study:others']) || {})));
    let nOther = 0;
    for (const m of Object.values(others)) {
      nOther++;
      for (const [day, rec] of Object.entries(m || {})) {
        const t = days[day] || (days[day] = {});
        for (const [f, v] of Object.entries(rec || {})) t[f] = (t[f] || 0) + v;
      }
    }
    $('machines').textContent = nOther ? 'Đã cộng thêm dữ liệu từ ' + nOther + ' máy khác (qua Gist).' : 'Chỉ có dữ liệu của máy này. Nếu đã cấu hình Gist, máy khác sẽ được cộng vào sau khi đồng bộ.';
    const keys = Object.keys(days).sort();
    const sumRange = (n) => {
      let s = 0;
      for (let i = 0; i < n; i++) s += total(days[dayAgo(i)]);
      return s;
    };
    const studied30 = [];
    for (let i = 0; i < 30; i++) if (total(days[dayAgo(i)]) >= 60) studied30.push(i);
    $('today').textContent = fmt(total(days[dayAgo(0)]));
    $('week').textContent = fmt(sumRange(7));
    $('month').textContent = fmt(sumRange(30));
    $('days').textContent = studied30.length;
    $('avg').textContent = studied30.length ? fmt(sumRange(30) / studied30.length) : '0';
    $('total').textContent = fmt(keys.reduce((a, k) => a + total(days[k]), 0));
    // streak: consecutive days with at least 1 minute; if today has none yet, start counting from yesterday
    let streak = 0;
    let i = total(days[dayAgo(0)]) >= 60 ? 0 : 1;
    while (i < 400 && total(days[dayAgo(i)]) >= 60) {
      streak++;
      i++;
    }
    $('streak').textContent = streak;

    // 14-day stacked chart
    const chart = $('chart');
    chart.innerHTML = '';
    document.querySelectorAll('.axis').forEach((e) => e.remove());
    const axis = document.createElement('div');
    axis.className = 'axis';
    const list = [];
    for (let k = 13; k >= 0; k--) list.push(dayAgo(k));
    const max = Math.max(60, ...list.map((d) => total(days[d])));
    for (const d of list) {
      const rec = days[d] || {};
      const col = document.createElement('div');
      col.className = 'col';
      const t = total(rec);
      if (t) {
        const val = document.createElement('div');
        val.className = 'val';
        val.textContent = Math.round(t / 60) + "'";
        col.appendChild(val);
      }
      const stack = document.createElement('div');
      stack.className = 'stack';
      stack.style.height = (t / max) * 140 + 'px';
      stack.title = d + ': ' + fmt(t);
      for (const [f, , cls] of FEATS) {
        const v = rec[f] || 0;
        if (!v) continue;
        const seg = document.createElement('div');
        seg.className = cls;
        seg.style.height = (v / t) * 100 + '%';
        stack.appendChild(seg);
      }
      col.appendChild(stack);
      chart.appendChild(col);
      const a = document.createElement('span');
      a.textContent = d.slice(8) + '/' + d.slice(5, 7);
      axis.appendChild(a);
    }
    chart.after(axis);

    // by feature (30 days)
    const box = $('byfeature');
    box.innerHTML = '';
    const per = FEATS.map(([f, name, , color]) => {
      let s = 0;
      for (let k = 0; k < 30; k++) s += ((days[dayAgo(k)] || {})[f]) || 0;
      return { name, s, color };
    });
    const top = Math.max(1, ...per.map((p) => p.s));
    for (const p of per) {
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<span class="name"></span><div class="bar"><div></div></div><span class="t"></span>';
      row.querySelector('.name').textContent = p.name;
      row.querySelector('.bar div').style.width = (p.s / top) * 100 + '%';
      row.querySelector('.bar div').style.background = p.color;
      row.querySelector('.t').textContent = fmt(p.s);
      box.appendChild(row);
    }

    // table, newest first
    const tb = document.querySelector('#table tbody');
    tb.innerHTML = '';
    for (const k of keys.slice().reverse().slice(0, 60)) {
      const rec = days[k];
      const tr = document.createElement('tr');
      const cells = [k, ...FEATS.map((f) => (rec[f[0]] ? fmt(rec[f[0]]) : '-')), fmt(total(rec))];
      for (const c of cells) {
        const td = document.createElement('td');
        td.textContent = c;
        tr.appendChild(td);
      }
      tb.appendChild(tr);
    }
    if (!keys.length) tb.innerHTML = '<tr><td colspan="5" class="empty">Chưa có dữ liệu. Mở trang Ôn tập, Luyện câu hoặc Game và học một lúc, số liệu sẽ hiện ở đây.</td></tr>';
  }

  render();
})();

// Builds the compact sentence files used by the sentence-practice page.
//   node tools/build-sentences.js <hsk3.jsonl> <hsk14.txt> [attribution.md]
//  - hsk3.jsonl : https://huggingface.co/datasets/no7z/hsk-sentences-audio  (data/train.jsonl, CC-BY-SA-4.0)
//  - hsk14.txt  : https://huggingface.co/datasets/swaption2009/20k-en-zh-translation-pinyin-hsk (hsk_1_4.txt, no licence stated)
// Output (in ../data): sentences-hsk3.json, sentences-b.json, index.json
// Item format: [id, level, zh, pinyin, en, tokens]  with tokens = [[word, gloss], ...] or 0.
const fs = require('fs');
const path = require('path');

const [, , fileA, fileB, attrib] = process.argv;
if (!fileA || !fileB) {
  console.error('usage: node tools/build-sentences.js <hsk3.jsonl> <hsk14.txt> [attribution.md]');
  process.exit(1);
}
const outDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(outDir, { recursive: true });

const MAX_LEVEL = 5; // HSK 5 is plenty for now; keeps the files small (the source goes up to 7 = the 7-9 band)
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const shortGloss = (g) => clean(g).split(';').slice(0, 2).join(';').slice(0, 60);

// ---- Source A: HSK 3.0 (levels 1-6, 7 = the combined 7-9 band) ----
const A = [];
for (const line of fs.readFileSync(fileA, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  const en = clean(r.translation && r.translation.en);
  const zh = clean(r.chinese);
  if (!zh || !en || r.hsk_level > MAX_LEVEL) continue;
  const tokens = (r.tokens || []).map((t) => [t.word, shortGloss(t.gloss_en)]);
  A.push([r.id, r.hsk_level, zh, clean(r.pinyin), en, tokens.length ? tokens : 0]);
}

// ---- Source B: blocks of "english: / hsk: / mandarin: / pinyin:" separated by "--" ----
const B = [];
const seen = new Set();
const blocks = fs.readFileSync(fileB, 'utf8').split(/\r?\n--\r?\n/);
blocks.forEach((block, idx) => {
  const f = {};
  for (const l of block.split(/\r?\n/)) {
    const m = /^(english|hsk|mandarin|pinyin):\s?(.*)$/.exec(l);
    if (m) f[m[1]] = m[2];
  }
  const zh = clean(f.mandarin);
  const en = clean(f.english);
  const level = parseInt(f.hsk, 10);
  if (!zh || !en || !(level >= 1 && level <= 4)) return;
  if (zh.length < 2 || zh.length > 60 || en.length > 200) return;
  if (seen.has(zh)) return;
  seen.add(zh);
  B.push(['b' + String(idx).padStart(5, '0'), level, zh, '', en, 0]); // pinyin is computed in the page (pinyin-pro)
});

const write = (name, src, label, items) => {
  fs.writeFileSync(path.join(outDir, name), JSON.stringify({ src, label, items }));
  const bytes = fs.statSync(path.join(outDir, name)).size;
  const per = {};
  items.forEach((it) => (per[it[1]] = (per[it[1]] || 0) + 1));
  console.log(name, items.length, 'sentences', (bytes / 1e6).toFixed(2) + ' MB', JSON.stringify(per));
};
write('sentences-hsk3.json', 'A', 'HSK 3.0', A);
write('sentences-b.json', 'B', 'Nguồn B', B);

// vi: optional file {id: "Vietnamese translation"} per source; null until a translation file exists
const indexPath = path.join(outDir, 'index.json');
let prev = { sources: {} };
try { prev = JSON.parse(fs.readFileSync(indexPath, 'utf8')); } catch (e) { /* first run */ }
const keep = (k) => (prev.sources && prev.sources[k] && prev.sources[k].vi) || null;
fs.writeFileSync(
  indexPath,
  JSON.stringify({
    sources: {
      A: { file: 'sentences-hsk3.json', vi: keep('A'), count: A.length },
      B: { file: 'sentences-b.json', vi: keep('B'), count: B.length }
    }
  }, null, 2)
);
if (attrib && fs.existsSync(attrib)) fs.copyFileSync(attrib, path.join(outDir, 'ATTRIBUTION-hsk-sentences-audio.md'));
console.log('index.json written');

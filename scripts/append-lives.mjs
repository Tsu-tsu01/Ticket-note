#!/usr/bin/env node
// data/_source/lives/<file>.txt の公演を lives.csv / setlists/<年>.csv に「追記」する。
// （build-lives.mjs は全公演を作り直すが、CSV を直接育ててきた公演が消えてしまうため、
//   新しい公演だけを足すときはこちらを使う。同じ live_id が既にあれば置き換える）
//
//   node scripts/append-lives.mjs data/_source/lives/2026-late.txt
//
// 書き方は build-lives.mjs と同じ。追加で:
//   @live ... time=17:00            開演時刻
//   歌唱者に「全員」              → その公演で名前の出た出演者全員
//   歌唱者に「〇〇-Party」など未解決の名義 → その名義が最初と最後に出た曲の間の出演者全員
//   @copy id=新ID from=元ID ...     元公演のセトリを複製（リバイバル公演用）
//   フラグ copyperf:<live_id>      歌唱者が空なら、その公演の同じ曲の歌唱者を引き継ぐ
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseCsv, buildNameIndex, resolveNames, norm, DATA } from './lib.mjs';

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/append-lives.mjs <source.txt>'); process.exit(1); }

const idols = parseCsv(join(DATA, 'idols.csv'));
const units = parseCsv(join(DATA, 'units.csv'));
const songs = parseCsv(join(DATA, 'songs.csv'));
const nameIdx = buildNameIndex(idols, units);
const songIdx = new Map();
for (const s of songs) if (!songIdx.has(norm(s.title))) songIdx.set(norm(s.title), s);
const songById = Object.fromEntries(songs.map(s => [s.song_id, s]));

const LIVE_HEAD = ['live_id', 'tour_id', 'title', 'day_label', 'date', 'start_time', 'venue_id',
  'brand_id', 'event_type', 'performance_type', 'has_stream', 'has_lv', 'has_archive',
  'setlist_status', 'official_url', 'verified', 'notes'];
const SET_HEAD = ['live_id', 'seq', 'block', 'song_id', 'performers', 'is_original',
  'is_premiere', 'stage_type', 'version', 'medley_group', 'notes'];

const livesPath = join(DATA, 'lives.csv');
let lives = parseCsv(livesPath);
const setRows = {};
const dirty = new Set();   // 書き戻すのは公演を足した年だけ（他の年のファイルは触らない）
const loadYear = y => {
  if (setRows[y]) return setRows[y];
  const p = join(DATA, 'setlists', `${y}.csv`);
  return (setRows[y] = existsSync(p) ? parseCsv(p) : []);
};
const allRowsOf = id => {
  const live = lives.find(l => l.live_id === id);
  return live ? loadYear(live.date.slice(0, 4)).filter(r => r.live_id === id) : [];
};

function splitTitle(raw) {
  let t = raw.replace(/【.*?】/g, '').replace(/\s*〈.*?〉/g, '');
  let version = '';
  const pick = (re, v) => { if (re.test(t)) { version ||= v; t = t.replace(re, ''); } };
  pick(/\s*[(（][^)）]*(?:medley\s*(?:ver\.?|size)|メドレー)[^)）]*[)）]/gi, 'medley');
  pick(/\s*[(（][^)）]*half\s*ver\.?[^)）]*[)）]/gi, 'half');
  pick(/\s*[(（][^)）]*short\s*ver\.?[^)）]*[)）]/gi, 'short');
  pick(/\s*[(（][^)）]*(?:acoustic|アカペラ)[^)）]*[)）]/gi, 'acoustic');
  t = t.replace(/\s*[(（][^)）]*(?:ver\.?|version|mix|arrange)[^)）]*[)）]/gi, '');
  return { title: t.trim(), version };
}
function judge(songId, performers) {
  const orig = (songById[songId]?.original_members || '').split(';').filter(Boolean);
  if (!orig.length || !performers.length) return '';
  const set = new Set(performers);
  return orig.every(id => set.has(id)) ? 'true' : 'false';
}
const unwrap = t => t.replace(/[^、,／\/＋+]*[［\[]([^］\]]*)[］\]]/g, '$1');
const attrsOf = body => {
  const a = {}; const re = /(\w+)=(.*?)(?=\s+\w+=|$)/g; let m;
  while ((m = re.exec(body))) a[m[1]] = m[2].trim();
  return a;
};
const liveRow = a => ({
  live_id: a.id, tour_id: a.tour || '', title: a.title || '', day_label: a.day || '', date: a.date,
  start_time: a.time || '', venue_id: a.venue, brand_id: a.brand, event_type: a.event || 'solo',
  performance_type: a.perf || 'cast', has_stream: a.stream || 'false', has_lv: a.lv || 'false',
  has_archive: a.archive || 'false', setlist_status: a.status || 'confirmed', official_url: '', verified: 'false', notes: a.notes || ''
});

const missSongs = new Map(), missNames = new Map();
const blocks = [];      // {live, rows:[{seq,block,title,perf,flags}]} or {copy}
let cur = null;
for (const raw of readFileSync(file, 'utf8').split('\n')) {
  const line = raw.trim();
  if (!line || line.startsWith('#')) continue;
  if (line.startsWith('@live')) { cur = { live: liveRow(attrsOf(line.slice(5))), rows: [] }; blocks.push(cur); continue; }
  if (line.startsWith('@copy')) { const a = attrsOf(line.slice(5)); blocks.push({ live: liveRow(a), from: a.from }); cur = null; continue; }
  if (!cur) continue;
  const [seq, block, title, perf, flags] = line.split('|').map(s => (s ?? '').trim());
  cur.rows.push({ seq, block, title, perf: perf || '', flags: (flags || '').split(/[;,]/).map(s => s.trim()).filter(Boolean) });
}

let added = 0, rowsAdded = 0;
for (const b of blocks) {
  const L = b.live;
  const year = L.date.slice(0, 4);
  let out = [];
  if (b.from) {
    const src = allRowsOf(b.from);
    if (!src.length) { console.log(`  !! 複製元 ${b.from} のセトリが見つかりません`); continue; }
    out = src.map(r => ({ ...r, live_id: L.live_id, stage_type: '', notes: r.notes }));
  } else {
    const resolved = b.rows.map(r => {
      const { ids, misses } = resolveNames(unwrap(r.perf), nameIdx);
      const groups = misses.filter(m => !/全員/.test(m));
      return { ...r, ids, groups, all: /全員/.test(r.perf) };
    });
    const everyone = [...new Set(resolved.flatMap(r => r.ids))];
    // 未解決の名義（〇〇-Party 等）は、その名義が最初に出た曲から最後に出た曲までの出演者で埋める
    const span = new Map();
    resolved.forEach((r, i) => r.groups.forEach(g => {
      const s = span.get(g) || [i, i]; s[0] = Math.min(s[0], i); s[1] = Math.max(s[1], i); span.set(g, s);
    }));
    resolved.forEach(r => {
      r.groups.forEach(g => {
        const [a, z] = span.get(g);
        const set = new Set();
        if (/party$/i.test(g)) for (let j = a; j <= z; j++) resolved[j].ids.forEach(id => set.add(id));
        if (set.size) { set.forEach(id => { if (!r.ids.includes(id)) r.ids.push(id); }); return; }
        missNames.set(g, (missNames.get(g) || 0) + 1);
      });
    });
    resolved.forEach(r => { if (r.all) everyone.forEach(id => { if (!r.ids.includes(id)) r.ids.push(id); }); });
    resolved.forEach((r, i) => {
      const { title, version } = splitTitle(r.title);
      const song = songIdx.get(norm(title));
      if (!song) { missSongs.set(title, (missSongs.get(title) || 0) + 1); return; }
      const cp = r.flags.find(f => f.startsWith('copyperf:'));
      if (cp && !r.ids.length) {
        const src = allRowsOf(cp.slice(9)).find(x => x.song_id === song.song_id);
        if (src && src.performers) r.ids = src.performers.split(';');
      }
      const medley = r.flags.find(f => f.startsWith('medley:'));
      const stage = r.flags.find(f => ['xr', 'cast', 'mixed'].includes(f));
      out.push({
        live_id: L.live_id, seq: String(out.length + 1), block: r.block || 'main', song_id: song.song_id,
        performers: r.ids.join(';'), is_original: judge(song.song_id, r.ids),
        is_premiere: r.flags.includes('premiere') ? 'true' : 'false', stage_type: stage || '',
        version, medley_group: medley ? medley.slice(7) : '', notes: ''
      });
    });
  }
  lives = lives.filter(l => l.live_id !== L.live_id);
  lives.push(L);
  const rows = loadYear(year).filter(r => r.live_id !== L.live_id);
  setRows[year] = rows.concat(out);
  dirty.add(year);
  added++; rowsAdded += out.length;
  console.log(`  + ${L.date} ${L.title} ${L.day_label}（${out.length}曲）`);
}

// 既存の行は文字列のまま残し、足した公演の行だけを差し替え・追記する
// （既存 CSV には RFC 的に崩れた行もあるので、パースし直して書くと中身が変わってしまう）
const cell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const line = (head, r) => head.map(h => cell(r[h])).join(',');
function patchFile(path, head, ids, newRows) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : head.join(',') + '\n';
  const kept = text.replace(/\n+$/, '').split('\n').filter((l, i) => i === 0 || !ids.some(id => l.startsWith(id + ',')));
  writeFileSync(path, kept.concat(newRows.map(r => line(head, r))).join('\n') + '\n');
}
const addedIds = blocks.map(b => b.live.live_id);
patchFile(livesPath, LIVE_HEAD, addedIds, lives.filter(l => addedIds.includes(l.live_id)));
for (const y of dirty) {
  patchFile(join(DATA, 'setlists', `${y}.csv`), SET_HEAD, addedIds, setRows[y].filter(r => addedIds.includes(r.live_id)));
}
console.log(`追記: ${added} 公演 / ${rowsAdded} 行`);
if (missSongs.size) { console.log('  songs.csv に無い曲:'); missSongs.forEach((c, t) => console.log(`    ${t} (${c}件)`)); }
if (missNames.size) { console.log('  解決できなかった名義:'); [...missNames].sort((a, b) => b[1] - a[1]).forEach(([n, c]) => console.log(`    ${n} (${c}件)`)); }

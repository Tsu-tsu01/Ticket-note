#!/usr/bin/env node
// 楽曲を songs.csv に1行ずつ追記する小道具（songs.tsv からの全再ビルドをせずに足したいとき用）。
//   node scripts/add-songs.mjs data/_source/songs-2026-late.tsv
// 形式はタブ区切り: ブランド  曲名  歌唱・注記  発売日(YYYY/MM/DD)  初出
// 歌唱欄からオリメンを引けた分は original_members に入る。同名・同ブランドの曲が既にあれば飛ばす。
import { readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCsv, buildNameIndex, resolveNames, norm, DATA } from './lib.mjs';

const file = process.argv[2];
const path = join(DATA, 'songs.csv');
const songs = parseCsv(path);
const idx = buildNameIndex(parseCsv(join(DATA, 'idols.csv')), parseCsv(join(DATA, 'units.csv')));
const HEAD = ['song_id', 'title', 'title_kana', 'brand_id', 'unit_id', 'original_members', 'song_type', 'tags', 'release_date', 'source', 'verified', 'notes'];
function hash(str) { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36).padStart(7, '0'); }
function slug(title, brand) { const a = title.toLowerCase().replace(/[^a-z0-9]+/g, ''); return a.length >= 3 ? 's_' + a.slice(0, 28) : `s_${brand}_${hash(title)}`; }
const ids = new Set(songs.map(s => s.song_id));
let n = 0;
const added = [];
const cell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
for (const raw of readFileSync(file, 'utf8').split('\n')) {
  const line = raw.replace(/\r$/, '');
  if (!line.trim() || line.startsWith('#')) continue;
  const [brand, title, singer, date, source] = line.split('\t').map(s => (s || '').trim());
  if (songs.some(s => s.brand_id === brand && norm(s.title) === norm(title))) { console.log(`  = 既にあり: ${title}`); continue; }
  let id = slug(title, brand), k = 2;
  while (ids.has(id)) id = `${slug(title, brand)}_${k++}`;
  ids.add(id);
  const inner = singer.replace(/^\(.*?\)/, '').replace(/^(XST|DUO|ソロ|UNIT|Duet|PJ:R)[:：]?/i, '');
  const { ids: mem } = resolveNames(inner.replace(/,/g, '、'), idx);
  const type = /全体曲|全員/.test(singer) ? 'all' : /\(ソロ\)|^ソロ/.test(singer) ? 'solo' : 'unit';
  const row = { song_id: id, title, title_kana: '', brand_id: brand, unit_id: '', original_members: mem.join(';'),
    song_type: type, tags: '', release_date: (date || '').replace(/\//g, '-'), source: source || '', verified: 'false', notes: singer };
  songs.push(row); added.push(HEAD.map(h => cell(row[h])).join(','));
  n++; console.log(`  + ${id}  ${title}`);
}
// 既存行には手を付けず末尾に足す
if (added.length) appendFileSync(path, added.join('\n') + '\n');
console.log(`songs.csv に ${n} 曲追加`);

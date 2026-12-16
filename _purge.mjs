import { SqliteLedger } from './packages/loom-core/src/sqlite-ledger.js';
const db = new SqliteLedger('C:/Users/11547/.dsh/loom/loom.db');
const big = (t) => {
  const s = new Set();
  const x = String(t || '')
    .replace(/[^\p{Script=Han}\w]+/gu, ' ')
    .split(/\s+/)
    .join(' ');
  for (const w of x.split(' ')) {
    for (let i = 0; i < w.length - 1; i++) s.add(w.slice(i, i + 2));
  }
  return s;
};
const rows = db.all ? db.all('select id,hints,aiw,title from claim where hints is not null') : [];
let changed = 0,
  dropped = [];
for (const r of rows) {
  const parts = String(r.hints)
    .split('｜')
    .map((s) => s.trim())
    .filter(Boolean);
  const core = big(`${r.aiw} ${r.title ?? ''}`);
  const keep = parts.filter((h) => {
    if (h.length < 10) return true;
    const hb = big(h);
    let hit = 0;
    for (const g of hb) if (core.has(g)) hit++;
    if (hb.size > 0 && hit / hb.size === 0) {
      dropped.push([r.id, h]);
      return false;
    }
    return true;
  });
  if (keep.length !== parts.length) {
    db.setHints(r.id, keep.length ? keep.join('｜') : null);
    changed++;
  }
}
console.log('扫了', rows.length, '条带线索的，清掉', dropped.length, '段，改了', changed, '条');
for (const [id, h] of dropped.slice(0, 6))
  console.log('  ', id.slice(0, 8), JSON.stringify(h.slice(0, 40)));
db.close();

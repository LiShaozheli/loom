import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o = `          for (const it of r.items.slice(0, 1)) {
            const c = ledger.get(it.claimId);`;
const n = `          for (const it of r.items.slice(0, 1)) {
            // 只有「凭本事找到」的第一名才配学这句问法。分数很低的（靠线索、
            // 靠回声、靠套话撞上的）学进去就成了自我确认：下一轮它凭这句话
            // 又排第一（实测把「我要给你唱首歌」钉在「剪得比歌长」的问题上）。
            if (!(Number(it.score) >= 0.4)) continue;
            const c = ledger.get(it.claimId);`;
if (!s.includes(o)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(o, n);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

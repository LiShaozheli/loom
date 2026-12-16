import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const old = `      if (learnHintsOn) {
        try {
          for (const it of r.items) {`;
const neu = `      if (learnHintsOn) {
        try {
          // 只学第一名。以前是把这次的问题写进**每一条**返回结果的线索里，
          // 于是「剪得比歌长」这句话被四首不相干的规矩各记了一遍，下一轮
          // 它们又靠「自己身上那句话」挤回前排（实测 0.47 的假重合）。
          // 被取出来的搭子没有资格证明「我靠这句话被找到」。
          for (const it of r.items.slice(0, 1)) {`;
if (!s.includes(old)) {
  console.log('MARKER MISSING');
  process.exit(1);
}
s = s.replace(old, neu);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

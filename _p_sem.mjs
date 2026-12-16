import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const old = `      const strong = Number(semantic[0]?.score ?? 0) >= 0.55;
      const semBlock = semantic.length`;
const neu = `      const strong = Number(semantic[0]?.score ?? 0) >= 0.55;
      // 字面已经给了三条以上时不再插语义块：bge-small 对长中文句子的分数不可靠，
      // 实测「剪得比歌长」这个问句里，它把「评论第一句要具体」算成 0.76 顶在最前面。
      const semBlock = (semantic.length && r.items.length < 3)`;
if (!s.includes(old)) {
  console.log('MARKER MISSING');
  process.exit(1);
}
s = s.replace(old, neu);
s = s.replace(
  /const semBlock = \(semantic\.length && r\.items\.length < 3\)\n {8}\? \(strong/,
  'const semBlock = (semantic.length && r.items.length < 3)\n        ? (strong'
);
let out = s.replace(/\n/g, '\r\n');
if (!crlf) out = s;
fs.writeFileSync(p, out);
console.log('PATCHED');

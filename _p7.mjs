import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const old = `      const hotStr = hotText(exec?.agent?.id) || '';
      semantic = semantic.filter(`;
const neu = `      const hotStr = hotText(exec?.agent?.id) || '';
      const semanticBefore = semantic.length;
      semantic = semantic.filter(`;
if (!s.includes(old)) {
  console.log('MISS1');
  process.exit(1);
}
s = s.replace(old, neu);
const old2 = `        : '';
      const docBlock = docs.length`;
const neu2 = `        : '';
      // 语义本来是能召到的，但每条都已经在热块里了：说一声，免得你以为库里没这条。
      const onlyInHot = semanticBefore > 0 && semantic.length === 0 && docs.length === 0;
      const docBlock = docs.length`;
if (!s.includes(old2)) {
  console.log('MISS2');
  process.exit(1);
}
s = s.replace(old2, neu2);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o = `  // 只靠线索对上：线索是「以后可能怎么被问起」，高分往往意味着这句问法我记过
  // （「上次说…」这类套话），那就不是证据；只有低分、独特的线索才当候选。
  if (lexOwn === 0 && entHits === 0 && uniOwn === 0 && hintEcho >= 0.5) return 0;`;
const n = `  if (hintEcho >= 0.75 && lexOwn === 0 && entHits === 0 && uniOwn === 0) return 0; // 只靠「几乎是同一句」的回声活着，不算候选`;
if (!s.includes(o)) {
  console.log('MISS-revert');
  process.exit(1);
}
s = s.replace(o, n);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('REVERTED');

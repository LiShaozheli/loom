import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o = `  if (hintEcho >= 0.75 && lexOwn === 0 && entHits === 0 && uniOwn === 0) return 0;`;
const n = `  // 线索只帮「同一个东西换个说法」这种情形，不能自己造候选。正文一个字都对不上时
  // 说明只是问句套话撞了旧问法（「上次说…」），这种条目别混进结果。
  if (lexOwn === 0 && entHits === 0 && uniOwn === 0) return 0;`;
if (!s.includes(o)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(o, n);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

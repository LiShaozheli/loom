import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o = `  if (claim.kind === 'story' && !route.kinds.includes('story') && !pastish) score *= 0.7;`;
const n = `  if (claim.kind === 'story' && !route.kinds.includes('story') && !pastish) {
    // 只靠一个词（「一段」「音乐」）对上的原话，不算相关：问剪歌却回一句
    // 「我要给你唱首歌」，就是这一条在作怪。往事的问句不在此列。
    if (lexOwn < 0.1 && entHits === 0) return 0;
    score *= 0.7;
  }`;
if (!s.includes(o)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(o, n);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

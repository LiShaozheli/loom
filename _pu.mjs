import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const block = `  const _qBigs = contentBigrams(route.query ?? '').split(' ').filter(Boolean);
  if (lexOwn < 0.15 && entHits === 0 && _qBigs.length >= 4) {
    const _cBig = new Set(contentBigrams(coreNoHints).split(' ').filter(Boolean));
    let _shared = 0;
    for (const g of _qBigs) if (_cBig.has(g)) _shared++;
    if (_shared < 2) return 0;
  }`;
const repl = `  const _qBigs = contentBigrams(route.query ?? '').split(' ').filter(Boolean);
  if (lexOwn < 0.15 && entHits === 0 && _qBigs.length >= 4) {
    const _cBig = new Set(contentBigrams(coreNoHints).split(' ').filter(Boolean));
    const _shared = _qBigs.filter((g) => _cBig.has(g));
    // 撞上的若全是套话词（「路径」「上次」），证明不了是同一件事；
    // 撞上「录播」这种实词就还是线索，别一棍子打死。
    if (_shared.length < 2 && _shared.every((g) => COMMON_BIGRAMS.has(g))) return 0;
  }`;
if (!s.includes(block)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(block, repl);
const anchor = 'const KIND_HINTS = [';
if (!s.includes(anchor)) {
  console.log('MISS anchor');
  process.exit(1);
}
s = s.replace(
  anchor,
  `const COMMON_BIGRAMS = new Set(['路径','上次','那个','这个','时候','现在','可以','什么','怎么','一个','我们','他们','不是']);\n\n` +
    anchor
);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED common stoplist');

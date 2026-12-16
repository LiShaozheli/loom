import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o = `  const lexOwn = cosineBigram(route.query ?? '', coreNoHints);`;
const n = `  const lexOwn = cosineBigram(route.query ?? '', coreNoHints);
  // 一个通用二元词（「路径」「上次」）就够进候选，这是今天那两条噪声的来源：
  // 问「录播路径在哪个盘」，命中的是一条讲「路径开头标题截断」的 bug 记录。
  // 长问句（≥4 个内容二元词）只共享一个词，不算相关。
  const _qBig = contentBigrams(route.query ?? '');
  if (lexOwn < 0.15 && entHits === 0 && _qBig.length >= 4) {
    const _cBig = new Set(contentBigrams(coreNoHints));
    let _shared = 0;
    for (const g of _qBig) if (_cBig.has(g)) _shared++;
    if (_shared < 2) return 0;
  }`;
if (!s.includes(o)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(o, n);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED router');

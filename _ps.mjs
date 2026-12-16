import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o =
  'if (!claim.hints && lexOwn < 0.15 && entHits === 0 && uniOwn < 0.4 && _qBig.length >= 4) {';
const _n =
  "if (lexOwn < 0.15 && entHits === 0 && _qBig.length >= 4 && sharedBigrams(route.query ?? '', coreNoHints) < 2) return 0;\n  if (false) {";
if (!s.includes(o)) {
  console.log('MISS');
  process.exit(1);
}
// 简化：直接用 inline 判断替换整块
const block = s.slice(s.indexOf('  // 一个通用二元词'), s.indexOf("  if (claim.kind === 'story'"));
const repl = `  // 一个通用二元词（「路径」「上次」）就够进候选：问「录播路径在哪个盘」，
  // 命中的是讲「路径开头标题截断」的 bug 记录；单看 unigram 重合它还有 0.42，
  // 所以只认内容二元词：长问句至少同时撞上两个，才算相关。
  if (lexOwn < 0.15 && entHits === 0 && contentBigrams(route.query ?? '').length >= 4) {
    const _cBig = new Set(contentBigrams(coreNoHints));
    let _shared = 0;
    for (const g of contentBigrams(route.query ?? '')) if (_cBig.has(g)) _shared++;
    if (_shared < 2) return 0;
  }
`;
s = s.replace(block, repl);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('REWRITTEN');

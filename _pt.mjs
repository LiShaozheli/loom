import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const block = `  if (lexOwn < 0.15 && entHits === 0 && contentBigrams(route.query ?? '').length >= 4) {
    const _cBig = new Set(contentBigrams(coreNoHints));
    let _shared = 0;
    for (const g of contentBigrams(route.query ?? '')) if (_cBig.has(g)) _shared++;
    if (_shared < 2) return 0;
  }`;
const repl = `  const _qBigs = contentBigrams(route.query ?? '').split(' ').filter(Boolean);
  if (lexOwn < 0.15 && entHits === 0 && _qBigs.length >= 4) {
    const _cBig = new Set(contentBigrams(coreNoHints).split(' ').filter(Boolean));
    let _shared = 0;
    for (const g of _qBigs) if (_cBig.has(g)) _shared++;
    if (_shared < 2) return 0;
  }`;
if (!s.includes(block)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(block, repl);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('FIXED split');

import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o = `  if (lexOwn < 0.15 && entHits === 0 && _qBig.length >= 4) {`;
const n = `  if (!claim.hints && lexOwn < 0.15 && entHits === 0 && uniOwn < 0.4 && _qBig.length >= 4) {`;
if (!s.includes(o)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(o, n);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

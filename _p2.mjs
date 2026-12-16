import fs from 'node:fs';
const p = 'packages/loom-core/src/router.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
s = s.replace(
  /const pastish = \/上次\|之前\|当时\|那次\|我们\|一起\|记得\|说过\|你说\|跟我说\|答应\/\.test\(\n? {4}route\.query \?\? ''\n? {2}\);/,
  "const pastish = /上次|之前|当时|那次|我们|一起|记得|说过|你说|跟我说|答应|你自己|可以自己/.test(\n    route.query ?? ''\n  );"
);
s = s.replace('&& !pastish) score *= 0.5;', '&& !pastish) score *= 0.7;');
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('OK', s.includes('0.7'), s.includes('你自己'));

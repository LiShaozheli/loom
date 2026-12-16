import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
s = s.replace(
  "const hotStr = hotText(sid) || '';",
  "const hotStr = hotText(exec?.agent?.id) || '';"
);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log(s.includes('hotText(exec?.agent?.id)'));

import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o = 'min: Number(SHARED.config?.semanticMin ?? 0.5),';
const n =
  'min: Number(SHARED.config?.semanticMin ?? 0.35), // CPU 上同一批问句首名 0.4–0.9，0.5 会白白丢一半';
if (!s.includes(o)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(o, n);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PLUGIN PATCHED');

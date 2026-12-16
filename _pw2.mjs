import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
// 把 floor 挪到 onlyInHot 判定之后：先记「去重后还剩没有」，再按分数筛展示
const floor = `      semantic = semantic.filter((h) => Number(h.score) >= 0.55).slice(0, 2);`;
if (!s.includes(floor)) {
  console.log('MISS floor');
  process.exit(1);
}
s = s.replace(floor, `      const semanticAfterDedupe = semantic.length;`);
const o = `      const onlyInHot = semanticBefore > 0 && semantic.length === 0 && docs.length === 0;`;
const n = `      // 只有「去重后本来就一条不剩」才算都在热记忆里；被分数门槛筛掉是另一回事，
      // 不能拿「已在热块」去解释（那句提示会骗人）。
      const onlyInHot = semanticBefore > 0 && semanticAfterDedupe === 0 && docs.length === 0;
      semantic = semantic.filter((h) => Number(h.score) >= 0.55).slice(0, 2);`;
if (!s.includes(o)) {
  console.log('MISS onlyInHot');
  process.exit(1);
}
s = s.replace(o, n);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('REORDERED');

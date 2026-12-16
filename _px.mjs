import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const o = `      const semanticAfterDedupe = semantic.length;
      if (docHits.length) {`;
const n = `      const semanticAfterDedupe = semantic.length;
      // 阈值放到 0.35 是为了别漏真命中，但 0.45–0.55 这一段几乎全是「同主题不同事」：
      // 问录播路径，它给「QQ 语音条走 OneBot」。展示层只留 0.55 以上，最多两条。
      // 必须放在 semBlock 之前筛，否则上面那行注释骗人。
      semantic = semantic.filter((h) => Number(h.score) >= 0.55).slice(0, 2);
      if (docHits.length) {`;
if (!s.includes(o)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(o, n);
s = s.replace(
  `      // 阈值放到 0.35 是为了别漏真命中，但 0.45–0.55 这一段几乎全是「同主题不同事」：
      // 问录播路径，它给「QQ 语音条走 OneBot」。展示层只留 0.55 以上，最多两条。
      const semanticAfterDedupe`,
  '      const semanticAfterDedupe'
);
s = s.replace(
  `      const onlyInHot = semanticBefore > 0 && semanticAfterDedupe === 0 && docs.length === 0;
      semantic = semantic.filter((h) => Number(h.score) >= 0.55).slice(0, 2);`,
  `      const onlyInHot = semanticBefore > 0 && semanticAfterDedupe === 0 && docs.length === 0;`
);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('MOVED floor before semBlock');

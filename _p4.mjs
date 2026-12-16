import fs from 'node:fs';
const p = 'packages/loom-core/src/hints.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const old = `/** 太长的问题不是「说法」，是整段叙述，挂上去只会把索引撑肿 */
export const MAX_HINT_CHARS = 24;`;
const neu = `/** 太长的问题不是「说法」，是整段叙述，挂上去只会把索引撑肿。
 *  原来是 24 —— 实测他的问句平均 20 出头、长一点的（「我把一段音乐剪得比歌长很多」
 *  这类带前提的）全被这条上限挡掉，等于长句永远学不到线索。放到 36，
 *  仍然挡得住整段叙述。 */
export const MAX_HINT_CHARS = 36;`;
if (!s.includes(old)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(old, neu);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

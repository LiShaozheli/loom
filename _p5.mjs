import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const old = `      semantic = semantic.filter((h) => !String(h.id || '').startsWith('doc:') && h.kind !== 'story');`;
const neu = `      // 已经在热块里念过的，不要在下面再念一遍：bge-small 对「具体的东西」
      // 「规矩」这类通用句式打分虚高，实测它把「评论第一句要具体」在
      // 「剪得比歌长怎么知道剪错」这种问句上算成 0.76 顶到最前。
      // 判断方式很笨但可靠：这条正文的前 24 字已经出现在这轮的热块里。
      const hotStr = hotText(sid) || '';
      semantic = semantic.filter(
        (h) =>
          !String(h.id || '').startsWith('doc:') &&
          h.kind !== 'story' &&
          !(h.text && hotStr.includes(String(h.text).slice(0, 24)))
      );`;
if (!s.includes(old)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(old, neu);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

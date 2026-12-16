import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const old = `      const bodyText = render(r, { policy });
      const renderedText =
        semBlock && strong
          ? semBlock + '\\n\\n' + bodyText + (docBlock ? '\\n\\n' + docBlock : '')
          : bodyText + (docBlock ? '\\n\\n' + docBlock : '') + (semBlock ? '\\n' + semBlock : '');`;
const neu = `      const bodyText = render(r, { policy });
      const hotNote = onlyInHot ? '**（检索到的相关条目都在本轮热记忆里，不重复了）**' : '';
      const baseText =
        semBlock && strong
          ? semBlock + '\\n\\n' + bodyText + (docBlock ? '\\n\\n' + docBlock : '')
          : bodyText + (docBlock ? '\\n\\n' + docBlock : '') + (semBlock ? '\\n' + semBlock : '');
      const renderedText = hotNote ? baseText + '\\n' + hotNote : baseText;`;
if (!s.includes(old)) {
  console.log('MISS');
  process.exit(1);
}
s = s.replace(old, neu);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

import fs from 'node:fs';
const p = 'packages/loom-dsh/index.js';
let s = fs.readFileSync(p, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
// 1) 记录服务失败
const o1 = `      let semantic = [];
      try {`;
const n1 = `      let semantic = [];
      let semanticDown = false;
      try {`;
if (!s.includes(o1)) {
  console.log('MISS1');
  process.exit(1);
}
s = s.replace(o1, n1);
const o2 = `      } catch {
        semantic = [];
      }`;
const n2 = `      } catch {
        semanticDown = true;
        semantic = [];
      }`;
if (!s.includes(o2)) {
  console.log('MISS2');
  process.exit(1);
}
s = s.replace(o2, n2);
// 2) 提示改成数组
const o3 = `      const hotNote = onlyInHot ? '**（检索到的相关条目都在本轮热记忆里，不重复了）**' : '';`;
const n3 = `      const notes = [];
      if (onlyInHot) notes.push('**（检索到的相关条目都在本轮热记忆里，不重复了）**');
      // 服务挂掉时静默退回字面是对的，但别让「空」看起来像「库里没有」。
      if (semanticDown) notes.push('（语义召回这次没跑：本地向量服务没连上，上面的字面结果照样可用）');
      const hotNote = notes.join(' ');`;
if (!s.includes(o3)) {
  console.log('MISS3');
  process.exit(1);
}
s = s.replace(o3, n3);
fs.writeFileSync(p, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED');

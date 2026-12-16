#!/usr/bin/env node
/**
 * P4.1 夜间建议（只读生成，不改库）：把“像但没合并”的条目、缺日期的待办、很久没用的条目
 * 写成 ~/.dsh/loom/proposals.md，交给人或白天/夜间的值班模型审阅；每条带 id 与原文片段作为证据。
 * 用法：node tools/proposals.mjs [--db <path>] [--out <file>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteLedger } from '../packages/loom-core/src/sqlite-ledger.js';
import { similarity } from '../packages/loom-core/src/merge.js';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i < 0 ? d : argv[i + 1];
};
const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const dbPath = String(arg('db', path.join(home, 'loom', 'loom.db')));
const outPath = String(arg('out', path.join(home, 'loom', 'proposals.md')));
const ledger = new SqliteLedger(dbPath);
const active = ledger.active();
const now = Date.now();

const pairs = [];
for (let i = 0; i < active.length; i++) {
  for (let j = i + 1; j < active.length; j++) {
    const a = active[i],
      b = active[j];
    if (a.kind !== b.kind || a.kind === 'state') continue;
    if (String(a.aiw ?? '').length < 8 || String(b.aiw ?? '').length < 8) continue;
    const s = similarity(a.aiw, b.aiw);
    if (s >= 0.45 && s < 0.66) pairs.push({ s, a, b });
  }
}
pairs.sort((x, y) => y.s - x.s);
const near = pairs.slice(0, 20);
const open = active.filter((c) => c.kind === 'open');
const undated = open.filter((c) => !/\b\d{4}-\d{2}-\d{2}\b/.test(String(c.aiw ?? '')));
const dormant = active
  .filter(
    (c) =>
      (c.useCount ?? 0) === 0 &&
      !String(c.hints ?? '').trim() &&
      now - Number(c.validFrom ?? 0) > 7 * 86400000
  )
  .slice(0, 15);
const lines = [];
lines.push(
  `# LOOM 整理建议（${new Date(now).toISOString()}）`,
  '',
  `有效条目 ${active.length} 条。以下只是建议，未改任何数据。`,
  ''
);
lines.push('## 像但没合并（同 kind，相似度 0.45–0.66；考虑合并或 supersede）', '');
for (const p of near) {
  lines.push(
    `- ${p.s.toFixed(2)} · ${p.a.kind} · ${p.a.id.slice(0, 8)}「${String(p.a.aiw).slice(0, 34)}」 ↔ ${p.b.id.slice(0, 8)}「${String(p.b.aiw).slice(0, 34)}」`
  );
}
if (!near.length) lines.push('- （无）');
lines.push('', '## 待办里没写截止日期的（补日期才会进时间针）', '');
for (const c of undated) lines.push(`- ${c.id.slice(0, 8)}「${String(c.aiw).slice(0, 50)}」`);
if (!undated.length) lines.push('- （无）');
lines.push('', '## 入库超 7 天且无 hints 的条目（补线索/确认还要不要）', '');
for (const c of dormant)
  lines.push(`- ${c.id.slice(0, 8)} · ${c.kind}「${String(c.aiw).slice(0, 46)}」`);
if (!dormant.length) lines.push('- （无）');
lines.push('');
fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
ledger.close();
console.log(
  JSON.stringify({
    out: outPath,
    near: near.length,
    undatedOpen: undated.length,
    dormant: dormant.length,
  })
);

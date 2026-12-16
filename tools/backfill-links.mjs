#!/usr/bin/env node
/**
 * P3 回填：给现有 active 记忆按 bigram Dice 相似度自动连 semantic 边（每条至多 2 条，阈值 0.30）。
 * 默认只预览（--apply 才写库并先做 VACUUM 备份）。边的方向不重要，related() 双向遍历。
 * 用法：node tools/backfill-links.mjs [--apply] [--db <path>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteLedger } from '../packages/loom-core/src/sqlite-ledger.js';
import { similarity } from '../packages/loom-core/src/merge.js';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i < 0 ? d : argv[i + 1];
};
const apply = argv.includes('--apply');
const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const dbPath = String(arg('db', path.join(home, 'loom', 'loom.db')));
if (!fs.existsSync(dbPath)) {
  console.error(`没有这个库：${dbPath}`);
  process.exit(2);
}

if (apply) {
  const bakDir = path.join(path.dirname(dbPath), '_备份_改前');
  fs.mkdirSync(bakDir, { recursive: true });
  const bak = path.join(
    bakDir,
    `backfill-links-${new Date().toISOString().replace(/[:.]/g, '-')}.db`
  );
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  ro.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`);
  ro.close();
  console.log('backup:', bak);
}

const ledger = new SqliteLedger(dbPath);
const active = ledger.active().filter((c) => c?.id && c.aiw && c.kind !== 'state');
const pairs = new Map();
for (const c of active) {
  const cand = active
    .filter((o) => o.id !== c.id)
    .map((o) => ({ id: o.id, aiw: o.aiw, score: similarity(c.aiw, o.aiw) }))
    .filter((x) => x.score >= 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2);
  for (const x of cand) {
    const key = c.id < x.id ? `${c.id}|${x.id}` : `${x.id}|${c.id}`;
    if (!pairs.has(key) || pairs.get(key) < x.score) pairs.set(key, x.score);
  }
}
let added = 0;
for (const [key, score] of [...pairs.entries()].sort((a, b) => b[1] - a[1])) {
  const [from, to] = key.split('|');
  const round = Number(score.toFixed(3));
  if (apply) ledger.link(from, to, { type: 'semantic', weight: round });
  added += 1;
  if (!apply && added <= 15) {
    const f = ledger.get(from),
      t = ledger.get(to);
    console.log(
      `${from.slice(0, 8)} ↔ ${to.slice(0, 8)} ${round} | ${String(f?.aiw).slice(0, 22)} ↔ ${String(t?.aiw).slice(0, 22)}`
    );
  }
}
console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry', active: active.length, links: added }));
ledger.close();

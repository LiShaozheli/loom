#!/usr/bin/env node
/**
 * P4.4 记忆健康仪表（只读）：条目/类型分布、重复指纹、孤立（无边）条目、hints 覆盖率、
 * 平均断言长度、实体与边数量、待办未写日期数。给 nightly tidy / 面板以后复用。
 * 用法：node tools/health.mjs [--db <path>] [--json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { contentKey, stripTail } from '../packages/loom-core/src/aiw.js';
import { SqliteLedger } from '../packages/loom-core/src/sqlite-ledger.js';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i < 0 ? d : argv[i + 1];
};
const json = argv.includes('--json');
const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const dbPath = String(arg('db', path.join(home, 'loom', 'loom.db')));
if (!fs.existsSync(dbPath)) {
  console.error(`没有这个库：${dbPath}`);
  process.exit(2);
}
const ledger = new SqliteLedger(dbPath);
const active = ledger.active();
const byKind = {};
for (const c of active) byKind[c.kind] = (byKind[c.kind] ?? 0) + 1;
const keys = new Map();
for (const c of active) {
  const k = contentKey(stripTail(c.aiw ?? ''));
  keys.set(k, (keys.get(k) ?? 0) + 1);
}
const duplicateGroups = [...keys.values()].filter((n) => n > 1).length;
let linkedClaims = 0;
let edgeless = 0;
for (const c of active) {
  const deg = ledger.edgesOf(c.id).length;
  if (deg > 0) linkedClaims++;
  else edgeless++;
}
const hintCovered = active.filter((c) => String(c.hints ?? '').trim()).length;
const avgLen = active.length
  ? active.reduce((s, c) => s + [...String(c.aiw ?? '')].length, 0) / active.length
  : 0;
const entities = ledger.db.prepare('SELECT COUNT(*) AS n FROM entity').get().n;
const entityLinks = ledger.db.prepare('SELECT COUNT(*) AS n FROM claim_entity').get().n;
const edgeCount = ledger.db.prepare('SELECT COUNT(*) AS n FROM edge').get().n;
const open = active.filter((c) => c.kind === 'open');
const openUndated = open.filter((c) => !/\b\d{4}-\d{2}-\d{2}\b/.test(String(c.aiw ?? ''))).length;
const report = {
  at: new Date().toISOString(),
  dbPath,
  total: active.length,
  byKind,
  duplicateGroups,
  linkedClaims,
  edgeless,
  linkCoverage: active.length ? +(linkedClaims / active.length).toFixed(3) : 0,
  hintCoverage: active.length ? +(hintCovered / active.length).toFixed(3) : 0,
  avgAiwChars: +avgLen.toFixed(1),
  entities,
  entityLinks,
  edgeCount,
  open: open.length,
  openUndated,
};
ledger.close();
if (json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(
    `条目 ${report.total}（${Object.entries(byKind)
      .map(([k, v]) => k + ' ' + v)
      .join('、')}）`
  );
  console.log(
    `重复组 ${duplicateGroups} · 有连边 ${linkedClaims}/${report.total}（${Math.round(report.linkCoverage * 100)}%）· 无边 ${edgeless}`
  );
  console.log(
    `hints 覆盖 ${Math.round(report.hintCoverage * 100)}% · 平均断言 ${report.avgAiwChars} 字 · 实体 ${entities}（挂接 ${entityLinks}）· 边 ${edgeCount}`
  );
  console.log(`待办 ${open.length} 条，其中未写日期 ${openUndated} 条`);
}

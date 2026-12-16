#!/usr/bin/env node
/**
 * 夜间规则式整理（P1.3）：不调用模型，只做确定性清账。
 *   node tools/tidy.mjs [--db <path>] [--dry]
 * 1) 先 VACUUM INTO 备份到 ~/.dsh/loom/_备份_改前/tidy-<时间>.db（WAL 内容也会带上）
 * 2) 合并「忽略标点/空白后内容相同」的重复有效条目（旧的标失效，指向最新的一条）
 * 3) 统计过期条目、空标题、未闭合待办，写一行到 ~/.dsh/loom/tidy.log
 * 输出机器可读 JSON，方便以后交给 lpipe-wake / Windows 计划任务在闲时调用。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contentKey, stripTail } from '../packages/loom-core/src/aiw.js';
import { SqliteLedger } from '../packages/loom-core/src/sqlite-ledger.js';
import { similarity } from '../packages/loom-core/src/merge.js';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i < 0 ? d : argv[i + 1];
};
const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const dbPath = String(arg('db', path.join(home, 'loom', 'loom.db')));
const dry = argv.includes('--dry');
if (!fs.existsSync(dbPath)) {
  console.error(`没有这个库：${dbPath}`);
  process.exit(2);
}

const now = Date.now();
const ts = new Date(now).toISOString().replace(/[:.]/g, '-');
let backup = null;
if (!dry) {
  const bakDir = path.join(path.dirname(dbPath), '_备份_改前');
  fs.mkdirSync(bakDir, { recursive: true });
  backup = path.join(bakDir, `tidy-${ts}.db`);
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  ro.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  ro.close();
}

const ledger = new SqliteLedger(dbPath);
const active = ledger.active();
const groups = new Map();
for (const c of active) {
  const key = contentKey(stripTail(c.aiw ?? ''));
  if (!key) continue;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(c);
}
const dupes = [...groups.values()].filter((g) => g.length > 1);
let merged = 0;
const mergeLog = [];
for (const group of dupes) {
  const sorted = [...group].sort((a, b) => (b.validFrom ?? 0) - (a.validFrom ?? 0));
  const newest = sorted[0];
  for (const old of sorted.slice(1)) {
    if (!dry) ledger.supersede(old.id, newest.id, '夜间整理：内容相同，合并到最新');
    merged += 1;
    mergeLog.push({
      from: old.id.slice(0, 8),
      to: newest.id.slice(0, 8),
      text: String(old.aiw ?? '').slice(0, 30),
    });
  }
}
const after = dry ? active : ledger.active();
const expired = active.filter((c) => c.validTo && Number(c.validTo) <= now).length;
const emptyTitle = after.filter((c) => !String(c.title ?? '').trim()).length;
// P4.1：夜间顺带补齐实体与语义边（只加不改：已有边不覆盖，手工设的有效窗不被破坏）
let entityLinks = 0;
const entityNames = new Set();
if (!dry)
  for (const c of after) {
    for (const m of String(c.aiw ?? '').matchAll(/《([^》]{1,24})》|「([^」]{1,16})」/g)) {
      const nm = String(m[1] || m[2] || '').trim();
      if (!nm) continue;
      if (nm.length < 2 || nm.length > 16 || /[，。；：、！？\s]/.test(nm)) continue;
      if (/^(这些|这|那|我|你|他|她|它|再|状态|错|没有|什么|怎么|一下|上次)/.test(nm)) continue;
      if (/认|试试|记下|允许|合并|表层|之前|之后|那句话/.test(nm)) continue;
      if (nm === '最新' || /[吗呢吧啊]$/.test(nm)) continue;
      const e = ledger.putEntity(nm, '', now);
      if (e?.id) {
        ledger.attachEntity(c.id, e.id);
        entityNames.add(nm);
        entityLinks += 1;
      }
    }
  }
const existingEdges = new Set();
for (const e of ledger.db.prepare('SELECT from_id, to_id FROM edge').all()) {
  existingEdges.add(e.from_id + '|' + e.to_id);
  existingEdges.add(e.to_id + '|' + e.from_id);
}
let addedLinks = 0;
if (!dry) {
  const pool = after.filter((c) => c?.id && c.aiw && c.kind !== 'state');
  for (const c of pool) {
    const cand = pool
      .filter((o) => o.id !== c.id)
      .map((o) => ({ id: o.id, score: similarity(c.aiw, o.aiw) }))
      .filter((x) => x.score >= 0.3)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    for (const x of cand) {
      const key = c.id + '|' + x.id;
      if (existingEdges.has(key)) continue;
      existingEdges.add(key);
      existingEdges.add(x.id + '|' + c.id);
      ledger.link(c.id, x.id, { type: 'semantic', weight: Number(x.score.toFixed(3)), now });
      addedLinks += 1;
    }
  }
}
const stats = {
  at: new Date(now).toISOString(),
  dry,
  backup,
  before: active.length,
  after: after.length,
  dupGroups: dupes.length,
  merged,
  expiredStillActive: expired,
  emptyTitle,
  entityLinks,
  entities: entityNames.size,
  addedLinks,
};
if (!dry) {
  try {
    fs.appendFileSync(
      path.join(path.dirname(dbPath), 'tidy.log'),
      JSON.stringify({ ...stats, mergeLog }) + '\n',
      'utf8'
    );
  } catch {}
}
ledger.close();
console.log(JSON.stringify(stats, null, 2));
if (mergeLog.length)
  console.log('merges:', mergeLog.map((m) => `${m.from}→${m.to} ${m.text}`).join(' | '));

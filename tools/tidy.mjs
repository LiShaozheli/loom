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

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i < 0 ? d : argv[i + 1]; };
const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const dbPath = String(arg('db', path.join(home, 'loom', 'loom.db')));
const dry = argv.includes('--dry');
if (!fs.existsSync(dbPath)) { console.error(`没有这个库：${dbPath}`); process.exit(2); }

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
    mergeLog.push({ from: old.id.slice(0, 8), to: newest.id.slice(0, 8), text: String(old.aiw ?? '').slice(0, 30) });
  }
}
const after = dry ? active : ledger.active();
const expired = active.filter((c) => c.validTo && Number(c.validTo) <= now).length;
const emptyTitle = after.filter((c) => !String(c.title ?? '').trim()).length;
const stats = { at: new Date(now).toISOString(), dry, backup, before: active.length, after: after.length, dupGroups: dupes.length, merged, expiredStillActive: expired, emptyTitle };
if (!dry) {
  try { fs.appendFileSync(path.join(path.dirname(dbPath), 'tidy.log'), JSON.stringify({ ...stats, mergeLog }) + '\n', 'utf8'); } catch {}
}
ledger.close();
console.log(JSON.stringify(stats, null, 2));
if (mergeLog.length) console.log('merges:', mergeLog.map((m) => `${m.from}→${m.to} ${m.text}`).join(' | '));

// 回填：把过去说过、但当时没被记下来的话补进断言库。
//
// 为什么要有这一步：判定规则改好了，只对"以后说的话"生效。用户看到的现象
// 是"库里还是那几条"，而不是"以后会多起来"。回填能把已有的真实原话
// （整段归档本来就在本地）按新规则重扫一遍，补进来的是用户自己说过的话，
// 不是我编的总结。
//
// 只读归档 + 只往 SQLite 插入断言，不改档案层；重复跑是安全的（按内容指纹去重）。
//   node tools/backfill-claims.mjs --dry-run
//   node tools/backfill-claims.mjs
import path from 'node:path';
import os from 'node:os';
import { Chronicle } from '../packages/loom-core/src/chronicle.js';
import { SqliteLedger } from '../packages/loom-core/src/sqlite-ledger.js';
import { pickDurable, stripRuntimeNoise } from '../packages/loom-core/src/autocapture.js';
import { ingest } from '../packages/loom-core/src/ingest.js';

const root = process.env.LOOM_HOME ?? path.join(os.homedir(), '.dsh', 'loom');
const dbPath = path.join(root, 'loom.db');
const dryRun = process.argv.includes('--dry-run');
const minLen = 10;

// 断言层有长度上限（一句话讲清一件事）。长句里通常只有半句是真规则，
// 这里只做**抽取**：把命中强线索的分句留下来拼成一句，不新增任何字。
const KEEP_CLAUSE = /禁止|必须|一律|以后|不准|不要|统一|都要|不再|只用|只能|别再/;
/** @param {string} text @returns {string} */
function extractRule(text) {
  const parts = text
    .split(/[，。；！？\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const keep = parts.filter((x) => KEEP_CLAUSE.test(x));
  const out = keep.join('；');
  return out.length >= 6 && out.length <= 90 ? out : '';
}

const chronicle = new Chronicle(path.join(root, 'chronicle'));
const ledger = new SqliteLedger(dbPath);

/** @type {Map<string, string>} */
const seenAiW = new Map();
for (const c of ledger.active()) seenAiW.set(String(c.aiw).trim(), c.id);

const epochs = chronicle.epochs().filter((e) => !e.destroyed);
/** @type {{text:string, kind:string, reason:string, eventId:string, epochId:string}[]} */
const picked = [];
const stat = { records: 0, user: 0, dup: 0, inserted: 0, rejected: 0, shortened: 0 };
/** @type {string[]} */
const rejected = [];

for (const ep of epochs) {
  let records = [];
  try {
    records = chronicle.read(ep.id);
  } catch {
    continue;
  }
  for (const r of records) {
    const ev = /** @type {any} */ (r?.event);
    if (!ev || ev.role !== 'user' || !ev.text) continue;
    stat.records++;
    const text = stripRuntimeNoise(ev.text);
    if (!text || text.length < minLen) continue;
    stat.user++;
    const got = pickDurable(text);
    if (!got.capture) continue;
    const aiw = got.text.trim();
    if (seenAiW.has(aiw)) {
      stat.dup++;
      continue;
    }
    seenAiW.set(aiw, 'pending');
    const eventId = String(r.id ?? r.seq ?? '');
    picked.push({ text: aiw, kind: got.kind, reason: got.reason, eventId, epochId: ep.id });
  }
}

const before = ledger.active().length;
for (const one of picked) {
  if (dryRun) continue;
  const got = ingest({
    line: one.text,
    body: one.text,
    kind: one.kind,
    epochId: one.epochId,
    source: { eventId: one.eventId },
    ledger,
    minRecall: 0,
  });
  if (got.ok) stat.inserted++;
  else if (got.gate.issues?.[0]?.code === 'B1') {
    const short = extractRule(one.text);
    const again = short
      ? ingest({
          line: short,
          body: one.text,
          kind: one.kind,
          epochId: one.epochId,
          source: { eventId: one.eventId },
          ledger,
          minRecall: 0,
        })
      : null;
    if (again?.ok) {
      stat.inserted++;
      stat.shortened++;
    } else {
      stat.rejected++;
      rejected.push(`${one.text.slice(0, 24)}… -> REJECT/B1 且抽取无效`);
    }
  } else {
    stat.rejected++;
    const first = got.gate.issues?.[0];
    rejected.push(
      `${one.text.slice(0, 24)}… -> ${got.gate.verdict}/${first?.code ?? ''} ${first?.msg ?? ''}`
    );
  }
}

console.log(
  JSON.stringify(
    {
      mode: dryRun ? 'dry-run' : 'apply',
      epochs: epochs.length,
      scanned: stat.records,
      userMessages: stat.user,
      alreadyStored: stat.dup,
      candidates: picked.length,
      inserted: stat.inserted,
      shortened: stat.shortened,
      rejected: stat.rejected,
      ...(rejected.length ? { rejectedWhy: rejected.slice(0, 4) } : {}),
      activeClaimsNow: ledger.active().length,
      netNew: ledger.active().length - before,
    },
    null,
    1
  )
);
console.log('--- 前 12 条候选');
for (const one of picked.slice(0, 12)) console.log(`  [${one.kind}/${one.reason}] ${one.text}`);
ledger.close();

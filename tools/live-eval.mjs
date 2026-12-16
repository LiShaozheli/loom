#!/usr/bin/env node
/**
 * 本机 live 库上的召回回归：eval 题集 → hit@1 / hit@3 / MRR / visible / abstain 误答率。
 * 用法：node tools/live-eval.mjs [--qa <file>] [--verbose] [--no-semantic] [--db <path>] [--budget 400] [--history <md>]
 * 默认先给 ~/.dsh/loom/loom.db 做一份 VACUUM INTO 快照再查，绝不碰原库。
 * 语义调用与插件 memory_recall 一致：POST 127.0.0.1:8791/search {query, limit, min, exclude}。
 * abstain 题：题集里标 "abstain": true 的条目，库里没有答案；只要返回了可见条目就算误答。
 */
import { DatabaseSync } from 'node:sqlite';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';
import { recall } from '../packages/loom-core/src/recall.js';
import { SqliteLedger } from '../packages/loom-core/src/sqlite-ledger.js';

const argv = process.argv.slice(2);
const arg = (k) => {
  const i = argv.indexOf(k);
  return i < 0 ? undefined : argv[i + 1];
};
const verbose = argv.includes('--verbose');
const noSem = argv.includes('--no-semantic');
const dbPath = arg('--db') ?? join(homedir(), '.dsh', 'loom', 'loom.db');
const budget = Number(arg('--budget') ?? 400);
const historyPath = arg('--history');
const qaArg = arg('--qa');
const qaPath = qaArg
  ? new URL(qaArg, pathToFileURL(process.cwd() + '/'))
  : new URL('../eval/live-qa.json', import.meta.url);
const cases = JSON.parse(readFileSync(qaPath, 'utf8')).cases;

const dir = mkdtempSync(join(tmpdir(), 'loom-live-eval-'));
const snap = join(dir, 'loom.db');
const src = new DatabaseSync(dbPath);
src.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
src.close();
const ledger = new SqliteLedger(snap);

async function semantic(query, exclude) {
  if (noSem) return [];
  for (const timeoutMs of [1200, 1800]) {
    try {
      const resp = await fetch('http://127.0.0.1:8791/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, limit: 4, min: 0.35, exclude }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) continue;
      const j = await resp.json();
      return Array.isArray(j.hits) ? j.hits : [];
    } catch {
      /* retry once */
    }
  }
  return [];
}

const rankOf = (ids, targets) => {
  for (let i = 0; i < ids.length; i++) if (targets.some((t) => ids[i].startsWith(t))) return i + 1;
  return Infinity;
};
const targetsHit = (ids, targets) => ids.some((id) => targets.some((t) => id.startsWith(t)));

let h1 = 0,
  h3 = 0,
  mrr = 0,
  h1Lit = 0,
  semSaved = 0,
  skippedCount = 0,
  n = 0;
let visOld = 0,
  visNew = 0;
const visMissNew = [];
const misses = [];
let abstainN = 0,
  abstainFalse = 0;
const abstainMisses = [];

for (const c of cases) {
  const r = recall({ query: c.query, search: (q) => ledger.search(q, { limit: 50 }), budget });
  const litIds = (r.items ?? []).map((i) => String(i.claimId));
  const sem = await semantic(c.query, litIds);
  const semIds = sem.map((h) => String(h.id));
  // 展示可见性：与插件 memory_recall 的渲染规则对齐（语义须 ≥0.55，最多 2 条；去掉 story/doc）。
  const strongSem = sem
    .filter(
      (h) =>
        Number(h.score) >= 0.55 &&
        (h.kind !== 'story' || Number(h.score) >= 0.7) &&
        !String(h.id || '').startsWith('doc:')
    )
    .slice(0, 2)
    .map((h) => String(h.id));

  if (c.abstain) {
    abstainN++;
    const answered = litIds.length > 0 || strongSem.length > 0;
    if (answered) {
      abstainFalse++;
      abstainMisses.push(
        `${c.id ?? ''} ${c.query} | lit=${litIds.slice(0, 3).join(',')} sem=${strongSem.join(',')}`
      );
    }
    if (verbose)
      console.log(
        `${c.id ?? 'A'} ${answered ? 'FALSE-ANSWER' : 'abstain-ok'} lit=[${litIds.slice(0, 3).join(',')}] sem=[${strongSem.join(',')}] ${c.query}`
      );
    continue;
  }

  if (!Array.isArray(c.targets) || !c.targets.length) continue;
  n++;
  if (r.skipped) skippedCount++;
  const combined = [...new Set([...litIds, ...semIds])];
  const litRank = rankOf(litIds, c.targets);
  const allRank = rankOf(combined, c.targets);
  const oldShown = litIds.length < 3 ? strongSem : [];
  const newShown = strongSem;
  const hitOld = targetsHit(litIds, c.targets) || targetsHit(oldShown, c.targets);
  const hitNew = targetsHit(litIds, c.targets) || targetsHit(newShown, c.targets);
  if (hitOld) visOld++;
  if (hitNew) visNew++;
  else visMissNew.push(`${c.id} ${c.query}`);
  if (litRank === 1) h1Lit++;
  if (allRank === 1) h1++;
  if (allRank <= 3) h3++;
  if (Number.isFinite(allRank)) mrr += 1 / allRank;
  if (allRank <= 3 && !(litRank <= 3)) semSaved++;
  if (!(allRank <= 3)) {
    misses.push({
      id: c.id,
      query: c.query,
      litIds: litIds.slice(0, 3),
      semIds: semIds.slice(0, 3),
      targets: c.targets,
    });
  }
  if (verbose)
    console.log(
      `${c.id} ${allRank === Infinity ? 'MISS' : 'r' + allRank} lit=${litRank === Infinity ? '-' : litRank} sem=[${semIds.join(',')}] litIds=[${litIds.join(',')}] ${c.query}`
    );
}

console.log(
  `\nLive eval on ${n + abstainN} cases (answerable=${n}, abstain=${abstainN}; db=${dbPath}; semantic=${noSem ? 'off' : 'on'}; budget=${budget})`
);
let h1p = '-',
  h3p = '-',
  mrrp = '-',
  visp = '-',
  abp = '-';
if (n) {
  h1p = `${h1}/${n} = ${((h1 / n) * 100).toFixed(1)}%`;
  h3p = `${h3}/${n} = ${((h3 / n) * 100).toFixed(1)}%`;
  mrrp = (mrr / n).toFixed(3);
  visp = `${visNew}/${n}`;
  console.log(`hit@1 ${h1p}  (literal-only ${h1Lit}/${n})`);
  console.log(`hit@3 ${h3p}`);
  console.log(
    `MRR   ${mrrp}   semantic rescued-to-top3: ${semSaved}   skipped-by-admission: ${skippedCount}`
  );
  console.log(
    `visible(目标出现在返回内容里) 旧展示规则 ${visOld}/${n} → 本次新规则 ${visNew}/${n}`
  );
  if (visMissNew.length) console.log('仍不可见:\n' + visMissNew.map((x) => '  ' + x).join('\n'));
  console.log(
    misses.length
      ? `\nmisses:\n${misses.map((m) => `  ${m.id} ${m.query} | lit=${m.litIds.join(',')} sem=${m.semIds.join(',')} want=${m.targets.join('/')}`).join('\n')}`
      : '\nno misses in top3'
  );
}
if (abstainN) {
  abp = `${abstainFalse}/${abstainN} = ${((abstainFalse / abstainN) * 100).toFixed(1)}%`;
  console.log(
    `abstain 误答率 ${abp}` +
      (abstainMisses.length ? `\n误答:\n${abstainMisses.map((x) => '  ' + x).join('\n')}` : '')
  );
}

if (historyPath) {
  let rev = 'unknown';
  try {
    rev = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {}
  const now = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace(' ', 'T');
  const header =
    '| 时间(北京) | commit | 题集 | 可答题 | hit@1 | hit@3 | MRR | visible | abstain误答 |\n| --- | --- | --- | ---: | --- | --- | --- | --- | --- |\n';
  const line = `| ${now} | ${rev} | ${basename(fileURLToPath(qaPath))} | ${n} | ${h1p} | ${h3p} | ${mrrp} | ${visp} | ${abp} |\n`;
  if (!existsSync(historyPath))
    writeFileSync(historyPath, '# LOOM live eval 历史\n\n' + header, 'utf8');
  appendFileSync(historyPath, line, 'utf8');
  console.log(`history appended → ${historyPath}`);
}

ledger.close?.();
try {
  rmSync(dir, { recursive: true, force: true });
} catch {}
if (abstainN) process.exitCode = abstainFalse ? 2 : 0; // 误答留给 CI 当信号

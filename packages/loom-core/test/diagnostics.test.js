/**
 * `/loom/diagnostics` 负载构造的单元测试。
 *
 * 这些用例在改造前写不出来：负载是在路由闭包里现拼的，要验证「档案文件被删了
 * 输出长什么样」得起整个插件、真发 HTTP 请求。把构造抽成 buildDiagnostics 之后，
 * 给几个假依赖就能直接钉住这几件最容易糊弄过去的事。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDiagnostics } from '../../loom-dsh/lib/diagnostics.js';

const NL = String.fromCharCode(10);

/** 造一个「库里什么都有」的假环境 */
function fakeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-diag-'));
  const epochsDir = path.join(dir, 'chronicle', 'epochs');
  fs.mkdirSync(epochsDir, { recursive: true });
  fs.writeFileSync(path.join(epochsDir, 'ep-1.jsonl'), 'x'.repeat(1234));
  const dbPath = path.join(dir, 'loom.db');
  fs.writeFileSync(dbPath, 'x'.repeat(100));
  return { dir, dbPath, epochsDir };
}

function deps(env, over = {}) {
  return {
    dbPath: env.dbPath,
    epoch: 'ep-1',
    chronicle: {
      dir: path.join(env.dir, 'chronicle'),
      epochs: () => [{ id: 'ep-1' }, { id: 'ep-old', destroyed: true }],
      verifyFast: () => ({ ok: true }),
      stats: () => ({ records: 7 }),
    },
    ledger: {
      stats: () => ({ total: 12, byKind: { fact: 12 } }),
      schemaVersion: () => 3,
    },
    config: {},
    gate: {
      tokenSet: true,
      ownOrigin: 'http://127.0.0.1:4279',
      shellOrigins: [],
      deniedDistinct: 2,
    },
    ...over,
  };
}

test('档案文件失踪要标出来，不能长得跟空档案一样', () => {
  const env = fakeEnv();
  const ok = buildDiagnostics(deps(env));
  assert.equal(ok.chronicle.epochs[0].bytes, 1234, '正常时读出真实字节数');
  assert.equal(ok.chronicle.epochs[0].ok, true);
  assert.equal(ok.chronicle.verifyOk, true);

  fs.rmSync(path.join(env.epochsDir, 'ep-1.jsonl'));
  const gone = buildDiagnostics(deps(env));
  assert.equal(gone.chronicle.epochs[0].bytes, 0);
  assert.match(String(gone.chronicle.epochs[0].missing ?? ''), /ENOENT/, '要带上缺失原因');
  assert.equal(gone.chronicle.epochs[0].ok, false, '文件没了就不能说 ok');
  assert.equal(gone.chronicle.verifyOk, false, '整体结论跟着下来');
});

test('已销毁的 epoch 不参与读写，也不会让整体变红', () => {
  const env = fakeEnv();
  const out = buildDiagnostics(deps(env));
  const old = out.chronicle.epochs.find((e) => e.id === 'ep-old');
  assert.deepEqual(old, { id: 'ep-old', destroyed: true, bytes: 0, records: 0, ok: true });
  assert.equal(out.chronicle.verifyOk, true);
});

test('配置缺项时填上真实默认值，别让键整个消失', () => {
  const env = fakeEnv();
  const out = buildDiagnostics(deps(env, { config: {} }));
  assert.deepEqual(out.config, {
    budget: 300,
    hotBytes: 2048,
    autoCapture: true,
    memoryScope: 'shared',
    scope: 'global',
    render: 'legend',
  });

  const custom = buildDiagnostics(deps(env, { config: { budget: 120, render: 'plain' } }));
  assert.equal(custom.config.budget, 120, '显式值不要被默认值盖掉');
  assert.equal(custom.config.render, 'plain');
});

test('库统计炸了也要出自检，而不是 500', () => {
  const env = fakeEnv();
  const out = buildDiagnostics(
    deps(env, {
      ledger: {
        stats: () => {
          throw new Error('database is not open');
        },
        schemaVersion: () => {
          throw new Error('database is not open');
        },
      },
    })
  );
  assert.equal(out.ok, true, '自检本身不能因为库坏了就失败');
  assert.equal(out.db.total, 0);
  assert.deepEqual(out.db.byKind, {});
  assert.equal(out.db.schemaVersion, null);
});

test('日志只读尾部：最后一条 ERROR 要能找出来，且不读整个文件', () => {
  const env = fakeEnv();
  const logPath = path.join(path.dirname(env.dbPath), 'hook-errors.log');
  const filler = (n) => `2026-10-28T00:00:00Z NOTE filler ${n} ${'y'.repeat(40)}`;
  const lines = [];
  for (let i = 0; i < 400; i += 1) lines.push(filler(i));
  lines.push(
    '2026-10-28T01:00:00Z ERROR denied(cross-origin) GET /loom/state origin=https://evil.example'
  );
  lines.push('2026-10-28T01:00:01Z NOTE 之后还有正常流水');
  fs.writeFileSync(logPath, lines.join(NL) + NL);

  const out = buildDiagnostics(deps(env));
  assert.ok(out.log.bytes > 8192, '这个用例要造出比一次读取上限更大的文件才有意义');
  assert.match(String(out.log.lastError ?? ''), /denied\(cross-origin\)/);
});

test('不泄露秘密：只报告令牌在不在', () => {
  const env = fakeEnv();
  const out = buildDiagnostics(
    deps(env, { gate: { tokenSet: true, ownOrigin: null, shellOrigins: [], deniedDistinct: 0 } })
  );
  const dump = JSON.stringify(out);
  assert.match(dump, /"tokenSet":true/);
  assert.doesNotMatch(dump, /"token":/, '键名和值都不该出现');
});

test('口径分开报：断言 / 状态行 / 原话条数各一个数', () => {
  const got = buildDiagnostics({
    dbPath: path.join(os.tmpdir(), 'loom-nope', 'loom.db'),
    epoch: 'ep-1',
    chronicle: {
      dir: os.tmpdir(),
      epochs: () => [{ id: 'ep-1', destroyed: false }],
      verifyFast: () => ({ ok: true }),
      stats: () => ({ records: 77 }),
    },
    ledger: {
      stats: () => ({ total: 12, byKind: { fact: 9, rule: 2, state: 1 } }),
      schemaVersion: () => 3,
    },
    config: {},
    gate: { tokenSet: true, ownOrigin: null, shellOrigins: [], deniedDistinct: 0 },
  });
  assert.equal(got.db.byKind.state, 1);
  assert.equal(got.db.stateLines, 1);
  assert.equal(got.db.claimsActive, 11, '状态行不该算进断言数');
  assert.equal(got.db.archiveRecords, 77);
  assert.match(String(got.db.note), /claimsActive/);
});

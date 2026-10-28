// 时效：一条「现在有几条记忆」的统计，三天后就是假话。
//
// 上一轮真出过：库里躺着一条「LOOM 仅 1 条、灵枢 74 节点」，被当成现状反复引用，
// 直到用户自己翻出来手动作废。这组用例钉住两层防线：
//   1. 读数自带寿命（带计数单位的句子三天过期；参数类数字不过期）
//   2. 被新数据推翻就换掉（同话题、数字变了 → 旧的标失效并指向新的）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshnessOf, findContradictions, SNAPSHOT_TTL_MS } from '../src/freshness.js';
import { apply } from '../../loom-dsh/index.js';

test('读数带寿命，参数不带', () => {
  assert.equal(freshnessOf('LOOM 现在有 8 条记忆。').snapshot, true);
  assert.equal(freshnessOf('灵枢 84 个节点。').snapshot, true);
  assert.equal(freshnessOf('召回一次 66 token。').snapshot, true);
  assert.equal(freshnessOf('/loom/state 8ms。').snapshot, true);

  assert.equal(freshnessOf('预发端口固定在 8081。').snapshot, false, '端口是参数，不该过期');
  assert.equal(freshnessOf('Node 版本 22.22.1。').snapshot, false);
  assert.equal(freshnessOf('提交信息一律用中文写。').snapshot, false);

  const f = freshnessOf('现在 3 条。');
  assert.equal(f.ttlMs, SNAPSHOT_TTL_MS);
  assert.equal(freshnessOf('没有数字的一句话。').ttlMs, 0);
});

test('同一个话题、数字变了 → 旧的被推翻', () => {
  const old = { id: 'old', kind: 'fact', aiw: 'LOOM 记忆库现在只有 1 条，灵枢 74 个节点。' };
  const next = { aiw: 'LOOM 记忆库现在有 8 条，灵枢 84 个节点。', kind: 'fact' };
  const hits = findContradictions([old], next);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'old');
});

test('数字一样、话题不同 → 不算推翻（交给重复合并）', () => {
  assert.equal(
    findContradictions([{ id: 'a', kind: 'fact', aiw: '预发端口 8081。' }], {
      aiw: '预发端口 8081。',
      kind: 'fact',
    }).length,
    0
  );
  assert.equal(
    findContradictions([{ id: 'b', kind: 'fact', aiw: '灵枢 84 个节点。' }], {
      aiw: '预发端口改成 8081。',
      kind: 'fact',
    }).length,
    0,
    '话题不重合就不是同一件事'
  );
});

test('kind 不同不算推翻', () => {
  assert.equal(
    findContradictions([{ id: 'r', kind: 'rule', aiw: '库里最多留 8 条记忆。' }], {
      aiw: '库里实际有 8 条记忆。',
      kind: 'fact',
    }).length,
    0
  );
});

function boot(dbPath) {
  const tools = new Map();
  const cleanups = [];
  const base = {
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
      return d;
    },
    on: () => () => {},
    get: () => undefined,
    inject: (_deps, cb) => cb(base),
  };
  const ctx = new Proxy(base, {
    get(t, k) {
      if (typeof k === 'symbol' || k === 'then') return undefined;
      if (k in t) return t[k];
      throw new Error('no ' + String(k));
    },
  });
  apply(ctx, { dbPath, hot: false });
  return {
    write: (line, kind = 'fact') => tools.get('memory_write').execute({ line, kind }, {}),
    dispose: () =>
      cleanups.forEach((f) => {
        f();
      }),
  };
}

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-fresh-'));
  return Promise.resolve(fn(path.join(dir, 'loom.db'))).finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
}

async function dump(dbPath, sql) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  const rows = db.prepare(sql).all();
  db.close();
  return rows;
}

test('写一条新读数，旧读数自动作废并指向新的', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    const old = await app.write('LOOM 记忆库现在只有 1 条，灵枢 74 个节点。', 'fact');
    const fresh = await app.write('LOOM 记忆库现在有 8 条，灵枢 84 个节点。', 'fact');

    // 读数带寿命（valid_to 在未来），所以「还活着」= 没有失效时间或还没到
    const alive = await dump(
      dbPath,
      `SELECT id FROM claim WHERE valid_to IS NULL OR valid_to > ${Date.now()}`
    );
    assert.equal(alive.length, 1, `应该只剩新的一条，实际 ${alive.length}`);
    assert.equal(alive[0].id, fresh.id);

    const dead = await dump(
      dbPath,
      "SELECT superseded_by, reason FROM claim c LEFT JOIN supersede_log s ON s.old_id = c.id WHERE c.id = '" +
        old.id +
        "'"
    );
    assert.equal(dead[0].superseded_by, fresh.id);
    assert.equal(dead[0].reason, '被新数据推翻', '理由要留痕，否则将来不知道谁推翻了谁');
    app.dispose();
  }));

test('读数自带寿命：三天后自动不再注入', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    await app.write('现在库里有 12 条记忆。', 'fact');
    const rows = await dump(dbPath, "SELECT valid_to FROM claim WHERE kind = 'fact'");
    assert.ok(Number(rows[0].valid_to) > Date.now(), '带计数单位的断言应该带失效时间');

    await app.write('预发端口固定在 8081。', 'fact');
    const p = await dump(dbPath, "SELECT valid_to FROM claim WHERE aiw LIKE '%8081%'");
    assert.equal(p[0].valid_to, null, '参数类事实不该自带寿命');
    app.dispose();
  }));

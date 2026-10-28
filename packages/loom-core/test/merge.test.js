// 重复合并：同一件事说过三遍，不该在库里躺三条。
//
// 用户对记忆的要求只有三档：原文（绝不能删）、AI文、AI文摘要。合并就是第三档——
// 新的留下、旧的标失效并指向新的，链本身就是摘要。原文那一档在 L0 里不动。
// 这组用例钉住三条"不能误删"的边界：不同 kind 不算重复、数值不同不算重复、
// 短句不参与比较。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { similarity, findDuplicates } from '../src/merge.js';
import { apply } from '../../loom-dsh/index.js';

const c = (id, kind, aiw) => ({ id, kind, aiw });

test('说法不同但意思一样 → 高相似', () => {
  const a = '面板上的文案一律说人话，不要出现英文术语。';
  const b = '面板文案一律要说人话，不能出现英文术语。';
  assert.ok(similarity(a, b) > 0.66, `相似度应该够高：${similarity(a, b)}`);
});

test('内容无关 → 低相似', () => {
  assert.ok(similarity('预发端口固定在 8081。', '提交信息一律用中文写。') < 0.2);
  assert.ok(
    similarity('面板文案说人话。', '面板文案一律说人话，不要英文。') < 0.66,
    '一半重合不该算同一件事'
  );
});

test('数值不同不算重复：8081 和 8080 是两条事实', () => {
  const hits = findDuplicates([c('old', 'fact', '预发端口固定在 8080。')], {
    aiw: '预发端口固定在 8081。',
    kind: 'fact',
  });
  assert.equal(hits.length, 0, '参数改了就是新事实，合并掉等于把真的那条丢了');
});

test('kind 不同不算重复', () => {
  const hits = findDuplicates([c('old', 'rule', '提交信息一律用中文写，不许出现英文。')], {
    aiw: '提交信息一律用中文写，不许出现英文。',
    kind: 'fact',
  });
  assert.equal(hits.length, 0);
});

test('太短的句子不参与比较（二元组太少，重合度天然虚高）', () => {
  assert.equal(
    findDuplicates([c('old', 'fact', '用 pnpm')], { aiw: '用 npm', kind: 'fact' }).length,
    0
  );
});

test('真重复会被指出来，且按相似度排序', () => {
  const hits = findDuplicates(
    [
      c('a', 'pref', '面板上的文案一律说人话，不要出现英文术语。'),
      c('b', 'pref', '面板文案一律要说人话，不能出现英文术语。'),
      c('z', 'pref', '另一个完全无关的偏好，说说字体大小。'),
    ],
    { id: 'new', aiw: '面板文案一律说人话，不要出现英文术语。', kind: 'pref' }
  );
  assert.equal(hits.length, 2);
  assert.ok(hits[0].score >= hits[1].score);
  assert.ok(!hits.some((h) => h.id === 'new'), '自己不能和自己重复');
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-merge-'));
  return Promise.resolve(fn(path.join(dir, 'loom.db'))).finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
}

test('写两遍同一件事，库里只留一条有效', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    const first = await app.write('面板上的文案一律说人话，不要出现英文术语。', 'pref');
    const second = await app.write('面板文案一律要说人话，不能出现英文术语。', 'pref');
    assert.notEqual(first.id, second.id, '两条内容哈希不同，id 本来就该不同');

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const rows = db
      .prepare("SELECT id, valid_to, superseded_by FROM claim WHERE kind = 'pref'")
      .all();
    db.close();
    const alive = rows.filter((r) => r.valid_to == null);
    assert.equal(alive.length, 1, `应该只剩一条有效，实际 ${alive.length}`);
    assert.equal(alive[0].id, second.id, '新的那条留下');
    const dead = rows.find((r) => r.id === first.id);
    assert.equal(dead.superseded_by, second.id, '旧的指向新的：这条链就是摘要');
    app.dispose();
  }));

test('参数改了不会被合并掉', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    await app.write('预发端口固定在 8080。', 'fact');
    await app.write('预发端口固定在 8081。', 'fact');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const alive = db.prepare('SELECT COUNT(*) n FROM claim WHERE valid_to IS NULL').get().n;
    db.close();
    assert.equal(alive, 2, '改了数值就是新事实，旧的不能被顶掉');
    app.dispose();
  }));

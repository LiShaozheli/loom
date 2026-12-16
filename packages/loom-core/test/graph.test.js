import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteLedger } from '../src/sqlite-ledger.js';

const seed = (db, id, kind = 'fact') =>
  db.put({
    id,
    kind,
    body: `原文 ${id}`,
    aiw: `正文 ${id}。`,
    title: `标题 ${id}`,
    confidence: 'high',
    source: { eventId: 'e' },
    epochId: 'ep',
    taint: 'none',
    validFrom: 1,
    salience: 1,
    useCount: 0,
    cold: false,
  });

test('连边后两边都能查到', () => {
  const db = new SqliteLedger(':memory:');
  seed(db, 'a');
  seed(db, 'b');
  db.link('a', 'b', { type: 'causal' });

  assert.equal(db.edgesOf('a').length, 1);
  assert.equal(db.edgesOf('b').length, 1);
  assert.equal(db.edgesOf('b')[0].other, 'a');
  db.close();
});

test('自环与空值被忽略', () => {
  const db = new SqliteLedger(':memory:');
  seed(db, 'a');
  assert.equal(db.link('a', 'a'), null);
  assert.equal(db.link('a', ''), null);
  assert.equal(db.edgesOf('a').length, 0);
  db.close();
});

test('related 走 BFS，带距离', () => {
  const db = new SqliteLedger(':memory:');
  for (const id of ['a', 'b', 'c']) seed(db, id);
  db.link('a', 'b');
  db.link('b', 'c');

  const one = db.related('a', { depth: 1 });
  assert.deepEqual(
    one.map((x) => x.id),
    ['b']
  );

  const two = db.related('a', { depth: 2 });
  assert.ok(two.some((x) => x.id === 'c' && x.distance === 2));
  db.close();
});

test('related 可按边类型过滤', () => {
  const db = new SqliteLedger(':memory:');
  seed(db, 'a');
  seed(db, 'b');
  seed(db, 'c');
  db.link('a', 'b', { type: 'causal' });
  db.link('a', 'c', { type: 'semantic' });

  const only = db.related('a', { depth: 1, type: 'causal' });
  assert.deepEqual(
    only.map((x) => x.id),
    ['b']
  );
  db.close();
});

test('环不会死循环', () => {
  const db = new SqliteLedger(':memory:');
  seed(db, 'a');
  seed(db, 'b');
  db.link('a', 'b');
  db.link('b', 'a');
  const r = db.related('a', { depth: 3 });
  assert.equal(r.filter((x) => x.id === 'b').length, 1);
  db.close();
});

test('重复连同一条边不会翻倍', () => {
  const db = new SqliteLedger(':memory:');
  seed(db, 'a');
  seed(db, 'b');
  db.link('a', 'b');
  db.link('a', 'b');
  assert.equal(db.edgesOf('a').length, 1);
  db.close();
});

// P3 图与实体：边有效期过滤、实体/别名挂接与提及检索

function putClaim(ledger, id, aiw, kind = 'fact') {
  return ledger.put({
    id,
    kind,
    body: aiw,
    aiw,
    title: aiw.slice(0, 12),
    confidence: 'medium',
    epochId: 'ep-test',
    taint: 'none',
    validFrom: Date.now(),
  });
}

test('边有效期：过期边不出现在 edgesOf/related，未来有效边正常遍历', () => {
  const l = new SqliteLedger(':memory:');
  putClaim(l, 'a', '预发端口是 8081');
  putClaim(l, 'b', '预发机走跳板机');
  putClaim(l, 'c', '灰度发布先放量 5%');
  const now = Date.now();
  l.link('a', 'b', { type: 'semantic', validFrom: now - 1000, validTo: now - 1 });
  l.link('a', 'c', { type: 'causal', validFrom: now, validTo: now + 60_000 });
  assert.equal(l.edgesOf('a').length, 1);
  const r = l.related('a', { depth: 1 });
  assert.equal(r.length, 1);
  assert.equal(r[0].id, 'c');
  assert.equal(r[0].type, 'causal');
  assert.equal(r[0].validTo > now, true);
  l.close();
});

test('实体与别名：挂接后可查 claimsOfEntity，别名命中同一实体，entitiesMentioned 识别提及', () => {
  const l = new SqliteLedger(':memory:');
  putClaim(l, 'c1', '用户听歌偏爱少女音，喜欢小蜗那首《微醺》的副歌。', 'pref');
  putClaim(l, 'c2', 'AI文 论文已发 B 站与知乎。', 'fact');
  const e1 = l.putEntity('微醺');
  assert.ok(e1?.id);
  l.attachEntity('c1', e1.id);
  assert.deepEqual(
    l.claimsOfEntity('微醺').map((c) => c.id),
    ['c1']
  );
  const e2 = l.putEntity('AI文', 'AIW｜AI文论文');
  l.attachEntity('c2', e2.id);
  assert.deepEqual(
    l.claimsOfEntity('AIW').map((c) => c.id),
    ['c2']
  );
  assert.deepEqual(
    l.entitiesMentioned('讲《微醺》那首歌').map((e) => e.name),
    ['微醺']
  );
  l.close();
});

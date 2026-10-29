// 口语线索：AI文 是给注入用的短句，线索是给检索用的「你以后会怎么问起」。
// 这里守两件事：只出现在线索里的词搜得到；线索是从真实问法学来的，不是编的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteLedger, SCHEMA_VERSION } from '../src/sqlite-ledger.js';
import { scoreClaim } from '../src/router.js';
import { learnHints } from '../src/hints.js';

const claim = (extra = {}) => ({
  id: 'hint-1',
  kind: 'fact',
  body: '用户说经费不够了',
  aiw: '用户因经费问题换掉了模型提供商',
  title: '换模型',
  confidence: 0.9,
  source: { eventId: '#t' },
  epochId: 'ep',
  taint: 'none',
  validFrom: Date.now(),
  validUntil: null,
  salience: 1,
  useCount: 0,
  cold: false,
  sessionId: null,
  hints: null,
  ...extra,
});

test('账本 v3 有 hints 列，写进去能读回来', () => {
  const ledger = new SqliteLedger(':memory:');
  assert.equal(ledger.schemaVersion(), SCHEMA_VERSION);
  ledger.put(claim({ hints: '不是语音的不认｜掐住脖子的歌声' }));
  assert.equal(ledger.get('hint-1').hints, '不是语音的不认｜掐住脖子的歌声');
  ledger.close();
});

test('线索进检索索引：只在线索里出现的词也找得到', () => {
  const ledger = new SqliteLedger(':memory:');
  ledger.put(claim({ hints: '不是语音的不认｜掐住脖子的歌声' }));
  assert.equal(ledger.search('掐住脖子', { limit: 5 }).length, 1, '线索里的词要能命中');
  assert.equal(ledger.search('经费', { limit: 5 }).length, 1, 'AI文 里的词照旧能命中');
  ledger.close();
});

test('没有线索的老条目照常工作', () => {
  const ledger = new SqliteLedger(':memory:');
  ledger.put(claim());
  assert.equal(ledger.get('hint-1').hints, null);
  assert.equal(ledger.search('经费', { limit: 5 }).length, 1);
  ledger.close();
});

test('打分也认线索：只在线索里出现的词不该被 minScore 滤成 0 分', () => {
  const route = { query: '掐住脖子', entities: [], kinds: ['story'] };
  const withHints = {
    aiw: '用户要求唱歌，表明只接受语音版',
    title: '听歌',
    body: '',
    hints: '不是语音的不认｜掐住脖子的歌声',
    kind: 'story',
  };
  assert.equal(scoreClaim({ ...withHints, hints: null }, route), 0, '没有线索时本来就该是 0');
  assert.ok(scoreClaim(withHints, route) >= 0.05, '有线索时，问题里的词要能透过 minScore');
});

test('学线索：正文没覆盖的说法会被记下来', () => {
  // 「钱包瘪了」与「经费不够」是同一个意思的两种说法，正文里一个字都没有
  assert.equal(learnHints(claim(), '钱包瘪了'), '钱包瘪了');
});

test('学线索：正文里本来就有这句话，学了等于没学', () => {
  assert.equal(learnHints(claim(), '经费不够'), null, '这些字 body 里都有，靠 body 就搜得到');
});

test('学线索：问法太短、太长、已经学过，都不记', () => {
  assert.equal(learnHints(claim(), '钱'), null);
  assert.equal(learnHints(claim(), '这是一段特别长的问题'.repeat(5)), null);
  assert.equal(learnHints(claim({ hints: '钱包瘪了' }), '钱包瘪了'), null);
});

test('学线索：最多三句，新的挤掉旧的', () => {
  const c = claim({ hints: '甲甲乙乙｜丙丙丁丁｜戊戊己己' });
  assert.equal(learnHints(c, '庚庚辛辛'), '丙丙丁丁｜戊戊己己｜庚庚辛辛');
});

test('写入线索时重算 bg：不然新学的线索永远搜不到', () => {
  const ledger = new SqliteLedger(':memory:');
  ledger.put(claim());
  assert.equal(ledger.search('钱包瘪了', { limit: 5 }).length, 0, '学之前搜不到');

  const merged = learnHints(ledger.get('hint-1'), '钱包瘪了');
  assert.ok(merged);
  assert.ok(ledger.setHints('hint-1', merged));
  assert.equal(ledger.search('钱包瘪了', { limit: 5 }).length, 1, '学之后要能搜到（bg 已重算）');
  assert.equal(ledger.get('hint-1').hints, '钱包瘪了', 'hints 也真的落库了');
  ledger.close();
});

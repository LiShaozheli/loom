import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteLedger } from '../src/sqlite-ledger.js';
import { ingest } from '../src/ingest.js';
import { recall } from '../src/recall.js';
import { buildHotMemory } from '../src/hot.js';
import { boundednessOf, TEMPORAL_WINDOW_MS } from '../src/bounded.js';

const DAY = 86_400_000;

/** 只能在内存库上跑：绝不碰 C:/Users/11547/.dsh/loom/loom.db */
const fresh = () => new SqliteLedger(':memory:');

const add = (ledger, line, extra = {}) =>
  ingest({
    line,
    body: line,
    kind: 'fact',
    epochId: 'ep-test',
    ledger,
    source: { eventId: '#测试' },
    ...extra,
  });

test('boundednessOf：范围词 ∧ 行为词 → 限时 14 天', () => {
  const b = boundednessOf('我最近不喜欢喝咖啡了');
  assert.equal(b.bounded, true);
  assert.equal(b.reason, 'bounded');
  assert.equal(b.ttlMs, TEMPORAL_WINDOW_MS);
  assert.equal(TEMPORAL_WINDOW_MS, 14 * DAY);
});

test('boundednessOf：永久词优先 → 不是限时', () => {
  for (const line of ['以后都别喝咖啡', '永远少喝咖啡', '再也不喝咖啡了', '从此戒咖啡']) {
    const b = boundednessOf(line);
    assert.equal(b.bounded, false, line);
    assert.equal(b.reason, 'permanent-word', line);
  }
});

test('boundednessOf：只有范围词或只有行为词都不算限时', () => {
  assert.equal(boundednessOf('最近天气不错').bounded, false);
  assert.equal(boundednessOf('别喝咖啡').bounded, false);
});

test('ingest：限时条目带 validUntil ≈ now + 14 天，注入里带「（最近，至」', () => {
  const ledger = fresh();
  const now = Date.now();
  const r = add(ledger, '我最近不喜欢喝咖啡了');
  assert.equal(r.ok, true);

  const c = ledger.get(r.claim.id);
  assert.ok(c.validTo, 'bounded 条目必须写 valid_to');
  const days = (c.validTo - now) / DAY;
  assert.ok(Math.abs(days - 14) < 0.01, `validTo - now = ${days} 天`);

  const hot = buildHotMemory([c]);
  assert.ok(hot.text.includes('（最近，至'), hot.text);
  ledger.close();
});

test('过期后：注入一行都不剩，recall() 返回 0', () => {
  const ledger = fresh();
  const r = add(ledger, '我最近不喜欢喝咖啡了');
  const id = r.claim.id;

  ledger.touch(id, { validUntil: Date.now() - 1000 });
  const expired = ledger.get(id);

  const hot = buildHotMemory([expired]);
  assert.equal(hot.text.includes('咖啡'), false);

  const got = recall({ query: '我最近是不是不喝咖啡了？', claims: [expired] });
  assert.equal(got.skipped, false);
  assert.equal(got.items.length, 0);
  assert.equal(got.pointers.length, 0);
  ledger.close();
});

test('ingest：永久说法不写 14 天窗口', () => {
  const ledger = fresh();
  const r = add(ledger, '以后都别喝咖啡');
  assert.equal(r.ok, true);
  const c = ledger.get(r.claim.id);
  assert.equal(c.validTo, undefined, '永久条目不该有到期日');
  assert.ok(!buildHotMemory([c]).text.includes('（最近，至'));
  ledger.close();
});

test('recall 回归：明天到期的 fact 今天必须返回 1（修复前是 0）', () => {
  const ledger = fresh();
  const now = Date.now();
  const r = add(ledger, '明天到期的发布窗口是 09:30', { validUntil: now + DAY });
  assert.equal(r.ok, true);

  const got = recall({ query: '明天到期的发布窗口是什么时候？', claims: [ledger.get(r.claim.id)] });
  assert.equal(got.items.length, 1);
  assert.equal(got.items[0].claimId, r.claim.id);
  ledger.close();
});

test('ingest：快照读数有到期日，但不算「有时限的说法」，不标「最近」', () => {
  const ledger = fresh();
  const now = Date.now();
  // 读数：调用方显式给 3 天 TTL，句面里没有「最近…不…」这种说法。
  // 它的到期日是我们设的，不是用户说「最近」。标成「最近」会把一句读数
  // 伪装成一条临时偏好——这正是 T005 要收窄的那个洞。
  const r = add(ledger, '账本里现在有 132 条断言', { validUntil: now + 3 * DAY });
  const c = ledger.get(r.claim.id);
  assert.equal(c.temporal, 'ttl');
  const hot = buildHotMemory([c]);
  assert.ok(hot.text.includes('132'), hot.text);
  assert.ok(!hot.text.includes('（最近，至'), hot.text);
  ledger.close();
});

test('ingest：句面自带时限的条目 temporal 标 bounded', () => {
  const ledger = fresh();
  const r = add(ledger, '我最近不喜欢喝咖啡了');
  assert.equal(ledger.get(r.claim.id).temporal, 'bounded');
  ledger.close();
});

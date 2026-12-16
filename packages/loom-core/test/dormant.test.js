import test from 'node:test';
import assert from 'node:assert/strict';

import { findDormant } from '../src/dormant.js';

const DAY = 86_400_000;
const now = Date.UTC(2026, 9, 30, 2, 0, 0);
const daysAgo = (n) => now - n * DAY;

const claim = (over = {}) => ({
  id: 'aaaaaaaa1111',
  kind: 'fact',
  title: '标题',
  aiw: '用户说的某件事。',
  validFrom: daysAgo(10),
  useCount: 0,
  ...over,
});

test('从没被用过、又存得够久的，才进清单', () => {
  const rows = findDormant([claim(), claim({ validFrom: daysAgo(2) })], { now });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].days, 10);
  assert.equal(rows[0].id, 'aaaaaaaa');
});

test('被 recall 取过一次就不算沉睡', () => {
  assert.deepEqual(findDormant([claim({ useCount: 3 })], { now }), []);
});

test('被改写过的不算（下文才是有效说法）', () => {
  assert.deepEqual(findDormant([claim({ supersededBy: 'bbbbbbbb' })], { now }), []);
});

test('按天数从旧到新，最多给 limit 条', () => {
  const rows = findDormant(
    [
      claim({ id: 'aaaaaaaa0001', validFrom: daysAgo(8) }),
      claim({ id: 'bbbbbbbb0002', validFrom: daysAgo(30) }),
      claim({ id: 'cccccccc0003', validFrom: daysAgo(15) }),
    ],
    { now, limit: 2 }
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    ['bbbbbbbb', 'cccccccc']
  );
  assert.equal(rows[0].days, 30);
});

test('cold 的条目也列出来，但标出来（它更该处理）', () => {
  const rows = findDormant([claim({ cold: true })], { now });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cold, true);
});

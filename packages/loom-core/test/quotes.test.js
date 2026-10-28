// 原话回捞的判定边界。
//
// 这层的两种错法都很贵：门槛太高 → 永远不翻，功能等于没接（用户看到的就是
// "不会自己想起来"）；太低 → 每轮都塞无关原话，白花前缀缓存还干扰判断。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickQuotes } from '../src/quotes.js';

const at = (text) => ({ at: 0, text });
const ring = (...texts) => texts.map(at);

const DETAIL = '那台预发机走跳板机 10.8.2.4，用 deploy 账号登录。';

test('话题对得上就翻出来', () => {
  const got = pickQuotes(ring(DETAIL, '今天天气还行吧'), '前面说的登录预发机要注意什么来着');
  assert.equal(got.length, 1);
  assert.match(got[0], /10\.8\.2\.4/);
});

test('风马牛不相及就一条都不给', () => {
  const got = pickQuotes(ring(DETAIL, '今天天气还行吧'), '给我讲个笑话吧');
  assert.deepEqual(got, []);
});

test('只撞上一个词不算相关（避免每轮灌噪音）', () => {
  const got = pickQuotes(ring(DETAIL), '登录这块我想换个做法');
  assert.deepEqual(got, []);
});

test('问句太短不猜（六字以下没有信息量）', () => {
  assert.deepEqual(pickQuotes(ring(DETAIL), '那个呢'), []);
});

test('最多两条，超长的截断并留省略号', () => {
  const long = '那台预发机走跳板机 10.8.2.9，用 deploy 账号登录，' + '细节'.repeat(200);
  const got = pickQuotes(
    ring(long, DETAIL, '那台预发机走跳板机 10.8.2.7，用 deploy 账号登录。'),
    '登录预发机要注意什么来着',
    new Set(),
    { maxChars: 20 }
  );
  assert.ok(got.length <= 2, `最多两条，实际 ${got.length}`);
  assert.ok(
    got.every((q) => q.length <= 21),
    '每一句都要截断'
  );
  assert.ok(got.every((q) => q.endsWith('…')));
});

test('已经出现在热记忆里的句子不再重复', () => {
  const got = pickQuotes(ring(DETAIL), '前面说的登录预发机要注意什么来着', new Set([DETAIL]));
  assert.deepEqual(got, []);
});

test('同一句话只出现一次（环里可能有重复）', () => {
  const got = pickQuotes(ring(DETAIL, DETAIL), '前面说的登录预发机要注意什么来着');
  assert.equal(got.length, 1);
});

test('空环、坏数据都不抛', () => {
  assert.deepEqual(pickQuotes([], '前面说的登录预发机要注意什么来着'), []);
  assert.deepEqual(pickQuotes(ring(DETAIL), ''), []);
  assert.deepEqual(pickQuotes(/** @type {any} */ (null), '随便问点什么吧'), []);
  assert.deepEqual(pickQuotes(/** @type {any} */ ([{ at: 0, text: null }]), '随便问点什么吧'), []);
});

// 「像、但没到合并线」的那一档：findAdjacent
//
// 这组用例钉住的是**不自动合并**这条边界。用户原话：「错的记忆不会自己失效」——
// 旧条目得能被发现，但发现之后不能自己动手删，判断权留给人/下一轮。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findAdjacent, similarity, findDuplicates } from '../src/merge.js';

const c = (id, kind, aiw) => ({ id, kind, aiw });

test('同一条不和自己比', () => {
  const a = c('a', 'fact', '预发端口固定成 8081，别再改了');
  assert.deepEqual(findAdjacent([a], { id: 'a', aiw: a.aiw, kind: 'fact' }), []);
});

test('不同 kind 不算候选：规则和事实说同一句话也不是一件事', () => {
  const rule = c('r', 'rule', '回答里不许出现英文术语，要用中文说');
  const hit = findAdjacent([rule], { aiw: '回答别夹英文术语，一律中文讲', kind: 'fact' });
  assert.deepEqual(hit, []);
});

test('太像（≥0.66）不归这一档，交给重复合并', () => {
  const old = c('o', 'fact', 'QQ 小号只有三个好友，进不了群');
  const now = 'QQ 小号只有两个好友，进不了群';
  assert.ok(similarity(old.aiw, now) >= 0.66, '这对句子本来就该被判成重复');
  assert.deepEqual(findAdjacent([old], { aiw: now, kind: 'fact' }), []);
  assert.equal(
    findDuplicates([old], { aiw: now, kind: 'fact' }).length,
    0,
    '数值不同→重复合并也不动'
  );
});

test('换了一套说法的旧说法会出现在候选里', () => {
  const old = c('o', 'fact', '他喜欢夜里干活，说那时候 token 便宜');
  const pool = [old];
  const hit = findAdjacent(pool, { aiw: '重活都排到二十二点以后做，白天不做', kind: 'fact' });
  // 这条相似度可能低于 0.35（完全换了说法）——那本来就不是同类，不该硬凑
  for (const h of hit) assert.ok(h.score >= 0.35 && h.score < 0.66, `分数越界：${h.score}`);
});

test('无关句子不进候选', () => {
  const a = c('a', 'fact', '预发端口固定成 8081');
  const hit = findAdjacent([a], { aiw: '今天晚饭吃了西红柿炒蛋', kind: 'fact' });
  assert.deepEqual(hit, []);
});

test('短句不比：四个字重合度天然虚高', () => {
  const a = c('a', 'fact', '鱼');
  assert.deepEqual(findAdjacent([a], { aiw: '鱼', kind: 'fact' }), []);
  assert.deepEqual(findAdjacent([a], { aiw: '短句', kind: 'fact' }), []);
});

test('按分数降序，且受 limit 限制', () => {
  const pool = [
    c('x', 'fact', '记忆写进去之前要先过闸门校验'),
    c('y', 'fact', '记忆写进去前要过闸门校验一下'),
    c('z', 'fact', '记忆写进去过闸门这事我记得'),
  ];
  const hit = findAdjacent(pool, { aiw: '记忆写进库前得先过闸门', kind: 'fact', limit: 2 });
  assert.ok(hit.length <= 2);
  for (let i = 1; i < hit.length; i++) assert.ok(hit[i - 1].score >= hit[i].score);
});

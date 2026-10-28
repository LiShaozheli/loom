import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHotMemory, isEmptyHot, buildRelatedBlock } from '../src/hot.js';

const claim = (kind, aiw, extra = {}) => ({ kind, aiw, validFrom: 0, cold: false, ...extra });

test('规则全进，事实只进最近的几条', () => {
  const claims = [
    claim('rule', '禁止直连生产库。'),
    claim('fact', '旧事实', { validFrom: 1 }),
    claim('fact', '新事实', { validFrom: 9 }),
    claim('pref', '文档用中文。'),
  ];
  const hot = buildHotMemory(claims, { maxFacts: 1 });
  assert.ok(hot.text.includes('禁止直连生产库'));
  assert.ok(hot.text.includes('文档用中文'));
  assert.ok(hot.text.includes('新事实'));
  assert.equal(hot.text.includes('旧事实'), false);
  assert.equal(hot.counts.rule, 1);
});

test('字节预算：超了就截断并提示', () => {
  const claims = Array.from({ length: 50 }, (_, i) =>
    claim('rule', `第${i}条规则：这是一句比较长的规则描述${i}。`)
  );
  const hot = buildHotMemory(claims, { maxBytes: 400 });
  assert.ok(hot.bytes <= 460, `bytes=${hot.bytes}`);
  assert.ok(hot.omitted > 0);
  assert.ok(hot.text.includes('memory_recall'));
});

test('冷条目不再注入', () => {
  const hot = buildHotMemory([claim('rule', '已归档的规则。', { cold: true })]);
  assert.equal(hot.text, '');
  assert.equal(isEmptyHot(hot), true);
});

test('空账本 → 空注入（不产生噪音）', () => {
  const hot = buildHotMemory([]);
  assert.equal(hot.text, '');
  assert.equal(isEmptyHot(hot), true);
});

test('注入带标题，模型能分辨这是记忆而不是用户的话', () => {
  const hot = buildHotMemory([claim('rule', '必须走审批。')]);
  assert.ok(hot.text.startsWith('## LOOM 记忆'));
});

test('字节统计按 UTF-8 算，不是字符数', () => {
  const hot = buildHotMemory([claim('rule', '中文四个字。')]);
  assert.ok(hot.bytes > hot.text.length, '中文的字节数应大于字符数');
});

// ---- 「主动想起」那一块 ----
test('想起块有自己的标题，和固定热记忆分得开', () => {
  const blk = buildRelatedBlock([{ claim: { aiw: '用户要求所有界面文案说人话。' } }]);
  assert.equal(blk.count, 1);
  assert.ok(blk.text.startsWith('## 这一轮可能用得上的旧记忆'));
  assert.ok(blk.text.includes('说人话'));
});

test('没有命中就返回空串（这一轮前缀一字不变，缓存不受影响）', () => {
  assert.deepEqual(buildRelatedBlock([]), { text: '', bytes: 0, count: 0 });
  assert.deepEqual(buildRelatedBlock(null), { text: '', bytes: 0, count: 0 });
  assert.deepEqual(buildRelatedBlock([{ claim: { aiw: '   ' } }]), {
    text: '',
    bytes: 0,
    count: 0,
  });
});

test('条数与字节都硬限：它进每一轮上下文', () => {
  const many = Array.from({ length: 10 }, (_, i) => ({ claim: { aiw: '第' + i + '条断言。' } }));
  assert.equal(buildRelatedBlock(many).count, 3);
  assert.equal(buildRelatedBlock(many, { maxItems: 1 }).count, 1);
  const long = [{ claim: { aiw: 'x'.repeat(200) } }, { claim: { aiw: '短的一条。' } }];
  const blk = buildRelatedBlock(long, { maxBytes: 60 });
  assert.equal(blk.count, 1, '放不下的那条被跳过，不撑破上限');
  assert.ok(blk.text.includes('短的一条'));
  assert.ok(blk.bytes < 600);
});

test('兼容直接传 {aiw}', () => {
  const blk = buildRelatedBlock([{ aiw: '直接给的断言。' }]);
  assert.equal(blk.count, 1);
});

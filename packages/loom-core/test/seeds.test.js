// 故事沉淀池：不用问用户，也不让每句闲聊都进「我们之间」。
//
// 两条规则：回顾型的话先进池子（0.4，90 天寿命）；被再提起加一格，到 1 才转正。
// 这里只测判定与相似度，池子的加减在 session-inject.test.js 里用真实事件跑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pickSeed,
  pickReactionSeed,
  bigrams,
  jaccard,
  sameStory,
  SEED_TTL_MS,
} from '../src/seeds.js';

test('回顾型 + 有实质内容才进池子', () => {
  assert.ok(pickSeed('上次你唱歌给我听，最后真发了一段过来'));
  assert.ok(pickSeed('那天你说改到你满意为止，结果真改了一晚上'));
  assert.equal(pickSeed('今天天气不错'), null, '没有回顾信号，只是普通陈述');
  assert.equal(pickSeed('上次'), null, '太短，没有内容');
  assert.equal(pickSeed('还记得吗？'), null, '把记忆的活儿交给我问句，不是陈述');
  assert.equal(pickSeed('a'.repeat(200)), null, '太长，粘上来的是日志不是经历');
});

test('相似度按二元组算，能认出同一件事的两种说法', () => {
  const a = '上次你唱歌给我听，最后真发了一段过来';
  const b = '上次你唱歌给我听，那段真的太逗了';
  const c = '预发端口改成 8081 了';
  assert.ok(sameStory(a, b), '同一件事换个说法要认得出来');
  assert.equal(sameStory(a, c), false, '不相干的两句话不能被粘在一起');
  assert.ok(jaccard(bigrams(a), bigrams(b)) > 0.2, '二元组相似度本身也要有点数');
  assert.equal(jaccard(bigrams(''), bigrams('随便一句')), 0);
  // 前半句一样、后半句换掉是最常见的情形：光看 Jaccard 会漏
  assert.ok(sameStory('那天你说改到你满意为止', '那天你说改到你满意为止，结果真改了'));
});

test('池子里的事有寿命：90 天没人提就退场', () => {
  assert.equal(SEED_TTL_MS, 90 * 24 * 60 * 60 * 1000);
});

test('反应型的话也能进池子，但带命令味的、太短太长的都不收', () => {
  assert.ok(pickReactionSeed('唉，这事儿挺烦的'), '"唉"这种有分量的话要收');
  assert.ok(pickReactionSeed('这个改得不错，我喜欢'));
  assert.equal(pickReactionSeed('帮我把这个改成蓝色的'), null, '派活的话不进池子');
  assert.equal(pickReactionSeed('好的'), null, '太短，什么态度都读不出来');
  assert.equal(pickReactionSeed('x'.repeat(80)), null, '太长');
  assert.equal(pickReactionSeed('端口 8081 已经开了'), null, '没有态度就不是故事');
});

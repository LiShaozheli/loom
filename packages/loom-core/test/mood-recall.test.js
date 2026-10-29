// 情绪触发的定向回想：你说"累"，它去翻一条主题对得上的旧事——只给材料，不给台词。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moodCue, moodRecallCue, buildMoodRecall, moodRecallLine } from '../src/mood.js';

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 9, 28, 12, 0, 0);

const claim = (extra = {}) => ({
  id: 'm-1',
  kind: 'story',
  body: '连着两周加班到十一点，回家还要改代码',
  aiw: '用户连着两周加班到十一点，累到不想说话',
  title: '加班',
  confidence: 0.9,
  source: { eventId: '#t' },
  epochId: 'ep',
  taint: 'none',
  validFrom: NOW - 6 * DAY,
  validUntil: null,
  salience: 1,
  useCount: 0,
  cold: false,
  sessionId: null,
  hints: null,
  ...extra,
});

test('情绪识别：认出累/烦/难过，普通话说不出情绪的句子返回 null', () => {
  assert.equal(moodCue('今天好累啊')?.mood, '累');
  assert.equal(moodCue('烦死了，不干了')?.mood, '烦');
  assert.equal(moodCue('这事就这么定了吧'), null);
  assert.equal(moodCue(''), null);
});

test('定向回想：你说累，挑出上次让你累的那件事', () => {
  const cue = moodRecallCue({ text: '今天加班好累', claims: [claim()], now: NOW });
  assert.ok(cue, '应该挑得到');
  assert.equal(cue.mood, '累');
  assert.equal(cue.claim.id, 'm-1');
});

test('挑不到就沉默：没有主题对得上的旧事，返回 null（不硬凑）', () => {
  const cue = moodRecallCue({ text: '今天好累', claims: [claim()], now: NOW });
  // "加班"在候选里、"今天好累"里没有加班 → 只共享"累"？"累"是情绪词，已被剔出主题匹配
  assert.equal(cue, null);
});

test('规则、偏好、环境不参与「上次你也这样」', () => {
  const cue = moodRecallCue({
    text: '今天加班好累',
    claims: [claim({ kind: 'rule' }), claim({ kind: 'pref', id: 'm-2' })],
    now: NOW,
  });
  assert.equal(cue, null);
});

test('冷掉的、太老的不提', () => {
  assert.equal(
    moodRecallCue({ text: '今天加班好累', claims: [claim({ cold: true })], now: NOW }),
    null
  );
  assert.equal(
    moodRecallCue({
      text: '今天加班好累',
      claims: [claim({ validFrom: NOW - 400 * DAY })],
      now: NOW,
    }),
    null,
    '默认只翻一年内的'
  );
});

test('线索也参与匹配：旧事本身没写加班，但线索里写过', () => {
  const cue = moodRecallCue({
    text: '今天加班好累',
    claims: [claim({ aiw: '用户连着两周很疲惫', hints: '加班｜累｜不想说话' })],
    now: NOW,
  });
  assert.ok(cue, '线索写的正是「以后可能怎么被问起」');
});

test('给材料不给台词：那一行是陈述旧事，不带问句', () => {
  const cue = moodRecallCue({ text: '今天加班好累', claims: [claim()], now: NOW });
  const line = moodRecallLine(cue);
  assert.match(line, /^- 上次你说累：/);
  assert.ok(!/[？?]/.test(line), '不替模型生成问句');
  assert.ok(/（\d\d-\d\d）$/.test(line), '要带日期，否则读的人不知道多旧');
});

test('整块：只在挑到东西时才出现，挑不到返回空串', () => {
  const hit = buildMoodRecall([claim()], { text: '今天加班好累', now: NOW });
  assert.equal(hit.count, 1);
  assert.match(hit.text, /## 上次类似的事（提不提你决定）/);
  assert.ok(hit.bytes > 0);

  const miss = buildMoodRecall([claim()], { text: '今天好累', now: NOW });
  assert.deepEqual(miss, { text: '', count: 0, bytes: 0 });
});

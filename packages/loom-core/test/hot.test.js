import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHotMemory,
  isEmptyHot,
  buildRelatedBlock,
  buildAgedBlock,
  dueInDays,
} from '../src/hot.js';

const DAY = 86_400_000;
// 固定一个本地时间点，别让测试结果跟着"现在几点跑"变：日期相关逻辑按本地日界算。
const NOW_D = new Date(2026, 9, 28, 12, 0, 0);
const NOW = NOW_D.getTime();

const claim = (kind, aiw, extra = {}) => ({ kind, aiw, validFrom: 0, cold: false, ...extra });

const pad = (n) => String(n).padStart(2, '0');
const dayStr = (offsetDays = 0) => {
  const d = new Date(NOW + offsetDays * DAY);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// ---- 热记忆（一直在场的那一块） ----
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

// ---- 「该想起的」：按年龄捞回来的那一块 ----
test('到点想起：只挑放够天数的未完成事/结论/流程，事实与规则不掺和', () => {
  const claims = [
    { kind: 'open', aiw: '把记忆过期机制补上。', validFrom: NOW - 5 * DAY, cold: false },
    { kind: 'decision', aiw: '先不换数据库。', validFrom: NOW - 3 * DAY, cold: false },
    { kind: 'fact', aiw: '端口是 8081。', validFrom: NOW - 90 * DAY, cold: false },
    { kind: 'rule', aiw: '禁止直连生产库。', validFrom: NOW - 900 * DAY, cold: false },
    { kind: 'open', aiw: '刚提的事。', validFrom: NOW - 1 * DAY, cold: false },
  ];
  const blk = buildAgedBlock(claims, { now: NOW });
  assert.equal(blk.count, 2);
  assert.ok(blk.text.includes('把记忆过期机制补上'));
  assert.ok(blk.text.includes('先不换数据库'));
  assert.ok(blk.text.includes('5 天前'), '要带上年龄，不然不知道有多旧');
  assert.equal(blk.text.includes('端口是 8081'), false, '事实不靠提一句维护');
  assert.equal(blk.text.includes('禁止直连生产库'), false);
  assert.equal(blk.text.includes('刚提的事'), false, '没到门槛的不提');
});

test('到点想起：没有够老的条目就返回空串（前缀一字不变）', () => {
  assert.deepEqual(buildAgedBlock([], { now: NOW }), {
    text: '',
    bytes: 0,
    count: 0,
    due: 0,
    dueItems: [],
  });
  assert.equal(buildAgedBlock(null, { now: NOW }).text, '');
  const fresh = [{ kind: 'open', aiw: '刚写的事。', validFrom: NOW - 1000, cold: false }];
  assert.equal(buildAgedBlock(fresh, { now: NOW }).text, '');
});

test('到点想起：已经用过的不再催（按上次用到算年龄）', () => {
  const claims = [
    {
      kind: 'open',
      aiw: '很久以前提的但昨天刚用到。',
      validFrom: NOW - 30 * DAY,
      lastUsedAt: NOW - DAY,
    },
  ];
  assert.equal(buildAgedBlock(claims, { now: NOW }).count, 0);
});

test('到点想起：条数与字节都硬限', () => {
  const many = Array.from({ length: 6 }, (_, i) => ({
    kind: 'open',
    aiw: `第${i}件没做完的事。`,
    validFrom: NOW - (10 + i) * DAY,
    cold: false,
  }));
  assert.equal(buildAgedBlock(many, { now: NOW }).count, 2);
  const tight = buildAgedBlock(many, { now: NOW, maxItems: 1, maxBytes: 20 });
  assert.equal(tight.count, 0, '一条都放不下就不硬塞');
  assert.ok(buildAgedBlock(many, { now: NOW, maxItems: 1 }).bytes < 240);
});

test('到点想起：热记忆里已经念过的句子不再重复提一遍', () => {
  const claims = [
    {
      kind: 'open',
      aiw: '已经在上面的列表里念过的一句。',
      validFrom: NOW - 5 * DAY,
      cold: false,
    },
    { kind: 'open', aiw: '这一条还没念过。', validFrom: NOW - 4 * DAY, cold: false },
  ];
  const blk = buildAgedBlock(claims, {
    now: NOW,
    excludeText: '## LOOM 记忆\n- 已经在上面的列表里念过的一句。',
  });
  assert.equal(blk.count, 1);
  assert.ok(blk.text.includes('这一条还没念过'));
  assert.equal(blk.text.includes('已经在上面的列表里念过的一句'), false);
});

// ---- 时间针：按日期而不是按年龄提醒 ----
test('时间针：写了截止日的待办会进「到点了」', () => {
  const claims = [
    { kind: 'open', aiw: `把上线清单整理好（截止 ${dayStr(1)}）`, validFrom: NOW, cold: false },
  ];
  const blk = buildAgedBlock(claims, { now: NOW });
  assert.equal(blk.due, 1);
  assert.ok(blk.text.startsWith('## 该想起的（到点了）'));
  assert.ok(blk.text.includes('还有 1 天到期'));
});

test('时间针：日期前带 @ 也算约定好的截止日', () => {
  const claims = [{ kind: 'open', aiw: `把时间针补上 @${dayStr(2)}`, validFrom: NOW, cold: false }];
  const blk = buildAgedBlock(claims, { now: NOW, leadDays: 2 });
  assert.equal(blk.due, 1);
  assert.ok(blk.text.includes('还有 2 天到期'));
});

test('时间针：日期写在句子开头也算截止（真实数据就是这种写法）', () => {
  const claims = [
    { kind: 'open', aiw: `${dayStr(1)} 该回头看时间针有没有误报。`, validFrom: NOW, cold: false },
  ];
  const blk = buildAgedBlock(claims, { now: NOW });
  assert.equal(blk.due, 1);
  assert.ok(blk.text.includes('还有 1 天到期'));
});

test('时间针：紧挨着「截止」的日子算，日志时间和版本号不算', () => {
  const due = buildAgedBlock(
    [{ kind: 'open', aiw: `截止 ${dayStr(1)} 之前把演示稿交上来。`, validFrom: NOW, cold: false }],
    { now: NOW }
  );
  assert.equal(due.due, 1);

  const notDue = buildAgedBlock(
    [
      {
        kind: 'open',
        aiw: '端口是 8081，日志时间 2026-10-28 打了三次同样的错，先别管它。',
        validFrom: NOW,
        cold: false,
      },
    ],
    { now: NOW, minDays: 999 }
  );
  assert.equal(notDue.due, 0, '日期不是截止日时不该变成「到期已 N 天」');
});

test('时间针：今天到期的说「今天」，过期太久的就不再念叨', () => {
  const today = buildAgedBlock(
    [{ kind: 'open', aiw: `今天要把报告发出去 @${dayStr(0)}`, validFrom: NOW, cold: false }],
    { now: NOW }
  );
  assert.equal(today.due, 1);
  assert.ok(today.text.includes('今天到期'));

  const rotten = buildAgedBlock(
    [{ kind: 'open', aiw: `早就该做的一件事 @${dayStr(-10)}`, validFrom: NOW, cold: false }],
    { now: NOW, overdueDays: 7 }
  );
  assert.equal(rotten.due, 0);
});

test('时间针：due 与 aged 是两个开关，拆开才能只关噪音不关闹钟', () => {
  const claims = [
    { kind: 'open', aiw: `明天要交的东西（截止 ${dayStr(1)}）`, validFrom: NOW, cold: false },
    { kind: 'open', aiw: '放了五天的旧事。', validFrom: NOW - 5 * DAY, cold: false },
  ];
  const onlyDue = buildAgedBlock(claims, { now: NOW, aged: false });
  assert.equal(onlyDue.due, 1);
  assert.equal(onlyDue.count, 1, '关掉 aged 就不该有「N 天前」那行');

  const onlyAged = buildAgedBlock(claims, { now: NOW, due: false });
  assert.equal(onlyAged.due, 0);
  assert.ok(onlyAged.text.includes('放了五天的旧事'));
  assert.ok(onlyAged.text.includes('5 天前'));
});

test('标题跟着内容走：既有到期又有陈年旧事时两种都要说', () => {
  const claims = [
    { kind: 'open', aiw: `明天要交的东西（截止 ${dayStr(1)}）`, validFrom: NOW, cold: false },
    { kind: 'open', aiw: '放了五天的旧事。', validFrom: NOW - 5 * DAY, cold: false },
  ];
  const blk = buildAgedBlock(claims, { now: NOW });
  assert.equal(blk.due, 1);
  assert.ok(blk.text.startsWith('## 该想起的（到点的、有阵子没提的'));
});

test('到期句带着 kind 交出去，好让调用方从被动列表里摘掉它', () => {
  const claims = [
    { kind: 'open', aiw: `明天要交的东西（截止 ${dayStr(1)}）`, validFrom: NOW, cold: false },
  ];
  const blk = buildAgedBlock(claims, { now: NOW });
  assert.equal(blk.dueItems.length, 1);
  assert.equal(blk.dueItems[0].kind, 'open');
  assert.ok(blk.dueItems[0].aiw.includes('截止'));
});

test('时间针：日期优先于年龄（两件都够格时先说快到期的那件）', () => {
  const claims = [
    { kind: 'open', aiw: '放了十天没人动的事。', validFrom: NOW - 10 * DAY, cold: false },
    { kind: 'open', aiw: `明天到期（截止 ${dayStr(1)}）`, validFrom: NOW, cold: false },
  ];
  const blk = buildAgedBlock(claims, { now: NOW, maxItems: 1 });
  assert.equal(blk.count, 1);
  assert.ok(blk.text.includes('还有 1 天到期'), '先说日期近的');
  assert.equal(blk.text.includes('放了十天没人动的事'), false);
});

test('时间针：leadDays 可以调早（提前三天就开始提）', () => {
  const claims = [
    { kind: 'open', aiw: `三天后交（截止 ${dayStr(3)}）`, validFrom: NOW, cold: false },
  ];
  assert.equal(buildAgedBlock(claims, { now: NOW, leadDays: 1 }).due, 0, '提前一天时还不该响');
  assert.equal(buildAgedBlock(claims, { now: NOW, leadDays: 3 }).due, 1);
});

// ---- 「我们之间」：共同经历单独成段 ----
test('我们之间：共同经历单独成段，不混进事实列表', () => {
  const claims = [
    { kind: 'rule', aiw: '禁止直连生产库。', validFrom: NOW, cold: false },
    { kind: 'fact', aiw: '端口是 8081。', validFrom: NOW, cold: false },
    {
      kind: 'story',
      aiw: '上周你让我自己改记忆插件，然后重启了七次。',
      validFrom: NOW,
      cold: false,
    },
  ];
  const hot = buildHotMemory(claims, { maxBytes: 2048 });
  assert.equal(hot.counts.story, 1);
  assert.ok(hot.text.includes('## 我们之间'));
  const storyAt = hot.text.indexOf('## 我们之间');
  assert.ok(hot.text.indexOf('重启了七次') > storyAt, '故事要落在这一段下面');
  assert.ok(hot.text.indexOf('端口是 8081') < storyAt, '事实不该混进我们之间');
  assert.equal(hot.counts.fact, 1, '故事不该被算成事实');
});

test('我们之间：最新的必进，剩下的名额按天轮换（不冻结在最近两条）', () => {
  const claims = Array.from({ length: 5 }, (_, i) => ({
    kind: 'story',
    aiw: `第${i}件一起做过的事。`,
    validFrom: NOW - i * DAY,
    cold: false,
  }));
  const shown = (t) => [0, 1, 2, 3, 4].filter((i) => t.includes(`第${i}件一起做过的事`));

  const today = buildHotMemory(claims, { maxBytes: 2048, maxStories: 2, now: NOW });
  assert.equal(today.counts.story, 2);
  const todayShown = shown(today.text);
  assert.ok(todayShown.includes(0), '最新的那条必进');

  const nextDay = buildHotMemory(claims, { maxBytes: 2048, maxStories: 2, now: NOW + DAY });
  const nextShown = shown(nextDay.text);
  assert.ok(nextShown.includes(0));
  assert.notDeepEqual(nextShown, todayShown, '换一天就该换一条旧事出来，而不是永远同两条');

  const onlyOne = buildHotMemory(claims, { maxBytes: 2048, maxStories: 1, now: NOW });
  assert.equal(onlyOne.counts.story, 1);

  const off = buildHotMemory(claims, { maxBytes: 2048, maxStories: 0, now: NOW });
  assert.equal(off.text.includes('## 我们之间'), false);
});

test('我们之间：只有故事没有别的条目时也要注入', () => {
  const hot = buildHotMemory(
    [{ kind: 'story', aiw: '那天你说「改到你满意为止」。', validFrom: NOW, cold: false }],
    { maxBytes: 2048 }
  );
  assert.ok(hot.text.includes('## 我们之间'));
  assert.ok(hot.text.includes('改到你满意为止'));
});

test('dueInDays：认截止日，不认日志时间（自检也用它判断待办有没有日期）', () => {
  assert.equal(dueInDays(`截止 ${dayStr(2)} 之前把稿子交了`, NOW), 2);
  assert.equal(dueInDays(`${dayStr(0)} 该回头看误报`, NOW), 0);
  assert.equal(dueInDays(`日志时间 ${dayStr(2)} 报了三次错`, NOW), null);
  assert.equal(dueInDays('没有任何日期的一句待办。', NOW), null);
  assert.equal(dueInDays('', NOW), null);
});

test('环境类只压成一行标题，不占事实名额', () => {
  const hot = buildHotMemory([
    {
      kind: 'env',
      title: 'ops_bash 不可用',
      aiw: '本机 ops_bash 永久不可用（CreateFileMapping Win32 error 5），一律改用 pwsh。',
      validFrom: NOW - 3,
    },
    { kind: 'env', title: '这个项目用 pnpm', aiw: '这个项目用 pnpm 管依赖。', validFrom: NOW - 2 },
    { kind: 'fact', aiw: '预发端口 8081。', validFrom: NOW - 1 },
  ]);

  assert.equal(hot.counts.env, 2);
  assert.equal(hot.counts.fact, 1, 'env 不能算成事实，否则它又会挤掉真事');
  assert.match(hot.text, /^- 环境：/m);
  assert.ok(hot.text.includes('ops_bash 不可用'), '标题要留着，一眼知道有这么个条件');
  assert.equal(hot.text.includes('CreateFileMapping'), false, '细节不该展开，留给 recall');
  assert.ok(hot.text.includes('- 预发端口 8081。'), '事实照旧展开');
});

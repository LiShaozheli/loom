// 会话隔离（完整版）：注入按会话、归档按会话
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, appendDeadline } from '../../loom-dsh/index.js';

function boot(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-iso2-'));
  const tools = new Map();
  const listeners = new Map();
  const sections = [];
  const cleanups = [];

  const makeSp = () => ({ section: (spec) => (sections.push(spec), () => {}) });

  const base = {
    tools: { register: (d) => tools.set(d.name, d) },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
      return d;
    },
    on: (e, fn) => {
      listeners.set(e, fn);
      return () => {};
    },
    get: (n) => (n === 'systemPrompt' ? makeSp() : undefined),
    inject: () => {},
  };
  const ctx = new Proxy(base, {
    get(t, k) {
      if (typeof k === 'symbol' || k === 'then') return undefined;
      if (k in t) return t[k];
      throw new Error('no ' + String(k));
    },
  });
  apply(ctx, { dbPath: path.join(dir, 'loom.db'), ...extra });

  const call = (name, args, session) =>
    tools.get(name).execute(args, { agent: session ? { id: session } : undefined });

  // 模拟宿主：agent/created 收到一个新 agent
  const createAgent = (id) => {
    const agentSections = [];
    const agent = {
      id,
      ctx: {
        effect: (fn) => fn(),
        get: (n) =>
          n === 'systemPrompt'
            ? { section: (spec) => (agentSections.push(spec), () => {}) }
            : undefined,
      },
    };
    listeners.get('agent/created')?.({ agent });
    return agentSections;
  };

  return { dir, call, createAgent, sections, listeners, cleanups };
}

test('注入按会话过滤：A 看不到 B 的记忆', async () => {
  const { dir, call, createAgent, cleanups } = boot({ memoryScope: 'session' });
  await call('memory_write', { line: '会话 A 的事实：端口 8081。', kind: 'fact' }, 'sess-A');
  await call('memory_write', { line: '会话 B 的事实：端口 9090。', kind: 'fact' }, 'sess-B');

  const aSections = createAgent('sess-A');
  const bSections = createAgent('sess-B');
  assert.equal(aSections.length, 1, 'A 应拿到自己的注入段');
  assert.equal(bSections.length, 1, 'B 应拿到自己的注入段');

  const aText = aSections[0].text();
  const bText = bSections[0].text();
  assert.ok(aText.includes('8081'), 'A 的注入应含自己的记忆');
  assert.equal(aText.includes('9090'), false, 'A 不该看到 B 的记忆');
  assert.ok(bText.includes('9090'));
  assert.equal(bText.includes('8081'), false);

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('shared 模式下注入仍是共享的', async () => {
  const { dir, call, createAgent, cleanups } = boot();
  await call('memory_write', { line: '会话 A 的事实：端口 8081。', kind: 'fact' }, 'sess-A');
  await call('memory_write', { line: '会话 B 的事实：端口 9090。', kind: 'fact' }, 'sess-B');

  const aSections = createAgent('sess-A');
  const text = aSections[0].text();
  assert.ok(text.includes('8081') && text.includes('9090'), 'shared 下两边都能看到');

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- deadline 参数 → 时间针 ----
test('deadline 只认 YYYY-MM-DD，已经写了日期就不重复拼', () => {
  assert.equal(appendDeadline('把冒烟跑一遍。', '2026-11-01'), '把冒烟跑一遍（截止 2026-11-01）');
  assert.equal(appendDeadline('把冒烟跑一遍', '2026-11-01'), '把冒烟跑一遍（截止 2026-11-01）');
  // 写法不认识就原样留着：不猜「下个月」「周五」
  assert.equal(appendDeadline('把冒烟跑一遍。', '下个月'), '把冒烟跑一遍。');
  assert.equal(appendDeadline('把冒烟跑一遍。', ''), '把冒烟跑一遍。');
  // 正文里已有日期：再拼一个会让人以为是两件事
  assert.equal(
    appendDeadline('冒烟截止 2026-10-30 前要跑完。', '2026-11-01'),
    '冒烟截止 2026-10-30 前要跑完。'
  );
});

test('自检工具：能把「正文里混进宿主文本」的条目指出来', async () => {
  const { dir, call, cleanups } = boot();
  await call('memory_write', { line: '这条路径只走 pwsh。', kind: 'fact' }, 'sess-A');

  const clean = await call('memory_selfcheck', {}, 'sess-A');
  assert.equal(clean.ok, true);
  assert.equal(clean.total, 1);
  assert.deepEqual(clean.problems, [], JSON.stringify(clean.problems));
  assert.equal(clean.counts.fact, 1);

  // 造一条脏的：断言干净、正文是被宿主塞进来的机器文本
  await call(
    'memory_write',
    {
      line: '状态层的起因被机器文本污染过。',
      body: '<goal_round>Objective: "把 LOOM 记忆模块继续改到满意"</goal_round>',
      kind: 'fact',
    },
    'sess-A'
  );

  const dirty = await call('memory_selfcheck', {}, 'sess-A');
  assert.equal(dirty.total, 2);
  assert.equal(dirty.problems.length, 1, JSON.stringify(dirty.problems));
  assert.ok(dirty.problems[0].why.includes('正文里有宿主注入文本'));
  assert.equal(typeof dirty.problems[0].id, 'string');
  assert.ok(dirty.hint.includes('memory_forget'), '要告诉人下一步怎么做');

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('自检工具：能指出「同一件事分两条说」的重复嫌疑，但不替你合并', async () => {
  const { dir, call, cleanups } = boot();
  // 用 memory_note 造两条：写路径会顺手 absorb 掉近重复，而真实脏数据恰恰来自
  // 不走 absorb 的那条路（自动捕获、笔记），所以测那个场景才有意义。
  await call('memory_note', { text: 'LOOM 的过期机制已经补上了。', kind: 'fact' }, 'sess-A');
  await call('memory_note', { text: 'LOOM 过期机制已经补齐了。', kind: 'fact' }, 'sess-A');
  await call('memory_note', { text: '这台机器只能用 pwsh 跑命令。', kind: 'fact' }, 'sess-A');

  const r = await call('memory_selfcheck', {}, 'sess-A');
  assert.equal(r.similar.length, 1, JSON.stringify(r.similar));
  const pair = r.similar[0];
  assert.equal(pair.kind, 'fact');
  assert.ok(pair.score >= 0.45);
  assert.equal(pair.titles.length, 2);
  assert.ok(r.hint.includes('memory_supersede'));
  assert.equal(r.total, 3, '只提示，不自动合并');

  // 不同类的相近说法不算重复：规则和事实可以长得像，但不是一回事
  await call(
    'memory_note',
    { text: 'LOOM 的过期机制已经补上了（规则版）。', kind: 'rule' },
    'sess-A'
  );
  const r2 = await call('memory_selfcheck', {}, 'sess-A');
  assert.ok(
    r2.similar.every((p) => p.kind === 'fact'),
    '别跨 kind 报警'
  );

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('带 deadline 写进去的待办，会在到期前一天自己冒出来', async () => {
  const { dir, call, createAgent, cleanups } = boot();
  const DAY = 86_400_000;
  const t = new Date(Date.now() + DAY);
  const pad = (n) => String(n).padStart(2, '0');
  const tomorrow = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  const written = await call(
    'memory_write',
    { line: '把冒烟测试跑一遍再发版', kind: 'open', deadline: tomorrow },
    'sess-A'
  );
  assert.equal(written.verdict, 'ACCEPT', JSON.stringify(written));
  const plain = await call('memory_write', { line: '这条路径只走 pwsh。', kind: 'fact' }, 'sess-A');
  assert.equal(plain.verdict, 'ACCEPT', JSON.stringify(plain));

  const text = createAgent('sess-A')[0].text();
  assert.ok(text.includes('## 该想起的'), '到期前一天的待办要进注入');
  assert.ok(text.includes('还有 1 天到期'), text);
  assert.ok(text.includes('把冒烟测试跑一遍再发版'));

  // 同一句不能既在被动列表里平铺、又在「到点了」里带日期：那看着就是重复
  const hits = text.split('\n').filter((l) => l.includes('把冒烟测试跑一遍再发版'));
  assert.equal(hits.length, 1, `应该只出现一次，实际 ${hits.length} 次：\n${text}`);

  // 摘掉一条之后计数要跟着改：数字对不上比少一行更难查
  const hot = await call('memory_hot', {});
  assert.equal(hot.counts.fact, 1, `摘掉到期那条后 fact 应为 1，实际 ${hot.counts.fact}`);
  assert.equal(hot.due, 1);

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('story 进「我们之间」那一段，事实照旧', async () => {
  const { dir, call, createAgent, cleanups } = boot();
  await call(
    'memory_write',
    { line: '这台机器上跑不了 bash，得用 pwsh。', kind: 'fact' },
    'sess-A'
  );
  await call(
    'memory_write',
    { line: '那天你说「改到你满意为止」，然后把重启当日常。', kind: 'story' },
    'sess-A'
  );
  const text = createAgent('sess-A')[0].text();
  assert.ok(text.includes('## 我们之间'), text);
  assert.ok(text.includes('改到你满意为止'));

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('归档检索按会话过滤', async () => {
  const { dir, listeners, call, cleanups } = boot({ memoryScope: 'session' });
  const emit = (sessionId, text) =>
    listeners.get('session/event')(
      { id: sessionId },
      { type: 'user/message', data: { role: 'user', content: text }, seq: 1, time: Date.now() }
    );

  emit('sess-A', 'A 说的：灰度 10%');
  emit('sess-B', 'B 说的：灰度 50%');

  const a = await call('memory_archive_search', { query: '灰度' }, 'sess-A');
  const texts = a.hits.map((h) => h.text).join(' ');
  assert.ok(texts.includes('10%'), 'A 应搜到自己的');
  assert.equal(texts.includes('50%'), false, 'A 不该搜到 B 的');

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 存量的过期：以前 sweep() 只有 memory_decay 工具手动调，文档里写着三级降级，
// 实际上一辈子没人触发，「过期」只活在 README 里。这里钉住开机就扫一次。
test('开机自动扫一次遗忘，memory_hot 报得出来', async () => {
  const { dir, call, cleanups } = boot();
  const hot = await call('memory_hot', {});
  assert.ok(hot.decay, 'decay 应已执行一次');
  assert.equal(typeof hot.decay.at, 'number');
  assert.equal(hot.decay.why, 'boot');
  assert.equal(hot.agedNudge, true, '「该想起的」默认开着');
  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('decay 关掉就完全不扫', async () => {
  const { dir, call, cleanups } = boot({ decay: false });
  const hot = await call('memory_hot', {});
  assert.equal(hot.decay, null);
  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 「错」不会随时间自己消失：改写必须能把旧的那句顶掉，否则注入里会并排躺两个矛盾的版本
test('改写：新条目顶掉旧条目，注入里不再并列两句', async () => {
  const { dir, call, createAgent, cleanups } = boot();
  const w = await call('memory_write', { line: '存量过期机制还没做。', kind: 'fact' }, 'sess-A');
  assert.equal(w.ok, true, JSON.stringify(w));

  const s = await call(
    'memory_supersede',
    { of: '存量过期', line: '存量过期机制已经做完了。', reason: '今天补完了' },
    'sess-A'
  );
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.equal(s.replaced.length, 8);

  const text = createAgent('sess-A')[0].text();
  assert.ok(text.includes('已经做完'), '新的那句要在');
  assert.equal(text.includes('还没做'), false, '旧的这句必须退场');

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('改写：匹配到多条就不猜，直接报错并列出候选', async () => {
  const { dir, call, cleanups } = boot();
  await call('memory_write', { line: '端口是 8081。', kind: 'fact' }, 'sess-A');
  await call('memory_write', { line: '端口是 9090。', kind: 'fact' }, 'sess-A');
  const s = await call('memory_supersede', { of: '端口', line: '端口改成 7070。' }, 'sess-A');
  assert.equal(s.ok, false);
  assert.equal(s.candidates.length, 2);
  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ymd = (offsetDays = 0) => {
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

test('配置 overdue 生效：过期当天之后就不再念叨', async () => {
  // 一条说过头的过期提醒比不提醒更伤信用：昨天该做的事如果一直挂着，
  // 整段注入就会被当成背景噪音。所以「过期多久还念」得是可调的。
  const loose = boot({ overdue: 7 });
  await loose.call('memory_write', { line: `昨天该做的事（截止 ${ymd(-1)}）`, kind: 'open' }, 's1');
  const a = await loose.call('memory_hot', {}, 's1');
  assert.equal(a.due, 1, '默认 overdue=7，过期一天仍然要提');

  const tight = boot({ overdue: 0 });
  await tight.call('memory_write', { line: `昨天该做的事（截止 ${ymd(-1)}）`, kind: 'open' }, 's2');
  const b = await tight.call('memory_hot', {}, 's2');
  assert.equal(b.due, 0, 'overdue=0 时过了当天就闭嘴');

  for (const c of [...loose.cleanups, ...tight.cleanups]) if (typeof c === 'function') c();
  fs.rmSync(loose.dir, { recursive: true, force: true });
  fs.rmSync(tight.dir, { recursive: true, force: true });
});

test('自检会指出「待办没写日期」：这种条目永远不会被时间针提醒', async () => {
  const { dir, call, cleanups } = boot();
  await call('memory_write', { line: '把上线清单整理好。', kind: 'open' }, 's1');
  await call('memory_write', { line: `把演示稿交上来（截止 ${ymd(1)}）`, kind: 'open' }, 's1');
  await call(
    'memory_write',
    { line: '端口 8081 的日志 2026-10-27 报了三次错，先观察。', kind: 'open' },
    's1'
  );

  const sc = await call('memory_selfcheck', {}, 's1');
  assert.equal(sc.undated.length, 2, '写了截止日的那条不该被点名');
  const whys = sc.undated.map((u) => u.why).join(' | ');
  assert.ok(whys.includes('没写日期'));
  assert.ok(whys.includes('没被认成截止日'));

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 故事沉淀池：不问、不抢。只被提一次的事进池子，被再提起才转正。
// 为什么不用"问一句要不要记住"：那会把它变成命令，还打断人。
test('回顾型的话先进沉淀池，被再提起才进「我们之间」', async () => {
  const { dir, listeners, createAgent, cleanups } = boot();
  let seq = 0;
  const emit = (text) =>
    listeners.get('session/event')(
      { id: 'sess-seed' },
      { type: 'user/message', data: { role: 'user', content: text }, seq: ++seq, time: Date.now() }
    );

  emit('上次你唱歌给我听，最后真发了一段过来');
  let text = createAgent('sess-seed')[0].text();
  assert.equal(text.includes('## 我们之间'), false, '只被提一次的事不该冒充"我们之间"');

  emit('上次你唱歌给我听，那段真的太逗了');
  text = createAgent('sess-seed')[0].text();
  assert.ok(text.includes('## 我们之间'), text);
  assert.ok(text.includes('唱歌'), '转正后放的是原话，不是我编的摘要');

  for (const c of cleanups) c();
  fs.rmSync(dir, { recursive: true, force: true });
});

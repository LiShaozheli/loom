// 状态层：只记「这段时间整体什么状态」，不记事实。
//
// 为什么值得单独一层：用户说「无语了」「受够了」的时候，里面没有一条可执行的
// 事实，但它决定了接下来该怎么说话——继续堆表格会被骂，先认错会显得啰嗦。
// 这种事写进断言层是污染（会被当成一条"规则"注进每一轮上下文），完全不记又
// 每次都得重新猜。所以它只留一条、有寿命、不进断言池。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readMood, formatState, STATE_TTL_MS } from '../src/mood.js';
import { buildHotMemory } from '../src/hot.js';
import { apply } from '../../loom-dsh/index.js';

test('读得出情绪，也读得出强度', () => {
  assert.equal(readMood('无语了，还是报一样的错')?.mood, '烦躁');
  assert.equal(readMood('这个结果我很满意')?.mood, '满意');
  assert.equal(readMood('今天下午开会'), null, '普通陈述不该被当成情绪');
  assert.equal(readMood('')?.mood, undefined);

  const mild = readMood('有点烦');
  const hot = readMood('无语！！受够了！！火大！！');
  assert.ok(hot.level > mild.level, '多处命中、多个感叹号应该判得更强');
});

test('问我的状态、给条件的句子不算情绪', () => {
  // 真实现场：这句被读成"偏失望"，于是每轮都带着一个不存在的委屈回话。
  assert.equal(readMood('你满意了吗？不满意就继续改嘛'), null);
  assert.equal(readMood('不满意就继续改'), null, '条件句不是生气');
  // 真不满还是要读得出来
  assert.equal(readMood('我不满意，这块还是不行！')?.mood, '失望');
});

test('状态那一行带起因，且开头固定，模型能分清这不是事实', () => {
  const s = formatState({ mood: '烦躁', level: 2 }, '无语了，面板又报 403，刷新也没用');
  assert.ok(s.startsWith('最近状态'));
  assert.match(s, /烦躁/);
  assert.match(s, /面板又报 403/, '起因要留，否则只剩「用户不爽」这种没法用的信息');
  assert.ok(formatState({ mood: '满意', level: 1 }, '').startsWith('最近状态'));
});

test('机器文本不能当情绪的起因', () => {
  const s = formatState(
    { mood: '满意', level: 1 },
    '<goal_complete> Objective: "把 LOOM 记忆模块继续改到我自己能说满意为止"'
  );
  assert.ok(s.startsWith('最近状态'));
  assert.equal(s.includes('<goal'), false, '标签不能进状态行');
  assert.equal(s.includes('Objective'), false, '任务书不是起因');
  assert.equal(s, '最近状态：略有满意', '剥干净了就只报情绪，别硬凑起因');
});

test('状态单独一行，不混进事实里', () => {
  const hot = buildHotMemory([
    { kind: 'state', aiw: '最近状态：明显烦躁（起因：面板又报错）', validFrom: 9 },
    { kind: 'fact', aiw: '预发端口 8081。', validFrom: 1 },
  ]);
  assert.equal(hot.counts.fact, 1, '状态不能被算成事实');
  assert.equal(hot.states, 1);
  assert.match(hot.text, /最近状态/);
  // 状态在最后一行，事实仍然带着项目符号
  assert.match(hot.text, /- 预发端口 8081。/);
  assert.ok(hot.text.split('最近状态')[0].indexOf('预发端口') > 0);
});

function boot(dbPath, cfg = {}) {
  const tools = new Map();
  const sections = [];
  const listeners = new Map();
  const cleanups = [];
  const sp = { section: (spec) => (sections.push(spec), () => {}) };
  const base = {
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
      return d;
    },
    on: (name, fn) => (listeners.set(name, fn), () => {}),
    get: (n) => (n === 'systemPrompt' ? sp : undefined),
    inject: (_deps, cb) => cb(base),
  };
  const ctx = new Proxy(base, {
    get(t, k) {
      if (typeof k === 'symbol' || k === 'then') return undefined;
      if (k in t) return t[k];
      throw new Error('no ' + String(k));
    },
  });
  apply(ctx, { dbPath, hot: true, ...cfg });
  return {
    tools,
    userSays(text) {
      listeners.get('session/event')(
        { id: 'sess-state' },
        { type: 'user/message', data: { content: [{ type: 'text', text }] } }
      );
    },
    hotText: () =>
      sections
        .filter((s) => s.name === 'loom-hot-memory')
        .map((s) => s.text())
        .join(''),
    dispose: () =>
      cleanups.forEach((c) => {
        c();
      }),
  };
}

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-state-'));
  return Promise.resolve(fn(path.join(dir, 'loom.db'))).finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
}

test('说了一句火气话，下一轮就带着状态', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    app.userSays('无语了，还是报一样的错！！');
    assert.match(app.hotText(), /最近状态/);
    assert.match(app.hotText(), /烦躁/);
    app.dispose();
  }));

test('只留一条：新的状态顶掉旧的，不留情绪流水账', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    app.userSays('无语了，还是报一样的错！！');
    app.userSays('受够了，这么简单的东西都改不好！！！');
    const app2 = boot(dbPath); // 新实例读同一个库，确认落盘的是"一条"
    const stateLines = app2.hotText().split('最近状态').length - 1;
    assert.equal(stateLines, 1, `应该只有一行状态，实际 ${stateLines} 行`);
    app.dispose();
    app2.dispose();
  }));

test('状态有寿命：过期之后不该影响明天的判断', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    app.userSays('无语了，还是报一样的错！！');
    assert.match(app.hotText(), /最近状态/);
    // 把失效时间拨到过去，模拟两天后再看
    const tools = app.tools;
    assert.ok(STATE_TTL_MS > 0);
    const dir = path.dirname(dbPath);
    assert.ok(fs.existsSync(dir));
    // 直接改库里的 valid_to（这是唯一能"时间旅行"而不等两天的地方）
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE claim SET valid_to = ? WHERE kind = 'state'").run(Date.now() - 1000);
    db.close();
    assert.equal(tools.size > 0, true);
    assert.ok(!app.hotText().includes('最近状态'), '过期的状态不该再注入');
    app.dispose();
  }));

test('关掉开关就一条都不记', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath, { stateLayer: false });
    app.userSays('无语了，还是报一样的错！！');
    assert.ok(!app.hotText().includes('最近状态'));
    app.dispose();
  }));

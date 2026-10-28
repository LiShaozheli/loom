// 「主动想起」：不靠模型自觉，也不靠用户说「你记得吗」。
//
// 热记忆按 kind 固定挑选，和你此刻在说什么无关；于是「上次那个坑」这类问题
// 只能指望模型自己调 memory_recall，它不自觉，记忆就等于不存在。
// 这里钉住补上的另一半：拿这一轮用户刚说的话去重排已有断言，命中的贴几条在
// 热记忆后面；没命中就一个字都不加（前缀缓存不能为了没命中的轮次付钱）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../../loom-dsh/index.js';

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
    on: (name, fn) => {
      listeners.set(name, fn);
      return () => {};
    },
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
    sections,
    /** 模拟宿主把一条用户消息交给 session/event */
    userSays(text) {
      const fn = listeners.get('session/event');
      assert.ok(fn, 'session/event 监听器应该已经注册');
      fn({ id: 'sess-1' }, { type: 'user/message', data: { content: [{ type: 'text', text }] } });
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-related-'));
  return Promise.resolve(fn(path.join(dir, 'loom.db'))).finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
}

test('热记忆装不下的旧事，话题对上时会想起来', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    const write = (line, kind = 'fact') =>
      app.tools.get('memory_write').execute({ line, kind }, {});

    // 最早这条会被后面的事实挤出热记忆（事实只进最近 8 条）
    await write('伞架放在玄关右侧第二个格子。');
    for (let i = 0; i < 10; i++) await write('第' + i + '条无关的旧事实，用来占满热记忆的位子。');

    assert.ok(!app.hotText().includes('伞架'), '前提：它已经被挤出固定热记忆');

    app.userSays('伞架放哪儿了？');
    const text = app.hotText();
    assert.match(text, /这一轮可能用得上的旧记忆/, '这一轮应该想起伞架这件事');
    assert.match(text, /伞架放在玄关右侧第二个格子/);

    app.dispose();
  }));

test('风马牛不相及的话，一个字都不加（前缀缓存不替没命中的轮次付钱）', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    await app.tools
      .get('memory_write')
      .execute({ line: '预发端口固定在 8081。', kind: 'fact' }, {});

    app.userSays('今天天气怎么样');
    assert.ok(!app.hotText().includes('这一轮可能用得上的旧记忆'), '没命中就不该出现那一块');

    app.dispose();
  }));

test('已经在热记忆里的不重复贴一遍', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    // 规则会无条件进热记忆；它同时也会被词面匹配命中
    await app.tools
      .get('memory_write')
      .execute({ line: '提交信息一律用中文写。', kind: 'rule' }, {});

    app.userSays('提交信息用中文写这件事，你还记得吗');
    const text = app.hotText();
    const times = text.split('提交信息一律用中文写').length - 1;
    assert.equal(times, 1, '同一句断言不该出现两次');
    app.dispose();
  }));

test('关掉开关就不再主动想起', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath, { hotRelated: false });
    await app.tools
      .get('memory_write')
      .execute({ line: '面板上的文案一律说人话。', kind: 'rule' }, {});
    app.userSays('面板文案怎么改的');
    assert.ok(!app.hotText().includes('这一轮可能用得上的旧记忆'));
    app.dispose();
  }));

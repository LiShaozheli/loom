// 唤起层的接线：断言没命中时，插件真的会去翻原话。
//
// 判定逻辑本身在 quotes.test.js 里单测过了；这里只验"接上了没有"——
// 原话进环、下一轮按话题回捞、关掉开关就闭嘴。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, internals } from '../../loom-dsh/index.js';

function boot(dbPath, extra = {}) {
  const sections = [];
  const listeners = new Map();
  const cleanups = [];
  const sp = {
    section: (spec) => {
      sections.push(spec);
      return () => {};
    },
  };
  const base = {
    tools: { register: () => () => {} },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
      return d;
    },
    on: (n, fn) => {
      listeners.set(n, fn);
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
  apply(ctx, { dbPath, hot: true, ...extra });
  return {
    say: (text) =>
      listeners.get('session/event')(
        { id: 'sess-1' },
        { type: 'user/message', data: { content: [{ type: 'text', text }] } }
      ),
    hot: () =>
      sections
        .filter((s) => s.name === 'loom-hot-memory')
        .map((s) => s.text())
        .join(''),
    dispose: () =>
      cleanups.forEach((f) => {
        f();
      }),
  };
}

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-browse-'));
  return Promise.resolve(fn(path.join(dir, 'loom.db'))).finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
}

test('原话里有、断言里没有：下一轮提同一件事就翻出来', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath);
    // 直接投喂"最近说过的话"：这条链路的输入源（原文归档）不在这里验，
    // 这里只验"环里有这句话 + 下一轮问到它 → 出现在热记忆里"。
    internals.pushRecent(null, '那台预发机走跳板机 10.8.2.4，用 deploy 账号登录。');
    internals.pushRecent(null, '今天天气还行吧，随便说一句。');
    app.say('前面说的登录预发机要注意什么来着');
    const text = app.hot();
    assert.match(text, /可能用得上的原话/);
    assert.match(text, /10\.8\.2\.4/);
    app.dispose();
  }));

test('关掉开关就不翻原话', () =>
  withDb(async (dbPath) => {
    const app = boot(dbPath, { hotRelated: false });
    internals.pushRecent(null, '那台预发机走跳板机 10.8.2.4，用 deploy 账号登录。');
    internals.pushRecent(null, '今天天气还行吧，随便说一句。');
    app.say('前面说的登录预发机要注意什么来着');
    assert.equal(app.hot().includes('可能用得上的原话'), false);
    app.dispose();
  }));

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 面板侧纯函数测试：请求「往哪发、带什么头、选哪个会话」。
 *
 * 为什么单独一个文件：这一层出过两次真事故 ——
 *   1) 从 transport 里推出来的宿主 origin 是 127.0.0.1，页面却在 localhost，
 *      于是每个请求都被门禁判成跨源（面板 403）；
 *   2) 令牌注入失效时，跨源页面必须自己带上 x-loom-token，否则又是 403。
 * 两者都不是渲染问题，渲染测试抓不到。
 *
 * client.js 没有构建步骤，浏览器里靠 ModuleLoader 加载，所以这里用同一套
 * 函数作用域跑它（和 client.test.js 相同的手法），再从 window 上取出口。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const clientPath = path.resolve(here, '../../loom-dsh/client.js');

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
};

/**
 * 在一个独立作用域里跑 client.js，返回它挂到 window 上的纯函数出口。
 * @param {{location?: any, globals?: Record<string, any>}} [opts]
 */
function load(opts = {}) {
  const source = fs.readFileSync(clientPath, 'utf8');
  let captured = null;
  const win = {
    __ModuleLoader__: {
      load(def) {
        captured = def;
      },
    },
    ...(opts.globals || {}),
  };
  const loc = opts.location || {
    protocol: 'http:',
    origin: 'http://127.0.0.1:4279',
    href: 'http://127.0.0.1:4279/',
  };
  const requireShim = (name) => {
    if (name === 'react') return fakeReact;
    throw new Error(`unexpected require: ${name}`);
  };
  const run = new Function('window', 'location', 'require', `${source}\n`);
  run(win, loc, requireShim);
  assert.equal(captured?.id, 'loom-memory', '应当注册 loom-memory');
  // 出口挂在工厂体里：跑一次 factory 才会执行到那一行（apply 不必调）
  captured.factory(requireShim);
  const pure = /** @type {Record<string, any>} */ (win).__LOOM_PURE__;
  assert.ok(pure, 'client.js 应当导出 __LOOM_PURE__ 供测试用');
  return pure;
}

test('宿主地址：页面本身就是 http(s) 时，永远用页面自己的 origin', () => {
  // 这正是 403 事故的根因：transport 里给的是 127.0.0.1:4279，
  // 页面在 localhost:4279 —— 按 transport 走就是跨源。
  const pure = load({
    location: {
      protocol: 'http:',
      origin: 'http://localhost:4279',
      href: 'http://localhost:4279/',
    },
    globals: { __DSH_TRANSPORT__: 'ws://127.0.0.1:4279/ws' },
  });
  assert.equal(pure.hostOrigin(), 'http://localhost:4279');
});

test('宿主地址：自定义协议页面从 transport / boot 里推，ws 与 wss 各自换协议', () => {
  const shell = { protocol: 'dsh-app:', origin: 'null', href: 'dsh-app://app/index.html' };

  assert.equal(
    load({
      location: shell,
      globals: { __DSH_TRANSPORT__: 'ws://127.0.0.1:4279/ws' },
    }).hostOrigin(),
    'http://127.0.0.1:4279'
  );
  assert.equal(
    load({
      location: shell,
      globals: { __DSH_TRANSPORT__: { streamBaseUrl: 'wss://host:443/ws' } },
    }).hostOrigin(),
    // URL.origin 会省掉默认端口（443/80），这里按浏览器语义期望
    'https://host'
  );
  // transport 是相对路径时按页面 URL 解析；推不出就返回 null（调用方据此放弃请求）
  assert.equal(load({ location: shell }).hostOrigin(), null);
});

test('令牌：只从注入位读，没注入就是空串（不能让请求带上 "undefined"）', () => {
  assert.equal(load({ globals: { __LOOM_TOKEN__: 'abc123' } }).loomToken(), 'abc123');
  assert.equal(load().loomToken(), '');
});

test('api()：有令牌就加 x-loom-token，且不吞掉调用方自己的头', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (
    async (url, init) => {
      calls.push({ url, init });
      return { ok: true };
    }
  );
  try {
    const pure = load({ globals: { __LOOM_TOKEN__: 'tok-1' } });
    await pure.api('http://127.0.0.1:4279/loom/state', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:4279/loom/state');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.credentials, 'omit');
    assert.equal(calls[0].init.headers['x-loom-token'], 'tok-1');
    assert.equal(calls[0].init.headers['content-type'], 'application/json');

    // 没有令牌时不加这个头：否则服务端会看到 x-loom-token: '' 并拒绝
    const bare = load();
    await bare.api('http://127.0.0.1:4279/loom/state');
    assert.equal('x-loom-token' in calls[1].init.headers, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('当前会话：取 URL 里命中的最长 id，没有命中就是 null', () => {
  const href = 'http://127.0.0.1:4279/#/session/abc123';
  const pure = load({
    location: { protocol: 'http:', origin: 'http://127.0.0.1:4279', href },
  });
  assert.equal(pure.currentSessionId(['abc', 'abc123', '', null, 'zzz']), 'abc123');
  assert.equal(pure.currentSessionId(['zzz']), null);
  assert.equal(pure.currentSessionId([]), null);

  const noHref = load({ location: { protocol: 'http:', origin: 'http://x', href: '' } });
  assert.equal(noHref.currentSessionId(['abc']), null);
});

test('记忆范围摘要：共享 / 全部独立 / 共享+点名 三种说法对人可读', () => {
  const { isolateSummary } = load();
  assert.equal(isolateSummary({ memoryScope: 'shared', isolatedSessions: [] }), '全部共享');
  assert.equal(
    isolateSummary({ memoryScope: 'shared', isolatedSessions: ['a', 'b'] }),
    '共享 + 2 个独立对话'
  );
  assert.equal(isolateSummary({ memoryScope: 'session', isolatedSessions: [] }), '全部独立');
  assert.equal(
    isolateSummary({ memoryScope: 'session', isolatedSessions: ['a'] }),
    '全部独立（另点名 1 个）'
  );
  // 配置可能残缺（老配置文件里没有这两个键）—— 不能抛，也不能显示 undefined
  assert.equal(isolateSummary({}), '全部共享');
});

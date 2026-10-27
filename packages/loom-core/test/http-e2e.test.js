/**
 * 端到端 HTTP 测试：真起一个端口，真发请求。
 *
 * 为什么非要有这个文件：其余 HTTP 测试都在用「伪造的 req/res」调 handler，
 * 于是下面这些真实故障**一条都测不出来**（都真踩过）：
 *   · 桌面壳用 dsh-app://app 加载界面，相对宿主的 127.0.0.1:port 算跨源，
 *     门禁把面板每个请求都 403；
 *   · 写路由 `for await (chunk) raw += chunk` 没有上限，
 *     发个几百 MB 的 body 就能把宿主撑死。
 * 这两类问题都只在「真 socket + 真头」下暴露。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { apply, internals } from '../../loom-dsh/index.js';

const SHELL_ORIGIN = 'dsh-app://app';

function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-e2e-'));
  const tools = new Map();
  const routes = new Map();
  const web = { register: (r) => (routes.set(r.path, r), () => {}), tapIndex: () => () => {} };
  const cleanups = [];
  const base = {
    tools: { register: (d) => tools.set(d.name, d) },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') cleanups.push(d);
      return d;
    },
    on: () => () => {},
    get: (n) => (n === 'webServer' ? web : undefined),
    inject: (deps, cb) => cb(base),
  };
  const ctx = new Proxy(base, {
    get(t, k) {
      if (typeof k === 'symbol' || k === 'then') return undefined;
      if (k in t) return t[k];
      throw new Error('no ' + String(k));
    },
  });
  apply(ctx, { dbPath: path.join(dir, 'loom.db') });
  return { dir, tools, routes, cleanups };
}

/** 起真端口：把宿主的 webServer.register 换成一张表，这里按表分发。 */
async function withServer(routes, fn) {
  const server = http.createServer((req, res) => {
    const p = String(req.url ?? '/').split('?')[0];
    const route = routes.get(p);
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no route');
      return;
    }
    Promise.resolve(route.handler(req, res)).catch((e) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(e?.message ?? e));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const base = `http://127.0.0.1:${port}`;
  try {
    return await fn(base, port);
  } finally {
    await new Promise((r) => server.close(() => r(undefined)));
  }
}

/** 真发一个请求（用 node:http，好完全控制 Origin/x-loom-token 这些头）。 */
function hit(base, p, opts = {}) {
  const url = new URL(p, base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

test('壳 origin（dsh-app://app）不带令牌也能读快照', async () => {
  const { dir, routes, cleanups } = boot();
  try {
    await withServer(routes, async (base) => {
      const r = await hit(base, '/loom/state', { headers: { origin: SHELL_ORIGIN } });
      assert.equal(r.status, 200, r.text.slice(0, 200));
      assert.ok(r.json && Array.isArray(r.json.items), '快照应带 items 数组');
      assert.ok(typeof r.json.total === 'number', '快照应带 total');
    });
  } finally {
    for (const c of cleanups) c();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同源 origin 免令牌，跨源 evil origin 被拒且带稳定错误码', async () => {
  const { dir, routes, cleanups } = boot();
  try {
    await withServer(routes, async (base, port) => {
      const same = await hit(base, '/loom/state', {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      assert.equal(same.status, 200);

      const evil = await hit(base, '/loom/state', {
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(evil.status, 403);
      assert.equal(evil.json.code, internals.ERR.crossOrigin);

      // 令牌对了才放行：这是跨源页面唯一进得来的路（它读不到宿主 HTML，拿不到令牌）
      const good = await hit(base, '/loom/state', {
        headers: { origin: 'https://evil.example', 'x-loom-token': internals.getToken() },
      });
      assert.equal(good.status, 200);

      const wrong = await hit(base, '/loom/state', {
        headers: { origin: 'https://evil.example', 'x-loom-token': 'not-the-token' },
      });
      assert.equal(wrong.status, 403);
    });
  } finally {
    for (const c of cleanups) c();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('请求体超限回 413，且宿主还活着', async () => {
  const { dir, routes, cleanups } = boot();
  try {
    await withServer(routes, async (base) => {
      const limit = internals.BODY_LIMITS.json;
      const big = 'x'.repeat(limit + 4096);
      const body = JSON.stringify({ key: 'budget', value: big });
      const r = await hit(base, '/loom/config', {
        method: 'POST',
        headers: {
          origin: SHELL_ORIGIN,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        body,
      });
      assert.equal(r.status, 413, r.text.slice(0, 200));
      assert.equal(r.json.code, internals.ERR.bodyTooLarge);

      // 超限请求不能把进程带走：紧接着一个正常请求必须还能通
      const after = await hit(base, '/loom/state', { headers: { origin: SHELL_ORIGIN } });
      assert.equal(after.status, 200);
    });
  } finally {
    for (const c of cleanups) c();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('坏 JSON 与未知设置键各自带上错误码', async () => {
  const { dir, routes, cleanups } = boot();
  try {
    await withServer(routes, async (base) => {
      const bad = await hit(base, '/loom/config', {
        method: 'POST',
        headers: { origin: SHELL_ORIGIN, 'content-type': 'application/json' },
        body: '{not json',
      });
      assert.equal(bad.status, 400);
      assert.equal(bad.json.code, internals.ERR.badJson);

      const unknown = await hit(base, '/loom/config', {
        method: 'POST',
        headers: { origin: SHELL_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'nope', value: 1 }),
      });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.json.code, internals.ERR.unknownSetting);

      // 参数校验失败也走同一套契约（budget 超出合法范围）
      const outOfRange = await hit(base, '/loom/config', {
        method: 'POST',
        headers: { origin: SHELL_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'budget', value: -1 }),
      });
      assert.equal(outOfRange.status, 400);
      assert.equal(outOfRange.json.code, internals.ERR.badArgument);
    });
  } finally {
    for (const c of cleanups) c();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自检端点：真端口可读，shape 稳定，且不外泄令牌', async () => {
  const { dir, routes, cleanups } = boot();
  try {
    await withServer(routes, async (base) => {
      const r = await hit(base, '/loom/diagnostics', { headers: { origin: SHELL_ORIGIN } });
      assert.equal(r.status, 200, r.text.slice(0, 300));
      const d = r.json;
      assert.ok(d, '应返回 JSON');
      assert.equal(d.ok, true);
      // 令牌是这轮唯一的秘密：只能说「有」，绝不能说「是什么」
      assert.equal(d.gate.tokenSet, true);
      assert.ok(!r.text.includes(internals.getToken()), '响应里不能出现令牌');
      assert.equal(typeof d.db.schemaVersion, 'number', '库版本应是数字');
      assert.equal(typeof d.db.total, 'number');
      assert.equal(typeof d.chronicle.verifyOk, 'boolean');
      assert.ok(Array.isArray(d.chronicle.epochs));
      // 没填的配置项也必须给出「实际生效值」，否则自检看不出在用哪一档
      assert.equal(d.config.budget, 300);
      assert.equal(d.config.render, 'legend');
      assert.equal(d.log.path, path.join(dir, 'hook-errors.log'));
    });
  } finally {
    for (const c of cleanups) c();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

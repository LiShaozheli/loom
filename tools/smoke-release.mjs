#!/usr/bin/env node
/**
 * P6 发布包冒烟：在全新的临时目录里加载 dist/loom-memory-dsh/index.js（不经 live profile），
 * 用最小宿主桩注册工具与注入，然后走一遍 write → hot → recall → verify。
 * 用法：node tools/smoke-release.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..'
);
const pkgDir = path.join(root, 'dist', 'loom-memory-dsh');
const entry = path.join(pkgDir, 'index.js');
if (!fs.existsSync(entry)) {
  console.error('先运行 npm run release:stage');
  process.exit(2);
}
const { apply } = await import(pathToFileURL(entry).href);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-release-smoke-'));
const tools = new Map();
const sections = [];
const cleanups = [];
const base = {
  tools: { register: (d) => (tools.set(d.name, d), () => tools.delete(d.name)) },
  effect(fn) {
    const d = fn();
    if (typeof d === 'function') cleanups.push(d);
    return d;
  },
  on() {
    return () => {};
  },
  get(name) {
    if (name === 'systemPrompt')
      return {
        section(s) {
          sections.push(s);
          return () => {};
        },
      };
    if (name === 'webServer') return { register: () => () => {}, tapIndex: () => () => {} };
    return undefined;
  },
  inject(deps, cb) {
    return cb(base);
  },
};
const ctx = new Proxy(base, {
  get(t, k) {
    if (typeof k === 'symbol' || k === 'then') return undefined;
    if (k in t) return t[k];
    throw new Error('no ' + String(k));
  },
});
apply(ctx, { dbPath: path.join(dir, 'loom.db'), hotBytes: 2048 });
const call = async (name, args = {}) => tools.get(name).execute(args, {});
const checks = {};
checks.toolsRegistered = [...tools.keys()].length;
let out = await call('memory_write', {
  line: '预发端口是 8081，上线前必跑 smoke 检查！',
  kind: 'fact',
});
checks.writeOk = !!out.ok;
checks.writeId = out.id ? out.id.slice(0, 8) : null;
out = await call('memory_stats', {});
checks.statsTotal = out.total ?? out.count ?? 'n/a';
out = await call('memory_hot', {});
checks.hotInjected = !!out.injected;
checks.hotHasNew = String(out.text || '').includes('8081');
out = await call('memory_recall', { query: '预发端口是多少？' });
checks.recallHasNew = JSON.stringify(out).includes('8081');
out = await call('memory_verify', {});
checks.verifyOk =
  out.ok === true || out.verified === true || String(JSON.stringify(out)).includes('"failed":0');
for (const c of cleanups) {
  try {
    c();
  } catch {}
}
try {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
} catch {}
console.log(JSON.stringify(checks, null, 2));
const failed = Object.entries(checks).filter(([k, v]) => v === false || v === 0 || v === null);
if (failed.length) {
  console.error('FAILED', failed);
  process.exit(1);
}
console.log('release smoke OK');

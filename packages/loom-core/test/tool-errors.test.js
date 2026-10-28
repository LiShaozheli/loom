/**
 * 「错误不能消失」的回归测试。
 *
 * 起因是一次排查：面板每个请求都 403，而日志里只写了「denied(cross-origin)」，
 * 没有 origin、没有令牌状态，于是只能靠猜。顺着查下去发现同一类毛病有三处：
 *   · `hookLog` 自己写盘失败时是一句空 catch —— 日志写不进去，错误就彻底没了；
 *   · `memory_verify` 读不出某个 epoch 就填 `events: 0`，仍报 `ok: true`；
 *   · `memory_archive_search` 读不出来就 `continue`，用户只会以为「记忆里没有这句话」。
 * 这里把三种「沉默」各钉一条用例。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, internals } from '../../loom-dsh/index.js';

function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-err-'));
  const tools = new Map();
  const web = { register: () => () => {}, tapIndex: () => () => {} };
  const base = {
    tools: { register: (d) => tools.set(d.name, d) },
    effect: (fn) => {
      const d = fn();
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
  const dbPath = path.join(dir, 'loom.db');
  apply(ctx, { dbPath });
  return { dir, dbPath, tools };
}

/**
 * 在指定 epoch 的档案末尾动手脚。两种坏法对应两种真实故障：
 *   'tampered'  —— 记录还在、JSON 也合法，但链断（有人改了正文却没改 hash）
 *   'truncated' —— 文件写到一半断了，最后一行不是合法 JSON（读都读不出来）
 * @param {'tampered'|'truncated'} how
 */
function corruptEpoch(dir, epochId, how = 'tampered') {
  const logPath = path.join(dir, 'chronicle', 'epochs', `${epochId}.jsonl`);
  if (how === 'truncated') {
    fs.appendFileSync(logPath, '{"seq":9999,"at":0,"event":{"kind":"msg"');
    return logPath;
  }
  const tail = {
    seq: 9999,
    at: Date.now(),
    event: { kind: 'other', text: '擅自塞进来的' },
    hash: 'deadbeef',
    prevHash: 'cafebabe',
  };
  fs.appendFileSync(logPath, JSON.stringify(tail) + '\n');
  return logPath;
}

test('memory_verify 遇到解不开的 epoch 不再谎报 ok', async () => {
  const { dir, tools } = boot();
  const verify = tools.get('memory_verify');
  assert.ok(verify, 'memory_verify 应当已注册');

  const before = await verify.execute({}, {});
  assert.equal(before.ok, true, '干净档案应当 ok');

  corruptEpoch(dir, before.current);

  const after = await verify.execute({}, {});
  assert.equal(after.ok, false, '有 epoch 读不出来就不该报 ok');
  assert.ok(after.failed >= 1, 'failed 应当数出坏掉的 epoch');
  const bad = after.detail.find((r) => r.id === before.current);
  assert.ok(bad, 'detail 里要能找到当前 epoch');
  assert.match(String(bad.error ?? ''), /\S/, 'detail 要带上读不出来的原因');
});

test('memory_archive_search 把读不出来的 epoch 报成 skipped', async () => {
  const { dir, tools } = boot();
  const verify = tools.get('memory_verify');
  const search = tools.get('memory_archive_search');
  assert.ok(search, 'memory_archive_search 应当已注册');

  const { current } = await verify.execute({}, {});
  corruptEpoch(dir, current, 'truncated');

  const res = await search.execute({ query: '任何词' }, {});
  assert.equal(res.ok, true, '搜索本身不该因为某个 epoch 坏掉就失败');
  assert.ok(Array.isArray(res.skipped), '必须如实报出被跳过的 epoch');
  assert.equal(res.skipped[0].epoch, current);
  assert.match(res.skipped[0].error, /\S/, 'skipped 里要带上原因');
});

test('日志落盘失败时退到 stderr，且每个进程只抱怨一次', () => {
  const { dir } = boot();
  const log = internals.getLog();
  assert.equal(typeof log, 'function', 'apply 之后 SHARED.log 必须已就位');

  // 把日志路径占成一个目录：appendRotating 的 open 必然失败
  const logPath = path.join(dir, 'hook-errors.log');
  fs.rmSync(logPath, { force: true });
  fs.mkdirSync(logPath);

  const writes = [];
  const orig = process.stderr.write;
  /** @type {any} */
  let result;
  try {
    /** @type {any} */ (process.stderr).write = (chunk, ...rest) => {
      writes.push(String(chunk));
      return true;
    };
    log(new Error('boom-1'));
    log(new Error('boom-2'));
    result = writes.join('');
  } finally {
    /** @type {any} */ (process.stderr).write = orig;
  }

  assert.match(result, /hook-errors\.log 写入失败/, '必须说出「写不进去」这件事');
  assert.match(result, /boom-1/, '第一条错误要带上');
  assert.doesNotMatch(result, /boom-2/, '只抱怨一次，别刷屏');
});

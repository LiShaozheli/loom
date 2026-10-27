import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Chronicle } from '../src/chronicle.js';

/**
 * 跨进程并发：真的起多个 node 进程，同时写同一个档案目录。
 *
 * 为什么不能只靠单进程模拟：`bin/loom.js` 这个 CLI 和插件共用同一个
 * `~/.dsh/loom`，两者可能同时写。此前所有并发测试都是在同一个进程里
 * 调两次 append —— 那测的是「同一份内存状态」而不是「两把独立的锁」，
 * 进程间丢 seq、丢记录、meta 互相覆盖这类故障一条都测不出来。
 *
 * 进程启动有几百毫秒抖动，所以这里用 spawn + 等到齐，不靠 sleep 对齐。
 */

const here = path.dirname(fileURLToPath(import.meta.url));

/** 子进程里跑的代码：和插件用的是同一份 Chronicle 实现 */
function workerSource() {
  return `
import { Chronicle } from ${JSON.stringify(pathToFileURL(path.resolve(here, '../src/chronicle.js')).href)};
const dir = process.env.LOOM_DIR;
const n = Number(process.env.LOOM_N || '1');
const epoch = process.env.LOOM_EPOCH;
const tag = process.env.LOOM_TAG || 'w';
const ch = new Chronicle(dir);
for (let i = 0; i < n; i += 1) {
  ch.append(epoch, { kind: tag, tag, i, at: Date.now() });
}
process.stdout.write(String(n));
`;
}

/**
 * 起一个子进程，返回其退出码与输出。
 * @param {Record<string, string>} env
 */
function runWorker(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerSource()], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mp-'));
}

test('多个进程同时追加同一个 epoch：不丢记录，seq 连续，链仍然自洽', async () => {
  const dir = tmpDir();
  try {
    const epoch = 'ep-mp';
    const n = 12;
    new Chronicle(dir).createEpoch(epoch); // 生产里 epoch 由插件/CLI 启动时建好
    const tags = ['a', 'b', 'c'];
    const results = await Promise.all(
      tags.map((tag) =>
        runWorker({ LOOM_DIR: dir, LOOM_N: String(n), LOOM_EPOCH: epoch, LOOM_TAG: tag })
      )
    );
    for (const r of results) {
      assert.equal(r.code, 0, `子进程应当成功退出：${r.err}`);
    }

    const ch = new Chronicle(dir);
    const records = ch.read(epoch);
    assert.equal(records.length, tags.length * n, '一条都不能丢');

    // seq 从 0 开始连续（空档案的 head 是 seq 0）：进程之间靠锁文件互斥，
    // 任何一条重复或跳号都意味着锁失效或丢写
    const seqs = records.map((r) => r.seq).sort((a, b) => a - b);
    assert.deepEqual(
      seqs,
      Array.from({ length: tags.length * n }, (_, i) => i),
      'seq 必须连续且唯一'
    );

    // 每个进程写满自己的份数（证明不是某一个进程抢光了锁）
    for (const tag of tags) {
      const mine = records.filter((r) => r.event?.tag === tag);
      assert.equal(mine.length, n, `进程 ${tag} 的记录数应当完整`);
    }

    const v = ch.verify(epoch);
    assert.equal(v.ok, true, `哈希链必须自洽：${JSON.stringify(v)}`);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

test('销毁 epoch 与另一进程建新 epoch 交错：已销毁的密钥不会被复活', async () => {
  const dir = tmpDir();
  try {
    const alive = 'ep-alive';
    const doomed = 'ep-doomed';

    // 一个进程写点东西，让两个 epoch 都有记录
    const seed = new Chronicle(dir);
    seed.createEpoch(alive);
    seed.createEpoch(doomed);
    seed.append(alive, { kind: 'a' });
    seed.append(doomed, { kind: 'd' });

    // 关键交错：进程 B 先读到「两个 epoch 都在」的 meta，
    // 进程 A 随即销毁 doomed，B 之后才写盘 —— 旧实现会用自己那份陈旧
    // meta 整体覆盖，把销毁过的密钥连同 tombstone 一起写回来。
    const stale = new Chronicle(dir);
    seed.destroyEpoch(doomed, '测试：交错销毁');
    stale.append(alive, { kind: 'a', note: 'stale writer' }); // 会 #refreshMeta + 合并写

    const fresh = new Chronicle(dir);
    assert.equal(fresh.isDestroyed(doomed), true, '销毁标记必须留下');
    assert.throws(() => fresh.append(doomed, { kind: 'd' }), /销毁|destroyed/i, '销毁后不许再写');
    assert.equal(
      fresh.epochs().some((e) => e.id === doomed),
      true,
      '被销毁的 epoch 仍应可审计'
    );

    // 活着的那个 epoch 数据完好
    assert.ok(fresh.read(alive).length >= 2);
    assert.equal(fresh.verify(alive).ok, true);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

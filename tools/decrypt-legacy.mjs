#!/usr/bin/env node
/**
 * 一次性迁移：把旧版「加密 L0 档案」解成明文。
 *
 * 背景：LOOM 曾给 L0 编年层加过 AES-256-GCM 加密（每 epoch 一把密钥，用 master.key
 * 包裹后存进 meta.json）。那个设计被判定为多余的：密钥只能和密文放在一起，
 * 能读目录就能读内容，却要付 +22% 磁盘和 read 里 60% 的解密开销。
 * 现在加密功能已整体移除，这个脚本只负责把**已经写下的密文**转成明文。
 *
 * 它刻意不是产品的一部分：跑完以后运行时里没有任何加密/解密代码。
 *
 * 用法：
 *   node tools/decrypt-legacy.mjs                   # 默认 $DSH_HOME/loom/chronicle
 *   node tools/decrypt-legacy.mjs <chronicleDir>     # 指定目录
 *   node tools/decrypt-legacy.mjs <dir> --dry-run    # 只看会做什么
 *   node tools/decrypt-legacy.mjs <dir> --keep-key   # 留 master.key（供再跑一次收残留）
 *
 * 幂等且可重跑：只有「含密文的行」会被改写；一篇全是明文的档案原样不动。
 * 一次转换后若还有残留（例如旧进程在迁移之后又追了几条），再跑一次即可。
 * 只有确认一整个目录里再没有密文行，才删除 master.key。
 *
 * 安全性：每个 epoch 先写 .tmp 并 fsync，重新读回来逐条验链，通过了才 rename 覆盖。
 * 中途失败时原文件不动。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ALGO = 'aes-256-gcm';
const GENESIS = 'GENESIS';
const sha256 = (x) => crypto.createHash('sha256').update(x).digest('hex');

/** 旧格式：payload = base64(iv[12] | tag[16] | ciphertext) */
function open(key, payload) {
  const buf = Buffer.from(payload, 'base64');
  const decipher = crypto.createDecipheriv(ALGO, key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const keepKey = args.includes('--keep-key');
const dir = path.resolve(
  args.find((a) => !a.startsWith('--')) ??
    path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'loom', 'chronicle')
);

if (!fs.existsSync(path.join(dir, 'meta.json'))) {
  console.error(`不是 LOOM 档案目录（没有 meta.json）：${dir}`);
  process.exit(2);
}

const metaPath = path.join(dir, 'meta.json');
const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
const masterPath = path.join(dir, 'master.key');
const master = fs.existsSync(masterPath)
  ? Buffer.from(fs.readFileSync(masterPath, 'utf8').trim(), 'base64')
  : null;
const epochKey = (rec) => {
  if (!master) throw new Error('缺少 master.key，无法解开旧档案');
  if (!rec.wrapped) throw new Error('meta 里没有 wrapped 字段，无法索引密钥');
  return Buffer.from(open(master, rec.wrapped), 'base64');
};

const isLegacyLine = (rec) => typeof rec?.payload === 'string' && !('event' in rec);

let converted = 0;
let leftover = 0;
let bytesBefore = 0;
let bytesAfter = 0;

for (const [id, rec] of Object.entries(meta.epochs ?? {})) {
  const logPath = path.join(dir, 'epochs', `${id}.jsonl`);
  if (!fs.existsSync(logPath)) continue;

  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
  const legacyCount = lines.filter((l) => isLegacyLine(JSON.parse(l))).length;
  if (legacyCount === 0) {
    console.log(`· ${id}: 已全是明文，跳过（${lines.length} 条）`);
    continue;
  }
  leftover += legacyCount;

  const oldSize = fs.statSync(logPath).size;
  console.log(
    `· ${id}: ${lines.length} 条里有 ${legacyCount} 条密文（${(oldSize / 1048576).toFixed(1)} MiB）…`
  );
  if (dryRun) {
    converted += legacyCount;
    bytesBefore += oldSize;
    continue;
  }

  const key = epochKey(rec);
  // 明文行与密文行混在一起时，只能整篇重排：混着写下去，链在密文行的边界上就断了。
  const events = lines.map((line) => {
    const r = JSON.parse(line);
    return isLegacyLine(r) ? JSON.parse(open(key, r.payload)) : r.event;
  });

  let prev = GENESIS;
  const kinds = {};
  const outLines = [];
  let seq = 0;
  for (const [i, event] of events.entries()) {
    const at = JSON.parse(lines[i]).at;
    const next = { seq, at, event, prevHash: prev };
    next.hash = sha256(JSON.stringify(next));
    prev = next.hash;
    seq += 1;
    const k = typeof event?.kind === 'string' ? event.kind : 'other';
    kinds[k] = (kinds[k] ?? 0) + 1;
    outLines.push(JSON.stringify(next));
  }

  const tmpPath = `${logPath}.${process.pid}.tmp`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, `${outLines.join('\n')}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  // 自己写的明文自己验：不通过就不覆盖
  let check = GENESIS;
  for (const [i, line] of fs.readFileSync(tmpPath, 'utf8').split('\n').filter(Boolean).entries()) {
    const r = JSON.parse(line);
    const { hash, ...rest } = r;
    if (sha256(JSON.stringify(rest)) !== hash)
      throw new Error(`${id} 第 ${i} 条重写后 hash 不自洽`);
    if (r.prevHash !== check) throw new Error(`${id} 第 ${i} 条重写后链断了`);
    check = hash;
  }

  const newSize = fs.statSync(tmpPath).size;
  fs.renameSync(tmpPath, logPath);
  rec.head = { seq, hash: check, size: newSize, kinds };
  delete rec.wrapped;
  delete rec.verified;
  converted += legacyCount;
  leftover -= legacyCount;
  bytesBefore += oldSize;
  bytesAfter += newSize;
  console.log(
    `  → 明文 ${(newSize / 1048576).toFixed(1)} MiB（省 ${(100 - (newSize / oldSize) * 100).toFixed(0)}%），整链自洽`
  );
}

if (!dryRun && converted > 0) {
  meta.version = 3;
  fs.writeFileSync(`${metaPath}.${process.pid}.tmp`, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(`${metaPath}.${process.pid}.tmp`, metaPath);
}

if (dryRun) {
  console.log(
    `\n--dry-run：待转换 ${converted} 条密文，涉及 ${(bytesBefore / 1048576).toFixed(1)} MiB`
  );
  process.exit(0);
}

if (leftover > 0) {
  console.log(
    `\n仍有 ${leftover} 条密文（可能是旧进程在迁移后又追加的），保留 master.key，再跑一次即可`
  );
  process.exit(0);
}

if (converted === 0) {
  console.log('\n没有需要转换的密文。');
} else {
  console.log(
    `\n完成：转换 ${converted} 条，${(bytesBefore / 1048576).toFixed(1)} MiB → ${(bytesAfter / 1048576).toFixed(1)} MiB`
  );
}

if (master && !keepKey) {
  fs.unlinkSync(masterPath);
  console.log('· 已删除 master.key（它已经没有任何用途）');
} else if (master) {
  console.log('· 按 --keep-key 保留 master.key');
}

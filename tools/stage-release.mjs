#!/usr/bin/env node
/**
 * P6.1 发布包暂存：把 packages/loom-dsh 里会被发布的文件复制到 dist/loom-memory-dsh，
 * 改写包名为 npm 上可用的 loom-memory-dsh、去掉 private、设版本 1.0.0-rc.1，然后打印清单。
 * 不改动 live profile 使用的 loom-memory 包；真正 npm publish 需用户确认与凭据。
 * 用法：node tools/stage-release.mjs [--pack]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'packages', 'loom-dsh');
const out = path.join(root, 'dist', 'loom-memory-dsh');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
const files = ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'vendor', 'locale', 'lib'];
for (const f of files) {
  const from = path.join(src, f);
  if (!fs.existsSync(from)) continue;
  fs.cpSync(from, path.join(out, f), { recursive: true });
}
const publishPkg = {
  ...pkg,
  name: 'loom-memory-dsh',
  version: process.env.LOOM_RELEASE_VERSION || '1.0.0-rc.1',
  private: false,
  license: 'MIT',
  description:
    'LOOM 记忆（DSH 插件）：AI文 证据 + 写入闸门 + 预算取回 + 自动注入 + 可审计 L0 原文链 + 侧边栏面板',
  keywords: ['dsh', 'deepseek-harness', 'memory', 'loom', 'aiw'],
  files: [
    'index.js',
    'client.js',
    'cordis.patch.yml',
    'vendor',
    'locale/*.json',
    'icon.svg',
    'lib',
    'README.md',
  ],
};
fs.writeFileSync(
  path.join(out, 'package.json'),
  JSON.stringify(publishPkg, null, 2) + '\n',
  'utf8'
);
// 插件清单里的 id/name 要跟发布包名一致，否则新环境按包名挂载时对不上；
// 同时给公开发布的默认热注入预算 3072（2048 在实库会挤掉事实/故事）。
const patchPath = path.join(out, 'cordis.patch.yml');
if (fs.existsSync(patchPath)) {
  let patch = fs.readFileSync(patchPath, 'utf8');
  patch = patch
    .replaceAll('name: loom-memory', 'name: loom-memory-dsh')
    .replaceAll('id: loom-memory', 'id: loom-memory-dsh')
    .replace('hotBytes: 2048', 'hotBytes: 3072');
  fs.writeFileSync(patchPath, patch, 'utf8');
}
const readme = path.join(out, 'README.md');
if (!fs.existsSync(readme)) {
  fs.writeFileSync(
    readme,
    [
      '# loom-memory-dsh',
      '',
      'LOOM 记忆系统的 DSH 插件：本地、可审计、AI文 压缩断言 + 原文哈希链 + 按需召回 + 热注入。',
      '',
      '## 安装（DSH）',
      '```bash',
      'dsh plugin --profile desktop add loom-memory-dsh',
      '```',
      '',
      '## 数据与隐私',
      '- 数据默认在 `~/.dsh/loom/`（`loom.db` + `chronicle/` 原文归档），纯本地明文，不依赖账号或云服务。',
      '- 语义召回默认可选本机 `127.0.0.1:8791` 服务；没起会退回纯字面检索。',
      '- 不要把密钥、证件号写进记忆；自动捕获已排除常见凭据模式。',
      '',
      '## 主要工具',
      'memory_recall / memory_write / memory_supersede / memory_forget / memory_selfcheck / memory_hot / memory_stats / memory_verify / memory_archive_search / memory_link / memory_related / memory_settle',
      '',
      '仓库：本机 LOOM 工作区。完整路线图与评测见仓库 `docs/ROADMAP.md`、`eval/history.md`。',
      '',
    ].join('\n'),
    'utf8'
  );
}
fs.writeFileSync(
  path.join(out, 'README.en.md'),
  [
    '# loom-memory-dsh',
    '',
    'LOOM memory for DeepSeek Harness (DSH): local-first, auditable personal memory.',
    'It combines compact AIW assertions, a hash-chained raw archive, on-demand recall, and budgeted hot injection.',
    '',
    '## Install (DSH)',
    '```bash',
    'dsh plugin --profile desktop add loom-memory-dsh',
    '```',
    '',
    '## Data & privacy',
    '- Data lives under `~/.dsh/loom/` by default (`loom.db` plus the `chronicle/` raw archive). It is stored locally in plain text; no account or cloud dependency.',
    '- Semantic recall optionally calls a local service at `127.0.0.1:8791`; if it is down, recall falls back to lexical search.',
    '- Do not put secrets or ID numbers into memory. Auto-capture skips common credential patterns.',
    '',
    '## Tools',
    'memory_recall / memory_write / memory_supersede / memory_forget / memory_selfcheck / memory_hot / memory_stats / memory_verify / memory_archive_search / memory_link / memory_related / memory_settle',
    '',
    'Status: 1.0.0-rc.1 preview. See `docs/ROADMAP.md` and `eval/history.md` in the Loom repository for benchmarks and limitations.',
    '',
  ].join('\n'),
  'utf8'
);
let bytes = 0;
let count = 0;
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else {
      bytes += fs.statSync(p).size;
      count++;
    }
  }
};
walk(out);
console.log(
  `staged ${out}\nfiles=${count} bytes=${bytes} name=${publishPkg.name}@${publishPkg.version}`
);
if (process.argv.includes('--pack')) {
  execSync('npm pack --dry-run', { cwd: out, stdio: 'inherit' });
}

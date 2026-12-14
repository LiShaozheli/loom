# LOOM 公开发布清单（P6）

> 状态：2026-12-15 起步。**只做准备，未执行 npm publish / 插件市场上架**——那一步需要用户确认与 npm 凭据。

## 已就绪
- 暂存发布包：`npm run release:stage` → 生成 `dist/loom-memory-dsh/`（含 README、package.json、vendor、locale、icon）。
- 暂定公开发布包名：`loom-memory-dsh`（npm 上 `loom-memory` 已被占用 0.1.2，不能覆盖）；版本 `1.0.0-rc.1`，`private: false`，MIT。
- `npm pack --dry-run` 通过：46 files / packed 155.4 kB / unpacked 443.7 kB。
- live profile 仍使用本地 `packages/loom-dsh`（包名 loom-memory，经 link 安装），暂存发布包不会影响它。

## 公开发布前必须做（待办）
- [x] 发布包内容审计（2026-12-15）：`dist/loom-memory-dsh` 中无 `11547`/用户名/账号/个人路径、无 `sk-`/Bearer/npm_ 密钥命中；`cordis.patch.yml` 的 id/name 已改为 `loom-memory-dsh`，默认 hotBytes 3072。运行时用户数据仍留在各自 `~/.dsh/loom`，不随包分发。
- [x] 发布包独立冒烟（`npm run release:smoke`）：在全新临时目录加载 dist 包，注册 18 个工具；write→stats→hot→recall→verify 全通。首次冒烟抓出 `lib/` 未被打进包（index.js 引用了 `./lib/diagnostics.js`），已把 `lib` 加进 stage 与 package.json 的 files。
- [x] 真实 DSH 新 profile 安装演练（2026-12-15）：用 `ELECTRON_RUN_AS_NODE=1` 驱动安装目录里的 DSH CLI（bin.js），把 `DSH_HOME` 指向全新临时目录、新建 `trial` profile，执行 `dsh plugin --profile trial add dist/loom-memory-dsh/loom-memory-dsh-1.0.0-rc.1.tgz`：pnpm 安装成功（+ loom-memory-dsh 1.0.0-rc.1，exit 0），`--dump-config` 399 行输出中出现 `# == loom-memory-dsh` 且无 Error/Cannot find。加入 `lib/compat.js` 后重新打包（51 files、459,962 字节）再演练一次同样通过，`node_modules/loom-memory-dsh/lib` 已随包安装。未真正启动 UI（发布前应再核对首次启动行为）。
- [x] 导出/导入隐私审阅（2026-12-15）：`/loom/export.zip` 只导出 active claims 的固定字段（aiw/body/title/kind/时间等），**不包含 L0 原文归档、工具输出、hints、实体/边、配置或令牌**；自动捕获已挡常见凭据模式。提醒：用户手写进 aiw/body 的敏感文本仍会随导出，属于用户自己的数据。
- [ ] 独立环境安装演练：`dsh plugin --profile <新profile> add <tarball>`，首次启动零报错；README 安装命令按 DSH 0.3 实际 CLI 核对。
- [ ] 与 DSH 0.3 的注入/面板字段回归（memory_diag + memory_verify + 三问 recall 冒烟）。
- [ ] 英文 README / 限制声明 / 评测方法可复现；公开 benchmark 表。
- [x] 英文 README（暂存包自动生成 `README.en.md`）；中文 README 同时在包内。
- [ ] 依赖与 license 核对（vendor 全部自有 MIT；无加密功能）。
- [ ] 版本 tag、CHANGELOG、npm publish（需要用户提供/确认凭据）→ 插件市场上架。

## 当前能力快照
- 测试 449/449 绿；eval：自出 50 题 94.0/98.0/0.965，真实 30 题 83.3/96.7/0.908（visible 30/30），多跳 20 题 95.0/95.0/0.963，abstain 30 题 0 误答。
- 功能：L0 原文哈希链、L1 SQLite FTS5+AI文 闸门、语义召回（可换后端）、热注入分段（含核心记忆块 kind=core）、关系边（双时态有效窗）、实体表、夜间 tidy 计划任务、面板/导出/导入/自检。

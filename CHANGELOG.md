# Changelog

## 1.0.0-rc.1 — 2026-12-15

首个面向公开分发的候选版本（包名 `loom-memory-dsh`，本地 profile 仍名 `loom-memory`）。

### 记忆与审计
- L0 原文追加式归档 + SHA-256 哈希链；L1 SQLite（claim/doc/edge/entity）与 FTS5 bigram 索引。
- AI文 写入闸门：格式/保真/编造校验，拒绝时返回 `issueDetails` 与可读 `fix`。
- 可编辑核心记忆块 `kind=core`（独立 600B 预算，每轮必带）。
- 到期提醒处理：只有 open 待办或显式截止词才进入提醒，已完成项 supersede 为 fact。

### 召回
- 词面 recall（路由 + 内容 bigram 精度守卫）与本地语义召回（可换后端/地址，超时重试）。
- 高置信语义（≥0.55；story 需 ≥0.70）补充展示；朴素置信度融合经实验证伪不启用。
- 1 跳图扩展、实体/别名抽取与实体扩展（schema v6）。
- abstain 精度：常见泛化词不算证据，30 题缺席题 0 误答。

### 自动整理
- 写入自动连 semantic 边（top2，bigram Dice ≥0.30）；边有效期 `valid_from/valid_to`（schema v5），`memory_link` 支持 `validDays`。
- `tools/tidy.mjs`：VACUUM 备份、精确重复合并、补齐实体与边、健康统计。
- `tools/proposals.mjs`：生成 `~/.dsh/loom/proposals.md` 整理建议（带 id/原文证据）；Windows 计划任务每天 23:50 自动跑 tidy+proposals。
- 原生 schedule 每天 23:55 做低风险建议审阅（仅相似度 ≥0.55 同 kind 合并，不删除、不发消息）。
- `tools/health.mjs` 健康仪表；`tools/proposals.mjs`、`tools/smoke-release.mjs`、`tools/backfill-links.mjs`。

### 适配与发布
- DSH 0.3 兼容：面板同源 `hostOrigin()`、`agent/created` 读 cwd 保护，集中于 `lib/compat.js`。
- 语义后端适配 `semantic.js`；存储后端工厂 `storage.js`（sqlite / memory / 可注册自定义）。
- 发布包暂存 `npm run release:stage`（loom-memory-dsh@1.0.0-rc.1，含 lib/ 与中英文 README）；`release:smoke` 独立目录冒烟通过；真实 DSH CLI 临时 profile 安装演练通过。

### 评测基线（2026-12-15）
- 单测 453/453。
- 自出 50 题：hit@1 94.0% / hit@3 98.0% / MRR 0.965。
- 真实归档 37 题：hit@1 91.9% / hit@3 97.3% / MRR 0.953 / visible 37/37。
- 多跳时态 20 题：95.0% / 95.0% / MRR 0.963 / visible 20/20。
- abstain 30 题：0/30 误答。

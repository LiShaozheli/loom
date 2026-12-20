# 与 dsh-mnemon 的能力对照

对照依据为 `dsh-mnemon` 的 `package.json`、配置 schema 与工具表（2026-10-25 快照）。本文记录两类系统的能力差异与 LOOM 的设计取舍，不表示运行依赖 `dsh-mnemon`。LOOM 的具体状态以当前源码与 README 为准。

## 1. dsh-mnemon 的公开能力

| 能力 | 对应接口或配置 |
| --- | --- |
| 自动注入运行时记忆 | 每轮上下文顶部的 `MNEMON RUNTIME MEMORY SNAPSHOT`（`USER.md` 与 `MEMORY.md` 投影） |
| 项目文档 | `mnemon_document_create`、`mnemon_document_search`、`mnemon_document_manage`，含归档与冷引用 |
| 多记忆空间与第三方 provider | `memoryTopology.layers`、`persistenceStrategy.providers`（OpenViking、Honcho、Mem0 等） |
| 图谱 | `mnemon_link`（temporal、semantic、causal、entity）与 `mnemon_related` |
| 语义召回 | `embedding` 配置，默认关闭，可指向本地 Ollama |
| 技能自进化 | `skills.evolution`、`autoBacktest`、`reviewThreshold`、`expiryDays` 等配置 |
| 侧边栏面板 | `dsh.client` 与 `sidebar.panellist` |
| 设置页 | `Config` schema（`storageScope`、`runtimeMemory`、`timeoutMs`、`defaultRecallLimit` 等） |
| 子代理结果回写 | `mnemon_subagent_result` |
| 视图路由 | `mnemon_view_route`、`mnemon_view_action` |

## 2. LOOM 的能力范围

| 能力 | 状态 | 实现说明 |
| --- | --- | --- |
| 自动注入 | 支持 | `systemPrompt.section` 每轮注入热记忆，规则全部进入，事实取最近有限条，总字节受 `hotBytes` 约束 |
| 使用协议 | 支持 | 独立 section 说明何时写入、何时召回、何时结算 |
| 显式工具 | 支持 | 覆盖写入、召回、目录、热记忆、结算、遗忘扫描、校验、遗忘与统计 |
| 事实账本与校验 | 支持 | L0 哈希链与 `memory_verify` |
| 可删除 | 支持 | 单条墓碑与 epoch 整片删除（`loom shred`） |
| 遗忘策略 | 支持 | 按 kind 设置半衰期，并结合使用频率与过时状态调整权重 |
| 作用域 | 支持 | `scope: global` 或 `workspace` |
| 导出与导入 | 支持 | 可读 JSON；按内容指纹去重，重复导入幂等 |
| 渲染策略 | 支持 | `legend`、`plain`、`xml` |
| 项目文档 | 支持 | `memory_doc_write`、`memory_doc_search`，使用独立文档表与 FTS，长文不受 AI文 长度限制 |
| 多记忆空间与第三方 provider | 未提供 | 单一本地账本 |
| 关系图 | 支持 | `edge` 表与 `memory_link`、`memory_related`，支持四类边、有效期与 BFS |
| 语义召回 | 支持本地向量补充 | 词面召回为主，语义向量用于召回补充分支；召回结果需经预算与准入规则 |
| 技能自进化 | 不提供 | 设计上不纳入核心功能 |
| 侧边栏面板 | 支持 | 注册 `sidebar.panellist` 图标、`main[key=loom]` 面板与 `/loom/state` 数据路由；DSH 0.3 使用页面同源转发 |
| 自动写入 | 支持候选捕获 | `memory_note` 用于原文捕获，写入闸门负责格式与保真校验；完整自动抽取由协议提示与捕获钩子协作完成 |

## 3. 设计取舍

### 3.1 本地可审计账本

LOOM 的存储边界限定在本地单用户场景：L0 追加式原文归档负责可验证性，L1 SQLite 视图负责压缩、检索、关系与遗忘。第三方记忆空间与远端 provider 会将数据边界与故障域转移到外部服务，与当前的可审计与可移植目标不一致，因此不进入默认实现。

### 3.2 写入闸门与自动化程度

dsh-mnemon 侧重写入时自动抽取与冲突消解。LOOM 在入口保留可校验的 `must_keep` 清单、四道闸门与原文回源，优先保证写入结果可检查、可追溯。自动抽取与合并可以扩展，但不能绕过来源、置信度与保真检查。

### 3.3 技能自进化

技能演化需要自动改写长期规则，并引入回测、过期与审核流程。LOOM 不将模型生成的规则直接提升为长期事实；规则、偏好与环境记忆由显式写入与人工审阅维护。

### 3.4 插件形态与宿主耦合

LOOM 由 Host 侧账本、工具与 Client 侧侧边栏/设置页组成。Host 侧改动在插件重载后生效；Client 侧需要产出打包后的 `lib/client.js`。面板数据通过宿主 HTTP 路由传递，保持与宿主 UI 的最小耦合。

## 4. 运行与验收要点

- 插件以 `link:` 方式安装在 profile 中时，Host 代码修改后可用新的插件进程加载；Client 打包产物需随仓库更新。
- 会话内不能热重启宿主；插件改动按批次验证，升级或安装新版本后重启一次完成加载。
- 热注入内容需受 `hotBytes` 限制；召回需要支持预算裁剪、词面与语义补充、有效期过滤和拒答判空。
- 每次写入需保留 L0 原始事件，L1 拒绝或压缩失败不能删除原文。

## 5. 与 dsh-mnemon 的差异判据

| 判据 | LOOM 的验收方式 |
| --- | --- |
| 能在热注入中看到最近写入的内容 | 检查 `systemPrompt.section` 输出与 `hotBytes` 预算 |
| 写入「记住 X」后可在下一轮召回 | 自动捕获与 `memory_write` 的写入链路可复现 |
| 询问旧方案时可取回并标注来源 | 召回结果带 `source_event` 与置信度，并能回源 L0 |
| 项目文档可写可查 | 文档表支持写入、检索、版本与历史 |
| 遗忘后不再被召回 | `memory_forget` 墓碑与 epoch 整片删除生效 |
| 侧边栏可查看、搜索与校验 | 面板状态与哈希链校验接口可用 |
| 不依赖 mnemon 时的使用完整性 | 关闭 mnemon 后，注入、召回、写入与面板功能保持可用 |

以上判据用于评估 LOOM 自身能力，不构成对第三方插件的兼容性承诺。具体接口与测试覆盖以仓库当前源码、CHANGELOG 与 README 为准。
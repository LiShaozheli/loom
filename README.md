# LOOM

[![CI](https://github.com/LiShaozheli/loom/actions/workflows/ci.yml/badge.svg)](https://github.com/LiShaozheli/loom/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/loom-memory-dsh.svg)](https://www.npmjs.com/package/loom-memory-dsh)
[![node](https://img.shields.io/badge/node-%3E%3D22-3c873a)](https://nodejs.org/)

面向 DeepSeek Harness（DSH）的本地记忆层：**原文全量归档，记忆视图按需压缩，注入有字节上限，删除可验证。**

> LOOM is a local-first memory layer for DeepSeek Harness. Raw messages are kept in an append-only, hash-chained archive (L0); searchable claims, documents and relation edges live beside it (L1); a bounded hot-memory block is injected each turn.

**当前版本**：npm 包 `loom-memory-dsh@1.0.0-rc.1`（仓库内本地插件包名为 `loom-memory`） · **453** 个单元测试通过 · Node.js **>=22.19 <23** · MIT License

**相关链接**：[npm](https://www.npmjs.com/package/loom-memory-dsh) · [CI](https://github.com/LiShaozheli/loom/actions) · [架构文档](docs/ARCHITECTURE.md) · [AI文设计](docs/AIW.md) · [AI文技术文档（实测与规则）](docs/AIW-TECH.md) · [发布说明](docs/RELEASE.md) · [路线图](docs/ROADMAP.md)

---

## 1. 问题与目标

长期运行的对话 Agent 需要跨会话保留两类信息：一类是**可被压缩、检索和改写的记忆**（规则、偏好、事实、项目文档、共同经历），另一类是**不能丢的原文证据**（当时到底说了什么）。常见的“每轮摘要回填上下文”方案存在三个问题：

1. 摘要是有损压缩，压掉的内容之后无法还原；
2. 记忆缺少可验证的写入记录和哈希链，无法证明某条内容没有被改过；
3. 注入内容没有明确预算和来源，随着记忆增长，上下文成本不可控。

LOOM 的解决方式是把这两类信息拆开：

| 层 | 存储内容 | 关键性质 |
| --- | --- | --- |
| **L0 编年层** | 每一条会话消息（用户消息、模型回复、工具结果） | 追加式明文 JSONL，SHA-256 哈希链，按 epoch 分文件，可整段删除并留墓碑 |
| **L1 视图层** | AI文断言（claim）、项目文档（doc / doc_rev）、关系边（edge）、实体（entity）、外部引用 | SQLite 持久化，FTS5 bigram 索引，可检索、压缩、失效、取代和衰减 |
| **注入层** | 每轮上下文里的一小块热记忆 | 有字节上限（`hotBytes`），按用途分段，可解释每段来源 |

L0 与 L1 是**并列关系**：写入闸门拒绝一条记忆，只会让它不进入 L1，原文仍然保留在 L0。压缩只影响“怎么读”，不影响“怎么存”。

---

## 2. 核心能力

- **L0 原文归档与校验**：所有会话事件按 epoch（默认 7 天）写入 `chronicle/epochs/ep-YYYYMMDD.jsonl`，每条事件带哈希链；`memory_verify` 可校验链连续性。
- **AI文结构化记忆**：记忆以“一行一断言”的压缩格式存储（`aiw` 字段），同时保留白话 `body` 供审计和迁移；尾部时间 / 来源 / 置信度元数据在入库时剥离，注入时只发送正文。
- **写入闸门**：`memory_write` / 自动捕获进入 L1 前经过格式、元数据、保真、编造四类校验；失败返回结构化 `issueDetails` 与 `fix` 建议。
- **分策热注入**：每轮注入按用途分段（规则/偏好、共同经历 `story`、到期提醒、年龄提醒、按需相关记忆、情绪相关旧事），每段有独立预算；`memory_hot` 可查看本轮实际注入内容与字节数。
- **预算化按需召回**：`memory_recall` 先判断是否需要检索（admission）、再路由记忆类型、最后按 token 预算分配与降级（正文 → 标题 → 指针）。
- **生命周期管理**：`memory_settle` 根据本轮使用结果调整权重；`memory_decay` / 定时调度只把条目标记为 `cold`，不删除正文；`memory_supersede` 写入新条目并将旧条目标记 `valid_to` 与继任者；`memory_forget` 单条失效但保留墓碑；`loom shred <id>` 显式删除整段原文分片。
- **自动捕获与故事沉淀**：支持从对话中按规则提取候选记忆；`seeds` 池保存“被提到过一次的经历”，再次被提起后转为 `story`，不直接进入每轮注入。
- **可插拔后端**：存储支持 SQLite / 内存 / 自定义注册；语义召回后端可选（本地 embedding 服务或配置的兼容地址），不可用时自动回退到词面检索。
- **可视化面板与 HTTP API**：侧边栏提供状态、记忆、归档、文档、设置五个标签；插件提供 11 条 HTTP 路由，支持面板读写、归档逐字搜索、文档历史、导出导入与诊断。
- **迁移、备份与运维工具**：`export-zip` / `import-zip`、`doc-revs`、`epochs`、`shred`，以及 `tools/` 下的 `reindex`、`dedupe`、`tidy`、`health`、`proposals`、`vendor-sync` 等脚本。

---

## 3. 架构

```mermaid
flowchart TD
    U["用户消息 / 模型回复 / 工具结果"] --> H["session/event 钩子"]
    H --> L0["L0 编年层<br/>原文 JSONL · SHA-256 哈希链 · epoch 分片"]
    H --> P["捕获判定 pickDurable / 自动捕获"]
    P --> G["写入闸门<br/>格式 → 元数据 → 保真 → 编造"]
    G --> L1["L1 视图层（SQLite）<br/>claim · doc · doc_rev · edge · entity · FTS5"]
    L1 --> HOT["热记忆注入<br/>每轮 ≤ hotBytes"]
    L1 --> RECALL["memory_recall<br/>admission → router → allocate"]
    L1 --> PANEL["侧边栏面板 / HTTP 路由"]
    L0 -.-> VERIFY["memory_verify / archive_search<br/>原文证据与链校验"]
```

### 3.1 写入路径

1. 插件监听 DSH 的 `session/event`，将所有用户/助手消息和工具结果追加到 L0 编年层；
2. 对用户消息执行捕获规则（自动判定或显式 `memory_write` / `memory_note`）；
3. 候选内容经过四道闸门校验（格式、元数据、对 `original` 的保真、标识符/数值的编造校验）；
4. 通过后由 `ingest()` 统一写入 L1：剥离 AI文 尾部、生成正文草稿、写 claim、更新 FTS 索引与实体/关系边；
5. 校验失败只跳过 L1 写入并返回原因，不影响 L0 原文。

### 3.2 读取路径

1. **Admission（要不要查）**：判断当前问题是否值得访问记忆库，避免不必要的整轮检索；
2. **Router（查哪类）**：结合词面 bigram、实体命中、记忆类型与意图，将查询路由到对应 `kind`；
3. **FTS + 打分**：FTS5 bigram 检索候选，叠加词面、实体、类型、时间衰减等分数；
4. **Allocate（取多少）**：在 token 预算内优先返回正文，超预算时降级为标题，再降级为指针；
5. **可选语义补充**：语义服务返回高置信候选时补充展示；服务不可用或超时则仅使用词面结果。

### 3.3 模块地图

| 模块 | 位置 | 职责 |
| --- | --- | --- |
| 格式与约束 | `packages/loom-core/src/aiw.js`、`constrain.js` | AI文 解析、去尾部、bigram、内容指纹、生成前约束 |
| 写入 | `gate.js`、`ingest.js`、`capture.js`、`autocapture.js` | 四道闸门、唯一写入入口、显式/自动捕获 |
| 存储 | `sqlite-ledger.js`、`chronicle.js`、`storage.js` | SQLite 视图层、L0 哈希链、存储后端工厂 |
| 检索 | `admission.js`、`router.js`、`allocate.js`、`recall.js`、`semantic.js` | 三问管道、预算分配、可选语义召回 |
| 输出 | `hot.js`、`render.js`、`seeds.js` | 热记忆分段注入、legend/plain/xml 渲染、故事沉淀 |
| 生命周期 | `settle.js`、`decay.js`、`transfer.js`、`bundle.js`、`zip.js` | 权重结算、衰减/冷标记、导出导入 |
| 归档 | `archive.js`、`entity.js`、`edge.js` | 原文归档、实体与关系边 |
| DSH 插件 | `packages/loom-dsh/index.js`、`client.js`、`lib/` | 18 个记忆工具、斜杠命令、系统提示注入、11 条 HTTP 路由、侧边栏面板 |

### 3.4 不变量

1. 只持久化三类核心数据：原文归档（L0）、AI文断言（`claim.aiw`）与其摘要（`claim.title`）；epoch 只是原文分片方式。
2. 原文不会自动删除；只有显式执行 `loom shred <id>` 才会删除整个 epoch 分片并写入墓碑，其余分片的哈希链仍可校验。
3. `ingest()` 是写入断言的唯一入口，AI文尾部剥离只在该入口执行一次。
4. 压缩或闸门失败不丢失原文：拒绝只影响 L1。
5. 注入有界：热记忆不超过 `hotBytes`，并避免无上限地挤占上下文。

完整架构、写入/读取时序图和落盘布局见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 4. 数据模型与存储

默认数据目录为 `~/.dsh/loom/`（`dbPath` 可配置，`chronicle/` 跟随库文件位置）：

```text
~/.dsh/loom/
├── loom.db                  # SQLite 视图层
│   ├── claim                # 断言：aiw / body / title / kind / 有效窗等
│   ├── claim_fts            # claim 的 bigram FTS5 索引
│   ├── doc / doc_rev        # 文档与历史版本
│   ├── doc_fts              # 文档 FTS5 索引
│   ├── edge                 # 关系边（可带 valid_from / valid_to）
│   ├── entity               # 实体与别名
│   ├── external_ref         # 外部引用时效
│   ├── claim_vec            # 可选语义向量
│   └── supersede_log        # 冲突/取代记录
├── chronicle/
│   ├── meta.json            # epoch 表、墓碑、截断锚点
│   └── epochs/
│       └── ep-YYYYMMDD.jsonl  # 明文事件流（哈希链）
└── hook-errors.log          # 钩子异常与捕获日志
```

### AI文格式

“AI文”是项目为记忆注入设计的压缩断言格式：删去不承载信息的虚词，用符号表示因果关系，同时保留否定、数量、时间、条件、情态与专有标识符。例如：

```text
改登录鉴权→JWT，refresh轮换→登录失败，故回滚session。@2026-10-24 #12 !
```

- 一行只写一条断言，便于单独失效、取代与回源；
- 尾部 `@时间 #来源 置信` 是记账元数据，入库时拆分为独立字段，不进入注入正文；
- 每条记忆同时保留 `body`（白话原文）与 `aiw`（压缩版），注入用压缩版，审计与迁移可回到白话；
- 内容身份由忽略标点与空白后的内容指纹决定，避免仅标点不同产生重复条目。

设计细节、符号表和 30 条语料的 token 实测见 [docs/AIW.md](docs/AIW.md)。

---

## 5. 安装与快速开始

### 环境要求

- Node.js `>=22.19 <23`（依赖实验特性 `node:sqlite`）
- DeepSeek Harness 宿主环境
- DSH profile（用于插件安装）

### 通过 npm 包安装（推荐）

`loom-memory-dsh@1.0.0-rc.1` 已发布到 npm。使用 DSH 插件 CLI 安装到目标 profile：

```bash
dsh plugin --profile <profile> add loom-memory-dsh@1.0.0-rc.1
```

在当前默认 profile 安装时可省略 `--profile`。安装完成后重启宿主，插件会注册：

- 18 个 `memory_*` 工具
- `/loom` 斜杠命令
- 每轮热记忆注入
- 侧边栏“LOOM”面板及 HTTP 路由

> 仓库内本地插件包名为 `loom-memory`，通过 DSH 的本地 bundle 安装 / 软链指向 `packages/loom-dsh`；公开发布包名为 `loom-memory-dsh`。

### 从源码运行

```bash
git clone https://github.com/LiShaozheli/loom.git
cd loom
npm install

npm test            # 453 个单元测试
npm run typecheck   # TypeScript 检查
npm run lint        # Biome 检查
npm run demo        # CLI 端到端：写入 → 检索 → 取回 → 冲突 → 删除
npm run verify      # 12 条门禁校验
npm run check       # vendor:check + lint + test + verify
```

本地开发时，将 DSH 指向 `packages/loom-dsh` 即可作为插件加载。

---

## 6. 使用方式

### 6.1 写入与召回

以下示例展示工具调用的参数结构（未指定可选字段时使用默认配置）：

```js
// 写入一条带原文与截止日的记忆
memory_write({
  kind: 'fact',
  line: '改登录鉴权→JWT，refresh轮换→登录失败，故回滚session。',
  body: '登录鉴权曾改为 JWT 并做 refresh 轮换，因登录失败回滚到 session。',
  original: '登录鉴权改成了 JWT，refresh 轮换那块出了问题，所以先回滚到 session 方案。',
  hints: '上次登录鉴权改成什么来着｜JWT refresh 回滚 session',
  deadline: '2026-12-31',
})

// 按问题召回，返回结构化结果与 rendered 文本
memory_recall({ query: '登录鉴权最后回滚到什么方案？', budget: 300 })

// 查看本轮实际注入了哪些段落、各占多少字节
memory_hot({})

// 校验 L0 原文哈希链
memory_verify({})
```

不传 `original` 时 `memory_write` 只做格式与元数据校验；传入 `original` 后会额外执行保真与编造校验。失败时返回 `issueDetails`（问题列表）与 `fix`（修正建议）。

### 6.2 热记忆注入

每轮注入由多个用途不同的段落组成，每段有独立上限，互不挤占。注入内容按配置裁剪，默认总预算为 `hotBytes`：

- **规则 / 偏好 / 最近事实**：长期有效且与当前对话相关的条目；
- **共同经历（`kind: story`）**：最新一条优先，其余按天轮换；
- **到期提醒**：`open` 条目或正文/`deadline` 中的日期临近时出现，由 `dueNudge` 控制；
- **年龄提醒**：长时间未被提起的 `open` / `decision` / `proc`，由 `agedNudge` 与 `agedNudgeDays` 控制；
- **按需相关记忆**：与当前输入词面/实体相关的旧条目，由 `hotRelated` 与 `hotRelatedBytes` 控制；
- **情绪相关旧事**：检测到疲惫、烦躁等信号时最多补充一条主题相关的旧经历，由 `moodNudge` 控制。

注意：日期应写在记忆正文中（如“截止 2026-12-31”），或通过 `deadline` 参数写入；日期按本地日界计算，无法解析的日期不会触发提醒。

### 6.3 斜杠命令

```text
/loom stats      账本概况
/loom outline    按类型列出条目
/loom verify     校验哈希链
/loom hot        查看本轮注入内容
/loom search 词  检索记忆
```

### 6.4 侧边栏面板

| 标签 | 内容 |
| --- | --- |
| 状态 | 注入字节与构成、编年层（epoch / 哈希链 / 事件数）、自动记录状态 |
| 记忆 | 断言列表，可逐条遗忘 |
| 归档 | L0 原文事件，支持逐字搜索 |
| 文档 | 正文、历史版本、新建与编辑 |
| 设置 | 注入/召回/作用域配置，下载或导入记忆包 |

---

## 7. 工具清单（18 个）

| 工具 | 作用 |
| --- | --- |
| `memory_write` | 写入一条 AI文 断言；支持 `kind`、`original`、`deadline`、`hints`；经过格式、元数据、保真、编造校验 |
| `memory_note` | 原样接收用户一句话，不拒绝；适合记录未格式化的内容 |
| `memory_supersede` | 用新条目改写旧条目：旧条目失效并指向继任者，保留历史 |
| `memory_recall` | 按问题取回证据，在预算内按“正文 → 标题 → 指针”降级返回 |
| `memory_outline` | 按类型浏览当前有效条目概览 |
| `memory_hot` | 查看本轮注入内容、各段字节数，以及 `due` / `aged` / `decay` 统计 |
| `memory_settle` | 结算本轮使用到的记忆：命中且正确涨权，错误降权 |
| `memory_decay` | 执行或预览衰减扫描；默认预览，只标记 `cold`，不删除正文 |
| `memory_verify` | 校验 L0 原文哈希链 |
| `memory_forget` | 让单条记忆失效，保留墓碑与审计信息 |
| `memory_selfcheck` | 自检重复嫌疑、脏条目、未写截止日的待办、长期未召回的条目 |
| `memory_archive_search` | 在 L0 原文归档中逐字检索 |
| `memory_stats` | 查看账本条目、类型、归档概况 |
| `memory_diag` | 自检宿主环境、服务与插件状态 |
| `memory_doc_write` / `memory_doc_search` | 项目文档写入、检索 |
| `memory_link` / `memory_related` | 创建关系边（支持 `validDays`）与 BFS 查询关联记忆 |

---

## 8. HTTP 路由与面板接口

面板数据与写操作通过宿主 `webServer` 提供，共有 11 条路由：

```text
GET  /loom/state          面板快照（增量统计）
GET  /loom/diagnostics    只读诊断：门禁、数据库、归档、日志、配置
GET  /loom/archive?q=     L0 原文检索
GET  /loom/doc?id=        文档正文与历史版本
GET  /loom/export.zip     导出记忆包（?t=<token>）
GET  /loom/sessions       会话列表
POST /loom/config         更新配置并写入 profile
POST /loom/forget         使一条记忆失效
POST /loom/doc-save       新建或更新文档
POST /loom/isolate        设置独立会话名单
POST /loom/import         导入记忆包
```

### 鉴权

所有路由使用同一访问策略：来自本宿主界面的同源请求（含 `dsh-app://` 桌面壳协议）放行；其他来源必须携带 `x-loom-token`，`GET /loom/export.zip` 通过查询参数 `?t=` 传递。令牌按进程随机生成，通过首屏注入 `window.__LOOM_TOKEN__`，不落盘、不写日志。

### 错误格式

失败响应统一为：

```json
{ "ok": false, "code": "E_BAD_ARGUMENT", "error": "人类可读说明" }
```

`code` 为稳定标识，常用值：`E_CROSS_ORIGIN`（403）、`E_NOT_READY`（503）、`E_BODY_TOO_LARGE`（413）、`E_BAD_JSON`（400）、`E_BAD_ARGUMENT`（400）、`E_UNKNOWN_SETTING`（400）、`E_BAD_ARCHIVE`（400）、`E_NOT_FOUND`（404）、`E_UNAVAILABLE`（503）、`E_INTERNAL`（500）。

---

## 9. 主要配置

完整配置在侧边栏“设置”或插件配置 schema 中查看；常用配置如下（默认值以当前源码与 profile 配置为准）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `hot` | `true` | 是否每轮注入热记忆 |
| `hotBytes` | `2048` | 热记忆注入字节上限 |
| `hotStories` | `2` | “我们之间”最多条数（`0` 关闭） |
| `hotRelated` / `hotRelatedBytes` | `true` / `600` | 按需相关记忆开关与字节预算 |
| `hotAppendOnly` | `true` | 仅在前缀末尾追加，减少 prompt cache 失效 |
| `budget` | `300` | `memory_recall` 单次 token 预算 |
| `render` | `legend` | 召回渲染格式：`legend` / `plain` / `xml` |
| `autoCapture` | `true` | 自动从对话中捕获候选记忆 |
| `autoCaptureLevel` | `normal` | `normal` 捕获偏好陈述；`strict` 只认标识符与参数 |
| `learnHints` | `true` | 召回命中后把本次问题记为口语线索，便于换说法命中 |
| `decay` / `decayEveryHours` | `true` / `6` | 遗忘调度开关与扫描间隔（1–72 小时） |
| `agedNudge` / `agedNudgeDays` | `true` / `2` | “很久未提”提醒及年龄门槛 |
| `dueNudge` / `dueLeadDays` / `overdue` | `true` / `1` / `7` | 到期提醒开关、提前天数与逾期停止天数 |
| `moodNudge` / `moodMaxAgeDays` | `true` / `365` | 情绪相关旧事开关与最大回溯天数 |
| `scope` / `memoryScope` | `global` / `shared` | 记忆作用域；`memoryScope=session` 时注入只看本会话与全局 |
| `isolatedSessions` / `isolatedCwdNames` | `[]` / `["群_"]` | 双向会话隔离；`isolatedCwdNames` 支持按工作目录前缀隔离 |
| `epochDays` | `7` | 原文 JSONL 的 epoch 切分天数（删除的最小单位） |
| `dbPath` | 空 | SQLite 库路径，留空使用默认位置 |

> 作用域相关配置（`memoryScope`、`isolatedSessions`、`isolatedCwdNames`）在插件启动时读取；修改后需要重启宿主才能生效。

---

## 10. 数据导出、备份与删除

```text
~/.dsh/loom/loom.db          SQLite：claim / doc / doc_rev / edge / entity / FTS
~/.dsh/loom/chronicle/       L0 原文：明文 JSONL，按 epoch 分片，SHA-256 哈希链
```

常用命令（CLI 入口 `loom`）：

```bash
loom export-zip memory.zip    # 导出记忆、文档、文档历史与关系边（不含 L0 原文）
loom import-zip memory.zip    # 以 merge 模式导入，重复导入保持幂等
loom doc-revs [词]            # 查看文档历史版本
loom epochs                   # 列出原文时间片
loom shred <id>               # 显式删除某个 epoch 原文分片并写墓碑
loom verify                   # 校验 L0 哈希链
```

运维脚本位于 `tools/`，通过 `npm run <script>` 调用，包括：

- `reindex`：重建索引（先备份数据库）；
- `dedupe`：精确/近似重复清理；
- `tidy`：VACUUM 备份、去重、补齐实体与关系边、生成健康统计；
- `health` / `proposals`：健康仪表与整理建议；
- `vendor-sync` / `vendor-check`：将 `loom-core/src` 同步到插件目录 `packages/loom-dsh/vendor` 并检查一致性；
- `migrate`：历史数据库迁移。

**备份建议**：`export-zip` 只包含 L1 记忆、文档、文档历史和关系边，**不包含 L0 原文**。如需完整备份，请复制整个数据目录（`loom.db` 与 `chronicle/`）。

---

## 11. 评测

### 11.1 测试与基线

| 评测集 | 规模 | hit@1 | hit@3 | MRR | 备注 |
| --- | ---: | ---: | ---: | ---: | --- |
| 单元测试 | 453 | — | — | — | `npm test`，全部通过 |
| 自建问题集 | 50 | 94.0% | 98.0% | 0.965 | 自建集，有自出偏差 |
| 真实归档问题集 | 37 | 91.9% | 97.3% | 0.953 | visible 37/37 |
| 多跳时态问题集 | 20 | 95.0% | 95.0% | 0.963 | visible 20/20 |
| 缺席问题集（abstain） | 30 | — | — | — | 0/30 误答 |

以上基线记录于 2026-12-15（`1.0.0-rc.1`）。评测题集和规范位于 `eval/`（`SPEC.md`、`corpus.json`、`live-qa*.json`、`history.md`）。这些是项目自建评测集，规模有限，不能替代外部独立评测。

复现入口：

```bash
npm run retrieval     # 检索评测
npm run eval          # live QA 评测（自建 / 真实 / 多跳 / abstain）
npm run admission     # 是否检索的收益核算
npm run distill       # AI文 约束生成评测
npm run settle        # 归因评测
```

### 11.2 AI文 Token 实测

30 条原文，使用 `deepseek-chat` 实际 tokenizer 计数（历史微基准，说明压缩成本与收益的权衡）：

| 形态 | Token |
| --- | ---: |
| 原文 | 952 |
| 碎片（旧方案） | 210 |
| 题档 | 247 |
| 轻档 | 533 |
| 全档（含尾部元数据） | 965 |
| 全档（剥离尾部，注入使用） | 665 |

结论：AI文 是**保真编码**，不是越短越好的摘要算法；注入使用的版本通过把尾部元数据移到数据库，把 30 条语料的 token 成本从 965 降到 665。详细测试方法、符号表和作用见 [docs/AIW.md](docs/AIW.md)；真实对话上的横向实测、AI文规则迭代与市场机制对比见 [docs/AIW-TECH.md](docs/AIW-TECH.md)（[GitHub Pages](https://lishaozheli.github.io/portfolio/aiw.html) · [掘金](https://juejin.cn/post/7721175831317659699)）。

---

## 12. 设计取舍与已知限制

### 设计取舍

- **本地优先**：默认使用本地 SQLite + JSONL 明文存储，不依赖云端服务；语义召回与存储后端均可选配。
- **原文与视图分离**：允许 L1 被压缩、取代、衰减或遗忘，但不影响 L0 原文证据。
- **默认不删除原文**：L0 只追加；删除需要显式 `loom shred`，并且按 epoch 整段删除并写入墓碑。
- **不做的范围**：不做 Git 自动同步，不做技能自进化，不试图替代通用知识库或项目文档系统；这些能力应交给专门工具。
- **Node 版本锁定**：依赖 `node:sqlite` 实验 API，因此当前 `engines` 限定在 `>=22.19 <23`；升级 Node 前需要回归测试。

### 已知限制

1. **自动捕获与重复检测是规则/词面法**：`memory_selfcheck` 使用 Jaccard 等词面相似度，无法覆盖所有同义改写；复杂语义重复可能漏检。可选语义召回可缓解检索侧的改写问题，但需要语义服务可用，且不等价于完整的语义去重。
2. **召回质量仍是有限评测**：当前 hit@1 / hit@3 指标来自自建题集与有限真实归档题；题库规模、领域分布与查询写法都会影响结果，不宜视为通用检索质量保证。
3. **桌面壳与服务能力差异**：面板主要依赖宿主 `webServer` HTTP 路由；不同 DSH 版本 / 运行模式下部分宿主调用能力可能不同，Web 模式支持最完整。排障可先看 `GET /loom/diagnostics`。
4. **配置生效时机**：`memoryScope`、`isolatedSessions`、`isolatedCwdNames` 等作用域配置在启动时读取一次，修改后需要重启宿主。
5. **回合徽标为累计量**：由于缺少会话消息 API，宿主界面上的回合徽标统计的是累计归档/记忆数量，不是严格的本轮增量。
6. **`dormant` 判定只统计 `memory_recall` 命中**：热注入命中没有回写通道，因此一条经常出现在热注入里、但从未被 recall 取过的条目仍可能显示为 `dormant`。
7. **L0 为本地明文 JSONL**：请自行控制数据目录权限与备份；`export-zip` 不包含 L0 原文，完整备份需要复制数据目录。

---

## 13. 开发

### 13.1 仓库结构

```text
packages/loom-core/src/     40 个核心模块（格式、写入、存储、检索、生命周期、归档）
packages/loom-core/test/    62 个测试文件（453 个测试）
packages/loom-core/bin/     loom CLI
packages/loom-dsh/          DSH 插件：18 个工具、面板、插件入口与 vendor 副本
packages/loom-dsh/lib/      诊断与 DSH 兼容层
tools/                      19 个评测、迁移、整理与发布脚本
docs/                       架构、AI文、发布说明、路线图
eval/                       评测规范、题集与基线记录
```

### 13.2 常用脚本

```bash
npm test              # 单元测试
npm run typecheck     # TypeScript 检查
npm run lint          # Biome 检查
npm run check         # vendor:check + lint + test + verify
npm run verify        # L0 哈希链与核心不变量校验
npm run demo          # CLI 端到端演示
npm run retrieval     # 检索评测
npm run eval          # live QA 评测
npm run release:stage # 生成 dist/loom-memory-dsh 发布包
npm run release:smoke # 独立目录加载发布包冒烟测试
```

> `packages/loom-dsh/vendor/` 是 `packages/loom-core/src/` 的手工副本，插件运行时实际 import 的是 vendor。修改 `loom-core/src` 后必须执行 `npm run vendor:sync`，否则修改不会进入插件。CI 的 `vendor:check` 会检查两者一致。

### 13.3 发布说明

- 当前公开发布包为 `loom-memory-dsh@1.0.0-rc.1`，使用 MIT License；
- 发布前必须通过 `npm run lint`、`npm run typecheck`、`npm test`、`npm run verify`、`npm run release:smoke`；
- 发布步骤、包内容清单与验证记录见 [docs/RELEASE.md](docs/RELEASE.md)；
- 版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 14. 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 分层、写入/读取路径、模块地图、落盘布局、不变量 |
| [docs/AIW.md](docs/AIW.md) | AI文 的设计动机、格式规则、符号表、token 实测与适用范围 |
| [docs/AIW-TECH.md](docs/AIW-TECH.md) | AI文技术文档：现状调查、真实对话实测、规则迭代、LOOM 实现与市场对比 |
| [docs/RELEASE.md](docs/RELEASE.md) | 发布清单、npm 发布记录、验证结果 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 版本演进与后续计划 |
| [REPLACE-MNEMON.md](REPLACE-MNEMON.md) | 与 `dsh-mnemon` 的差异清单与判据 |
| [PLAN.md](PLAN.md) | v1.2 实现计划与历史记录 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |

## License

[MIT](LICENSE)

# LOOM

[![CI](https://github.com/LiShaozheli/loom/actions/workflows/ci.yml/badge.svg)](https://github.com/LiShaozheli/loom/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/loom-memory-dsh.svg)](https://www.npmjs.com/package/loom-memory-dsh)
[![node](https://img.shields.io/badge/node-%3E%3D22-3c873a)](https://nodejs.org/)

面向 DeepSeek Harness 的本地记忆层：**原文一条不丢，视图按需压缩，删除可验证。**

> **LOOM** — a local-first memory layer for DeepSeek Harness. Every message is kept in an append-only, hash-chained archive (L0); searchable/compressible/forgettable views live beside it (L1); a bounded hot-memory block is injected each turn. Compression only changes how you read — never what is stored.

**State**: `loom-memory-dsh@1.0.0-rc.1` on npm · **453** tests passing · CI green (Ubuntu + Windows) · Node.js 22.19+

**Links**: [npm package](https://www.npmjs.com/package/loom-memory-dsh) · [CI runs](https://github.com/LiShaozheli/loom/actions) · [Design notes & roadmap](#它解决什么问题) · [Quick start](#快速开始)

## 它解决什么问题

大多数记忆插件只做两件事：把上一轮的话压成摘要，下一轮塞回上下文。这有两个后果——

1. **压缩即丢失**：压掉的那部分再也找不回来
2. **不可审计**：没人能证明某条记忆没被改过、也没法真的删掉

LOOM 分成三层，各管一件事：

| 层 | 存什么 | 特点 |
| --- | --- | --- |
| **L0 原文** | 每一条消息（含寒暄、口癖、粘贴） | 追加式、明文 JSONL、SHA-256 哈希链，按天分成若干文件（可整段删除） |
| **L1 视图** | AI文断言、项目文档、关系边 | 可检索、可压缩、可遗忘 |
| **注入** | 每轮的一小块热记忆 | 有字节上限，进每一轮上下文 |

**压缩只影响怎么读，不影响怎么存。**

## 架构一图

```mermaid
flowchart TD
    U["用户消息 / 模型回复 / 工具结果"] --> H["session/event 钩子"]
    H --> L0["L0 编年层<br/>原文 · 哈希链 · 可销毁"]
    H --> P["捕获判定"]
    P --> G["闸门 四道校验"]
    G --> L1["L1 视图<br/>claim · doc · edge"]
    L1 --> OUT["热记忆注入 / 按需召回 / 面板"]
    L0 -. 压缩失败也不影响 .- OUT
```

**L0 与 L1 并列**：闸门拒绝只会让它进不了 L1，原文照样在 L0。

## 每轮注入的五段

注入不是"一堆记忆"，是五个用途不同的段，各自有上限、互不挤占（`memory_hot` 能看到每一段的实际字节）：

| 段 | 内容 | 什么时候出现 |
| --- | --- | --- |
| `## LOOM 记忆（本轮自动注入）` | 规则、偏好、最近的事实 | 一直在场 |
| `## 我们之间` | `kind:story` 的共同经历（不是事实，也不是规则） | 最新一条必进，其余名额按天轮换，不冻结在最近两条 |
| `## 该想起的（到点了）` | AI文 里写了日期、且快到期的事项 | 由**日期**触发：日期紧挨着「截止/到期/交付/之前」，或日期就在句子开头 |
| `## 该想起的（有阵子没提了…）` | 放着没动的 `open` / `decision` / `proc` | 由**年龄**触发：超过 `agedNudgeDays` 且没人提过 |
| `## 这一轮可能用得上的旧记忆` | 你说的话命中的旧条目 | 每轮跟着你的话变 |
| `## 上次类似的事（提不提你决定）` | 你说累/烦/难过时，主题对得上的那**一条**旧事 | 由**情绪**触发（`moodNudge`），只给材料不给台词，最多一条，挑不到就沉默 |

- 到期与年龄是**两个独立开关**（`dueNudge` / `agedNudge`）：只想关掉念叨往事，不该连闹钟一起关掉。
- 日期要写进**正文**（「截止 2026-11-01」，或让 `memory_write` 的 `deadline` 参数替你拼）：`@` 那个位置是 AI文 的时间戳尾部，会被从正文里剥掉，写在那里就等于没写。
- 日期按**本地**日界算：北京时间早上 8 点前 UTC 还停在前一天，用 UTC 算会整整差一天。
- 认不出的日期一律不提醒——日志时间、版本号被念成「到期已 12 天」比沉默更糟，喊久了人就开始无视整段注入。
- 同一句已经在平铺列表里的，不再在「该想起的」里念第二遍（到期句除外：那里多的是「还有几天」这层新信息）。
- `kind:env` 的条目（"这台机器 ops_bash 不可用"这种半年不变的条件）不和人与事抢名额，单独一支排在平铺列表末尾。

## 不问，但会自己记得

让它"记住"不该靠人下命令。一段经历会先不打扰地放进沉淀池（`packages/loom-core/src/seeds.js`），来路有两种：

- **回顾型**：一句话里有"上次 / 那天 / 还记得 / 我们…"并且有实质内容
- **反应型**：没提"上次"，但对刚发生的事有明确态度（"唉"、"这个改得不错"）。带命令味的句子（"帮我把…"）不收——那是在派活，不是在说话

池子里的东西**不进**每轮注入：只被提一次的事没资格冒充"我们之间"。

- 它被**再提起**一次（词面相似度 ≥ `SEED_MATCH` 0.25，或开头连着 6 个字一样），才算数：升成 `story`，进「我们之间」，`salience: 1`，正文一个字都不改（改一个字就等于把"当时说的话"换了）
- 候选的寿命是 `SEED_TTL_MS`（90 天）；过期没被再提起就退场。池子另有硬上限 40 条，超了先退最老的——池子只是等候室，不该变成仓库
- 池子按会话隔离，别的窗口看不见

为什么不做成"问一句要不要记住"：那会把它变回命令，还打断人。`memory_write` 记的是事实；这一层记的是**发生了什么**。

## 遗忘与想起

**遗忘有执行者了。** `decay.sweep()` 以前只由 `memory_decay` 工具手动触发，文档里写着三档降级（summarize / pointerize / archive），实际上一辈子没人调——于是"过期"只存在于 README 里：很旧的条目永远占着每轮注入。现在开机扫一次、之后按 `decayEveryHours` 再扫：

- 只标 `cold`，**不删正文、不删来源**：热注入里被过滤掉，`memory_recall` 仍取得到——忘了但不丢
- 计数写进 `hook-errors.log`，`memory_hot` 的 `decay` 字段直接报出来
- 规则与偏好永不衰减（`HALF_LIFE` 为 `Infinity`）：它们要么一直成立，要么由人改写

**"错"不会自己失效。** 关于同一件事的两条断言，只要说法不同，词面去重就抓不到；而时间衰减治的是"老"，不是"错"。所以有一条显式通路：`memory_supersede`——旧条目留档、标 `valid_to`、指向继任者。

完整架构（写入/读取时序、模块地图、落盘布局、不变量）见
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构：分层、写入/读取时序、模块地图、落盘布局、不变量 |
| [docs/AIW.md](docs/AIW.md) | AI文：为什么压缩会丢信息、token 实测、符号表边际收益、生成约束 |
| [REPLACE-MNEMON.md](REPLACE-MNEMON.md) | 与 dsh-mnemon 的差距清单与判据 |

## 快速开始

```bash
npm test            # 395 个测试
npm run verify      # 12 条门禁
npm run demo        # 端到端：写入 → 检索 → 取回 → 冲突 → 删除
```

插件安装（本机是软链安装，通过 DSH 的 `install_bundle` 指向 `packages/loom-dsh`）。

## 工具（18 个）

| 工具 | 作用 |
| --- | --- |
| `memory_write` | 写一条 AI文 断言（过闸门：格式 → 元数据 → 保真 → 编造）；可带 `deadline` 与口语线索 `hints` |
| `memory_note` | 原样收下用户一句话；**不会拒绝**，长文进文档 |
| `memory_supersede` | 改写一条记忆：写新的、旧的标 `valid_to` 并指向继任者（"错"没有自动失效，得有人顶掉它） |
| `memory_selfcheck` | 自检：重复嫌疑、脏条目、待办有没有写截止日（`undated`）、存了但从没被想起过的（`dormant`），返回可执行的问题清单 |
| `memory_recall` | 按问题取回证据，预算内正文 → 标题 → 指针 |
| `memory_outline` | 按类型看目录 |
| `memory_hot` | 看本轮注入了什么（含 `due` / `aged` / `decay` 计数） |
| `memory_settle` | 给这一轮用到的记忆结账（涨权 / 降权） |
| `memory_decay` | 遗忘扫描（默认只预览；调度已自动跑，见下） |
| `memory_verify` | 校验 L0 哈希链 |
| `memory_forget` | 单条失效（不物理删除，墓碑留档） |
| `memory_archive_search` | 在**原文归档**里逐字检索 |
| `memory_stats` | 账本概况 |
| `memory_diag` | 自检：本宿主里哪些服务可用 |
| `memory_doc_write` / `memory_doc_search` | 项目文档写与查 |
| `memory_link` / `memory_related` | 关系边与 BFS |

## 斜杠命令

```
/loom stats      账本概况
/loom outline    按类型列出条目
/loom verify     校验哈希链
/loom hot        看本轮注入了什么
/loom search 词  检索
```

## 侧边栏面板

五个标签：

| 标签 | 内容 |
| --- | --- |
| 状态 | 注入字节与构成、编年层（时间片 / 哈希链 / 事件数）、自动记录状态 |
| 记忆 | 断言列表，可**遗忘** |
| 归档 | 原文逐条，可**逐字搜索** |
| 文档 | 正文、**历史版本**、新建与编辑 |
| 设置 | 9 项配置、**下载 / 导入记忆包** |

回合尾部另有一行徽标：`LOOM · N 条记忆 · M 条原文归档`。

面板数据走宿主 HTTP 路由。页面可能跑在 `dsh-app://` 上，所以地址必须从 `__DSH_TRANSPORT__` 推导——**用相对路径必然失败**（这条踩过两次）。

## HTTP 路由（11 条）

```
GET  /loom/state          面板快照（8–10 ms，增量统计）
GET  /loom/diagnostics    只读自检：门禁、库、档案、日志、配置（排障先看这个）
GET  /loom/archive?q=     原文检索
GET  /loom/doc?id=        文档正文 + 历史版本
GET  /loom/export.zip     打包下载（?t=<令牌>）
GET  /loom/sessions       会话列表
POST /loom/config         改配置（写 profile）
POST /loom/forget         让一条记忆失效
POST /loom/doc-save       新建 / 更新文档
POST /loom/isolate        设置独立会话名单
POST /loom/import         导入记忆包
```

### 鉴权

所有路由都过同一道门禁：`Origin` 是本宿主自己的界面（同源，或 `dsh-app://` 这类桌面壳协议）时放行；其它来源必须带 `x-loom-token`（`GET` 打包下载用 `?t=`），否则 403。令牌每个进程随机生成，随首屏注入 `window.__LOOM_TOKEN__`，不落盘、不进日志。

### 错误码

失败响应恒为 `{ ok: false, code, error }`，`code` 是稳定标识，可以放心用程序判断；`error` 只给人看。

| code | HTTP | 含义 |
| --- | --- | --- |
| `E_CROSS_ORIGIN` | 403 | 跨源且没带有效令牌 |
| `E_NOT_READY` | 503 | 插件正在重载 / 已停用 |
| `E_BODY_TOO_LARGE` | 413 | 请求体超限（JSON 1 MB，导入包 64 MB） |
| `E_BAD_JSON` | 400 | 请求体不是合法 JSON |
| `E_BAD_ARGUMENT` | 400 | 参数取值越界（如 `budget: -1`） |
| `E_UNKNOWN_SETTING` | 400 | 不认识的配置键 |
| `E_BAD_ARCHIVE` | 400 | 导入包损坏 / 不是合法 zip |
| `E_NOT_FOUND` | 404 | 目标不存在 |
| `E_UNAVAILABLE` | 503 | 需要的宿主服务不可用 |
| `E_INTERNAL` | 500 | 未预期的错误，细节见 `hook-errors.log` |

## 配置（25 项）

注入与召回：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `hot` | true | 每轮注入热记忆 |
| `hotBytes` | 2048 | 注入字节上限（进每一轮上下文，就是长期成本） |
| `hotStories` | 2 | 「我们之间」最多几条（`0` 关掉这一段） |
| `hotRelated` | true | 「这一轮可能用得上的旧记忆」 |
| `hotRelatedBytes` | 600 | 上面那一段的字节上限 |
| `hotAppendOnly` | true | 只往前缀末尾追加，不改前面的字节（保护 prompt 缓存） |
| `hotOrder` | 95 | 这一段 prompt section 的排序 |
| `protocol` | true | 注入「什么时候该写、该查」的协议 |
| `budget` | 300 | 单次召回的 token 预算 |
| `render` | legend | 取回渲染：legend / plain / xml |

写入与遗忘：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `autoCapture` | true | 从对话里自动挑值得记的 |
| `autoCaptureLevel` | normal | `normal` 连偏好陈述一起记；`strict` 只认标识符与参数 |
| `learnHints` | true | 召回命中时把「你问它的那句话」记成线索：下次换个说法问也找得到 |
| `stateLayer` | true | 记「这段时间整体什么状态」（只留一条，48 小时自动失效） |
| `decay` | true | 遗忘调度：开机扫一次、之后按间隔再扫，只标 `cold` |
| `decayEveryHours` | 6 | 遗忘调度间隔（1–72 小时） |
| `agedNudge` | true | 「有阵子没提了」那一段 |
| `agedNudgeDays` | 2 | 年龄门槛（天） |
| `agedNudgeBytes` | 240 | 那一段的字节上限 |
| `dueNudge` | true | 「到点了」那一段（与 `agedNudge` 独立） |
| `dueLeadDays` | 1 | 提前几天开始提 |
| `overdue` | 7 | 过期超过几天就不再念叨 |
| `moodNudge` | true | 「上次类似的事」：你说累/烦/难过时挑一条旧事（只给材料，不替你开口） |
| `moodMaxAgeDays` | 365 | 最多翻多久以前的旧事 |

作用域与存储：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `scope` | global | global 跟着用户走；workspace 只属于当前工作区 |
| `memoryScope` | shared | `session` 时每轮注入只看本会话 + 全局条目 |
| `isolatedSessions` | `[]` | 单独隔离的会话 id 名单，**双向**：名单内的只看到自己+公共，别人也看不到它的账（重启后生效，配置只在启动时读一次） |
| `isolatedCwdNames` | `["群_"]` | 按工作目录名隔离：目录名以此开头的会话算独立（QQ 那种「一个群一个目录」靠这条——群是会长出来的，用 id 名单永远追不上） |
| `epochDays` | 7 | 原文文件多少天切一个（删除的最小单位） |
| `dbPath` | 空 | 库文件路径；留空用默认位置 |

## 数据与备份

```
~/.dsh/loom/loom.db          SQLite（claim / doc / doc_rev / edge / FTS）
~/.dsh/loom/chronicle/       原文，哈希链，按天分文件（明文 JSONL）
```

```bash
loom export-zip memory.zip    # 记忆 + 文档 + 文档历史 + 关系边
loom import-zip memory.zip    # merge 模式，重复导入幂等
loom doc-revs [词]             # 看文档历史版本
loom epochs / loom shred <id> # 列出 / 删除某一段原文（墓碑留档）
loom dedupe / loom migrate    # 去重 / 清理历史遗留
```

> **从加密版升级**：早期版本把原文加密过（每段一把 AES-256-GCM 密钥）。
> 现在这一层是明文，旧档案用一次性脚本转换，转换即删掉无用的 `master.key`：
>
> ```bash
> node tools/decrypt-legacy.mjs ~/.dsh/loom/chronicle --dry-run   # 先看会做什么
> node tools/decrypt-legacy.mjs ~/.dsh/loom/chronicle             # 真转，验链后原子替换
> ```
>
> 脚本逐条解密、重算哈希链、写临时文件 fsync、重新校验通过才 rename 覆盖原文件。

## 实测数字

**AI文 压缩**（30 条原文，DeepSeek 真 token）：

| 形态 | token |
| --- | ---: |
| 原文 | 952 |
| 碎片（旧方案） | 210 |
| 题档 | 247 |
| 轻档 | 533 |
| 全档 | 965 |
| 全档·去尾部 | **665** |

**检索质量**（200 题，`npm run retrieval`）：

| 版本 | recall@1 | recall@3 | MRR |
| --- | ---: | ---: | ---: |
| 基线 | 56.8% | 65.6% | 0.607 |
| 当前 | **64.0%** | **68.0%** | **0.659** |

剩余 31 条是词面鸿沟（问「修好的」，记的是「修复」），要靠语义召回才能补。

**规模**：5000 条记忆，单次检索 0.1ms。

**约束生成**（`npm run distill`）：闸门通过率 100%，长度与人工写作持平（1.06×）。

**归因**（`npm run settle`）：引用率 100%，词面 92%。

## 设计约束（明确不做）

- **不做多记忆空间 / 第三方 provider**——记忆一旦外包给别家，"可删除、可验证"就不再成立
- **不做技能自进化**——那是另一件事
- **不做 Git 同步**——`export-zip` + git 提交已经够，再包一层只会多一个会坏的组件
- **锁 Node 22**（`>=22.19 <23`）——依赖 `node:sqlite`，它是实验特性

## 已知限制

1. **词面检索的天花板**：同义改写仍然命中不了 64% 之外的部分。缓解手段是"口语线索"（`hints` 列，v3 迁移）：检索查的是 AI文 + 正文 + 线索三者的二元组。线索**不靠手填、也不从正文里抽**——从正文抽是无效功（body 本来就在索引里），所以改成"学"：`memory_recall` 命中的那一次，把这次的问题原话记成线索（`learnHints`，最多三条，写回时连 `bg` 和 FTS 一起重建）。它把"换个说法"补上一截，但仍不是语义检索
2. **桌面模式下 `host.call` 没接上**：面板走 HTTP 路由，web 模式最完整
3. **自动捕获是规则版**：只挑"像事实/偏好"的句子，不是模型抽取；`story` 只有两种来路——手写 `memory_write`，或从沉淀池被再提起后转正
4. **重复检测也是词面法**：`memory_selfcheck` 的 jaccard 阈值 0.45，换一种说法的重复照样漏（实测「补上了」与「已经补齐了」是 0.563，能抓到；「修好了 bug」与「bug 已修复」抓不到）
5. **回合徽标是累计量**：不是"本轮"（缺 session 消息 API）
6. **配置只在启动时读一次**：改了 `memoryScope` / `isolatedSessions` / `isolatedCwdNames` 必须重启宿主才生效
7. **跨设备同步没有**：单机
8. **`dormant`（存了但从没被 recall 取过的）只看得见"通过 recall 取到"这一种用法**：`memory_recall` 命中会把 `use_count` +1、`last_used_at` 写成本轮时间（以前只有手动 `memory_settle` 才写，于是两条依赖它的判断都在说假话）。但**热注入看到的不算**——注入没有回写通道，所以一条天天出现在注入里、却从没被 recall 取过的东西，仍然会出现在 `dormant` 里。看见它先判断是不是这种情况，别当成"没用过"就删。

## 开发

```
packages/loom-core/src/     35 个模块
packages/loom-core/test/    55 个测试文件（406 tests）
packages/loom-dsh/          插件（18 工具 + 面板 + 10 路由）
tools/                      8 个评测与运维脚本
```

> 改中文源码只用编辑工具，别走 PowerShell 的 `Set-Content`/`Out-File`：它按系统代码页
> （本机是 GBK）落盘，会把整个文件的 UTF-8 中文静默毁掉，而且不可逆——踩过一次，
> 只能整份重写。

```bash
npm test && npm run verify   # 发布前必跑
npm run retrieval            # 检索质量评测
npm run admission            # 三问第一问的收益核算
```

改动索引结构后要 `npm run reindex`（会先备份）。

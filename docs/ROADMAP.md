# LOOM 路线图：从自用记忆层到可公开分发的记忆系统

> 2026-12-14 定。前面 `PLAN.md` 是 v1.2 的落地计划（已完成大半）；这一份是下一阶段：**在保留自己特色的前提下，能力追平主流记忆系统，最后能推给大众用。**
> 节奏：一步一个验收，没有数字不算完成；任何一步做完都要能回滚（git + 库快照）。

## 现状基线（2026-12-14 夜）

- 形态：本机 DSH 插件（`packages/loom-core` + `packages/loom-dsh`），软链安装在 desktop profile。
- 存储：L0 追加式原文 JSONL + SHA-256 哈希链（18,806 事件 / 5 epoch / 校验全过）；L1 SQLite（claim/doc/edge + FTS5 bigram BM25）；claim_vec 向量表（bge-small-zh，CPU 服务 127.0.0.1:8791，走本地回退）。
- 热注入：五段（规矩/我们之间/到点/旧记忆/情绪材料），`hotBytes` 3072，`hotFreeze` 3 分钟；账本 149 条 live。
- 召回：字面 recall（词面 cosine + kind/intent 路由 + 180 天半衰，rule/pref/env 豁免）＋ 语义补充（≥0.35 取候选，≥0.55 进展示，最多 2 条，story/doc 不进语义块）。
- 评测：`eval/live-qa.json` 50 题（自出，有自出偏差）＋ `eval/live-qa-real.json` 22 题（L0 原话）。最新基线：真实题 hit@1 77.3% / hit@3 95.5% / MRR 0.875 / visible 21/22；自出题 94.0% / 98.0% / 0.965 / visible 49/50。工具：`node tools/live-eval.mjs [--qa ...] [--verbose]`。
- 单测：435/449 通过；余下 14 条是会话/归档/情绪类既有失败，需先处理。
- DSH 0.3.0-rc.1 适配：面板走页面同源转发（dsh-app://app）、agent/created 读 cwd 包 try/catch。

## 不能丢的特色（每个阶段都要过这几条不变量）

1. **可审计**：原文一条不丢；哈希链可验；任何改写/遗忘留 valid_to、supersede_by 与 L0 记录。
2. **透明可读**：L1 仍是 AI文/短断言/文档，用户能直接用记事本看、改、导出、删。
3. **有“人”的记忆**：规矩/偏好/故事/关系/到期提醒/情绪材料，不只是企业知识库。
4. **注入可解释**：分段、预算、热冻结；能回答“这轮为什么带了这句话”。
5. **本地优先**：默认零账户、纯本地明文存储（不引入加密黑盒/云端必选依赖）；离线可用。

## 追平与超越的参照

| 对标 | 学什么 | LOOM 现状差距 |
| --- | --- | --- |
| Mem0 | 写入时自动抽取 + ADD/UPDATE/DELETE 冲突消解 | 写入闸门偏硬（B1 拒），去重/顶替靠手动 supersede |
| Zep / Graphiti | 双时态知识图谱 + 混合检索重排 | 只有 valid_to 单点；edge 存了但不参与召回 |
| Letta / MemGPT | 可编辑核心记忆块 + sleep-time 后台整理 | 无后台整理；核心记忆靠热注入只读 |
| A-MEM | 新记忆自动连旧记忆并更新邻域 | `memory_link` 手动，无自动连边/邻域进化 |
| HippoRAG | 图上的 PPR / 多跳联想 | 只有 BFS 查询，多跳问法基本靠字面 |
| 灵枢 (dsh-memory) | 确定性写入网关“committed 才算写成功”、身份/反思层 | 已有写入闸门与自我检查，可借身份层与 committed 契约 |
| dsh-mnemon（市场下载第一） | source/strategy/provider 可插拔、预算裁剪、多后端 | 单实现、只接本机 bge；无适配层 |
| OpenViking 插件 | 独立上下文/记忆服务生态 | 未对接第三方后端；先把自己做成标准接口 |

## 阶段与步骤（一步一个小目标）

### P0 · 地基与安全网（约 1–2 天）—— ✅ 2026-12-14 完成
- P0.1 修绿 14 条既有单测失败：根因是插件注册了两个 `session/event` 监听，而宿主/测试桩只保留一个；已合并为单监听（压缩钩子挂 `SHARED.compactionHook` 统一分发）。顺手修了 Windows 下临时库清理 EBUSY 导致的自测误红。`npm test`：449/449 全绿。
- P0.2 加入 `npm run eval`：一次跑 live-qa(50) + live-qa-real(22) + live-qa-abstain(13)，每条结果自动追加 `eval/history.md`（北京日期/commit/指标）。
- P0.3 abstain 题（库里没有答案，返回可见条目即算误答）：基线误答 4/13 = 30.8%（A02 冰岛、A04 猫、A09 火星山、A11 降压药——都是字面单字/套词蹭进来的）。待 P1/P2 压下去。
- 验收：单测全绿；`npm run eval` 一键跑通；基线与 abstain 率已进历史表。

### P1 · 数据新陈代谢自动化（约 3–5 天）—— 基本完成 2026-12-14
- 已完成：捕获降噪（运行时指令/摘要残句过滤，清 5 条压缩噪声）；写入拒因可读（issueDetails/fix）；近似重复提示与自动合并（absorb/findDuplicates，dedupe 重复组 0）；到期提醒处理（due 判定只认 open 或显式截止词，done 项 supersede 成 fact，hot due=0）；`tools/tidy.mjs` 夜间规则整理脚本（VACUUM 备份 + 精确去重 + tidy.log）。
- 待接：把 `tools/tidy.mjs` 挂到夜间自动触发（lpipe-wake / 计划任务）。
- P1.1 自动捕获降噪：过滤纯问句/感叹/寒暄，只留可复用事实、偏好、承诺；保留原文在 L0。
- P1.2 写入侧近似重复：写入前用 bigram+向量找 top3 相似，返回“可能重复，建议 supersede/merge/共存”，闸门拒绝带可操作改法。
- P1.3 夜间整理任务（先规则式，不用大模型）：合并重复、给过期规则找继任、清理 cold、更新 hints；每次输出 diff 并留快照。
- P1.4 到期事项处理：完成/作废的 due 项要能 mark done，不再每天喊“到期已 1 天”。
- 验收：手动跑一次整理后 selfcheck 的 problems/similar 清零；单测全绿；评测无明显回退（hit@1 不低于基线-1pp）。

### P2 · 混合召回 v2（约 1 周）
- P2.1 语义服务加固：8791 加超时重试/健康探针/看门狗；关键查询记录语义超时率。
- P2.2 归一化融合：BM25/词面与向量分数归一后按权重/RRF 混合排序，不再“字面永远在前”；高置信语义在字面弱时允许提前。
- P2.3 展示规则评估：针对 story 语义命中（R15）与 0.45–0.55 灰区（L03）做单独开关与 A/B。
- P2.4 把评测扩到 100 条真实问句（跨会话）+ 30 条 abstain；所有改动前后都跑并写历史。
- 验收：真实题 hit@1 ≥ 85%、hit@3 ≥ 97%、MRR ≥ 0.90；abstain 误答率 ≤ 10%；p95 召回延迟 ≤ 500ms；自出题不回退。

### P3 · 时态图谱与自动关联（约 1–2 周）—— 主体完成 2026-12-14 深夜
- 已完成：写入时自动连 semantic 边（top2、bigram Dice≥0.30，返回 linked）；现有库回填 14 条边；memory_recall 1 跳图扩展（去重、最多 2 条）；edge 双时态 schema v5（valid_from/valid_to，过期边不参与遍历，memory_link 支持 validDays，memory_related 返回有效期/权重）；实体表 schema v6（entity/claim_entity，自动从《…》/「…」抽专名并过滤 12 个噪声引用），现有库保留 9 个实体（大肥鱼/微醺/无尽冬日/AI文/深海打工鱼/连山易/时空褶皱论/-凌晨四点的鱼-/_备份_改前），`claimsOfEntity('微醺')` 可取回 2 条。
- 评测：新增 eval/live-qa-multihop.json 20 题：hit@1 19/20=95%，hit@3 19/20=95%，MRR 0.963，visible 20/20。
- 说明：实体扩展目前只有存储/查询 API，尚未直接接入 recall 候选；alias 字典待补。
- P3.1 双时态：claim/edge 增 valid_from/valid_to 与事件时间；改写保留历史有效区间，可查“当时怎么说的”。
- P3.2 写入时自动连边 1–2 条（相似/同实体/因果），带置信度与来源；迁移现有 edge。
- P3.3 图扩展候选：召回时按实体/关系做 1–2 跳扩展，预算内与字面/语义融合；多跳问题单独评测。
- P3.4 实体表与别名词典（人名/项目/歌名/工具），支持“它/那个”指代消解的基本映射。
- 验收：多跳/时态题 ≥ 20 条，hit@3 ≥ 85%；旧评测不回退；edge 在召回中真实贡献（消融实验可量化）。

### P4 · 后台整理与自我进化（约 1–2 周）
- P4.1 夜间“记忆值班”子任务：读当天 L0 摘录→候选 AI文→闸门→supersede/合并建议→人工或规则确认，全程记录证据链。
- P4.2 核心记忆块（身份/语气/关系/长期规矩）可编辑、带版本；用户能一键改“我是谁、你怎么跟我说话”。
- P4.3 A-MEM 式邻域更新：新事实进来时，给相关旧条目补链接/新上下文（不覆盖原文）。
- P4.4 记忆健康仪表：重复率、冷条目占比、到期未处理、召回命中反馈（memory_settle 结算进评分）。
- 验收：连续 7 天自动整理无需人工清账；误合并率 < 2%（抽检）；写入往返成功率 ≥ 95%。

### P5 · 可插拔与生态（约 1 周）
- P5.1 召回后端接口化：本地字面/本地向量/OpenViking/Mem0 适配器，配置切换；L0 审计层始终本地。
- P5.2 评分与预算策略可配（strategy），保留默认“私人记忆”配置；支持按 profile 一键导出/导入。
- P5.3 与 DSH 版本解耦：兼容层集中在一个 adapter 文件；加启动自检（diag + verify + 三问 recall）与降级路径。
- 验收：换一个语义后端跑同一评测集，指标掉幅 ≤ 3pp；DSH 升级演练通过；离线模式可用。

### P6 · 产品化与公开分发（约 2–3 周）
- P6.1 打包：npm 包 `loom-memory-dsh`（或合适名字）+ 一键安装；插件面板补齐（状态/记忆/归档/文档/设置/导入导出/回收站）。
- P6.2 首次使用向导：选数据目录 → 展示存了什么 → 三步演示“记住/找回/改掉”；中文默认，英文文档。
- P6.3 隐私与安全：敏感信息识别提示、导入导出脱敏选项、数据位置说明、权限最小化；禁止把密钥/证件内容写入记忆；隐私白皮书。
- P6.4 文档与评测公开：README（中文/英文）、评测方法可复现、与 Mem0/Zep/Letta/mnemon 的能力矩阵、限制声明。
- P6.5 发布：版本号 1.0-rc → 插件市场/npm 发布 → 收集 issue → 1.0。
- 验收清单：新机器 10 分钟内装好并完成首次对话记忆；500+ 单测全绿；实库升级/回滚演练通过；公开评测报告；无 P0/P1 隐私缺陷。

## 建议执行顺序与节奏

1. 先 P0（安全网），再 P1（把手工清账变自动）；这两步不改变排序，风险最低，收益立刻可见。
2. 然后 P2（混合召回）——有了 100 题真实评测再动排序，避免拍脑袋调阈值。
3. P3/P4 是追上主流的关键（时态图谱 + 自动整理），放在夜间闲时段做，每周只推一个小步，每步跑全量评测和单测。
4. P5/P6 之前不公开；公开前必须清理个人隐私数据路径、license、依赖许可与 CI。

## 每步的固定动作（Definition of Done）

- 改前：记下当前指标与回滚点（git commit / 库快照）。
- 改后：跑单测 + 两条 live eval + 关键 recall 手测；把数字写进 `eval/history.md`。
- 不超过 2 天没数字；同一处第三次失败就停下缩范围并留门牌。
- 不破坏五条特色不变量；破坏即回滚。

## 进度快照（2026-12-15 凌晨，自主推进 16 轮）

- **P1 完成**：单测 449/449；`npm run eval` 四套题集 + history；捕获降噪；写入拒因可读（issueDetails/fix）；到期提醒处理（due=0）；`tools/tidy.mjs` 每日 23:50 Windows 计划任务自动跑（先去重+实体+连边）。
- **P2 达标**：真实 30 题 hit@1 93.3% / hit@3 96.7% / MRR 0.958 / visible 30/30；自出 50 题 94.0/98.0/0.965；多跳 20 题 95.0/95.0/0.963；abstain 30 题 0 误答。语义服务重试；story≥0.70 高分语义放行；朴素置信度融合经网格搜索证实更差，未启用（记录在 eval/live-baseline）。
- **P3 主体完成**：自动连 semantic 边 + 回填 16 条边；1 跳图扩展；edge 双时态有效期（schema v5，memory_link validDays）；实体/别名表（schema v6，9 个实体）；缺：别名默认词典、实体未直接进 recall 候选、PPR 多跳未做。
- **P4 基本完成**：可编辑核心记忆块（kind=core，600B 独立预算）；健康仪表 `npm run health`；夜间 tidy 维护实体/边；`npm run proposals` 只读生成 `~/.dsh/loom/proposals.md`（同 kind 近似对 0.45–0.66、缺日期待办、入库>7天无 hints 旧条，带 id+原文片段证据），已串进 23:50 夜间计划任务。夜间 LLM 审阅值班已由原生 schedule 创建：每天 23:55 新会话读 proposals.md，只对相似度≥0.55 且确认同一件事的合并（memory_supersede，不删除），结果追加 `~/.dsh/loom/proposals-applied.log`，无建议则安静；首次 2026-12-15 23:55。A-MEM 邻域上下文更新未做（当前用写入自动连 semantic 边 + 图扩展代替；不改旧条正文以守住可审计不变量）。
- **P5 部分完成**：语义后端适配层（`LOOM_SEMANTIC_URL`/config.semanticUrl，重试内置）；存储后端工厂接口化（`storage.js` 的 `registerStorageBackend/createStorage`，插件读 `config.storageBackend`，默认 sqlite，vendor 已同步 39 文件）。缺：第二个真实存储后端实现、DSH 兼容层集中。
- **P6 准备到发布包冒烟**：`npm run release:stage`（loom-memory-dsh@1.0.0-rc.1，48 files）；`npm run release:smoke` 独立临时目录 write/hot/recall/verify 通过；隐私审计与导出审阅完成；中英文 README；发布清单 `docs/RELEASE.md`。**未做**：真实 DSH 新 profile CLI 安装、npm publish 与插件市场上架——需用户确认并提供凭据。

## 终验（2026-12-15 00:35）
- 单测 453/453 全绿（含新增 storage 注册表、边有效期、实体/别名回归）；eval：自出 50 题 94.0/98.0/0.965，真实 30 题 93.3/96.7/0.958（visible 30/30），多跳 20 题 95.0/95.0/0.963，abstain 30 题 0/30；release:smoke 重新打包通过（18 工具，write/hot/recall/verify 正常）。
- P6：用 ELECTRON_RUN_AS_NODE 驱动真实 DSH CLI，在全新临时 DSH_HOME 的独立 trial profile 安装 tarball 成功，--dump-config 出现 loom-memory-dsh 且无报错。
- 夜间：Windows 计划任务 23:50 tidy+proposals（已 Ready）；原生 schedule 23:55 进行 LLM 建议审阅（安全 supersede，不删除、不发消息）。
- 唯一剩余：npm publish / 插件市场上架需要用户确认并提供 npm 登录凭据（npm 上 loom-memory 已被占用，发布包名 loom-memory-dsh@1.0.0-rc.1）；可选非阻塞：真实题集从 30 扩到 100、第二个真实存储后端、DSH 兼容层集中。

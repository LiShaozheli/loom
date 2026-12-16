/**
 * 热记忆：每轮固定注入的那一小块。
 *
 * 这是 mnemon 做得最对的一件事——记忆不该等模型想起来才查。
 * 但注入物必须**有界**：它能进每一轮上下文，所以字节数就是长期成本。
 *
 * 取舍：
 *   规则（红线）全进 —— 制度性记忆漏一条代价最大
 *   偏好次之
 *   事实只进最近几条 —— 旧事实靠 memory_recall 按需取
 *
 * taint 在这里第一次真正起作用：带 external / unverified 标记的内容来自外部
 * （导入的包、抓来的网页），而注入物会进**每一轮**上下文，等于把不可信来源
 * 的话放到和用户亲口说的一样高的位置。所以自动注入只吃 taint='none'，
 * 被污染的仍能被 memory_recall 显式取到——要看得见，但不该被静默相信。
 */

const isRule = (c) => c.kind === 'rule';
const isPref = (c) => c.kind === 'pref';
// 核心记忆：用户亲自确认/修改的身份、语气、长期约定。每轮必带，但单独有字节上限，
// 不让它被规则挤出注入，也不让它无限膨胀。
const isCore = (c) => c.kind === 'core';
// 「我们之间」：共同经历、当时的场景、说过的原话。
// 它既不是规则（不该当成红线），也不是事实（不是"端口是 8081"那种可验证的断言），
// 所以它既不该混进事实列表被反复引用，也不该被当成偏好去约束行为。
const isStory = (c) => c.kind === 'story';
// 环境类：依赖管理器、禁用命令、端口、关键路径。这类内容半年不变，却每轮都占
// 一个事实名额，把位置从"我们之间"那里抢走。注入时压成一行标题，细节靠 recall 取。
const isEnv = (c) => c.kind === 'env';
// 沉淀池里的候选故事（salience < 1）：先记下来，被再提起才转正。
// 它们不进「我们之间」——没能被反复提起的事，只是"那天说过一句"，
// 摆进"我们之间"就成了伪造的共同经历。
const isSeed = (c) => c.kind === 'story' && Number(c.salience ?? 1) < 1;
const isTrusted = (c) => !c.taint || c.taint === 'none';
const bytesOf = (s) => Buffer.byteLength(s, 'utf8');

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * 限时条目的可见标注：「（最近，至 11-17）」，按**本地**日历取月日。
 * 调用方通常已经用 ledger.active() 过了窗口，这里再判一次到期，
 * 免得直接传入的过期条目也被注入；已有标注的不重复加。
 */
const temporalSuffix = (c, now) => {
  if (!c?.validTo || c.validTo <= now) return '';
  // 有 temporal 列时只标注 bounded；没有这一列时按「有未来到期日」判断。
  if (c.temporal && c.temporal !== 'bounded') return '';
  const aiw = String(c.aiw ?? '');
  if (aiw.includes('（最近，至')) return '';
  const d = new Date(c.validTo);
  return `（最近，至 ${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}）`;
};

/**
 * @param {{kind:string, aiw:string, title?:string, body?:string, validFrom?:number, validTo?:number|null, temporal?:string, cold?:boolean, taint?:string, salience?:number, hints?:string|null}[]} claims
 * @param {{maxBytes?:number, maxRules?:number, maxPrefs?:number, maxFacts?:number, maxStories?:number, maxCoreBytes?:number, appendOnly?:boolean, order?:number, now?:number}} [opts]
 * @returns {{text:string, counts:{rule:number,pref:number,story:number,fact:number,env:number,core:number,seed:number}, bytes:number, omitted:number, tainted:number, states:number}}
 */
export function buildHotMemory(claims, opts = {}) {
  const {
    maxBytes = 2048,
    maxRules = 20,
    maxPrefs = 10,
    maxFacts = 8,
    maxStories = 2,
    maxCoreBytes = 600,
    now = Date.now(),
  } = opts;

  const usable = claims.filter((c) => c.aiw);
  // 过期条目不注入：正常调用方传的是 active()，但直接传入的形状也要挡住。
  const live = usable.filter((c) => !c.cold && isTrusted(c) && (!c.validTo || c.validTo > now));
  // 被挡在外面的条数要报出去，否则「记忆变少了」看起来像 bug
  const tainted = usable.filter((c) => !c.cold && !isTrusted(c)).length;

  const rules = live.filter(isRule).slice(0, maxRules);
  const prefs = live.filter(isPref).slice(0, maxPrefs);
  const coreLines = [];
  let coreUsed = 0;
  for (const c of live.filter(isCore).sort((a, b) => (b.validFrom ?? 0) - (a.validFrom ?? 0))) {
    const line = `- ${c.aiw}`;
    const cost = bytesOf(line) + 1;
    if (coreUsed + cost > maxCoreBytes) continue;
    coreLines.push(line);
    coreUsed += cost;
  }
  // 共同经历取最近的几条：它按时间有意义（"上周你让我改记忆插件"），
  // 不像规则那样越全越好。旧故事靠 memory_recall 取。
  //
  // 但只取「最近 N 条」会冻结：第一次写进来的事被后来的永久挤掉，越久越像不认识。
  // 所以名额分两半——最新的那条必进（最近发生的事得记住），剩下的名额按天轮换，
  // 每天换一条旧事露脸。不写库、不统计，纯按日期算，重启也不会乱跳。
  const allStories = live
    .filter(isStory)
    .filter((c) => !isSeed(c))
    .sort((a, b) => (b.validFrom ?? 0) - (a.validFrom ?? 0));
  const olderStories = allStories.slice(1);
  const dayNo = Math.floor(now / 86_400_000);
  const rotating =
    olderStories.length && maxStories > 1 ? [olderStories[dayNo % olderStories.length]] : [];
  const stories = [...allStories.slice(0, 1), ...rotating].slice(0, maxStories);
  const facts = live
    .filter(
      (c) =>
        !isRule(c) &&
        !isPref(c) &&
        !isStory(c) &&
        !isEnv(c) &&
        c.kind !== 'state' &&
        c.kind !== 'core'
    )
    .sort((a, b) => (b.validFrom ?? 0) - (a.validFrom ?? 0))
    .slice(0, maxFacts);

  // 状态层（这段时间整体什么状态）单独一行：它不是事实，混进事实里就会被
  // 当成"用户说过的话"反复引用。只取最新一条，旧的说明没被顶掉，那是 bug。
  const states = live.filter((c) => c.kind === 'state');
  const topState = states[0];

  const picked = [...rules, ...prefs, ...stories, ...facts];
  const lines = [];
  const storyLines = [];
  let used = 0;
  let omitted = 0;

  // 环境类压成一行标题：不展开正文，只留"有这么几条固定条件"。
  // 省下来的字节给真实发生过的事——环境我随时能 recall 出来，故事错过了就没了。
  const envs = live
    .filter(isEnv)
    .sort((a, b) => (b.validFrom ?? 0) - (a.validFrom ?? 0))
    .slice(0, 12);
  const envLine = envs.length
    ? `- 环境：${envs
        .map((c) =>
          String(c.title || c.aiw)
            .replace(/[。.；;\s]+$/, '')
            .slice(0, 24)
        )
        .join('、')}（细节用 memory_recall 取）`
    : '';

  for (const c of picked) {
    const line = `- ${c.aiw}${temporalSuffix(c, now)}`;
    const cost = bytesOf(line) + 1;
    if (used + cost > maxBytes) {
      omitted++;
      continue;
    }
    // 故事单独成段：混在事实列表里，读起来就只是"又一条设定"，
    // 而它真正的作用是"这些是我们一起过的日子"。
    if (isStory(c)) storyLines.push(line);
    else lines.push(line);
    used += cost;
  }

  // 状态层单独一行：它不是事实，混进事实里就会被当成"用户说过的话"反复引用。
  // 只留一行——它是"我该用什么口气说话"的提示，不是一份情绪档案。
  const stateLine = topState?.aiw ? `\n\n${String(topState.aiw)}` : '';

  // 一条事实都没有、但状态还在时也要注入：那是"别用上次那种口气"的唯一线索
  if (!lines.length && !storyLines.length && !stateLine && !envLine && !coreLines.length) {
    return {
      text: '',
      counts: { rule: 0, pref: 0, story: 0, fact: 0, env: 0, core: 0, seed: 0 },
      bytes: 0,
      omitted: 0,
      tainted,
      states: states.length,
    };
  }

  const counts = {
    rule: picked.filter(isRule).length,
    pref: picked.filter(isPref).length,
    story: picked.filter(isStory).length,
    fact: picked.filter((c) => !isRule(c) && !isPref(c) && !isStory(c) && !isEnv(c)).length,
    env: envs.length,
    core: coreLines.length,
    seed: live.filter(isSeed).length,
  };

  const hidden = omitted ? `\n（另有 ${omitted} 条未展开，需要时用 memory_recall 取）` : '';

  const storyBlock = storyLines.length ? `\n\n## 我们之间\n${storyLines.join('\n')}` : '';
  // 环境那一行接在事实后面：它读起来像"备注"，不该抢掉事实的位置
  const body = [lines.join('\n'), envLine].filter(Boolean).join('\n');
  const text = body
    ? `## LOOM 记忆（本轮自动注入）\n${body}${storyBlock}${hidden}${stateLine}`
    : `${storyBlock.replace(/^\n\n/, '')}${hidden}${stateLine}`;
  const coreBlock = coreLines.length
    ? `## 核心记忆（可改：memory_write kind=core）\n${coreLines.join('\n')}\n\n`
    : '';
  const finalText = coreBlock + text;
  return {
    text: finalText,
    counts,
    bytes: bytesOf(finalText),
    omitted,
    tainted,
    states: states.length,
  };
}

/** 判断注入物是否为空（空就不必注册 section，省一点组装开销） */
export const isEmptyHot = (hot) => !hot || !hot.text;

/**
 * 「这一轮可能用得上的旧记忆」。
 *
 * 热记忆解决的是「一直在场的那几条」，但它按 kind 固定挑选，和用户此刻在说什么
 * 无关。于是每轮都要靠模型自觉调 memory_recall——它不自觉，记忆就等于不存在。
 * 这里补上另一半：拿**这一轮用户刚说的话**去重排已有断言，命中的挑几条贴在热记忆
 * 后面。纯词面打分，不调模型，不花钱。
 *
 * 三条约束（都是成本）：
 *   - 进每一轮上下文，所以条数与字节都硬限
 *   - 已经在热记忆里的不再重复（去重按 AI文 原文）
 *   - 没有命中就返回空串：空串意味着这一轮前缀一个字都不变，缓存不受影响
 *
 * @param {{claim?: {aiw?: string}, aiw?: string}[]} items recall 返回的条目（已按分排序）
 * @param {{maxBytes?: number, maxItems?: number}} [opts]
 * @returns {{text: string, bytes: number, count: number}}
 */
export function buildRelatedBlock(items, opts = {}) {
  const { maxBytes = 600, maxItems = 3 } = opts;
  const lines = [];
  let used = 0;
  for (const it of Array.isArray(items) ? items : []) {
    if (lines.length >= maxItems) break;
    // 三种形状都认：recall 返回的是 {claimId,text,score}，账本里的是 {aiw}，
    // 调用方也可能直接给 {claim:{aiw}}。少认一种就是"静默什么都不注入"。
    const one = /** @type {any} */ (it);
    const aiw = String(one?.text ?? one?.claim?.aiw ?? one?.aiw ?? '').trim();
    if (!aiw) continue;
    const line = `- ${aiw}`;
    const cost = bytesOf(line) + 1;
    if (used + cost > maxBytes) continue;
    lines.push(line);
    used += cost;
  }
  if (!lines.length) return { text: '', bytes: 0, count: 0 };
  const text = `## 这一轮可能用得上的旧记忆（按你刚才说的话自动想起）\n${lines.join('\n')}`;
  return { text, bytes: bytesOf(text), count: lines.length };
}

/**
 * 「该想起的」：到点提醒。
 *
 * 热记忆负责「一直在场」，related 负责「你提了我才想起」。两者之间有个洞：
 * 一件事放了三天、没人提、也匹配不上任何关键词——它既不在热块里，也不会被
 * 词面打分命中，于是等于忘了。这类东西只能靠**年龄**捞回来。
 *
 * 只对三种 kind 生效：
 *   open      未完成的事，越久越该问一句「还作数吗」
 *   decision  当时的决定，久不提就该复核前提还在不在
 *   proc      流程，容易悄悄改掉却没人通知
 * 事实与规则不掺和：要么一直成立，要么该交给 freshness/decay 处理。
 *
 * 没有够老的条目就返回空串——空串意味着这一轮前缀一个字都不变。
 *
 * @param {{kind:string, aiw:string, validFrom?:number, lastUsedAt?:number, cold?:boolean, taint?:string}[]} claims
 * @param {{now?:number, maxBytes?:number, maxItems?:number, minDays?:number}} [opts]
 * @returns {{text:string, bytes:number, count:number}}
 */
/**
 * AI文 里写明的日期离现在差几天（按 UTC 日界算，跨时区会差几个小时——够用，
 * 因为这里只要「明天 / 今天 / 前天」这种粒度）。
 * 没写日期、或写法不认识就返回 null：宁可漏提，也不要把版本号或者日志时间
 * 当成截止日期，那会变成一句永远在喊的错话。
 */
const DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
// 光看「有没有日期」会把日志时间、版本号、报告日期都当成截止日，于是每一条都变成
// 「到期已 12 天」——喊久了就是噪音，而噪音比沉默更糟（人会开始无视整段注入）。
// 所以只认两种写法：日期前面带 @（我自己的约定），或者紧邻「截止/到期/ deadline」这类词。
const DEADLINE_HINT = /(截止|到期|deadline|交付|之前|以前|前要)/i;
export const dueInDays = (aiw, now) => {
  const text = String(aiw ?? '');
  const m = DATE_RE.exec(text);
  if (!m) return null;
  const at = m.index;
  const marked =
    text.slice(Math.max(0, at - 1), at) === '@' ||
    DEADLINE_HINT.test(text.slice(Math.max(0, at - 16), at)) ||
    // 日期开头的句子也是一种约定：「2026-10-29 该回头看…」就是那天要做的。
    // 不加这一条，我自己按这个写法记过的事永远不会被提醒——真实数据里就有一句。
    at <= 2;
  if (!marked) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const DAY = 86_400_000;
  // 按**本地**日界算，不按 UTC：北京时间早上 7 点的时候 UTC 还是前一天，
  // 用 UTC 算「今天」会整整差一天——「今天到期」的事会被说成「还有 1 天」，
  // 而这句话说错一次就没人再信时间针了。
  const t = new Date(now);
  const midnight = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const target = new Date(y, mo - 1, d).getTime();
  if (!Number.isFinite(target)) return null;
  return Math.round((target - midnight) / DAY);
};

export function buildAgedBlock(claims, opts = {}) {
  const {
    now = Date.now(),
    maxBytes = 240,
    maxItems = 2,
    minDays = 2,
    excludeText = '',
    leadDays = 1,
    overdueDays = 7,
    // 拆开两个开关：有人只想被提醒「明天到期」，不想每轮被念叨陈年往事。
    // 合成一个开关的话，关掉噪音就等于把时间针一起关了。
    due: dueOn = true,
    aged: agedOn = true,
  } = opts;
  const DAY = 86_400_000;
  const NUDGE = new Set(['open', 'decision', 'proc']);

  const pool = (Array.isArray(claims) ? claims : []).filter(
    (c) => c && NUDGE.has(c.kind) && c.aiw && !c.cold && isTrusted(c)
  );

  // 先看日期再看年龄：一件事「明天到期」比它「放了五天」更该被提一句。
  // 只认 AI文 里写明的日期（2026-11-01 这种，且要带「截止/@」标记），
  // 不猜"下个月""周五"，也不把日志时间当截止日。
  //
  // 注意：去重只对「按年龄捞回来的」生效，到期提醒不去重。
  // 上面的热记忆列表里可能已经列过这句话，但那里没有日期——「还有 1 天到期」
  // 是另一层信息，被去重吃掉就等于时间针根本没响。
  const due = [];
  const rest = [];
  for (const c of pool) {
    // 「日期开头」只对 open（待办）成立；decision/proc 常常是「某年某月某日做了某事」的记录，
    // 把 dated 记录当到期任务会每天喊「今天到期」。decision/proc 只有显式写了
    // 截止/到期/deadline/交付/之前 这类字眼才算到期提醒。
    const d0 = dueOn ? dueInDays(String(c.aiw), now) : null;
    const explicitDeadline = /(截止|到期|deadline|交付|之前|以前|前要)/i.test(String(c.aiw));
    const d = d0 !== null && (c.kind === 'open' || explicitDeadline) ? d0 : null;
    if (d !== null && d <= leadDays && d >= -overdueDays) due.push({ c, d });
    else rest.push(c);
  }
  due.sort((a, b) => a.d - b.d);

  // 上面那块（热记忆）已经念过的就别再念一遍：同一句在注入里出现两次，
  // 既浪费字节，也让人以为"它被特别强调"。第一次验收就是这么暴露出来的。
  const aged = !agedOn
    ? []
    : rest
        .filter((c) => !(excludeText && excludeText.includes(c.aiw)))
        .map((c) => ({
          c,
          // 用过的按「上次用到」算年龄：被 recall 取过一次就不该再催
          days: Math.max(0, (now - Number(c.lastUsedAt ?? c.validFrom ?? now)) / DAY),
        }))
        .filter((x) => x.days >= minDays)
        .sort((a, b) => b.days - a.days);

  const lines = [];
  let used = 0;
  const push = (line) => {
    if (lines.length >= maxItems) return false;
    const cost = bytesOf(line) + 1;
    if (used + cost > maxBytes) return false;
    lines.push(line);
    used += cost;
    return true;
  };

  let dueCount = 0;
  for (const { c, d } of due) {
    const when = d > 0 ? `还有 ${d} 天到期` : d === 0 ? '今天到期' : `到期已 ${-d} 天`;
    if (push(`- ${when}：${c.aiw}`)) dueCount++;
  }
  const dueBefore = lines.length;
  for (const { c, days } of aged) {
    // 满了就停：这里有上限，不是"能塞多少塞多少"
    if (lines.length >= maxItems) break;
    push(`- ${Math.floor(days)} 天前：${c.aiw}`);
  }
  const agedCount = lines.length - dueBefore;

  if (!lines.length) return { text: '', bytes: 0, count: 0, due: 0, dueItems: [] };

  // 标题要跟内容对上：一件明天到期的事不是"有阵子没提"，
  // 用同一句开场白会把两件事说成一件。
  const head =
    dueCount && agedCount
      ? '## 该想起的（到点的、有阵子没提的；还作数就接着算，不作数就改掉）'
      : dueCount
        ? '## 该想起的（到点了）'
        : '## 该想起的（有阵子没提了；还作数就接着算，不作数就改掉）';
  const text = `${head}\n${lines.join('\n')}`;
  // dueItems 交出去，是为了让调用方把「已经带着日期强调过的那句」从被动列表里摘掉：
  // 同一句在注入里出现两遍（一遍平铺、一遍带「还有 1 天到期」）看着就像重复。
  return {
    text,
    bytes: bytesOf(text),
    count: lines.length,
    due: dueCount,
    // 带着 kind 交出去：调用方要从被动列表里摘掉这几句，并同步把计数改对
    // ——数字对不上，比少一行更难查。
    dueItems: due.slice(0, dueCount).map(({ c }) => ({ aiw: String(c.aiw), kind: c.kind })),
  };
}

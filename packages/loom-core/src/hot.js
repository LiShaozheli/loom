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
const isTrusted = (c) => !c.taint || c.taint === 'none';
const bytesOf = (s) => Buffer.byteLength(s, 'utf8');

/**
 * @param {{kind:string, aiw:string, title?:string, validFrom?:number, cold?:boolean, taint?:string}[]} claims
 * @param {{maxBytes?:number, maxRules?:number, maxPrefs?:number, maxFacts?:number, appendOnly?:boolean, order?:number}} [opts]
 * @returns {{text:string, counts:{rule:number,pref:number,fact:number}, bytes:number, omitted:number, tainted:number, states:number}}
 */
export function buildHotMemory(claims, opts = {}) {
  const { maxBytes = 2048, maxRules = 20, maxPrefs = 10, maxFacts = 8 } = opts;

  const usable = claims.filter((c) => c.aiw);
  const live = usable.filter((c) => !c.cold && isTrusted(c));
  // 被挡在外面的条数要报出去，否则「记忆变少了」看起来像 bug
  const tainted = usable.filter((c) => !c.cold && !isTrusted(c)).length;

  const rules = live.filter(isRule).slice(0, maxRules);
  const prefs = live.filter(isPref).slice(0, maxPrefs);
  const facts = live
    .filter((c) => !isRule(c) && !isPref(c) && c.kind !== 'state')
    .sort((a, b) => (b.validFrom ?? 0) - (a.validFrom ?? 0))
    .slice(0, maxFacts);

  // 状态层（这段时间整体什么状态）单独一行：它不是事实，混进事实里就会被
  // 当成"用户说过的话"反复引用。只取最新一条，旧的说明没被顶掉，那是 bug。
  const states = live.filter((c) => c.kind === 'state');
  const topState = states[0];

  const picked = [...rules, ...prefs, ...facts];
  const lines = [];
  let used = 0;
  let omitted = 0;

  for (const c of picked) {
    const line = `- ${c.aiw}`;
    const cost = bytesOf(line) + 1;
    if (used + cost > maxBytes) {
      omitted++;
      continue;
    }
    lines.push(line);
    used += cost;
  }

  // 状态层单独一行：它不是事实，混进事实里就会被当成"用户说过的话"反复引用。
  // 只留一行——它是"我该用什么口气说话"的提示，不是一份情绪档案。
  const stateLine = topState?.aiw ? `\n\n${String(topState.aiw)}` : '';

  // 一条事实都没有、但状态还在时也要注入：那是"别用上次那种口气"的唯一线索
  if (!lines.length && !stateLine) {
    return {
      text: '',
      counts: { rule: 0, pref: 0, fact: 0 },
      bytes: 0,
      omitted: 0,
      tainted,
      states: states.length,
    };
  }

  const counts = {
    rule: picked.filter(isRule).length,
    pref: picked.filter(isPref).length,
    fact: picked.length - picked.filter(isRule).length - picked.filter(isPref).length,
  };

  const hidden = omitted ? `\n（另有 ${omitted} 条未展开，需要时用 memory_recall 取）` : '';

  const body = lines.join('\n');
  const text = body
    ? `## LOOM 记忆（本轮自动注入）\n${body}${hidden}${stateLine}`
    : stateLine.slice(2);
  return { text, counts, bytes: bytesOf(text), omitted, tainted, states: states.length };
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

/**
 * 状态层：只记「这段时间整体什么状态」，不记事实。
 *
 * 为什么单列一层：用户说「无语了」「受够了」的时候，里面没有一条可执行的事实，
 * 但它决定了接下来该怎么说话——继续堆表格会被骂，先认错会被嫌啰嗦。
 * 这种事写进断言层是污染（会被注入成一条"规则"），完全不记又每次都得重新猜。
 *
 * 所以它有三条硬约束：
 *   1. 只留**一条**：新状态顶掉旧的（supersede），绝不累积成情绪流水账
 *   2. 有寿命：48 小时后自动失效，旧情绪不该影响明天的判断
 *   3. 不进断言池：buildHotMemory 会把它从事实里剔出来，单独一行展示
 */

/** 情绪词表。只收「一听就知道这人现在不爽/满意」的说法，不收单字。 */
/** @type {[string, RegExp][]} */
const MOODS = [
  // 「烦」要排除「麻烦你…」这种客气话，否则一句请求就被记成不满
  ['烦躁', /(?<!麻)烦|无语|受够|受不了|火大|生气|气死|恼火|他妈的|他妈|闭嘴/],
  ['失望', /失望|不满|不满意|难看|什么玩意|垃圾|离谱|莫名其妙|忍不了/],
  ['着急', /急死|着急|赶紧|快点|别磨蹭|催一下/],
  ['满意', /满意|不错|很好|好使|可以了|终于好|赞|靠谱/],
];

/** 命中几处就算多强烈；同一个词重复出现不算 */
function intensityOf(text, hits) {
  const marks = (text.match(/[!！]/g) || []).length;
  const uniq = new Set(hits).size;
  let level = 1;
  if (uniq >= 2 || marks >= 2) level = 2;
  if (uniq >= 3 || marks >= 4) level = 3;
  return level;
}

/**
 * 从一句话里读情绪。
 * @param {string} text
 * @returns {{mood: string, level: number, cue: string} | null}
 */
export function readMood(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  /** @type {string[]} */
  const hits = [];
  /** @type {string | null} */
  let mood = null;
  for (const [name, re] of MOODS) {
    const m = raw.match(re);
    if (!m) continue;
    mood ??= name;
    hits.push(m[0]);
  }
  if (!mood) return null;
  return { mood, level: intensityOf(raw, hits), cue: hits[0] ?? '' };
}

/** 状态那一行的开头：让模型一眼分清这不是事实、也不是规则 */
export const STATE_PREFIX = '最近状态';

/**
 * 拼成一行状态。主题取用户那句话的开头（去掉标点与省略），够用来回忆"为什么"。
 * @param {{mood: string, level: number}} signal
 * @param {string} topic
 * @returns {string}
 */
export function formatState(signal, topic) {
  const t = String(topic ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^[，。！？、：；\s]+/, '')
    .trim();
  const short = t.length > 28 ? `${t.slice(0, 28)}…` : t;
  const degree = signal.level >= 3 ? '明显' : signal.level === 2 ? '偏' : '略有';
  return short
    ? `${STATE_PREFIX}：${degree}${signal.mood}（起因：${short}）`
    : `${STATE_PREFIX}：${degree}${signal.mood}`;
}

/** 判断一条断言是不是状态层（注入与召回都要把它单独对待） */
export const isState = (claim) => claim?.kind === 'state';

/** 状态的寿命：48 小时。旧情绪不该影响明天的判断 */
export const STATE_TTL_MS = 48 * 60 * 60 * 1000;

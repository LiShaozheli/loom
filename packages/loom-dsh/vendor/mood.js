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

import { bigrams } from './aiw.js';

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
 * 假设句和反问句不是情绪表达。
 * 真实事故两句：「你满意了吗？不满意就继续改嘛」被读成"偏失望"，
 * 可它问的是我满不满意、后面那句是给条件——把这种句子记成情绪，
 * 等于每轮都带着一个不存在的委屈去回话。
 */
const ASK_ABOUT_ME = /你(满意|觉得|认为|感觉)[^。！？\n]{0,10}[吗嘛么？?]/;
const CONDITIONAL = /(不满意|不爽|不行|烦|失望|垃圾)[^。！？\n]{0,4}(就|的话|那就)/;

/**
 * 从一句话里读情绪。
 * @param {string} text
 * @returns {{mood: string, level: number, cue: string} | null}
 */
export function readMood(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  // 反问我 / 条件句：没有感叹号时直接当没有情绪
  const shout = /[!！]/.test(raw);
  if (ASK_ABOUT_ME.test(raw) && !shout) return null;
  if (CONDITIONAL.test(raw) && !shout) return null;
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
    // 宿主塞进来的标签、以及机器写的 Objective 行，都不是"这个人说的话"。
    // 之前起因里出现过 `<goal_complete> Objective: "把 LOOM…`，那是在拿任务书
    // 描述一个人的心情——比不写起因更坏，因为它看起来像有根据。
    .replace(/<[^>\n]{0,300}>/g, ' ')
    .replace(/^\s*Objective:[\s\S]*$/m, ' ')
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

// ---- 情绪触发的定向回想 ----
// 上面那套（readMood）是"现在该怎么说话"；下面这套是"你这句话让我想起了哪件旧事"。
// 两件事共用"情绪"这个词，但用途相反：一个管语气，一个管记忆。别合并。

/**
 * 想起用的情绪词表。跟 MOODS 故意不同：这里收的是"人会说出口的累/烦/难过"，
 * 判断的是"能不能去翻旧账"，不是"要不要换语气"。
 *
 * 一条硬规矩：**只收纯情绪词，不收带主题的词**（不再收"加班 / 熬夜 / 忙死"）。
 * 因为命中词会被从句子主题里剔掉——"今天加班好累"里若把"加班"当情绪词剔走，
 * 主题就只剩"今天好累"，于是永远匹配不上任何加班旧事。实测踩过这个坑。
 */
export const RECALL_MOODS = [
  { mood: '累', re: /累|困|乏|疲惫/ },
  { mood: '烦', re: /烦|火大|受不了|崩溃/ },
  { mood: '难过', re: /难过|委屈|想哭|沮丧|失落|心凉|伤心/ },
  { mood: '开心', re: /开心|高兴|太爽|舒服|美滋滋/ },
  { mood: '生气', re: /生气|恼火|气人/ },
];

/** 从一句话里认出可用于"想起"的情绪；命中第一个就返回。 */
export function moodCue(text) {
  const s = String(text ?? '');
  if (!s) return null;
  for (const c of RECALL_MOODS) {
    const m = c.re.exec(s);
    if (m) return { mood: c.mood, word: m[0] };
  }
  return null;
}

/** 只有"发生过的事"能被想起来；规则、偏好、环境不参与。 */
const RECALLABLE = new Set(['story', 'decision', 'fact', 'open']);

/** 情绪词本身不参与主题匹配，否则"累"会去匹配所有含"累"的句子。 */
const dropCue = (text, word) =>
  String(text ?? '')
    .split(word ?? '\u0000')
    .join(' ');

/**
 * 挑出一条「上次你也这样」的旧事。
 *
 * 边界（写死，别以后漂走）：
 *   1. 只给材料、不给台词。说不说交给读注入那一侧——规则生成的开场白误提一次，信任就没了。
 *   2. 只挑一条，挑不到就沉默。挑错一次比没想起十次都贵。
 *   3. 太老的不提（默认 365 天），冷掉的不提。
 * @param {{text?: string, claims?: any[], now?: number, maxAgeDays?: number}} [opts]
 * @returns {{mood:string,word:string,claim:{id?:string,title?:string,aiw?:string,kind?:string,validFrom?:number,hints?:string|null,cold?:boolean},overlap:number}|null}
 */
export function moodRecallCue({ text, claims = [], now = Date.now(), maxAgeDays = 365 } = {}) {
  const cue = moodCue(text);
  if (!cue) return null;
  const topic = new Set(bigrams(dropCue(text, cue.word)).split(' ').filter(Boolean));
  if (!topic.size) return null;

  const oldest = now - maxAgeDays * 24 * 3600 * 1000;
  let best = null;
  for (const c of claims) {
    if (!c || c.cold) continue;
    if (!RECALLABLE.has(String(c.kind))) continue;
    if (!c.aiw) continue;
    if (Number(c.validFrom ?? 0) < oldest) continue;
    // 线索也算：线索写的正是「以后可能怎么被问起」。
    const pool = new Set(
      bigrams(`${c.aiw} ${c.title ?? ''} ${c.hints ?? ''}`)
        .split(' ')
        .filter(Boolean)
    );
    let overlap = 0;
    for (const g of topic) if (pool.has(g)) overlap++;
    if (overlap < 1) continue;
    // 先比重合，再比权重，最后比谁离得近。
    const score = overlap * 1000 + Number(c.salience ?? 1) * 10 + Number(c.validFrom ?? 0) / 1e13;
    if (!best || score > best.score) best = { score, claim: c, overlap };
  }
  if (!best) return null;
  return { mood: cue.mood, word: cue.word, claim: best.claim, overlap: best.overlap };
}

/** 拼成注入里那一行：只陈述旧事，不写"要不要问"。 */
export function moodRecallLine(cue, { maxChars = 60 } = {}) {
  if (!cue?.claim) return '';
  const d = new Date(Number(cue.claim.validFrom ?? Date.now()));
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const aiw = String(cue.claim.aiw ?? '');
  const body = aiw.length > maxChars ? `${aiw.slice(0, maxChars)}…` : aiw;
  return `- 上次你说${cue.mood}：${body}（${md}）`;
}

/**
 * 整块：挑不到东西就返回空串——沉默比凑字强。
 * @param {{kind:string,aiw?:string,title?:string,validFrom?:number,hints?:string|null,cold?:boolean}[]} claims
 * @param {{text?:string, now?:number, maxAgeDays?:number, maxChars?:number}} [opts]
 * @returns {{text:string,count:number,bytes:number,mood?:string,id?:string,title?:string}}
 */
export function buildMoodRecall(
  claims,
  { text, now = Date.now(), maxAgeDays = 365, maxChars = 60 } = {}
) {
  const cue = moodRecallCue({ text, claims, now, maxAgeDays });
  if (!cue) return { text: '', count: 0, bytes: 0 };
  const line = moodRecallLine(cue, { maxChars });
  if (!line) return { text: '', count: 0, bytes: 0 };
  const block = `## 上次类似的事（提不提你决定）\n${line}`;
  return {
    text: block,
    count: 1,
    bytes: Buffer.byteLength(block, 'utf8'),
    mood: cue.mood,
    id: cue.claim.id,
    title: cue.claim.title,
  };
}

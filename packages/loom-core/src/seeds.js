// 故事沉淀池：不用问用户，也不要每件闲聊都变成纪念馆。
//
// 规则只有两条：
//   1. 用户说了一句「回顾型」的话（上次/那天/还记得/我们…）并且有实质内容
//      → 记成一条候选（salience 0.4，90 天后自己退场），**不进「我们之间」**。
//   2. 后来同一件事被再提起（词面撞上）→ 候选加一格，到 0.7 就转正，
//      取消过期，进「我们之间」。
//
// 为什么不用「问一句要不要记」：那会把它变成命令，而且问本身就打断人。
// 为什么不一见就写：每句闲聊都进「我们之间」，那一栏就不再是"我们"，
// 只是一份流水账。

/** 回顾信号：这几个词一出现，通常是在说"曾经发生过的事" */
const RECALL_CUE = /(上次|上回|那天|那次|之前|以前|还记得|我们|咱们|后来|当时|那个时候)/;

/** 候选的寿命：90 天内没被再提起，就不再占位置（正文还在，recall 取得到） */
export const SEED_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** 转正门槛：候选的 salience 爬到 0.7（0.4 + 一次 0.35）就算"被再提起过" */
export const SEED_PROMOTE_AT = 0.7;

/** 每被再提起一次加多少 */
export const SEED_STEP = 0.35;

/** 词面相似度门槛：太低会把不相干的两句话粘在一起 */
export const SEED_MATCH = 0.25;

/** 开头同样超过这么多个字，也算同一件事（"上次你唱歌给我听…"换个后缀） */
const SAME_PREFIX = 6;

/** 去掉标点后的二元组：中文没有空格，按字切比按词切稳 */
export function bigrams(text) {
  const s = String(text ?? '')
    // 只留汉字与字母数字：标点、空格、表情都不参与"是不是同一件事"的判断
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, '')
    .trim();
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

/** Jaccard：两个字集合的交除并。两边都空算 0 */
export function jaccard(a, b) {
  const A = a instanceof Set ? a : bigrams(a);
  const B = b instanceof Set ? b : bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * 两句话是不是在说同一件事。
 * 只看 Jaccard 会漏掉「前半句一样、后半句换了」的常见情形，
 * 所以再加一条：开头连着 6 个字一样就算同一件事。
 * @param {string} a
 * @param {string} b
 */
export function sameStory(a, b) {
  if (jaccard(a, b) >= SEED_MATCH) return true;
  const A = String(a ?? '').replace(/\s+/g, '');
  const B = String(b ?? '').replace(/\s+/g, '');
  let n = 0;
  while (n < A.length && n < B.length && A[n] === B[n]) n++;
  return n >= SAME_PREFIX;
}

/**
 * 这句话值不值得进沉淀池。
 * 只收"有实质内容"的一句：太短、太长、没有中文、没有回顾信号，都不算。
 * @param {string} text
 * @returns {{text: string} | null}
 */
export function pickSeed(text) {
  const raw = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw.length < 8 || raw.length > 160) return null;
  if (!/[\u4e00-\u9fa5]/.test(raw)) return null;
  if (!RECALL_CUE.test(raw)) return null;
  // 疑问句单独处理：问"还记得吗"是把记忆的活儿交给我，不是陈述发生过什么
  if (/[?？]\s*$/.test(raw) && /(记得吗|还记得|是不是|有没有)/.test(raw)) return null;
  return { text: raw.length > 60 ? `${raw.slice(0, 60)}…` : raw };
}

/** 反应信号：这几个词说明"这件事对你有分量"，哪怕一句"上次"都没提 */
const REACTION_CUE =
  /(太好了|真好|不错|厉害|舒服|开心|有意思|好玩|笑死|哈哈哈|嘿嘿|唉|烦|无语|难受|可惜|遗憾|服了|绝了|离谱|感动|心疼|太惨|满意|喜欢)/;

/** 命令味的句子不该进池子：那是在派活，不是在说话 */
const TASK_CUE = /^(帮|请|把|改|写|实现|修复|跑|执行|加|删|部署|提交|重跑|生成|整理|给我|麻烦)/;

/**
 * 反应型的句子：没提"上次"，但对刚发生的事有明确态度。
 *
 * 收它的理由——「我们之间」里不该只有被复盘过的事，也该有当时那一句
 * "唉"或者"不错"。它同样先进池子、同样要等被再提起才转正，
 * 所以就算收错了，代价只是池子里多一行，不会污染注入。
 *
 * @param {string} text
 * @returns {{text: string} | null}
 */
export function pickReactionSeed(text) {
  const raw = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw.length < 6 || raw.length > 60) return null;
  if (!/[\u4e00-\u9fa5]/.test(raw)) return null;
  if (TASK_CUE.test(raw)) return null;
  if (!REACTION_CUE.test(raw)) return null;
  return { text: raw };
}

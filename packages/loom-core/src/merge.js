/**
 * 重复合并：同一件事说过三遍，不该在库里躺三条。
 *
 * 用户对记忆的要求只有三档：原文（绝不能删）、AI文、AI文摘要。这里的合并就是
 * 第三档——把"重复表达"收成一条链：新的留下，旧的标失效并指向新的，链本身就
 * 是摘要（最新的意思就是那个意思）。原文那一档在 L0 里，一个字都不动。
 *
 * 为什么不用编辑距离：中文短句里一个字的差别往往是关键（8080 / 8081），
 * 编辑距离会把它们判成"几乎一样"。这里用二元组重合度（Jaccard），
 * 字符级、不需要分词，且对词序不敏感。
 */

const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[\s，。、；：！？,.;:!?'"“”‘’()（）【】[\]]/g, '')
    .trim();

/** 二元组集合 */
function bigrams(s) {
  const t = norm(s);
  const out = new Set();
  if (t.length < 2) {
    if (t) out.add(t);
    return out;
  }
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

/**
 * 两句话说的像不像同一件事。
 *
 * 用 Dice 系数（2I/(A+B)）而不是 Jaccard：中文改写常常增删几个字，
 * Jaccard 分母会把"多说的那几个字"也算成不相似，同一件事的两句改写只有 0.52，
 * 改成 Dice 是 0.69——而无关句子仍然在 0.2 以下，阈值有足够余量。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} 0..1
 */
export function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return (2 * inter) / (A.size + B.size);
}

/**
 * 找出「说的就是同一件事」的旧条目。
 *
 * 三条约束，缺一条都会误删：
 *   1. 同一个 kind：规则和事实说同一句话，含义不一样，不能互相顶掉
 *   2. 数值不同的不算重复：「端口改到 8081」和「端口改到 8080」是两条事实，
 *      合并掉就等于把真的那条丢了
 *   3. 太短的句子不比：四个字的句子二元组太少，重合度天然虚高
 *
 * @param {{id:string, kind?:string, aiw?:string}[]} claims
 * @param {{aiw:string, id?:string, kind?:string, minScore?:number, minLen?:number}} next
 * @returns {{id:string, aiw?:string, score:number}[]}
 */
export function findDuplicates(claims, next) {
  const { aiw, kind, minScore = 0.66, minLen = 8 } = next;
  const target = norm(aiw);
  if (target.length < minLen) return [];
  const numbers = (s) => (String(s ?? '').match(/\d+(?:\.\d+)?/g) ?? []).join(',');

  /** @type {{id:string, aiw?:string, score:number}[]} */
  const hits = [];
  for (const c of Array.isArray(claims) ? claims : []) {
    if (!c?.id || !c.aiw) continue;
    if (c.id === next.id) continue;
    if ((c.kind ?? '') !== (kind ?? '')) continue;
    // 数值不同 = 参数改了，不是重复
    if (numbers(c.aiw) !== numbers(aiw)) continue;
    const score = similarity(c.aiw, aiw);
    if (score >= minScore) hits.push({ id: c.id, aiw: c.aiw, score });
  }
  return hits.sort((a, b) => b.score - a.score);
}

/**
 * 关键词重合度：问句里有多少二元组在这段话里出现过。
 *
 * 与 similarity 的分工：similarity 判"是不是同一件事"（两句都短、长度相近），
 * 这里判"这段话跟我的问题有没有关系"（问句短、候选长，Dice 会被长度拖死：
 * 「前面说的登录预发机要注意什么」对上一段 40 字的交代只有 0.17，
 * 但两者共享 预发/发机/登录 三个实词，人一看就知道有关）。
 *
 * @param {string} query
 * @param {string} text
 * @returns {{shared:number, ratio:number}}
 */
export function overlap(query, text) {
  const A = bigrams(query);
  const B = bigrams(text);
  if (!A.size || !B.size) return { shared: 0, ratio: 0 };
  let shared = 0;
  for (const g of A) if (B.has(g)) shared++;
  return { shared, ratio: shared / A.size };
}

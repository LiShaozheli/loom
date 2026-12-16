/**
 * 口语线索：以后可能怎么被问起（「上次那首歌」「不是语音的不认」）。
 *
 * 一开始想把线索**从正文里抽**（引号里的原话、正文里的短句）——试过，是无效功：
 * body 本来就在 FTS 索引里，从它身上抽出来的词一个都没超出已有索引，
 * 加了等于没加。真正缺的是**同义改写**：你下次换个说法来问，
 * 那句话在说出口的瞬间，就是这个系统原本缺的那块索引。
 *
 * 所以这里只做一件事：召回成功的那一次，把「你问它的原话」记上去。
 * 找空的那次学不到东西——没有对象可挂，硬编一个就是编造。
 */

export const MAX_HINTS = 3;
/** 太长的问题不是「说法」，是整段叙述，挂上去只会把索引撑肿。
 *  原来是 24 —— 实测他的问句平均 20 出头、长一点的（「我把一段音乐剪得比歌长很多」
 *  这类带前提的）全被这条上限挡掉，等于长句永远学不到线索。放到 36，
 *  仍然挡得住整段叙述。 */
export const MAX_HINT_CHARS = 36;

const bigramSet = (text) => {
  const clean = String(text ?? '').replace(/[\s\p{P}]/gu, '');
  const out = new Set();
  for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2));
  return out;
};

/** 这条记忆已经能靠哪些字找到：AI文 + 标题 + 正文 */
const indexedText = (claim) =>
  `${claim?.aiw ?? ''} ${claim?.title ?? ''} ${claim?.body ?? ''}`.replace(/\s+/g, '');

/**
 * 把这次的问题学成线索。
 * @param {{aiw?:string, title?:string, body?:string, hints?:string|null}} claim 命中项
 * @param {string} query 这次的原话
 * @returns {string|null} 合并后的整串线索；不值得记就 null
 */
export function learnHints(claim, query, options = {}) {
  const { max = MAX_HINTS } = options;
  const q = String(query ?? '').trim();
  if (q.length < 2 || q.length > MAX_HINT_CHARS) return null;

  const known = indexedText(claim);
  // 正文里本来就有这句：学了也是重复索引，零收益
  if (known.includes(q)) return null;

  // 只保留「大半是新的」问法：如果这些字正文里都有，靠 body 本来就搜得到
  const covered = bigramSet(known);
  const grams = bigramSet(q);
  if (!grams.size) return null;
  const fresh = [...grams].filter((g) => !covered.has(g)).length;
  if (fresh < Math.ceil(grams.size / 2)) return null;

  const parts = String(claim?.hints ?? '')
    .split('｜')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.includes(q)) return null;
  // 最多三句：满了就挤掉最旧的那句（问法会随话题漂，旧的更可能已经没用了）
  return [...parts, q].slice(-max).join('｜');
}

/**
 * 时效：一条「现在有几条记忆」的统计，三天后就是假话。
 *
 * 这件事不能靠人每次自己发现。上一轮就出过：一条写着「LOOM 仅 1 条、灵枢 74 节点」
 * 的诊断躺在库里，被当成现状反复引用，直到用户自己翻出来手动作废。
 *
 * 两层防线，都不调模型：
 *   1. 快照数字自带寿命 —— 带计数单位的断言（条 / 个 / 节点 / 行 / token / ms）
 *      是"此刻的读数"，过了时效自动失效；参数类数字（端口 8081、版本 1.2.3）
 *      是事实，不该跟着过期。
 *   2. 被推翻就换掉 —— 新写入的断言如果讲的是同一个话题、但数字变了，
 *      旧的那条直接标失效并指向新的（理由写"被新数据推翻"），不用等人发现。
 */

/** 计数单位：出现在数字后面，说明这句话是一次"读数"而不是一条参数 */
const COUNTER_UNITS =
  /(\d[\d,.]*\s*(?:条|个|节点|行|次|个用例|项|处|份|篇|字节|B|KB|MB|GB|ms|毫秒|秒|token|tokens))/gi;

/** 快照读数的寿命：三天。再长就等于撒谎。 */
export const SNAPSHOT_TTL_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * 这句话是不是一次"读数"（自带寿命）。
 * @param {string} aiw
 * @returns {{snapshot: boolean, ttlMs: number}}
 */
export function freshnessOf(aiw) {
  const text = String(aiw ?? '');
  COUNTER_UNITS.lastIndex = 0;
  const hit = COUNTER_UNITS.test(text);
  COUNTER_UNITS.lastIndex = 0;
  return { snapshot: hit, ttlMs: hit ? SNAPSHOT_TTL_MS : 0 };
}

const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[\s，。、；：！？,.;:!?'"“”‘’()（）【】[\]]/g, '')
    .trim();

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

const dice = (a, b) => {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return (2 * inter) / (A.size + B.size);
};

// 「第 3 条」里的数字是**序号**，不是读数：序号变了说明是列表里另一项，
// 不是同一件事的新数据。把它剥掉再比数字，免得把并列的几项互相顶掉。
const numbersOf = (s) =>
  (
    String(s ?? '')
      .replace(/第\s*\d+/g, '')
      .match(/\d+(?:[.,]\d+)?/g) ?? []
  ).join(',');

/**
 * 找出「被这条新断言推翻」的旧断言。
 *
 * 与"重复合并"的分界：重复合并是说得一样（数字也相同），这里是说得差不多、
 * 但数字变了——同一件事的两次读数，旧的必须让位，否则库里会同时存在两个现状。
 *
 * @param {{id:string, kind?:string, aiw?:string}[]} claims
 * @param {{id?:string, aiw:string, kind?:string, minScore?:number}} next
 * @returns {{id:string, aiw?:string, score:number}[]}
 */
export function findContradictions(claims, next) {
  const { aiw, kind, minScore = 0.45 } = next;
  const mine = numbersOf(aiw);
  if (!mine) return [];
  const target = norm(aiw);
  if (target.length < 8) return [];
  // 只有"读数"会被读数推翻。参数改了（端口 8080 → 8081）是两条事实并存，
  // 合并掉就等于把真的那条丢了——那是重复合并该管的事，不是时效。
  if (!freshnessOf(aiw).snapshot) return [];

  /** @type {{id:string, aiw?:string, score:number}[]} */
  const hits = [];
  for (const c of Array.isArray(claims) ? claims : []) {
    if (!c?.id || !c.aiw || c.id === next.id) continue;
    if ((c.kind ?? '') !== (kind ?? '')) continue;
    if (!freshnessOf(c.aiw).snapshot) continue; // 旧的那条也得是读数
    const theirs = numbersOf(c.aiw);
    if (!theirs || theirs === mine) continue; // 没数字、或数字一样：交给重复合并
    const score = dice(c.aiw, aiw);
    if (score >= minScore) hits.push({ id: c.id, aiw: c.aiw, score });
  }
  return hits.sort((a, b) => b.score - a.score);
}

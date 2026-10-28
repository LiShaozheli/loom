// 原话回捞：断言层没命中时，从最近说过的话里挑出"说得上话"的那一两条。
//
// 为什么单独成一个纯函数：这段判定最容易出错，而且错法很隐蔽——门槛太高就
// 永远不翻（功能等于没接），太低就每轮都往上下文里灌无关内容（还白花前缀缓存）。
// 所以判定逻辑从插件里拿出来，单测直接钉住边界。
import { overlap } from './merge.js';

/**
 * @typedef {{at:number, text:string}} RecentLine
 * @typedef {{limit?:number, minShared?:number, minRatio?:number, maxChars?:number}} PickOpts
 */

/**
 * 从「最近说过的原话」里挑出跟这一轮问题相关的几条。
 *
 * 门槛是「至少共享三个二元组（约两个实词）+ 占问句两成以上」。
 * 单靠一个词重合就贴上去，等于每轮都往上下文里加噪音；只用一个长句的
 * 整体相似度（Dice）又会被长度拖死——40 字的交代对上 16 字的追问只有 0.17，
 * 人一眼看得出有关，机器却判不相关。
 *
 * @param {RecentLine[]} ring 最近的原话（新的在后）
 * @param {string} query 这一轮用户说的话
 * @param {Set<string>} [seen] 已经出现在热记忆里的句子，不再重复
 * @param {PickOpts} [opts]
 * @returns {string[]}
 */
export function pickQuotes(ring, query, seen, opts = {}) {
  const limit = Number(opts.limit ?? 2);
  const minShared = Number(opts.minShared ?? 3);
  const minRatio = Number(opts.minRatio ?? 0.18);
  const maxChars = Number(opts.maxChars ?? 150);
  const q = String(query ?? '').trim();
  if (!Array.isArray(ring) || ring.length < 2) return [];
  if (q.length < 6) return [];

  const skip = seen instanceof Set ? seen : new Set();
  /** @type {{text:string, score:number}[]} */
  const hits = [];
  /** @type {Set<string>} */
  const taken = new Set();
  for (const one of ring) {
    const text = String(one?.text ?? '').trim();
    if (!text || text === q) continue;
    if (skip.has(text) || taken.has(text)) continue;
    const { shared, ratio } = overlap(q, text);
    if (shared < minShared || ratio < minRatio) continue;
    taken.add(text);
    hits.push({ text, score: ratio });
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((h) => (h.text.length > maxChars ? h.text.slice(0, maxChars) + '…' : h.text));
}

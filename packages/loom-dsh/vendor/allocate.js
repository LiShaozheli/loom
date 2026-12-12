/**
 * 预算驱动的取回：不是「取 top-k」，而是「在预算内取多少」。
 * 三级降级：正文 → 标题 → 指针。低于 minScore 直接不占位。
 */

import { chars4Counter } from './contracts.js';

/**
 * @param {{candidates:{claim:any, score:number}[], budget:number, counter?:import('./contracts.js').TokenCounter, minScore?:number}} input
 */
export function allocate({ candidates, budget, counter = chars4Counter, minScore = 0.01 }) {
  const sorted = [...candidates].sort((a, b) => b.score - a.score);
  // 预算不该被「勉强沾边」的条目填满：一次只回一条真答案，比回 24 条里夹着答案好。
  // 相对门槛跟着第一名走——第一名 0.3 时，0.13 以下的都不进。
  const top = sorted.length ? sorted[0].score : 0;
  const floor = Math.max(minScore, top * 0.55);
  const items = [];
  const pointers = [];
  let used = 0;

  for (const cand of sorted) {
    if (cand.score < floor) continue;
    // 一次最多八条：多出来的不是备选，是噪声。
    if (items.length >= 8) break;
    const { claim } = cand;
    const fullCost = counter.count(claim.aiw ?? '');
    const titleCost = counter.count(claim.title ?? '');

    if (used + fullCost <= budget) {
      used += fullCost;
      items.push({
        claimId: claim.id,
        text: claim.aiw,
        level: 'full',
        score: cand.score,
        tokens: fullCost,
      });
      continue;
    }
    if (used + titleCost <= budget) {
      used += titleCost;
      items.push({
        claimId: claim.id,
        text: claim.title,
        level: 'title',
        score: cand.score,
        tokens: titleCost,
      });
      continue;
    }
    // 装不下正文也装不下标题：降级成指针（不占 token）
    pointers.push({ claimId: claim.id, title: claim.title, score: cand.score });
  }

  return { items, pointers, usedTokens: used, budget, counter: counter.name };
}

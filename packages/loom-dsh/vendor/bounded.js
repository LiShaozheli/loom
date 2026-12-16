/**
 * 「最近少喝咖啡」不是一条永久偏好，它有自己的结束点。
 *
 * 这里只做词面判断，不调模型：范围词 ∧ 行为变化词，且不含永久词。
 * 判成 bounded 的条目由 ingest() 写一个 14 天的 valid_to，到期后
 * 走账本已有的硬窗口自动消失；valid_from 不动（它同时是衰减基线、
 * 注入排序键和情绪回看截断点，改它会把整条历史一起改乱）。
 */

/** 限时条目的默认寿命：14 天。「最近」通常在一到四周内，够了。 */
export const TEMPORAL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** 范围词：没有它就不是"最近"语境 */
const RANGE_RE = /最近|这几天|这两天|这段时间|这阵子|暂时|目前|接下来|最近几天/;

/**
 * 行为变化词：光有范围词不够——「最近天气不错」是描述，不是要改的行为。
 * 「不喜欢喝」中间隔着字，所以用「不 + 少量字 + 动作」而不是死的「不喝」。
 */
const BEHAVIOR_RE =
  /不[^。！？；;\n]{0,4}(?:喝|吃|抽|碰|用|玩|去|做|买)|少[^。！？；;\n]{0,3}(?:喝|吃|抽|碰|用|买|去)|别|暂停|先不|戒|停下|减[少量]|缓一缓/;

/** 永久词优先：命中就按长期断言处理，不设 14 天窗口 */
const PERMANENT_RE = /以后|永远|一直|再也不|从此/;

/**
 * 判断一句话是不是「有时限的」。
 *
 * @param {string} text
 * @returns {{bounded:boolean, ttlMs:number, reason:'bounded'|'permanent-word'|'no-range-word'|'no-behavior-word'|'empty'}}
 */
export function boundednessOf(text) {
  const s = String(text ?? '').trim();
  if (!s) return { bounded: false, ttlMs: 0, reason: 'empty' };
  if (PERMANENT_RE.test(s)) return { bounded: false, ttlMs: 0, reason: 'permanent-word' };
  if (!RANGE_RE.test(s)) return { bounded: false, ttlMs: 0, reason: 'no-range-word' };
  if (!BEHAVIOR_RE.test(s)) return { bounded: false, ttlMs: 0, reason: 'no-behavior-word' };
  return { bounded: true, ttlMs: TEMPORAL_WINDOW_MS, reason: 'bounded' };
}

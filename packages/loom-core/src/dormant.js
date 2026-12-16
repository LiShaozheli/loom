/**
 * 「存了，但从没被想起过」——只给清单，不删也不改。
 *
 * 热记忆负责「一直在场」，「该想起的」负责「到点了」，recall 负责「你提了我才想起」。
 * 三者之间还有一类东西谁也管不到：存进来之后再没被任何一次 recall 命中过，
 * 也不是 open/decision/proc（时间针不碰），于是它就坐在库里，只占地方。
 *
 * 这类条目要么本来就该删，要么其实有用、只是它的说法和我后来问问题的方式对不上
 * （那就该给它补 hints）。清理的判断留给人，这里只负责把它们指出来。
 */

const DAY = 86_400_000;

/**
 * @param {{id?:string, kind?:string, title?:string, aiw?:string, validFrom?:number,
 *          useCount?:number, supersededBy?:string, cold?:boolean}[]} claims
 * @param {{now?:number, minDays?:number, limit?:number}} [opts]
 * @returns {{id:string, kind:string, title:string, aiw:string, days:number, cold:boolean}[]}
 */
export function findDormant(claims, opts = {}) {
  const { now = Date.now(), minDays = 7, limit = 5 } = opts;
  const out = [];
  for (const c of Array.isArray(claims) ? claims : []) {
    if (!c || !c.aiw) continue;
    // 被 recall 取到过一次就不算沉睡——它已经证明自己能被找到。
    if (Number(c.useCount ?? 0) !== 0) continue;
    // 已经被改写过的不算：它的下文才是当前有效的说法。
    if (c.supersededBy) continue;
    const since = Number(c.validFrom ?? now);
    const days = Math.floor(Math.max(0, now - since) / DAY);
    if (days < minDays) continue;
    out.push({
      id: String(c.id ?? '').slice(0, 8),
      kind: String(c.kind ?? ''),
      title: String(c.title ?? ''),
      aiw: String(c.aiw ?? '').slice(0, 60),
      days,
      cold: !!c.cold,
    });
  }
  out.sort((a, b) => b.days - a.days);
  return out.slice(0, Math.max(0, limit));
}

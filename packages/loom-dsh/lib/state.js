/**
 * `/loom/state`（面板快照）的负载构造。
 *
 * 和 diagnostics.js 同一个理由：这段逻辑原本长在 index.js 的闭包里，
 * 想验证「库打不开时面板显示什么」「缓存有没有真的省掉一次读档案」只能起整个插件。
 *
 * 这里的取舍是「按打开面板的代价来读」：
 *   · 总数/分类   → SQL 聚合，不把正文搬进内存（ledger.stats）
 *   · 档案规模   → 读 meta 锚点里的计数（chronicle.stats），不解密
 *   · 最近消息   → 只解密尾部若干条，并按文件大小缓存（chronicle.tail）
 *   · 链状态     → 只算上次验过之后的增量（chronicle.verifyFast）
 *
 * 三处 `try/catch` 是刻意的：面板是只读视图，库坏了一个字段不该让整页空白。
 */

/**
 * @typedef {object} ChronicleLike
 * @property {(epoch: string) => {size: number, seq: number}} head
 * @property {(epoch: string, n: number) => Array<any>} tail
 * @property {() => Array<{id: string, destroyed?: boolean}>} epochs
 * @property {(id: string) => {ok: boolean}} verifyFast
 * @property {(id: string) => {records: number, kinds?: Record<string, number>}} stats
 *
 * @typedef {object} LedgerLike
 * @property {() => {total: number, byKind: Record<string, number>}} stats
 * @property {(n: number) => Array<any>} recent
 * @property {(n: number) => Array<any>} docs
 *
 * @typedef {{epoch: string|null, size: number, items: Array<{role: string, text: string, at: any}>}} RecentCache
 */

/** 最近消息缓存。键是档案文件大小：没有新写入就直接复用，不必再读尾部。 */
export function createRecentCache() {
  return /** @type {RecentCache} */ ({ epoch: null, size: -1, items: [] });
}

/**
 * 取最近若干条对话消息。
 *
 * msg 事件和 doc/claim/forget 事件混在同一条链里，所以尾部要多取一些再筛；
 * 事件密集的存档里第一窗口可能凑不够，此时放大窗口重读一次（读的仍是尾部字节）。
 *
 * @param {object} deps
 * @param {ChronicleLike} deps.chronicle
 * @param {string} deps.epoch
 * @param {RecentCache} deps.cache 调用方持有，跨请求复用
 * @param {number} [deps.want]
 * @returns {Array<{role: string, text: string, at: any}>}
 */
export function recentMessages({ chronicle, epoch, cache, want = 30 }) {
  try {
    const head = chronicle.head(epoch); // O(1)，不解密
    if (cache.epoch === epoch && cache.size === head.size) return cache.items;

    const pick = (/** @type {Array<any>} */ recs) =>
      recs.filter((ev) => ev?.event?.kind === 'msg' && ev.event.role !== 'tool');
    let recs = chronicle.tail(epoch, Math.max(want * 4, 120));
    let msgs = pick(recs);
    if (msgs.length < want && head.seq > recs.length) {
      recs = chronicle.tail(epoch, Math.min(head.seq, recs.length * 8));
      msgs = pick(recs);
    }
    const items = msgs
      .slice(-want)
      .map((ev) => ({
        role: String(ev.event.role),
        text: String(ev.event.text ?? '').slice(0, 240),
        at: ev.event.at,
      }))
      .reverse();
    cache.epoch = epoch;
    cache.size = head.size;
    cache.items = items;
    return items;
  } catch {
    return [];
  }
}

/**
 * 面板快照。
 *
 * @param {object} deps
 * @param {LedgerLike} deps.ledger
 * @param {ChronicleLike} deps.chronicle
 * @param {string} deps.epoch
 * @param {{bytes: number, counts: Record<string, number>}} deps.hot 热记忆现状
 * @param {Array<{role: string, text: string, at: any}>} deps.recent 已取好的最近消息
 * @param {{budget:number, hot:boolean, hotBytes:number, protocol:boolean,
 *          autoCapture:boolean, autoCaptureLevel:string, epochDays:number,
 *          render:string, scope:string, memoryScope:string, isolatedSessions:string[],
 *          dbPath:string, dbPathEffective:string}} deps.config 面板要回显的生效配置
 * @returns {Record<string, any>}
 */
export function buildPanelState({ ledger, chronicle, epoch, hot, recent, config }) {
  const counts = (() => {
    try {
      return ledger.stats();
    } catch {
      return { total: 0, byKind: {} };
    }
  })();

  const rows = chronicle.epochs().map((e) => {
    if (e.destroyed) return { ok: true, events: 0 };
    try {
      return { ok: chronicle.verifyFast(e.id).ok, events: chronicle.stats(e.id).records };
    } catch {
      return { ok: false, events: 0 };
    }
  });

  // archived = 当前 epoch 里归档的原文条数：读锚点计数，不为了一个数字解密整个档案
  const archived = (() => {
    try {
      return chronicle.stats(epoch).kinds?.msg ?? 0;
    } catch {
      return 0;
    }
  })();

  return {
    total: counts.total,
    archived,
    byKind: counts.byKind,
    epoch,
    hot: {
      bytes: hot.bytes,
      rule: Number(hot.counts.rule ?? 0),
      pref: Number(hot.counts.pref ?? 0),
      fact: Number(hot.counts.fact ?? 0),
    },
    verify: { ok: rows.every((r) => r.ok), events: rows.reduce((n, r) => n + r.events, 0) },
    items: (() => {
      try {
        return ledger
          .recent(50)
          .map((c) => ({ id: String(c.id).slice(0, 8), kind: c.kind, aiw: c.aiw }));
      } catch {
        return [];
      }
    })(),
    docs: (() => {
      try {
        return ledger
          .docs(30)
          .map((d) => ({ id: d.id, title: d.title, tags: d.tags, updatedAt: d.updated_at }));
      } catch {
        return [];
      }
    })(),
    recent,
    config,
  };
}

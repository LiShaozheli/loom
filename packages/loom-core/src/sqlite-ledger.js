/**
 * L1 账本：SQLite + FTS5 bigram。
 *
 * 为什么不是默认分词器：unicode61 把「用户彻底怒了」当一个词，搜「彻底」命中 0；
 * trigram 要求 ≥3 字，「鉴权」这种 2 字词命中 0（都实测过）。
 * 所以额外存一列 bigram，查询时把 query 也转 bigram。
 */

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { bigrams, contentBigrams, unigrams } from './aiw.js';
import { boundednessOf } from './bounded.js';
export { bigrams };

const DDL = `
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS claim (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  aiw TEXT NOT NULL,
  bg TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  confidence TEXT NOT NULL DEFAULT 'medium',
  source_event TEXT,
  epoch_id TEXT NOT NULL,
  taint TEXT NOT NULL DEFAULT 'none',
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  superseded_by TEXT,
  salience REAL NOT NULL DEFAULT 1,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  cold INTEGER NOT NULL DEFAULT 0,
  session_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_claim_kind ON claim(kind, valid_to);
CREATE INDEX IF NOT EXISTS idx_claim_time ON claim(valid_from, valid_to);

CREATE VIRTUAL TABLE IF NOT EXISTS claim_fts USING fts5(
  aiw, bg, title, content='claim', content_rowid='rowid', tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS external_ref (
  claim_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  digest TEXT,
  checked_at INTEGER,
  status TEXT NOT NULL DEFAULT 'unknown',
  PRIMARY KEY (claim_id, kind, target)
);
CREATE INDEX IF NOT EXISTS idx_ext_status ON external_ref(status);

-- 关系边：记忆之间不再是一堆孤立的句子
CREATE TABLE IF NOT EXISTS edge (
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  type TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id, type)
);
CREATE INDEX IF NOT EXISTS idx_edge_from ON edge(from_id);
CREATE INDEX IF NOT EXISTS idx_edge_to ON edge(to_id);

-- 项目文档：长文，不受 AI文 的短断言限制
CREATE TABLE IF NOT EXISTS doc (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  bg TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  cold INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_doc_time ON doc(updated_at);
CREATE TABLE IF NOT EXISTS doc_rev (
  doc_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, rev)
);

CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
  bg, title, tokenize='unicode61'
);
`;

/**
 * 表结构版本：写在 SQLite 头里的 PRAGMA user_version。
 *
 * 早期是「探测某列在不在，不在就 ALTER」。那套只够表达「加一列」，
 * 一旦要做改默认值、拆表、重建索引，探测就写不出正确的顺序了；
 * 而且它没有记录——没人知道这份库停在哪个版本，只能靠猜。
 */
export const SCHEMA_VERSION = 6;

/**
 * 迁移按 version 升序执行，每一步是原子的：失败就整体回滚，
 * 不会留下「列加上了但版本没涨」这种半截状态。
 */
const MIGRATIONS = [
  {
    version: 1,
    name: '基础表结构',
    // DDL 全是 IF NOT EXISTS，走到这里表结构已经就位，无需动作
    up: () => {},
  },
  {
    version: 2,
    name: 'claim 记所属会话（隔离会话用）',
    up: (db) => {
      const has = db
        .prepare("SELECT name FROM pragma_table_info('claim')")
        .all()
        .some((c) => c.name === 'session_id');
      if (!has) db.exec('ALTER TABLE claim ADD COLUMN session_id TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_claim_session ON claim(session_id)');
    },
  },
  {
    version: 3,
    name: 'claim 记口语线索（用你的说法也找得到）',
    up: (db) => {
      const has = db
        .prepare("SELECT name FROM pragma_table_info('claim')")
        .all()
        .some((c) => c.name === 'hints');
      if (!has) db.exec('ALTER TABLE claim ADD COLUMN hints TEXT');
    },
  },
  {
    version: 4,
    name: 'claim 记到期原因（只有「有时限的说法」才标「最近」）',
    /**
     * 光有 valid_to 不够：快照读数（3 天）、状态（48 小时）、沉淀池（90 天）
     * 也都有到期日，但它们不是「最近少喝咖啡」那种有时限的说法，不该在注入时
     * 标成「（最近，至 MM-DD）」——那是把一句读数伪装成一条临时偏好。
     *
     * 回填口径：状态看 kind，沉淀池看 salience，剩下的用同一套词面判断
     * （能认出来的才是 bounded，其余一律 ttl）。宁可少标一条，不可错标一条。
     */
    up: (db) => {
      const has = db
        .prepare("SELECT name FROM pragma_table_info('claim')")
        .all()
        .some((c) => c.name === 'temporal');
      if (!has) db.exec('ALTER TABLE claim ADD COLUMN temporal TEXT');
      const rows = db
        .prepare(
          'SELECT id,aiw,kind,salience FROM claim WHERE valid_to IS NOT NULL AND temporal IS NULL'
        )
        .all();
      const upd = db.prepare('UPDATE claim SET temporal = ? WHERE id = ?');
      for (const r of rows) {
        const t =
          r.kind === 'state'
            ? 'state'
            : Number(r.salience ?? 1) < 1
              ? 'seed'
              : boundednessOf(String(r.aiw ?? '')).bounded
                ? 'bounded'
                : 'ttl';
        upd.run(t, r.id);
      }
    },
  },
  {
    version: 5,
    name: 'edge 记有效时间窗（双时态：关系什么时候开始/结束成立）',
    up: (db) => {
      const cols = db
        .prepare("SELECT name FROM pragma_table_info('edge')")
        .all()
        .map((c) => c.name);
      if (!cols.includes('valid_from')) db.exec('ALTER TABLE edge ADD COLUMN valid_from INTEGER');
      if (!cols.includes('valid_to')) db.exec('ALTER TABLE edge ADD COLUMN valid_to INTEGER');
      db.exec('UPDATE edge SET valid_from = created_at WHERE valid_from IS NULL');
    },
  },
  {
    version: 6,
    name: '实体与别名表（人名/作品名/项目名，支持别名词典）',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS entity (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          aliases TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS claim_entity (
          claim_id TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          PRIMARY KEY (claim_id, entity_id)
        );
        CREATE INDEX IF NOT EXISTS idx_claim_entity_entity ON claim_entity(entity_id);
      `);
    },
  },
];

export class SqliteLedger {
  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(DDL);
      this.#migrate();
    } catch (e) {
      // 迁移失败必须关掉句柄：否则 Windows 上文件被独占，
      // 调用方连「删掉坏库重来」都做不到（测试里就是 unlink 报 EBUSY）
      try {
        this.db.close();
      } catch {
        /* 关不掉也要把原始错误抛出去 */
      }
      throw e;
    }
  }

  #migrate() {
    const current = this.schemaVersion();
    if (current > SCHEMA_VERSION) {
      throw new Error(
        `账本版本 ${current} 比当前代码支持的 ${SCHEMA_VERSION} 还新，请升级 LOOM 而不是降级数据`
      );
    }
    for (const m of MIGRATIONS) {
      if (m.version <= current) continue;
      this.db.exec('BEGIN');
      try {
        m.up(this.db);
        // 版本号只来自上面的常量表，不接外部输入
        this.db.exec(`PRAGMA user_version = ${m.version}`);
        this.db.exec('COMMIT');
      } catch (e) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* 回滚失败也要把原始错误抛出去 */
        }
        throw new Error(`账本迁移到 v${m.version}（${m.name}）失败：${e?.message ?? e}`);
      }
    }
  }

  /** 当前表结构版本，测试和诊断用 */
  schemaVersion() {
    const row = this.db.prepare('PRAGMA user_version').get();
    return Number(row?.user_version ?? Object.values(row ?? {})[0] ?? 0) || 0;
  }

  close() {
    // 长连接跑过大量写入后，让 SQLite 自己决定要不要更新统计信息，
    // 下次打开时查询计划才不会退化（官方推荐在关闭前调一次）
    try {
      this.db.exec('PRAGMA optimize');
    } catch {
      /* 统计信息优化失败不影响关闭 */
    }
    this.db.close();
  }

  put(claim) {
    const existing = this.get(claim.id);
    if (existing) return existing;

    // 原文也进索引：AI文 会压掉「报」「说」这类词，只索引压缩文本会漏掉自然问法
    const bg = bigrams(`${claim.aiw} ${claim.title} ${claim.body ?? ''} ${claim.hints ?? ''}`);
    this.db
      .prepare(
        `INSERT INTO claim (id,kind,body,aiw,bg,title,confidence,source_event,epoch_id,taint,valid_from,valid_to,salience,use_count,cold,session_id,hints,temporal)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        claim.id,
        claim.kind,
        claim.body,
        claim.aiw,
        bg,
        claim.title,
        claim.confidence,
        claim.source?.eventId ?? null,
        claim.epochId,
        claim.taint ?? 'none',
        claim.validFrom,
        claim.validUntil ?? null,
        claim.salience ?? 1,
        claim.useCount ?? 0,
        claim.cold ? 1 : 0,
        claim.sessionId ?? null,
        claim.hints ?? null,
        claim.temporal ?? null
      );
    const rowid = this.db.prepare('SELECT rowid FROM claim WHERE id = ?').get(claim.id).rowid;
    this.db
      .prepare('INSERT INTO claim_fts (rowid, aiw, bg, title) VALUES (?,?,?,?)')
      .run(rowid, claim.aiw, bg, claim.title);
    return claim;
  }

  /** @param {string} id @returns {any} */
  get(id) {
    const row = this.db.prepare('SELECT * FROM claim WHERE id = ?').get(id);
    return row ? this.#map(row) : null;
  }

  #map(row) {
    return {
      id: row.id,
      kind: row.kind,
      body: row.body,
      aiw: row.aiw,
      title: row.title,
      confidence: row.confidence,
      source: { eventId: row.source_event },
      epochId: row.epoch_id,
      taint: row.taint,
      validFrom: row.valid_from,
      validTo: row.valid_to ?? undefined,
      supersededBy: row.superseded_by ?? undefined,
      salience: row.salience,
      useCount: row.use_count,
      lastUsedAt: row.last_used_at ?? undefined,
      cold: !!row.cold,
      sessionId: row.session_id ?? null,
      hints: row.hints ?? null,
      temporal: row.temporal ?? undefined,
    };
  }

  /**
   * @param {string} [kind]
   * @param {{session?:string|null, excludeSessions?:string[]}} [opts] 传 session 时只返回「本会话 + 全局」的条目
   */
  active(kind, opts = {}) {
    // 两种失效共用一个列：到期（未来时间已经过去）与被取代（写成了过去的 now）。
    // 所以判据必须是「没有失效时间，或者失效时间还没到」。
    const where = ['(valid_to IS NULL OR valid_to > ?)'];
    /** @type {(number|string)[]} */
    const args = [Date.now()];
    if (kind) {
      where.push('kind = ?');
      args.push(kind);
    }
    if (opts.session) {
      where.push('(session_id IS NULL OR session_id = ?)');
      args.push(opts.session);
    }
    // 共享视角（没传 session）也要把独立会话的账挡在外面：
    // 否则「群里的记忆留在群里」只是半个隔离——群写了什么，私聊照样读得到。
    if (Array.isArray(opts.excludeSessions) && opts.excludeSessions.length) {
      const marks = opts.excludeSessions.map(() => '?').join(',');
      where.push(`(session_id IS NULL OR session_id NOT IN (${marks}))`);
      args.push(...opts.excludeSessions);
    }
    const rows = this.db.prepare(`SELECT * FROM claim WHERE ${where.join(' AND ')}`).all(...args);
    return rows.map((r) => this.#map(r));
  }

  /**
   * 规模统计：一次 SQL 聚合拿到「总数 + 各类多少」。
   *
   * 面板原来拿 active() 再自己数，而 active() 是 SELECT * 全量 hydrate ——
   * 为了显示一行数字把所有正文搬进内存，条目一多就是纯浪费，而且是每次开面板都浪费。
   */
  stats() {
    const rows = this.db
      .prepare(
        'SELECT kind, COUNT(*) AS n FROM claim WHERE valid_to IS NULL OR valid_to > ? GROUP BY kind'
      )
      .all(Date.now());
    const byKind = {};
    let total = 0;
    for (const r of rows) {
      byKind[r.kind] = r.n;
      total += Number(r.n);
    }
    return { total, byKind };
  }

  /** 最近变更的 N 条，只查面板要显示的字段（配 stats() 取代 active() 全量） */
  recent(limit = 50) {
    return this.db
      .prepare(
        `SELECT id, kind, aiw, valid_from FROM claim
         WHERE valid_to IS NULL OR valid_to > ? ORDER BY valid_from DESC LIMIT ?`
      )
      .all(Date.now(), limit)
      .map((r) => ({ id: r.id, kind: r.kind, aiw: r.aiw, validFrom: r.valid_from }));
  }

  /** 冲突不覆盖：旧条目失效、指向新条目、理由进 supersede_log */
  supersede(oldId, newId, reason) {
    this.db
      .prepare('UPDATE claim SET valid_to = ?, superseded_by = ? WHERE id = ?')
      .run(Date.now(), newId, oldId);
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS supersede_log (at INTEGER, old_id TEXT, new_id TEXT, reason TEXT)'
    );
    this.db
      .prepare('INSERT INTO supersede_log VALUES (?,?,?,?)')
      .run(Date.now(), oldId, newId, reason);
    return this.get(oldId);
  }

  /**
   * bigram 关键词检索：多词之间是 OR（任一命中都进候选），由 bm25 排序
   * @param {string} query
   * @param {{limit?:number, kind?:string, session?:string|null, excludeSessions?:string[]}} [opts]
   * @returns {any[]}
   */
  search(query, { limit = 10, kind, session, excludeSessions } = {}) {
    const terms = contentBigrams(query).split(' ').filter(Boolean);
    if (!terms.length) return [];

    // 三种范围落在一个地方算，免得某条返回路径漏掉隔离：
    //   session        只留「本会话 + 全局」
    //   excludeSessions 反向：共享视角里把某些会话的账挡掉
    const scoped = (list) => {
      let out = list;
      if (session) out = out.filter((c) => !c.sessionId || c.sessionId === session);
      if (Array.isArray(excludeSessions) && excludeSessions.length) {
        const ban = new Set(excludeSessions.map(String));
        out = out.filter((c) => !c.sessionId || !ban.has(String(c.sessionId)));
      }
      return out;
    };

    // FTS5 的裸空格是 AND：用「是多少」这种问句会一条都搜不到。
    // 所以显式写成 OR，让 bm25 按命中数排序。
    const expr = terms.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    const match = `bg:(${expr}) OR title:(${expr}) OR aiw:(${expr})`;

    const sql = kind
      ? `SELECT c.* FROM claim_fts f JOIN claim c ON c.rowid = f.rowid
         WHERE claim_fts MATCH ? AND (c.valid_to IS NULL OR c.valid_to > ?) AND c.kind = ?
         ORDER BY bm25(claim_fts) LIMIT ?`
      : `SELECT c.* FROM claim_fts f JOIN claim c ON c.rowid = f.rowid
         WHERE claim_fts MATCH ? AND (c.valid_to IS NULL OR c.valid_to > ?)
         ORDER BY bm25(claim_fts) LIMIT ?`;
    // 顺序与 SQL 里的 ? 一一对应：kind 分支是 match → now → kind → limit
    const args = kind ? [match, Date.now(), kind, limit] : [match, Date.now(), limit];
    try {
      const rows = this.db.prepare(sql).all(...args);
      if (rows.length) {
        const mapped = rows.map((r) => this.#map(r));
        return scoped(mapped);
      }

      // 零命中兜底：改用单字 OR。宁可多给几条让路由去排序，也不要直接空手。
      const uni = unigrams(query);
      if (!uni.length) return [];
      const uexpr = uni.map((t) => `"${t}"`).join(' OR ');
      const umatch = `bg:(${uexpr}) OR title:(${uexpr})`;
      const uargs = kind ? [umatch, kind, limit] : [umatch, limit];
      return scoped(
        this.db
          .prepare(sql)
          .all(...uargs)
          .map((r) => this.#map(r))
      );
    } catch {
      // FTS 语法不容错：查询里带特殊字符时退化为子串匹配
      return this.active(kind, { session, excludeSessions })
        .filter((c) => `${c.aiw} ${c.title}`.includes(query))
        .slice(0, limit);
    }
  }

  /**
   * 写回线索，并重算 bg。
   * 两处都要改，缺一个就是死索引：
   *   ① claim.bg —— 存着的索引串本身；
   *   ② claim_fts —— 它是 `content='claim'` 的 external content 表，
   *      UPDATE / DELETE 它都会报 "database disk image is malformed"（实测），
   *      只能走 FTS5 的 'delete' 指令（带着旧的列值）再插新行。
   *      索引重建失败时退化成 'rebuild'：慢，但正确性优先。
   */
  setHints(id, hints) {
    if (!hints) return false;
    const cur = this.get(id);
    if (!cur) return false;
    const old = this.db
      .prepare('SELECT rowid AS r, aiw, bg, title FROM claim WHERE id = ?')
      .get(id);
    if (!old) return false;
    const bg = bigrams(`${cur.aiw} ${cur.title} ${cur.body ?? ''} ${hints}`);
    this.db.prepare('UPDATE claim SET hints = ?, bg = ? WHERE id = ?').run(hints, bg, id);
    try {
      this.db
        .prepare(
          "INSERT INTO claim_fts(claim_fts, rowid, aiw, bg, title) VALUES('delete', ?, ?, ?, ?)"
        )
        .run(old.r, old.aiw, old.bg, old.title);
      this.db
        .prepare('INSERT INTO claim_fts (rowid, aiw, bg, title) VALUES (?,?,?,?)')
        .run(old.r, cur.aiw, bg, cur.title);
    } catch {
      try {
        this.db.exec("INSERT INTO claim_fts(claim_fts) VALUES('rebuild')");
      } catch (err) {
        throw new Error(`线索写回后重建索引失败：${err.message}`);
      }
    }
    return true;
  }

  /** 结算写回：salience / useCount / lastUsedAt / cold / validUntil */
  touch(id, patch) {
    const cur = this.get(id);
    if (!cur) return null;
    // validUntil 用来把「沉淀池里的候选」转正：传 null 表示取消过期，
    // 传数字表示重新设寿命。没传就保持原样。
    const hasValid = 'validUntil' in patch;
    this.db
      .prepare(
        'UPDATE claim SET salience = ?, use_count = ?, last_used_at = ?, cold = ?, valid_to = ? WHERE id = ?'
      )
      .run(
        patch.salience ?? cur.salience,
        patch.useCount ?? cur.useCount,
        patch.lastUsedAt ?? cur.lastUsedAt ?? null,
        (patch.cold ?? cur.cold) ? 1 : 0,
        hasValid ? (patch.validUntil ?? null) : (cur.validUntil ?? null),
        id
      );
    return this.get(id);
  }

  addRef(claimId, ref) {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO external_ref (claim_id,kind,target,digest,checked_at,status) VALUES (?,?,?,?,?,?)'
      )
      .run(
        claimId,
        ref.kind,
        ref.target,
        ref.digest ?? null,
        ref.checkedAt ?? null,
        ref.status ?? 'unknown'
      );
  }

  refsOf(claimId) {
    return this.db.prepare('SELECT * FROM external_ref WHERE claim_id = ?').all(claimId);
  }

  // ---------------- 关系边 ----------------

  /**
   * @param {string} fromId
   * @param {string} toId
   * @param {{type?:string, weight?:number, now?:number, validFrom?:number|null, validTo?:number|null}} [opts]
   * @returns {any}
   */
  link(
    fromId,
    toId,
    { type = 'semantic', weight = 1, now = Date.now(), validFrom = null, validTo = null } = {}
  ) {
    if (!fromId || !toId || fromId === toId) return null;
    this.db
      .prepare(
        'INSERT OR REPLACE INTO edge (from_id,to_id,type,weight,created_at,valid_from,valid_to) VALUES (?,?,?,?,?,?,?)'
      )
      .run(fromId, toId, type, weight, now, validFrom ?? now, validTo);
    return { fromId, toId, type, weight, validFrom: validFrom ?? now, validTo };
  }

  edgesOf(id) {
    return this.db
      .prepare(
        'SELECT * FROM edge WHERE (from_id = ? OR to_id = ?) AND (valid_to IS NULL OR valid_to > ?)'
      )
      .all(id, id, Date.now())
      .map((e) => ({
        from: e.from_id,
        to: e.to_id,
        type: e.type,
        weight: e.weight,
        validFrom: e.valid_from,
        validTo: e.valid_to,
        other: e.from_id === id ? e.to_id : e.from_id,
      }));
  }

  /**
   * 从一条记忆出发做 BFS，返回邻居与距离
   * @param {string} id
   * @param {{depth?:number, type?:string}} [opts]
   * @returns {any[]}
   */
  related(id, { depth = 1, type } = {}) {
    const seen = new Set([id]);
    const out = [];
    let frontier = [id];
    for (let d = 1; d <= depth; d++) {
      const next = [];
      for (const cur of frontier) {
        for (const e of this.edgesOf(cur)) {
          if (type && e.type !== type) continue;
          const other = String(e.other);
          if (seen.has(other)) continue;
          seen.add(other);
          next.push(other);
          const c = this.get(other);
          out.push({
            id: e.other,
            distance: d,
            type: e.type,
            weight: e.weight,
            validFrom: e.validFrom ?? null,
            validTo: e.validTo ?? null,
            title: c?.title ?? '',
            kind: c?.kind ?? null,
          });
        }
      }
      frontier = next;
      if (!frontier.length) break;
    }
    return out;
  }

  // ---------------- 实体与别名（P3.4） ----------------

  /** 登记或更新一个实体（按 name 去重；aliases 用｜分隔） */
  putEntity(name, aliases = '', now = Date.now()) {
    const clean = String(name ?? '').trim();
    if (!clean) return null;
    const id = 'ent-' + createHash('sha1').update(clean).digest('hex').slice(0, 16);
    this.db
      .prepare(
        `INSERT INTO entity (id, name, aliases, created_at) VALUES (?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET aliases = CASE WHEN excluded.aliases <> '' THEN excluded.aliases ELSE entity.aliases END`
      )
      .run(id, clean, String(aliases ?? ''), now);
    return this.db.prepare('SELECT * FROM entity WHERE name = ?').get(clean);
  }

  attachEntity(claimId, entityId) {
    if (!claimId || !entityId) return false;
    this.db
      .prepare('INSERT OR IGNORE INTO claim_entity (claim_id, entity_id) VALUES (?,?)')
      .run(claimId, entityId);
    return true;
  }

  entitiesOf(claimId) {
    return this.db
      .prepare(
        'SELECT e.* FROM entity e JOIN claim_entity ce ON ce.entity_id = e.id WHERE ce.claim_id = ?'
      )
      .all(claimId);
  }

  claimsOfEntity(nameOrAlias) {
    const q = String(nameOrAlias ?? '').trim();
    if (!q) return [];
    return this.db
      .prepare(
        `SELECT c.* FROM claim c
         JOIN claim_entity ce ON ce.claim_id = c.id
         JOIN entity e ON e.id = ce.entity_id
         WHERE (e.name = ? OR ('｜' || e.aliases || '｜') LIKE ?)
           AND (c.valid_to IS NULL OR c.valid_to > ?)`
      )
      .all(q, `%｜${q}｜%`, Date.now());
  }

  /** 在一段文字里找被提到的实体（按 name 或 aliases 里的任一别名，简单包含匹配） */
  entitiesMentioned(text) {
    const t = String(text ?? '');
    if (!t) return [];
    const rows = this.db.prepare('SELECT * FROM entity').all();
    const out = [];
    for (const e of rows) {
      const names = [String(e.name ?? ''), ...String(e.aliases ?? '').split('｜')]
        .map((s) => s.trim())
        .filter(Boolean);
      if (names.some((n) => n.length >= 2 && t.includes(n))) out.push(e);
    }
    return out;
  }

  // ---------------- 项目文档 ----------------

  /**
   * 写一篇文档；同标题视为同一篇（更新而不是堆叠）
   * @param {{id?:string, title:string, body:string, tags?:string, now?:number}} doc
   * @returns {any}
   */
  putDoc({ id, title, body, tags = '', now = Date.now() }) {
    const docId = id ?? `doc-${this.#hash(title)}`;
    const bg = bigrams(`${title} ${body}`);
    const cur = this.db.prepare('SELECT created_at FROM doc WHERE id = ?').get(docId);
    this.db
      .prepare(
        `INSERT INTO doc (id,title,body,bg,tags,created_at,updated_at,cold) VALUES (?,?,?,?,?,?,?,0)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, body=excluded.body, bg=excluded.bg, tags=excluded.tags, updated_at=excluded.updated_at`
      )
      .run(docId, title, body, bg, tags, cur?.created_at ?? now, now);
    this.db
      .prepare('DELETE FROM doc_fts WHERE rowid = (SELECT rowid FROM doc WHERE id = ?)')
      .run(docId);
    const row = this.db.prepare('SELECT rowid FROM doc WHERE id = ?').get(docId);
    this.db
      .prepare('INSERT INTO doc_fts (rowid, bg, title) VALUES (?,?,?)')
      .run(row.rowid, bg, title);

    // 版本化：正文变了才留一版，同内容重复写不堆版本
    const last = this.db
      .prepare('SELECT rev, body FROM doc_rev WHERE doc_id = ? ORDER BY rev DESC LIMIT 1')
      .get(docId);
    if (!last || last.body !== body) {
      this.db
        .prepare('INSERT INTO doc_rev (doc_id, rev, title, body, at) VALUES (?,?,?,?,?)')
        .run(docId, Number(last?.rev ?? 0) + 1, title, body, now);
    }

    return this.getDoc(docId);
  }

  /** @returns {any} */
  getDoc(id) {
    return this.db.prepare('SELECT * FROM doc WHERE id = ?').get(id) ?? null;
  }

  /** 文档检索：与 claim 同一套 bigram + OR + bm25 */
  searchDocs(query, { limit = 5, minLen = 0, minOverlap = 0 } = {}) {
    const terms = contentBigrams(query).split(' ').filter(Boolean);
    if (!terms.length) return [];
    const expr = terms.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    const match = `bg:(${expr}) OR title:(${expr})`;
    try {
      const rows = this.db
        .prepare(
          `SELECT d.* FROM doc_fts f JOIN doc d ON d.rowid = f.rowid
           WHERE doc_fts MATCH ? AND d.cold = 0 AND length(d.body) >= ? ORDER BY bm25(doc_fts) LIMIT ?`
        )
        .all(match, minLen, limit * 4);
      // BM25 的 OR 检索只要命中一个 bigram 就算候选，短问句会把不相关的长文全带进来。
      // 用「查询 bigram 被覆盖的比例」再筛一遍，比调 bm25 阈值稳。
      const scored = rows.map((r) => {
        const hay = `${r.title ?? ''}\n${r.body ?? ''}`;
        let hit = 0;
        for (const t of terms) if (hay.includes(t)) hit += 1;
        return { r, overlap: hit / terms.length };
      });
      return scored
        .filter((s) => s.overlap >= minOverlap)
        .sort((a, b) => b.overlap - a.overlap)
        .slice(0, limit)
        .map(({ r }) => ({
          id: r.id,
          title: r.title,
          body: r.body,
          tags: r.tags,
          updatedAt: r.updated_at,
        }));
    } catch {
      return [];
    }
  }

  /** 按正文找文档：遗忘一条记忆时，用它把一起写下的文档也标冷 */
  docsByBody(body) {
    return this.db
      .prepare('SELECT id,title FROM doc WHERE body = ? AND cold = 0')
      .all(String(body ?? ''));
  }

  setDocCold(id, cold = true) {
    this.db.prepare('UPDATE doc SET cold = ? WHERE id = ?').run(cold ? 1 : 0, id);
    return this.getDoc(id);
  }

  /** 一篇文档的历史版本（新的在前） */
  /** @returns {any[]} */
  docRevisions(id) {
    return this.db
      .prepare(
        'SELECT doc_id, rev, title, body, at FROM doc_rev WHERE doc_id = ? ORDER BY rev DESC'
      )
      .all(id);
  }

  /** 全量 claim（含已失效），用于导出 */
  allClaims() {
    return this.db
      .prepare('SELECT * FROM claim ORDER BY valid_from')
      .all()
      .map((r) => this.#map(r));
  }

  /** 全量边，用于导出 */
  allEdges() {
    return this.db
      .prepare('SELECT * FROM edge')
      .all()
      .map((e) => ({
        from: e.from_id,
        to: e.to_id,
        type: e.type,
        weight: e.weight,
        createdAt: e.created_at,
      }));
  }

  /** 全量文档（含冷），用于导出 */
  allDocs() {
    return this.db.prepare('SELECT * FROM doc').all();
  }

  /** @param {number} [limit] @returns {any[]} */
  docs(limit = 0) {
    const sql = 'SELECT id,title,tags,updated_at FROM doc WHERE cold = 0 ORDER BY updated_at DESC';
    return limit > 0 ? this.db.prepare(`${sql} LIMIT ?`).all(limit) : this.db.prepare(sql).all();
  }

  #hash(s) {
    return createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
  }
}

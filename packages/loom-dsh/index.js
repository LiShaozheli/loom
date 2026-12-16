/**
 * LOOM 的 DSH 插件壳。
 *
 * 两块能力：
 *   1. 自动注入：每轮固定注入一小块热记忆（与"想起来才查"互补）
 *   2. 九个工具：写 / 读 / 目录 / 热记忆 / 结算 / 遗忘扫描 / 校验 / 遗忘单条 / 统计
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

import { ingest } from './vendor/ingest.js';
import { parseTail, makeTitle } from './vendor/aiw.js';
import { recall } from './vendor/recall.js';
import { render } from './vendor/render.js';
import { settleTurn } from './vendor/settle.js';
import { sweep } from './vendor/decay.js';
import { buildHotMemory, buildRelatedBlock, buildAgedBlock, dueInDays } from './vendor/hot.js';
import { learnHints } from './vendor/hints.js';
import { semanticSearch } from './vendor/semantic.js';
import { readAgentCwd } from './lib/compat.js';
import { matchesIsolatedCwd, DEFAULT_ISOLATED_DIRS } from './vendor/scope.js';
import { resolveDbPath } from './vendor/paths.js';
import { detectIntent, stripCue } from './vendor/capture.js';
import { pickDurable, stripRuntimeNoise } from './vendor/autocapture.js';
import { findDormant } from './vendor/dormant.js';
import { readMood, formatState, STATE_TTL_MS, buildMoodRecall } from './vendor/mood.js';
import {
  pickSeed,
  pickReactionSeed,
  sameStory,
  SEED_TTL_MS,
  SEED_STEP,
  SEED_PROMOTE_AT,
} from './vendor/seeds.js';
import { pickQuotes } from './vendor/quotes.js';
import { findDuplicates, findAdjacent, similarity } from './vendor/merge.js';
import { freshnessOf, findContradictions } from './vendor/freshness.js';
import { messageText, messageKey } from './vendor/archive.js';
import { runLoomCommand } from './vendor/command.js';
import { Chronicle } from './vendor/chronicle.js';
import { exportBundle, bundleToZip, importBundle, zipToBundle } from './vendor/bundle.js';
import { SqliteLedger } from './vendor/sqlite-ledger.js';
import { createStorage } from './vendor/storage.js';
import { SETTING_SPECS, normalizeSetting, validateChange } from './vendor/settings.js';
import { appendRotating } from './vendor/logfile.js';
// 自检负载的构造独立成文件：一百多行埋在路由闭包里既不好测，也不好读。
import { buildDiagnostics } from './lib/diagnostics.js';
import { buildPanelState, createRecentCache, recentMessages } from './lib/state.js';

const text = (s) => [{ type: 'text', text: String(s) }];

// ---- 进程内共享状态 ----
// 宿主重载插件时，模块本身也可能被重新导入一次；模块顶层的变量会各自一份。
// 所以「全进程只能有一份」的东西（打开的库 / 当前实例 / 路由表）必须挂在 globalThis 上，
// 否则新旧两份模块各看到自己的 Map，引用计数和路由去重都会失效。
const SHARED =
  globalThis.__LOOM_SHARED__ ??
  (globalThis.__LOOM_SHARED__ = {
    ledgers: new Map(), // dbPath -> { refs, ledger }
    live: null, // 当前活着的 apply 实例
    routes: new Map(), // path -> 当前实例的 handler
    // 注意：不能用对象键记"这个 webServer 注册过没有"。宿主每次 apply 给的
    // 都是新的服务代理，对象键永远 miss；而按 path 记账又会在 webServer 真被
    // 重建时漏挂。所以不记账：每次照常注册，把 duplicate 当成"已挂上"。
    seedInstalled: false, // 首屏种子只装一次
    log: null, // 当前实例的 hookLog，给全局的兜底用
    // 面板数据的访问令牌。/loom/* 是本地 HTTP 面，任何网页都 fetch 得到，
    // 只靠 CORS 挡不住（allow-origin: * 是我们自己发的）。令牌注入页面里，
    // 跨源页面读不到宿主 HTML，也就拿不到它。
    // 放进程级而不是实例级：保存设置会触发插件重载，实例级令牌一变，
    // 已经打开的页面立刻全部 403 —— 等于用一次设置把自己锁在门外。
    token: crypto.randomBytes(16).toString('hex'),
  });

// 热重载会复用同一个 SHARED 对象，上一版写的字段可能对不上，补齐再用
SHARED.ledgers ??= new Map();
SHARED.routes ??= new Map();
SHARED.live ??= null;
if (typeof SHARED.seedInstalled !== 'boolean') SHARED.seedInstalled = false;
if (typeof SHARED.token !== 'string' || SHARED.token.length < 16) {
  SHARED.token = crypto.randomBytes(16).toString('hex');
}
SHARED.denySeen ??= new Map();
// 每个会话最近一条用户原话。热记忆的 section 是「每轮求值」的，靠它才能做到
// 「你刚说了什么，就想起什么」。放进程级：插件重载不该把上下文一起丢掉。
SHARED.lastUser ??= new Map();
/** 最近几十条用户原话：断言库命中不到时，靠它把"我们之前聊过"翻出来。按会话分开存。 */
SHARED.recent ??= /** @type {Map<string|null, {at:number, text:string}[]>} */ (new Map());

/**
 * 同一类拒绝在时间窗内只记一行。
 * 面板是按轮询拉 /loom/state 的，门禁一旦误伤就是每秒几条同样的错误 ——
 * 实测把 hook-errors.log 刷到 896KB / 7282 行，真正的新错误被埋在噪音里。
 * 抑制掉重复，但保留"还在发生"的信息（每 100 次补一行 + 窗口结束时报总数）。
 */
const DENY_WINDOW_MS = 60_000;
function shouldLogDenial(key, now = Date.now()) {
  const seen = SHARED.denySeen;
  if (seen.size > 200) seen.clear(); // 兜底：别把内存当日志
  const prev = seen.get(key);
  if (prev && now - prev.at < DENY_WINDOW_MS) {
    prev.n += 1;
    return { log: prev.n % 100 === 0, repeat: prev.n };
  }
  const repeat = prev?.n ?? 0;
  seen.set(key, { at: now, n: 0 });
  return { log: true, repeat };
}

/**
 * 稳定的机器可读错误码。
 * 面板（以及以后的任何调用方）按 `code` 判分支，`error` 文本只给人看 ——
 * 之前是靠中文串匹配（`error.includes('跨源')`），改一句文案就悄悄改了行为。
 */
const ERR = Object.freeze({
  crossOrigin: 'E_CROSS_ORIGIN',
  notReady: 'E_NOT_READY',
  internal: 'E_INTERNAL',
  bodyTooLarge: 'E_BODY_TOO_LARGE',
  badJson: 'E_BAD_JSON',
  badArgument: 'E_BAD_ARGUMENT',
  unknownSetting: 'E_UNKNOWN_SETTING',
  notFound: 'E_NOT_FOUND',
  unavailable: 'E_UNAVAILABLE',
  badArchive: 'E_BAD_ARCHIVE',
});

/**
 * 请求体上限。这两个数字是安全边界，不是性能参数：
 * 原来每个写路由都是 `for await (chunk) raw += chunk`，没有上限 ——
 * 本机任意进程（或一个被 XSS 的页面，带上令牌）发一个 4GB 的 body，
 * 就能把宿主进程撑到 OOM。分两档：配置项是几百字节的 JSON，
 * 导入是用户自己选的 zip，给到 64MB 已经远超真实档案（实测 < 5MB）。
 */
const BODY_LIMITS = Object.freeze({
  json: 1024 * 1024,
  import: 64 * 1024 * 1024,
});

/**
 * 一个能直接变成 HTTP 响应的错误：带着状态码和稳定错误码一起抛。
 * 用抛而不是返回 {ok:false}：调用点的 catch 已经存在，一处兜住即可，
 * 也不用在 checkJs 下跟联合类型的收窄搏斗。
 */
class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

/**
 * 读请求体，带硬上限。
 * 超限时不立刻抛：先把剩余字节**丢弃**地读完（有界，最多 hardCap），
 * 这样仍然能正常回 413 给调用方；只有连丢弃都超预算才断连接。
 * （直接从流里 return 会被 Node 判成提前销毁 socket，客户端只会看到 ECONNRESET，
 *   拿不到 413 —— 报错信息就丢了。）
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
async function readBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  const hardCap = maxBytes * 4 + 65536;
  for await (const chunk of req) {
    total += /** @type {Buffer} */ (chunk).length;
    if (total <= maxBytes) chunks.push(/** @type {Buffer} */ (chunk));
    else if (total > hardCap) {
      try {
        req.destroy();
      } catch {}
      break;
    }
  }
  if (total > maxBytes) {
    throw new HttpError(413, ERR.bodyTooLarge, `请求体过大：${total} 字节，上限 ${maxBytes} 字节`);
  }
  return Buffer.concat(chunks);
}

/**
 * 读请求体并解析成 JSON 对象。
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Record<string, any>>}
 */
async function readJson(req, maxBytes) {
  const text = (await readBody(req, maxBytes)).toString('utf8').trim();
  if (!text) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, ERR.badJson, '请求体不是合法 JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, ERR.badJson, '请求体必须是 JSON 对象');
  }
  return value;
}

/**
 * 把 HttpError 变成响应；不是 HttpError 就按 500 内部错误处理。
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, string>} headers
 * @param {unknown} e
 * @returns {void}
 */
function replyError(res, headers, e) {
  const err = e instanceof HttpError ? e : null;
  const status = err ? err.status : 500;
  const code = err ? err.code : ERR.internal;
  const error = String(/** @type {any} */ (e)?.message ?? e);
  try {
    if (!res.headersSent) res.writeHead(status, headers);
    res.end(JSON.stringify({ ok: false, code, error }));
  } catch {}
}

/**
 * 测试与诊断用的只读把手。
 * 门禁和请求体上限这类东西，只有「真起一个端口、真发请求」才验证得了，
 * 所以必须能从外部拿到令牌和常量 —— 但这不是 API，生产代码不要依赖它。
 */
export const internals = {
  ERR,
  BODY_LIMITS,
  readBody,
  readJson,
  getToken: () => SHARED.token,
  // isShellOrigin 声明在本块之后，闭包取（只引用，不在定义期求值）
  getShellOrigin: () => isShellOrigin,
  pushRecent: (/** @type {string|null} */ sid, /** @type {string} */ text) => {
    const ring = SHARED.recent.get(sid) ?? [];
    ring.push({ at: Date.now(), text: String(text) });
    SHARED.recent.set(sid, ring);
  },
  getLog: () => SHARED.log,
  getRouteCount: () => SHARED.routes.size,
};

// 同一台机器的几种写法：判同源时互相等价（见 sameOrigin）
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);

/**
 * 桌面壳自己的 Origin。Electron 用一个自定义协议加载界面（实测是
 * `dsh-app://app`），所以它相对 `http://127.0.0.1:<port>` 永远是"跨源"；
 * 而那条路径不经过 webServer 的 HTML 注入，`__LOOM_TOKEN__` 根本不存在
 * —— 结果是面板每个请求都 403（真踩过，日志里 origin=dsh-app://app token=无）。
 *
 * 放行它不扩大攻击面：Origin 头由浏览器/壳自己写，网页里的 JS 改不了，
 * 所以 evil.com 伪造不出这个 Origin；能伪造它的本机进程本来就直接读得到
 * `~/.dsh/loom/` 里的文件，绕过 HTTP 更省事。
 *
 * 注意不包含 `null`：沙箱 iframe 和 file:// 页面发的是 `Origin: null`，
 * 那是真·第三方，必须继续要令牌。
 */
const SHELL_PROTOCOLS = new Set(['dsh-app:', 'dsh:']);
const isShellOrigin = (origin) => {
  if (!origin) return false;
  try {
    return SHELL_PROTOCOLS.has(new URL(origin).protocol);
  } catch {
    return false;
  }
};

// ---- 打开的库：按路径去重 + 引用计数 ----
// 宿主重载插件时新旧两个实例会短暂并存，旧实例的 prompt section 可能还活着。
// 各自开一个连接不算错，各自 close 才是灾难：一个关掉，另一个就用不了了。
const OPEN_LEDGERS = SHARED.ledgers;

/** @returns {{ledger: SqliteLedger, release: () => void}} */
function acquireLedger(dbPath, backend = 'sqlite') {
  const key = path.resolve(dbPath);
  let rec = OPEN_LEDGERS.get(key);
  if (!rec) {
    rec = { refs: 0, ledger: createStorage(key, String(backend || 'sqlite')) };
    OPEN_LEDGERS.set(key, rec);
  }
  rec.refs += 1;
  let released = false;
  return {
    ledger: rec.ledger,
    release() {
      if (released) return;
      released = true;
      rec.refs -= 1;
      if (rec.refs > 0) return;
      OPEN_LEDGERS.delete(key);
      try {
        rec.ledger.close();
      } catch {
        // 已经关了，或者进程正在退出
      }
    },
  };
}

const OUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => text(JSON.stringify(value, null, 2)),
};

/** 当前活着的实例；插件卸载或正在重载时是 null */
function liveNow() {
  return SHARED.live;
}

/** 热记忆的会话内冻结缓存（2026-12-05）。
 *  系统提示在请求最前面，热块每轮重算就等于每轮换一次前缀，后面整段历史全部作废。
 *  所以同一会话同一天里，这块文本只算一次；只有「写了新记忆」或「跨天」才重算。
 *  代价：这轮想起的旧事会慢半拍；收益：轮次里前缀稳定，缓存能真正命中。 */
const HOT_CACHE = new Map();
const HOT_CACHE_MAX = 64;
// 缓存寿命：只求「一轮之内、连续几次调用」前缀稳定；跨轮/跨天照常重算。
// 太短等于没冻，太长会让状态过期、时间针到期在会话里迟迟不反映。
const HOT_TTL_MS = 3 * 60 * 1000;

function hotDay() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 有新记忆落库：下一次取热块时重算一次，之后继续冻结 */
function markHotDirty() {
  for (const v of HOT_CACHE.values()) v.dirty = true;
}
SHARED.dirtyHot = markHotDirty;

function computeHot(sid) {
  const live = liveNow();
  if (!live) return '';
  const got = live.hotFor(sid);
  return got?.text == null ? '' : String(got.text);
}

/** 热记忆文本：永远读「当前实例」，读不到就给空串。
 *  装 prompt 的时候绝不允许抛——记忆是增强，不是前提。
 *  失败原因（库被关、库损坏、磁盘满……）写进 hook-errors.log，这一轮照常继续。 */
function hotText(sid) {
  try {
    const freeze = SHARED.config?.hotFreeze === true;
    if (!freeze) return computeHot(sid);
    const key = sid == null ? '~global' : String(sid);
    const now = Date.now();
    const hit = HOT_CACHE.get(key);
    if (hit && !hit.dirty && now - hit.at < HOT_TTL_MS) return hit.text;
    const text = computeHot(sid);
    if (HOT_CACHE.size > HOT_CACHE_MAX) HOT_CACHE.clear();
    HOT_CACHE.set(key, { text, at: now, day: hotDay(), dirty: false });
    return text;
  } catch (err) {
    try {
      // 库断了／读不到：别把上一次的旧文本当现状继续发出去
      if (sid == null) HOT_CACHE.clear();
      else HOT_CACHE.delete(String(sid));
      SHARED.log?.(err, 'prompt section failed');
    } catch {}
    return '';
  }
}

// schemastery 已 vendor 到本包 node_modules：软链安装时裸模块名解析不到 profile 的依赖。
let Schema = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  Schema = mod.default ?? mod;
} catch {
  Schema = null;
}

export const Config = Schema
  ? Schema.object({
      dbPath: Schema.string().description('库文件路径；留空用默认位置').default(''),
      scope: Schema.union([Schema.const('global'), Schema.const('workspace')])
        .description('global 跟着用户走；workspace 只属于当前工作区')
        .default('global'),
      budget: Schema.number()
        .description('单次 memory_recall 的 token 预算')
        .min(50)
        .max(4000)
        .default(300),
      hot: Schema.boolean().description('每轮自动注入热记忆').default(true),
      hotBytes: Schema.number()
        .description('热记忆字节上限（进每一轮上下文，就是长期成本）')
        .min(0)
        .max(16384)
        .default(2048),
      hotAppendOnly: Schema.boolean()
        .description(
          '热块追加式渲染：新记忆排在尾部而不是插到开头，避免每次写入都把整块往下推（前缀缓存友好）'
        )
        .default(true),
      hotStories: Schema.number()
        .description('「我们之间」那一块最多带几条共同经历（0 = 不注入这一段）')
        .min(0)
        .max(10)
        .default(2),
      hotOrder: Schema.number()
        .description('热块的 section 顺序号：越大越靠后。越靠后，块变化时要重付的后缀越短')
        .min(1)
        .max(999)
        .default(95),
      hotFreeze: Schema.boolean()
        .description(
          '会话内冻结热记忆文本：3 分钟内只算一次，写入新记忆/状态变化/跨天/重载都会重算（前缀缓存友好）'
        )
        .default(false),
      hotRelated: Schema.boolean()
        .description('按这一轮的话主动想起相关旧记忆（纯词面匹配，不调模型）')
        .default(true),
      hotRelatedBytes: Schema.number()
        .description('「主动想起」那一块的字节上限；它每轮变化，所以和固定热记忆分开算')
        .min(0)
        .max(4096)
        .default(600),
      protocol: Schema.boolean()
        .description('是否注入「什么时候该写、该查」的使用协议')
        .default(true),
      autoCapture: Schema.boolean()
        .description('从对话里自动挑值得记的内容（规则判定，不调模型）')
        .default(true),
      stateLayer: Schema.boolean()
        .description('状态层：只记「这段时间整体什么状态」，48 小时失效，不进断言池')
        .default(true),
      seedStories: Schema.boolean()
        .description('故事沉淀池：回顾型的话先记成候选，被再提起才进「我们之间」')
        .default(true),
      memoryScope: Schema.union([Schema.const('shared'), Schema.const('session')])
        .description('默认范围：shared 所有会话共享；session 每个会话只看自己写的 + 公共条目')
        .default('shared'),
      isolatedSessions: Schema.array(Schema.string())
        .description('单独特定的独立记忆会话 id；列在这里的会话只召回自己写的 + 公共条目')
        .default([]),
      isolatedCwdNames: Schema.array(Schema.string())
        .description(
          '按工作目录名隔离：目录名以这些前缀开头的会话只记自己的账（默认「群_」——一个群一个目录，群是会长出来的，名单追不上）'
        )
        .default([...DEFAULT_ISOLATED_DIRS]),
      autoCaptureLevel: Schema.union([Schema.const('normal'), Schema.const('strict')])
        .description('normal 连偏好与项目陈述一起记；strict 只认标识符与参数')
        .default('normal'),
      learnHints: Schema.boolean()
        .description('把「你问起它的那句话」记成线索：下次换个说法问，也找得到')
        .default(true),
      epochDays: Schema.number()
        .description('L0 时间片长度（天）；删除权的最小单位')
        .min(1)
        .max(365)
        .default(7),
      render: Schema.union([Schema.const('legend'), Schema.const('plain'), Schema.const('xml')])
        .description('取回结果的渲染策略')
        .default('legend'),
      decay: Schema.boolean()
        .description('遗忘调度：开机扫一次、之后按间隔再扫，把久不用的条目降级（只标冷，不删正文）')
        .default(true),
      decayEveryHours: Schema.number()
        .description('遗忘调度间隔（小时）')
        .min(1)
        .max(72)
        .default(6),
      agedNudge: Schema.boolean()
        .description('「该想起的」：把放了几天的未完成事项 / 结论 / 流程顺手提一句')
        .default(true),
      dueNudge: Schema.boolean()
        .description(
          '「到点了」：AI文 里写了截止日的未完成事项，到期前一天提一句（与 agedNudge 独立）'
        )
        .default(true),
      dueLeadDays: Schema.number()
        .description('提前几天提醒到期（1 = 只在到期前一天提醒）')
        .min(0)
        .max(30)
        .default(1),
      overdue: Schema.number()
        .description(
          '过期超过这么多天的就不再念叨（0 = 过了当天就闭嘴）：说错的过期提醒比不提醒更伤信用'
        )
        .min(0)
        .max(365)
        .default(7),
      agedNudgeDays: Schema.number()
        .description('「该想起的」的年龄门槛（天）：低于这个天数的不提。0 = 什么都提，只用来验收')
        .min(0)
        .max(60)
        .default(2),
      agedNudgeBytes: Schema.number()
        .description('「该想起的」那一块的字节上限')
        .min(0)
        .max(1024)
        .default(240),
      moodNudge: Schema.boolean()
        .description(
          '「上次类似的事」：你说累/烦/难过时，把主题对得上的那一条旧事挑出来（只给材料，不替你开口）'
        )
        .default(true),
      moodMaxAgeDays: Schema.number()
        .description('「上次类似的事」最多翻多久以前的（天）')
        .min(1)
        .max(3650)
        .default(365),
      compactionCapture: Schema.boolean()
        .description(
          '压缩沉淀：上下文压缩前，把即将被压掉的那一段里站得住的句子落成几条 AI文（摘要要点进沉淀池，你的原话进事实池）'
        )
        .default(true),
      compactionDailyCap: Schema.number()
        .description('压缩沉淀每天最多写几条（按来源 #压缩 计；0 = 只留开关，不写）')
        .min(0)
        .max(50)
        .default(5),
    })
  : undefined;

export const inject = ['tools'];

/** 热记忆默认字节上限：它进每一轮上下文，字节数就是长期成本 */
const DEFAULT_HOT_BYTES = 2048;

/** 使用协议：把"什么时候该写、该查"讲清楚，比让模型自己猜便宜得多 */
const PROTOCOL = [
  '## LOOM 记忆规则',
  '- 用户说「记住 / 记一下 / 记着」→ 调 memory_note（原样收下，不会被拒）；要精确格式再用 memory_write。',
  '- 问到过去的事（上次 / 之前 / 我们说 / 当时）→ 先 memory_recall 再回答，不要凭印象。',
  '- 回答里用到记忆时，在末尾标 [#id]；事后可用 memory_settle 结算。',
  '- 不确定有没有记过 → 先 memory_outline 看目录。',
  '- 一起经历过、留着有用的事（不是事实也不是规则）→ kind:story，它会进「我们之间」那一段；有截止日期就传 deadline，否则时间针不会响。',
  '- 这台机器/这个仓库的固定条件（依赖管理器、禁用命令、端口、关键路径）→ kind:env：注入时只留一行标题，细节靠 recall 取，别让它每轮占事实的名额。',
  '- 活着的事把日期写进正文（「截止 2026-11-01」）：到期那天系统自己会提，不用另设提醒。别写在尾部 `@` 那个位置——那是时间戳，会被从正文里剥掉，日期就看不见了。',
  '- 怀疑注入里有重复、过期或者孤证 → 调 memory_selfcheck 看一眼，别靠猜。',
  '- 线索（hints）不用自己填：你下次换个说法问起它，系统会把那句问法记成线索；手填了就优先用你的。',
  '- 注入里出现「## 上次类似的事」时，那只是给你判断的材料，不是你该照念的台词：觉得不合适就当没看见。',
].join('\n');

/** 只认 2026-11-01 这种写法：猜「下个月」「周五」猜错的代价比漏提醒高 */
const DEADLINE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ANY_DATE = /\b\d{4}-\d{2}-\d{2}\b/;

/**
 * 把 deadline 参数拼进 AI文。
 * 为什么要拼进正文：时间针是从 AI文 里读日期的，工具参数本身不会活在注入里；
 * 日期只存在参数里，就等于只在写的那一刻知道。
 */
export const appendDeadline = (line, deadline) => {
  const base = String(line ?? '').trim();
  const d = String(deadline ?? '').trim();
  // 已经自己写了日期就别再拼一个：同一条里两个截止日，读的人会以为是两件事
  if (!DEADLINE_ONLY.test(d) || ANY_DATE.test(base)) return base;
  return `${base.replace(/[。.\s]+$/, '')}（截止 ${d}）`;
};

/** @param {any} ctx @param {import('./vendor/settings.js').LoomConfig} config */
export function apply(ctx, config = {}) {
  // 每次加载都重置压缩钩子，别让上一次实例的闭包残留在进程级共享状态里
  SHARED.compactionHook = null;
  const budget = Number(config.budget ?? 300);
  const policy = config.render ?? 'legend';
  const hotBytes = Number(config.hotBytes ?? DEFAULT_HOT_BYTES);
  // 「主动想起」那一块自己的字节上限。它每轮跟着用户的话变，
  // 所以和固定的热记忆分开算，免得动态内容把静态的规则挤出去。
  const hotRelatedBytes = Number(config.hotRelatedBytes ?? 600);
  const hotAppendOnly = config.hotAppendOnly !== false;
  const hotOrder = Number(config.hotOrder ?? 95);
  // 「我们之间」带几条：0 就是彻底关掉这一段
  const hotStories = Math.max(0, Number(config.hotStories ?? 2));
  // 遗忘调度与「到点想起」：这两件以前都没有执行者——decay.js 写好了 sweep()，
  // 但只有 memory_decay 工具手动调用；没有行动项的条目则谁也不会提。
  const decayOn = config.decay !== false;
  const decayEveryMs = Math.max(1, Number(config.decayEveryHours ?? 6)) * 3_600_000;
  const agedNudgeOn = config.agedNudge !== false;
  const agedNudgeDays = Math.max(0, Number(config.agedNudgeDays ?? 2));
  const agedNudgeBytes = Math.max(0, Number(config.agedNudgeBytes ?? 240));
  const dueNudgeOn = config.dueNudge !== false;
  const dueLeadDays = Math.max(0, Number(config.dueLeadDays ?? 1));
  const overdueDays = Math.max(0, Number(config.overdue ?? 7));
  // 「上次类似的事」：你说累/烦/难过时，去翻一条主题对得上的旧事。
  // 只给材料不生成台词——规则写的开场白误提一次，信任就没了。
  const moodNudgeOn = config.moodNudge !== false;
  const moodMaxAgeDays = Math.max(1, Number(config.moodMaxAgeDays ?? 365));
  // 压缩沉淀：DSH 的上下文压缩会把旧历史换成一段摘要，摘要没写到的细节就此消失。
  // 这里在压缩落地的那一刻，把「会被丢掉的那一段」里站得住的句子落成 AI文，
  // 压缩之后还能靠 memory_recall 取回来。默认开，上限见 compactionDailyCap。
  const compactionOn = config.compactionCapture !== false;
  const compactionDailyCap = Math.max(0, Number(config.compactionDailyCap ?? 5));
  const autoCaptureLevel = config.autoCaptureLevel === 'strict' ? 'strict' : 'normal';
  // 学到线索之后再学的开关：默认开
  const learnHintsOn = config.learnHints !== false;
  // 谁能看到谁的记忆：
  //   memoryScope=session      默认就把每个会话隔开（老开关，保留）
  //   isolatedSessions=[...]   只隔开名单里的会话，其余共享（面板上那个下拉框选的就是它）
  //   isolatedCwdNames=[...]   目录名以此开头的会话也算独立（QQ 的「一个群一个目录」走这条，
  //                            因为群是会长出来的，靠 id 名单永远追不上）
  // 三种同时存在时取并集：命中任一条件就独立。
  const isolateAll = config.memoryScope === 'session';
  const isolatedSet = new Set(
    (Array.isArray(config.isolatedSessions) ? config.isolatedSessions : [])
      .map(String)
      .filter(Boolean)
  );
  const isolatedCwdNames = (
    Array.isArray(config.isolatedCwdNames) ? config.isolatedCwdNames : DEFAULT_ISOLATED_DIRS
  )
    .map((p) => String(p ?? '').trim())
    .filter(Boolean);
  // sid → 工作目录。宿主没给 sessionQuery 时这张表是空的，那就退回只看名单，不会误判。
  const cwdBySession = new Map();
  const cwdIsIsolated = (sid) => {
    const cwd = cwdBySession.get(String(sid));
    return cwd ? matchesIsolatedCwd(cwd, isolatedCwdNames) : false;
  };
  const isIsolated = (sid) =>
    !!sid && (isolateAll || isolatedSet.has(String(sid)) || cwdIsIsolated(sid));
  // 共享视角要显式「排除谁」：隔离只做一半的话，群里的账私聊照样读得到。
  const isolatedIds = () => {
    const out = new Set(isolatedSet);
    for (const [id, cwd] of cwdBySession) {
      if (matchesIsolatedCwd(cwd, isolatedCwdNames)) out.add(String(id));
    }
    return [...out];
  };
  const scopeFilter = (sid) => {
    if (isIsolated(sid)) return { session: sid };
    if (isolateAll) return {};
    const ban = isolatedIds();
    return ban.length ? { excludeSessions: ban } : {};
  };
  const dbPath =
    config.dbPath && config.dbPath.trim()
      ? config.dbPath
      : config.scope === 'workspace'
        ? resolveDbPath({ scope: 'workspace', workspace: process.cwd() }).dbPath
        : path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'loom', 'loom.db');

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  // 失败留痕。必须定义在 apply 最前面：下面装 prompt section 时就要用到它。
  // （以前它在 300 行开外，谁想在 section 里引用就先撞 TDZ，于是只能裸调用，一抛就整轮完蛋）
  // 带级别、并且按大小轮转：这个文件原来只追加不清理，长到 98KB 也没人发现。
  // 级别只是个固定词，方便 `grep ERROR hook-errors.log` 跳过正常流水。
  // 落盘本身也可能失败（磁盘满、文件被占用、轮转时 rename 撞上杀软）。以前这里是一句
  // 空 catch：日志写不进去，错误就彻底消失——排查面板 403 时正是这么被坑的，只能靠猜。
  // 现在退到 stderr，且每个进程只抱怨一次，免得刷屏把真正的现场冲走。
  let stderrWarned = false;
  const hookLog = (err, note) => {
    if (!err && !note) return;
    const level = err ? 'ERROR' : 'NOTE';
    const body = err ? String(err?.stack ?? err) : String(note);
    try {
      appendRotating(
        path.join(path.dirname(dbPath), 'hook-errors.log'),
        `${new Date().toISOString()} ${level} ${body}\n`
      );
    } catch (writeErr) {
      if (stderrWarned) return;
      stderrWarned = true;
      try {
        const why = String(/** @type {any} */ (writeErr)?.message ?? writeErr);
        process.stderr.write(`[loom] hook-errors.log 写入失败，后续错误改走 stderr：${why}\n`);
        process.stderr.write(`[loom] 原始错误：${body}\n`);
      } catch {
        /* stderr 也写不了，那就真没地方说了 */
      }
    }
  };
  SHARED.log = hookLog;

  // ---- 会话工作目录表（谁该单独记账）----
  // 宿主的 sessionQuery 能给出每个会话的 cwd；拿不到就空着，只按 isolatedSessions 名单判，
  // 宁可少隔离一个，也不误把正常会话隔开——误隔离的后果是「我明明跟你说过」那种背叛。
  const refreshCwds = async () => {
    try {
      const sq = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
      if (!sq?.listSessions || typeof sq.listSessions !== 'function') return 0;
      const records = (await sq.listSessions()) || [];
      let n = 0;
      for (const r of records) {
        const id = r?.header?.id;
        if (!id) continue;
        cwdBySession.set(String(id), String(r.header.cwd ?? ''));
        n += 1;
      }
      return n;
    } catch (err) {
      hookLog(err, 'refreshCwds failed');
      return 0;
    }
  };
  const cwdTimer = setTimeout(() => refreshCwds(), 2500);
  if (typeof cwdTimer?.unref === 'function') cwdTimer.unref();
  const cwdInterval = setInterval(() => refreshCwds(), 5 * 60 * 1000);
  if (typeof cwdInterval?.unref === 'function') cwdInterval.unref();
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        clearTimeout(cwdTimer);
        clearInterval(cwdInterval);
      });
    }
  } catch {
    /* 没有 effect 就靠 unref，进程退出自然停 */
  }

  // 一个库路径只留一个打开的连接。
  // 起因是一个真实事故：改任何设置都会让宿主机重载这个插件——旧实例 dispose 时把库关了，
  // 而挂在各 agent 上的热记忆 section（生命周期跟着 agent，不跟着插件）还握着旧连接，
  // 于是下一轮装 prompt 时抛 "database is not open"，整轮失败。
  // 引用计数解决它：新实例拿到的是同一个连接，旧闭包读到的也是活的。
  const conn = acquireLedger(dbPath, String(config.storageBackend ?? 'sqlite'));
  const ledger = conn.ledger;

  // ---- 遗忘调度 ----
  // sweep() 之前只由 memory_decay 工具手动触发：文档里写着三档降级，
  // 实际上一辈子没人调，「过期」只存在于 README 里。存量条目于是永远留在
  // 热注入里，直到人肉发现「这条早就不成立了」。
  // 现在开机扫一次、之后每小时级再扫：只标 cold，不删正文、不删来源，
  // 热注入里被过滤掉，memory_recall 仍能取到——忘了但不丢。
  let lastDecay = null;
  const runDecay = (why) => {
    if (!decayOn) return null;
    try {
      const r = sweep(ledger, { apply: true });
      const counts = r.counts ?? {};
      const cold = Object.entries(counts)
        .filter(([k]) => k !== 'keep')
        .reduce((n, [, v]) => n + Number(v ?? 0), 0);
      lastDecay = { at: Date.now(), why, counts, cold };
      if (cold) hookLog(null, `decay ${why} cold=${cold} ${JSON.stringify(counts)}`);
      return lastDecay;
    } catch (err) {
      hookLog(err, 'decay failed');
      return null;
    }
  };
  runDecay('boot');
  if (decayOn) {
    try {
      const timer = setInterval(() => runDecay('timer'), decayEveryMs);
      // 别让一个记忆插件的定时器把进程钉住不退出
      timer.unref?.();
      if (typeof ctx.effect === 'function') ctx.effect(() => () => clearInterval(timer));
    } catch (err) {
      hookLog(err, 'decay timer failed');
    }
  }

  // L0：编年层。每次写入都追加到哈希链，账本可从链重建、可验未篡改。
  const chronicle = new Chronicle(path.join(path.dirname(dbPath), 'chronicle'));
  // L0 按周期切片：删除权的最小单位是 epoch，"删掉某一周"要能独立成立。
  const epochDays = Number(config.epochDays ?? 7);
  let epoch = chronicle.currentEpoch({ everyDays: epochDays });

  /** 这一轮用户说的话（用于「主动想起」）。取不到就返回空串。 */
  const lastUserFor = (sid) => {
    const m = SHARED.lastUser;
    if (!m) return '';
    const got = m.get(sid ?? null);
    if (got != null) return String(got);
    return String(m.get(null) ?? '');
  };

  // 断言命中不到时的兜底：去翻最近的原话。
  // 只有 8 条断言的时候，几乎所有断言都已经在热记忆里了，"想起"就退化成空操作；
  // 但用户真正想让我想起的常常是原话里的细节（"上次那条命令""你说的那个口径"），
  // 那些细节压根没进断言层。这里做的是有限的原话回捞，不调模型。
  const browseRecent = (sid, query, seenTexts) => {
    const ring = SHARED.recent.get(sid ?? null) ?? SHARED.recent.get(null) ?? [];
    return pickQuotes(ring, query, seenTexts);
  };

  // 「主动想起」：拿这一轮用户刚说的话去重排已有断言，命中的贴几条在热记忆后面。
  // 纯词面打分，不调模型。没命中就什么都不加——空字符串意味着这一轮前缀一字未变。
  const relatedFor = (sid, claims, baseText) => {
    if (config.hotRelated === false) return null;
    const query = lastUserFor(sid);
    if (!query) return null;
    try {
      const got = recall({
        query,
        // 状态层不算「旧记忆」：它只该以一行状态出现，不该被当成事实翻出来
        claims: claims.filter((c) => c.kind !== 'state'),
        budget: 160,
        minScore: 0.12,
        ctx: { turn: 1, explicit: false },
      });
      // 已经在热记忆里的不再重复：同一句话出现两次只会挤掉别的
      const seen = new Set(
        String(baseText ?? '')
          .split(String.fromCharCode(10))
          .filter((l) => l.startsWith('- '))
          .map((l) => l.slice(2).trim())
      );
      // 注意：断言层没有命中时不能直接 return——那正是最需要翻原话的时候。
      // 这里曾经写成 `if (!items.length) return null`，结果断言少的时候这个功能等于没接。
      const fresh = (got?.items ?? []).filter((it) => {
        const one = /** @type {any} */ (it);
        const aiw = String(one?.text ?? one?.claim?.aiw ?? one?.aiw ?? '').trim();
        return aiw && !seen.has(aiw);
      });
      if (fresh.length) {
        const block = buildRelatedBlock(fresh, { maxBytes: hotRelatedBytes, maxItems: 3 });
        if (block.count) return block;
      }
      // 断言里没有新东西 → 翻原话。这一步才是"自己想起来"的来源。
      const quotes = browseRecent(sid, query, seen);
      if (!quotes.length) return null;
      const lines = quotes.map((q) => `- 你之前说过：「${q}」`);
      const text = `
## 这一轮可能用得上的原话
${lines.join(String.fromCharCode(10))}`;
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > hotRelatedBytes) return null;
      return { text, bytes, count: quotes.length };
    } catch (err) {
      hookLog(err, 'related memory failed');
      return null;
    }
  };

  /**
   * @param {string|null} sid
   * @returns {{text:string, bytes:number, counts:{rule:number,pref:number,story:number,fact:number,env:number,core:number,seed:number}, omitted:number, tainted?:number, states?:number, aged?:number, due?:number, related?:number, mood?:string|null}}
   */
  const hotFor = (sid) => {
    const claims = ledger.active(undefined, scopeFilter(sid));
    const base = buildHotMemory(claims, {
      maxBytes: hotBytes,
      appendOnly: hotAppendOnly,
      maxStories: hotStories,
    });
    // 三块拼起来：一直在场的 + 到点该想起的 + 你刚提所以想得起的。
    // 中间那块按年龄挑，跟这一轮说了什么无关——正是"没人提也想起来"的来源。
    const parts = [base.text].filter(Boolean);
    let bytes = base.bytes;
    let aged = 0;
    let due = 0;
    if (agedNudgeOn || dueNudgeOn) {
      const blk = buildAgedBlock(claims, {
        now: Date.now(),
        maxBytes: agedNudgeBytes,
        minDays: agedNudgeDays,
        leadDays: dueLeadDays,
        overdueDays,
        due: dueNudgeOn,
        aged: agedNudgeOn,
        // 热记忆里已经念过的那句不要再提一遍（第一次验收时同一句出现两次）。
        // 注意：这只影响「按年龄捞回来的」，到期提醒照样提。
        excludeText: base.text,
      });
      if (blk.count) {
        due = blk.due ?? 0;
        aged = blk.count - due;
        // 到期的那句已经在下面带着日期强调过了，被动列表里就别再平铺一遍：
        // 两行说的是同一件事，读的人只会觉得这块在凑字数。
        const items = blk.dueItems ?? [];
        if (items.length) {
          const lines = String(base.text).split('\n');
          let removed = 0;
          const kept = lines.filter((l) => {
            const hit = items.find((it) => l.includes(it.aiw));
            if (hit) removed++;
            return !hit;
          });
          if (removed) {
            const text = kept.join('\n').trim();
            base.text = text;
            base.bytes = Buffer.byteLength(text, 'utf8');
            bytes = base.bytes;
            if (text) parts[0] = text;
            else parts.length = 0;
            // 计数跟着一起改：摘掉了一条还报原来的数，等于账本自己撒谎。
            // 注意 kind 和计数桶不是一套名字：open / decision / proc 都归在 fact 桶里。
            if (base.counts) {
              for (const it of items) {
                const bucket = ['rule', 'pref', 'story'].includes(it.kind) ? it.kind : 'fact';
                if (typeof base.counts[bucket] === 'number' && base.counts[bucket] > 0) {
                  base.counts[bucket] -= 1;
                }
              }
            }
          }
        }
        parts.push(blk.text);
        bytes += blk.bytes;
      }
    }
    // 情绪触发的定向回想：你这句话里带着累/烦/难过，就去翻一条主题对得上的旧事。
    // 它跟着"你刚说的这句话"变，所以放在动态块里，不占固定的热记忆字节。
    let mood = null;
    if (moodNudgeOn) {
      try {
        const said = SHARED.lastUser?.get(sid ?? null) ?? '';
        if (said) {
          const blk = buildMoodRecall(claims, {
            text: said,
            maxAgeDays: moodMaxAgeDays,
            maxChars: 60,
          });
          if (blk.count && !base.text.includes(blk.text)) {
            parts.push(blk.text);
            bytes += blk.bytes;
            mood = blk.mood;
          }
        }
      } catch (err) {
        hookLog(err, 'mood recall failed');
      }
    }
    const rel = relatedFor(sid, claims, parts.join('\n\n'));
    if (rel) {
      parts.push(rel.text);
      bytes += rel.bytes;
    }
    if (!aged && !due && !rel && !mood) return base;
    return {
      ...base,
      text: parts.join('\n\n'),
      bytes,
      ...(aged ? { aged } : {}),
      ...(due ? { due } : {}),
      ...(rel ? { related: rel.count } : {}),
      ...(mood ? { mood } : {}),
    };
  };
  const hotNow = () => hotFor(null);

  // 把自己登记成「当前实例」：上一代实例遗留的 prompt section 和路由，取到的都是这一份。
  const myLive = { hotFor, snapshot: null };
  SHARED.live = myLive;
  // 顶层 hotText 只在模块作用域，读不到本次 apply 的 config，挂在共享状态上
  SHARED.config = config;
  // 重载／换配置后热块必须重算，否则旧配置下的缓存文本会继续被用
  HOT_CACHE.clear();

  // 卸载时：先摘掉自己的登记（别让旧闭包再被当成活的），再减引用。
  // 连接不直接 close——别的实例可能还在用。
  ctx.effect(() => () => {
    if (SHARED.live === myLive) SHARED.live = null;
    conn.release();
  });

  // Cordis 的服务代理对未声明 inject 的属性访问会抛错（?. 挡不住），
  // 所以一律走 ctx.get()，并且整体兜底：注入失败不影响工具注册。
  const promptSvc = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined;
    } catch {
      return undefined;
    }
  };

  // ---- 自动注入：每轮都带一小块热记忆 ----
  // 同一作用域下，注册在同名 scoped section 会覆盖 global 的那个：
  // 全局那份当兜底（共享视图），每个 agent 再注册一份按会话过滤的。
  if (config.hot !== false) {
    try {
      const sp = promptSvc();
      if (sp?.section) {
        const dispose = sp.section({
          name: 'loom-hot-memory',
          order: hotOrder,
          // hotText 读「当前实例」且永不抛：插件重载后旧 section 也能读到新实例的热记忆
          text: () => hotText(null),
        });
        if (typeof dispose === 'function') ctx.effect(() => dispose);
      }
    } catch (err) {
      hookLog(err, 'global hot section failed');
    }

    try {
      if (typeof ctx.on === 'function') {
        ctx.on('agent/created', ({ agent }) => {
          try {
            const sid = agent?.id;
            if (!sid) return;
            // 能直接读到工作目录就先记下（省一次 listSessions）；读不到就异步补一次。
            // 新起的群会话可能第一轮还看得见全库，下一轮就正了——比误隔离安全。
            const directCwd = readAgentCwd(agent);
            if (directCwd) cwdBySession.set(String(sid), String(directCwd));
            else void refreshCwds();
            const resolveSp = (from) => {
              let got;
              try {
                got = from?.systemPrompt;
              } catch {
                got = undefined;
              }
              if (!got) {
                try {
                  got = typeof from?.get === 'function' ? from.get('systemPrompt') : undefined;
                } catch {
                  got = undefined;
                }
              }
              return got;
            };
            const sp = resolveSp(agent.ctx);
            if (!sp?.section) return;
            agent.ctx.effect(() =>
              sp.section({
                name: 'loom-hot-memory',
                order: hotOrder,
                text: () => hotText(sid),
              })
            );
          } catch (err) {
            hookLog(err, 'per-agent hot section failed');
          }
        });
      }
    } catch (err) {
      hookLog(err, 'agent/created listener failed');
    }
  }

  // ---- 使用协议：告诉模型什么时候该写、该查 ----
  if (config.protocol !== false) {
    try {
      const sp = promptSvc();
      if (!sp?.section) throw new Error('no systemPrompt');
      const dispose = sp.section({
        name: 'loom-memory-protocol',
        order: 91,
        text: PROTOCOL,
      });
      if (typeof dispose === 'function') ctx.effect(() => dispose);
    } catch {
      // 同上：注入是增强，不是前提
    }
  }

  /** 收下一条内容：文档一定留，claim 能过闸门才留 */
  // 同一件事说过三遍就别躺三条：新的留下，旧的标失效并指向新的。
  // 这就是用户说的第三档——链路本身就是摘要，原文在 L0 里一个字都不动。
  /**
   * @param {any} claim
   * @returns {{merged:any[], stale:any[], adjacent:any[], linked:any[]}}
   */
  const absorb = (claim) => {
    if (!claim) return { merged: [], stale: [], adjacent: [], linked: [] };
    try {
      const pool = ledger.active(claim.kind ?? 'fact');
      const dups = findDuplicates(pool, {
        id: claim.id,
        aiw: claim.aiw,
        kind: claim.kind ?? 'fact',
      });
      for (const d of dups) ledger.supersede(d.id, claim.id, `重复合并 ${d.score.toFixed(2)}`);
      if (dups.length) hookLog(null, `merged ${dups.length} into ${claim.id}`);

      // 被新数据推翻：同一件事的两次读数，旧的必须让位。
      // 不合并数字不同的（那是两条事实），但读数变了就不能两个现状并存。
      const stale = findContradictions(pool, {
        id: claim.id,
        aiw: claim.aiw,
        kind: claim.kind ?? 'fact',
      });
      for (const old of stale) ledger.supersede(old.id, claim.id, '被新数据推翻');
      if (stale.length) hookLog(null, `stale ${stale.length} -> ${claim.id}`);

      // 第三档：像、但没到合并线——旧说法可能已被这条顶掉，也可能只是碰巧同 topic。
      // 不自动动它，交给调用方看一眼（memory_write 会把它带回去）。
      const adjacent = findAdjacent(pool, {
        id: claim.id,
        aiw: claim.aiw,
        kind: claim.kind ?? 'fact',
      });
      // P3：写入时自动连边——跟库里最相近的至多 2 条旧记忆连 semantic 边，权重是 bigram Dice。
      // 只连边不合并（合并有独立阈值）；这样 recall/related 以后能顺着关系走，不用全靠手连。
      const linked = [];
      try {
        const poolAll = ledger
          .active()
          .filter((c) => c && c.id !== claim.id && c.aiw && c.kind !== 'state');
        const cand = poolAll
          .map((c) => ({ id: c.id, score: similarity(c.aiw, claim.aiw) }))
          .filter((x) => x.score >= 0.3)
          .sort((a, b) => b.score - a.score)
          .slice(0, 2);
        for (const x of cand) {
          const e = ledger.link(claim.id, x.id, {
            type: 'semantic',
            weight: Number(x.score.toFixed(3)),
          });
          if (e) linked.push({ id: x.id.slice(0, 8), score: Number(x.score.toFixed(2)) });
        }
      } catch (err) {
        hookLog(err, 'auto-link failed');
      }
      // P3.4 实体抽取：作品名《…》与引号里的专名「…」登记为实体并挂到这条记忆上；
      // 后续可用 claimsOfEntity(/别名) 做实体扩展，别名可由 putEntity(name, aliases) 补。
      try {
        for (const m of String(claim.aiw ?? '').matchAll(/《([^》]{1,24})》|「([^」]{1,16})」/g)) {
          const nm = String(m[1] || m[2] || '').trim();
          if (!nm) continue;
          // 引号也常用于强调规矩/举例（「状态」「这条我认」「像但没合并」），不是实体：
          // 只收短的专名（2–16 字、无标点空白），并挡掉代词/口头语开头和动作短语。
          if (nm.length < 2 || nm.length > 16 || /[，。；：、！？\s]/.test(nm)) continue;
          if (/^(这些|这|那|我|你|他|她|它|再|状态|错|没有|什么|怎么|一下|上次)/.test(nm)) continue;
          if (/认|试试|记下|允许|合并|表层|之前|之后|那句话/.test(nm)) continue;
          if (nm === '最新' || /[吗呢吧啊]$/.test(nm)) continue;
          const e = ledger.putEntity(nm);
          if (e?.id) ledger.attachEntity(claim.id, e.id);
        }
      } catch (err) {
        hookLog(err, 'entity extract failed');
      }
      // 落了新记忆：热块下次取用前重算一次（之后继续冻结）
      markHotDirty();
      return { merged: dups, stale, adjacent, linked };
    } catch (err) {
      hookLog(err);
      return { merged: [], stale: [], adjacent: [], linked: [] };
    }
  };

  /**
   * 收下一条自动捕获的内容：文档一定留，claim 能过闸门才留。
   * @param {string} raw 正文
   * @param {string} kind fact/pref/rule/story/...
   * @param {string|null} sessionId 写它的会话
   * @param {{source?: string, salience?: number, validUntil?: number|null}} [opts]
   *   压缩沉淀要区分来源（#压缩）才能按天上限计数，也才能把摘要要点放进沉淀池
   *   （salience 0.4 + 90 天寿命：被再提起才转正，不然每天几条「进度」会把
   *   「我们之间」和热记忆挤满）。所以这里把写入时的几个可选项留出来，
   *   而不是在别处再抄一遍 putDoc + chronicle + ingest + absorb。
   */
  const saveCaptured = (raw, kind, sessionId, opts = {}) => {
    const content = String(raw ?? '').trim();
    if (!content) return null;
    const doc = ledger.putDoc({
      title: makeTitle(content, { max: 24 }),
      body: content,
      tags: kind,
    });
    chronicle.append(epoch, { doc: doc.id, title: doc.title, at: Date.now() });
    const r = ingest({
      line: content,
      body: content,
      kind,
      epochId: 'ep-live',
      ledger,
      title: makeTitle(content),
      source: {
        eventId: String(
          opts.source ?? (sessionId ? `#会话:${String(sessionId).slice(0, 8)}` : '#对话')
        ),
      },
      sessionId: sessionId ?? null,
      ...(opts.salience != null ? { salience: Number(opts.salience) } : {}),
      // 带计数单位的句子是一次读数，三天后就是假话：让它自己过期，别等人发现
      ...(freshnessOf(content).snapshot
        ? { validUntil: Date.now() + freshnessOf(content).ttlMs }
        : {}),
      // 调用方显式给的寿命排在读数之后：沉淀池的 90 天不该被「这条里有 3 个」的
      // 3 天读数窗口顶掉，反过来也一样。
      ...(opts.validUntil != null ? { validUntil: opts.validUntil } : {}),
    });
    let claimId = null;
    if (r.ok) {
      // 没有会话 id 就等于「全局条目」：过滤条件是 session_id 为空 或 等于本会话，
      // 所以这条会出现在每个窗口的注入里。以前它悄悄发生，只能靠人发现
      // 「怎么别的窗口的记忆跑来了」。现在至少留一笔可查。
      if (!sessionId) hookLog(null, `capture-global ${kind} ${doc.id}`);
      claimId = r.claim.id;
      epoch = chronicle.currentEpoch({ everyDays: epochDays });
      chronicle.append(epoch, { claimId, kind, aiw: r.claim.aiw, at: Date.now() });
      absorb(r.claim);
    }
    return { docId: doc.id, claimId, rejected: r.ok ? null : r.gate.verdict, kind };
  };

  // ---- 状态层：只记「这段时间整体什么状态」 ----
  // 三条硬约束：只留一条（新的顶掉旧的）、48 小时自动失效、不进断言池。
  // 情绪写进断言层就是污染——它会被当成一条"规则"注进每一轮上下文。
  const saveState = (human, sessionId) => {
    const signal = readMood(human);
    if (!signal) return null;
    const line = formatState(signal, human);
    // 同一条情绪反复出现就别重写了，白增一次写盘
    const prev = ledger
      .active('state')
      .filter((c) => (c.sessionId ?? null) === (sessionId ?? null));
    if (prev.length === 1 && prev[0].aiw === line) return null;

    const r = ingest({
      line,
      body: String(human ?? '').slice(0, 200),
      kind: 'state',
      epochId: 'ep-live',
      ledger,
      title: `状态·${signal.mood}`,
      source: { eventId: sessionId ? `#会话:${String(sessionId).slice(0, 8)}` : '#对话' },
      sessionId: sessionId ?? null,
      validUntil: Date.now() + STATE_TTL_MS,
    });
    if (!r.ok) return null;
    // 新的顶掉旧的：状态是"当下"，留两条就说明没人收尾
    for (const old of prev) {
      if (old.id !== r.claim.id) ledger.supersede(old.id, r.claim.id, '状态更新');
    }
    epoch = chronicle.currentEpoch({ everyDays: epochDays });
    chronicle.append(epoch, {
      claimId: r.claim.id,
      kind: 'state',
      aiw: r.claim.aiw,
      at: Date.now(),
    });
    // 状态是「当下」，变了就得让热块重算，否则会话里一直显示旧情绪
    markHotDirty();
    return r.claim;
  };

  // ---- 原文归档：一条都不丢 ----
  // 先把已归档的指纹读回来，重启后不会重复写
  const archivedKeys = new Set();
  try {
    for (const ev of chronicle.read(epoch)) {
      if (ev?.event?.kind === 'msg' && ev.event.key) archivedKeys.add(ev.event.key);
    }
  } catch {
    // 读不到就当空集合
  }

  // ---- 原文归档（正式通道）：session/event ----
  // agent/pre-step 只带用户消息，且是 waterfall；session/event 是提交后的追加流，
  // user / assistant / tool 全在，这才是"一条都不丢"的地方。
  // （hookLog 在本函数开头就定义了，底下各处直接用）
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('session/event', (session, event) => {
        // 单监听方案：压缩沉淀逻辑挂在 SHARED.compactionHook 上，由这里统一分发。
        // DSH 宿主与测试桩都只保留一个 session/event 回调，注册第二个会被覆盖。
        try {
          SHARED.compactionHook?.(session, event);
        } catch (err) {
          hookLog(err, 'compaction hook failed');
        }
        try {
          const type = event?.type;
          let role = null;
          let msg = null;
          if (type === 'user/message') {
            role = 'user';
            msg = event.data;
          } else if (type === 'assistant/message') {
            role = 'assistant';
            msg = event.data?.message;
          } else if (type === 'tool/result') {
            role = 'tool';
            msg = event.data?.message;
          }
          if (!role || !msg) return;

          const body = messageText(msg);
          if (!body) return;
          const key = messageKey({ role, content: body });
          if (archivedKeys.has(key)) return;
          archivedKeys.add(key);

          chronicle.append(chronicle.currentEpoch({ everyDays: epochDays }), {
            kind: 'msg',
            role,
            text: body,
            len: body.length,
            at: event?.time ?? Date.now(),
            seq: event?.seq,
            session: session?.id ?? null,
            key,
          });

          // 自动捕获也挂在这里：pre-step 那条路在真实宿主里没触发过，
          // 而 session/event 是确定会来的（归档一直是好的）。
          if (role === 'user') {
            // 剥掉宿主注入的运行时上下文，只留人说的话：这段要拿去和旧记忆做词面匹配，
            // 混进时间戳和快照会让匹配全跑偏。
            const human = stripRuntimeNoise(body);
            try {
              SHARED.lastUser.set(session?.id ?? null, human.slice(0, 2000));
              SHARED.lastUser.set(null, human.slice(0, 2000));
              for (const key of [session?.id ?? null, null]) {
                const ring = SHARED.recent.get(key) ?? [];
                ring.push({ at: Date.now(), text: human.slice(0, 400) });
                if (ring.length > 40) ring.splice(0, ring.length - 40);
                SHARED.recent.set(key, ring);
              }
            } catch {
              /* 登记失败只影响「主动想起」，不影响归档 */
            }
          }

          if (role === 'user' && config.stateLayer !== false) {
            try {
              const human = stripRuntimeNoise(body);
              const st = saveState(human, session?.id);
              if (st) hookLog(null, `state ${st.id}`);
            } catch (err) {
              hookLog(err);
            }
          }

          if (role === 'user' && config.autoCapture !== false) {
            try {
              // 先剥掉宿主塞进来的运行时上下文，否则只会看到"一坨多行长文"
              const human = stripRuntimeNoise(body);
              // 沉淀池先跑：一句"上次你唱歌给我听"是共同经历，不该再被记成一条事实。
              // 两边都写就成了同一件事的两份档案，日后一处过时、一处没过时，最难收拾。
              let seeded = null;
              if (config.seedStories !== false) {
                seeded = seedStories(human, session?.id);
                if (seeded) hookLog(null, seeded);
              }
              if (seeded) return;
              const pick = pickDurable(human, { level: autoCaptureLevel });
              if (pick.capture) {
                const saved = saveCaptured(pick.text, pick.kind, session?.id);
                if (saved) hookLog(null, `captured ${pick.kind} ${saved.claimId ?? saved.docId}`);
              }
            } catch (err) {
              hookLog(err);
            }
          }
        } catch (err) {
          hookLog(err);
        }
      });
    }
  } catch (err) {
    hookLog(err);
  }

  // ---- 压缩沉淀：把即将被压掉的那一段落成 AI文 ----
  // 为什么要挂在压缩上：DSH 的压缩会把一段历史换成一句摘要，摘要没写到的细节
  // 从此只在 L0 原文里躺着，谁也召不回来。压缩前先把「这一段里站得住的句子」
  // 落进断言层，压缩之后还能用 memory_recall 取到。
  //
  // 挂哪个事件：dsh-compaction-basic 的时序是
  //   compaction/start {compactionId, sourceCommandId?, turn}   ← turn===null 是手动压缩
  //   →（模型写摘要，可能几秒）
  //   → compaction/summary {summary, shadowedRange, shadowedSeqs, shadowedTokenCount, provider, model}
  //   → user/message（source = {kind:'compact-checkpoint', compactionId}，替换掉整段面位）
  //   → compaction/end {compactionId, turn, error?}
  // 切点不在 start 里 —— 那时还没选范围；真正「会被丢掉的面位节点」是 summary 携带的
  // shadowedSeqs。所以等 summary，并且在同一个同步回调里把原文读完：替换消息紧跟着
  // 就是这一条之后追加的，拿着 session 去异步读，读到的已经是压缩后的面位了。
  // 顺带说明：根本没有 compaction/checkpoint 这个事件（dsh-session 的 known-event-types
  // 里只有 start / prune / summary / end）。所谓 checkpoint 是那条替换用的 user/message
  // 的来源标记 compact-checkpoint，不是事件。
  //
  // 提炼入口为什么是规则+摘要，而不是另调一次模型：
  //   1) 这个插件没有模型入口（vendor 里没有 dsh-llm，inject 只有 tools）。要调就得从
  //      ctx.get('llm') 手搓流式块协议，多一条平时根本验证不了的失败路径；
  //   2) 压缩刚刚自己花了一次模型调用产出 summary —— 那已经是这一段的模型级提炼。
  //      再调一次是为同一段话付两遍钱，而且正好发生在刚腾出上下文的那一刻；
  //   3) 「让模型在压缩前自己 memory_write」结构上做不到：压缩在 agent/pre-step 里
  //      一口气跑完，start 和 summary 之间没有模型回合，模型没有插话的窗口。
  // 所以两条现成路径各管一半：你的原话走 pickDurable（就是 live 自动捕获那套规则），
  // 结论/进度直接取 summary 的文本块（模型刚写好的那份提炼）。落库一律走 saveCaptured
  // —— 写入路径只有一条，闸门、去重、热块刷新都跟着走，这里不重写记忆逻辑。
  if (compactionOn) {
    // 一次压缩最多沉淀几条；每天的上限见 compactionDailyCap
    const PER_RUN = 5;
    // AI文 正文的闸门上限是 90 字符 / 45 汉字（vendor/aiw.js MAX.full）。这里留一点余量，
    // 卡在边界上迟早有一行被整条判 REJECT。
    const AIW_CHARS = 88;
    const AIW_CJK = 44;
    // 单条用户消息最多读多少字符：粘贴的日志不该被逐句过一遍
    const RAW_LIMIT = 24000;
    // 来源标记。#压缩 既是回源线索，也是「今天写了几条」的计数依据。
    const SOURCE = '#压缩';
    const HAN = /\p{Script=Han}/u;
    // 禁字（aiw.js BANNED）：出现就整条不要。删字会改意思，改意思比漏一条更糟。
    const BANNED = /[焉哉矣兮汝吾尔遂乃亦缮厘亟臻娴]/;
    const cjkCount = (s) => [...String(s ?? '')].filter((ch) => HAN.test(ch)).length;

    /**
     * 把自由文本压成一条能过闸门的 AI文 正文：一行一断言、最多一个「。」且在末尾、
     * 不超 88 字符 / 44 汉字。这是硬约束不是风格建议：超了整条被拒，没有补救机会。
     */
    const toAiwLine = (raw) => {
      let s = String(raw ?? '')
        // 列表符、序号、行首标题符都不要：它们是排版，不是话
        .replace(/^\s*(?:[-*•·—+]|\d+[.)、])\s*/, '')
        .replace(/^#{1,6}\s+/, '')
        // 只剥「成对出现」的强调符；单个 # 和 _ 是内容（#压缩、memory_outline），
        // 无差别替换会把标识符改坏 —— 那是把一条能查的东西变成一条查不到的东西。
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      // 只留第一句：「。」出现两次会被闸门判 REJECT，而句尾那个「。」由 reader 补
      s = s.split(/[。！？!?；;]/)[0].trim();
      if (!s) return '';
      // 超长先按句读切到上限以内，断点太靠前（吃掉一半）才硬切：
      // 半句话里的逗号位置不代表要点在哪儿。
      if ([...s].length > AIW_CHARS || cjkCount(s) > AIW_CJK) {
        const chars = [...s];
        let cut = 0;
        let cjk = 0;
        for (let i = 0; i < chars.length; i += 1) {
          if (i >= AIW_CHARS || (HAN.test(chars[i]) && cjk >= AIW_CJK)) break;
          cut = i + 1;
          if (HAN.test(chars[i])) cjk += 1;
        }
        const head = chars.slice(0, cut).join('');
        const brk = Math.max(
          ...['，', '、', '：', '；', '（', ' '].map((p) => head.lastIndexOf(p))
        );
        s = brk > head.length / 2 ? head.slice(0, brk) : head;
      }
      s = s.replace(/[，、：:（(「【\s]+$/, '').trim();
      if (s.length < 6 || BANNED.test(s)) return '';
      return s;
    };

    /**
     * 从 summary 的 content block 里取候选要点。
     * 一律记成 story：摘要要点是「这一段发生过什么」的转述，不是可验证的事实，
     * 更不该去抢热记忆里那几个事实名额（hot.js 的 facts 按时间取最新的 8 条，
     * 每天几条进度会把真正的事实挤掉）。进沉淀池（salience 0.4 + 90 天寿命）：
     * 平时不注入，被再提起才转正，需要时 memory_recall 照样取得到。
     */
    const summaryCandidates = (blocks) => {
      const out = [];
      const lines = [];
      for (const b of Array.isArray(blocks) ? blocks : []) {
        if (!b || b.type !== 'text' || typeof b.text !== 'string') continue;
        for (const line of b.text.split(/\r?\n/)) lines.push(line);
      }
      for (const line of lines) {
        const s = String(line ?? '').trim();
        if (!s) continue;
        // 标题与「关键决策：」这种只有结构名的整行不是要点，跳过
        if (/^#{1,6}\s+/.test(s) || /^\*\*(.+)\*\*$/.test(s) || /^[^，。；]{1,14}[：:]$/.test(s))
          continue;
        // 指代开头的残句（"这些不是风格偏好，是防呆"）离开上文没有意义；
        // 纯小标题/括注（"某规则（…定）"）也不是要点。压缩摘要里这类碎片最容易混进断言层。
        if (/^(这些|这|那|这个|那个|该|其|上述|以上|以下)/.test(s)) continue;
        if (/^[^。！？]{0,30}[（(][^）)]{0,40}[）)]$/.test(s)) continue;
        const text = toAiwLine(s);
        if (!text) continue;
        // 整段英文的摘要收进来只会是一条读不懂的断言：至少要有点人话
        if (cjkCount(text) < 4) continue;
        out.push({ text, kind: 'story' });
      }
      return out;
    };

    /**
     * 从被丢掉的面位节点里挑「你交代过的句子」。
     * 只读 user/message，并且跳过压缩自己写的那条 checkpoint —— 它的正文就是摘要，
     * 再收一遍等于把模型的转述当成你说过的话。
     */
    const droppedUserCandidates = (session, seqs) => {
      const out = [];
      const seen = new Set();
      for (const seq of Array.isArray(seqs) ? seqs : []) {
        let ev;
        try {
          ev = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
        } catch {
          // 单个 seq 读不到就跳过这一段：不要因为一个坏指针放弃整次压缩
          continue;
        }
        if (!ev || ev.type !== 'user/message') continue;
        // user/message 的 data 就是整条消息（role/content/source）
        if (ev.data?.source?.kind === 'compact-checkpoint') continue;
        let body = '';
        try {
          body = stripRuntimeNoise(messageText(ev.data));
        } catch {
          body = '';
        }
        if (!body || body.length > RAW_LIMIT) continue;
        // 一句一句过：整段里常混着好几件事，而且段落一长 pickDurable 自己就放弃了
        for (const part of body.split(/[。！？；\n]+/)) {
          const piece = part.trim();
          if (piece.length < 6) continue;
          // 括注式小标题（"干活规矩（这台机器上必须守的…定）"）不是一句交代，跳过
          if (/^[^。！？]{0,30}[（(][^）)]{0,40}[）)]$/.test(piece)) continue;
          const pick = pickDurable(piece, { level: autoCaptureLevel });
          if (!pick.capture) continue;
          const line = toAiwLine(pick.text);
          if (!line) continue;
          const key = line.replace(/\s+/g, '');
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ text: line, kind: pick.kind });
          if (out.length >= PER_RUN) return out;
        }
      }
      return out;
    };

    /**
     * 今天还能写几条。数的是库里的真实记录，不是内存计数器 —— 面板改任何设置都会
     * 热重载这个插件，内存计数器一重载就归零，上限等于没有。
     */
    const remainingQuota = () => {
      if (compactionDailyCap <= 0) return 0;
      try {
        const from = new Date();
        from.setHours(0, 0, 0, 0);
        const written = ledger
          .active()
          .filter(
            (c) => c?.source?.eventId === SOURCE && Number(c.validFrom ?? 0) >= from.getTime()
          ).length;
        return Math.max(0, compactionDailyCap - written);
      } catch (err) {
        // 数不清就不写：宁可漏一次沉淀，也不要因为读不出来而无上限地写
        hookLog(err, 'compaction quota failed');
        return 0;
      }
    };

    /** 落库。候选是「原话 / 摘要要点」交替排列，逐条过闸门。 */
    const digestCompaction = (job) => {
      try {
        const quota = Math.min(PER_RUN, remainingQuota());
        if (quota <= 0) {
          hookLog(null, `compaction ${job.id.slice(0, 8)} skip: daily cap ${compactionDailyCap}`);
          return;
        }
        // 两边轮着来：你的原话（可验证、有出处）和摘要要点（结论、进度）
        // 都该占位置。先铺一列的话，长对话里 5 条名额会被原话吃光，结论一条进不来。
        const candidates = [];
        for (let i = 0; i < Math.max(job.user.length, job.summary.length); i += 1) {
          if (job.user[i]) candidates.push(job.user[i]);
          if (job.summary[i]) candidates.push(job.summary[i]);
        }
        const seen = new Set();
        let wrote = 0;
        let rejected = 0;
        for (const cand of candidates) {
          if (wrote >= quota) break;
          const line = toAiwLine(cand.text);
          if (!line) continue;
          const key = line.replace(/\s+/g, '');
          if (seen.has(key)) continue;
          seen.add(key);
          // story 走沉淀池：salience 0.4 + 90 天寿命，被再提起才转正。
          // 不然每天几条「进度」会把「我们之间」和热记忆一起挤满。
          const saved =
            cand.kind === 'story'
              ? saveCaptured(line, 'story', job.sid, {
                  source: SOURCE,
                  salience: 0.4,
                  validUntil: Date.now() + SEED_TTL_MS,
                })
              : saveCaptured(line, cand.kind, job.sid, { source: SOURCE });
          if (saved?.claimId) wrote += 1;
          else rejected += 1;
        }
        // turn 是 undefined 时说明只收到了 summary，没看到配对的 start（插件是压缩中途
        // 才被加载/重载的）：别把这种情况写成「手动压缩」，那是两种完全不同的触发。
        const why =
          job.turn === undefined ? 'unpaired' : job.turn === null ? 'manual' : `turn ${job.turn}`;
        hookLog(
          null,
          `compaction ${job.id.slice(0, 8)} ${why} ` +
            `shadowed ${job.seqs.length} nodes ~${job.shadowed} tokens; ` +
            `captured ${wrote}/${candidates.length}${rejected ? ` (rejected ${rejected})` : ''}`
        );
      } catch (err) {
        hookLog(err, 'compaction digest failed');
      }
    };

    // compactionId → turn：start 只有 {turn}，summary 才带切点。记下起点是为了
    // 日志里能分清手动（turn === null）和自动，也顺手给并发压缩留个身份。
    const starts = new Map();
    const rememberStart = (id, turn) => {
      if (!id) return;
      starts.set(String(id), turn ?? null);
      // 上限 32：压缩失败留下未闭合的 start 时会漏删，别让它无限长
      if (starts.size > 32) {
        const oldest = starts.keys().next().value;
        if (oldest !== undefined) starts.delete(oldest);
      }
    };

    try {
      const onCompactionEvent = (session, event) => {
        try {
          const data = event?.data;
          if (!data || typeof data !== 'object') return;
          if (event.type === 'compaction/start') {
            rememberStart(data.compactionId, data.turn);
            return;
          }
          if (event.type === 'compaction/end') {
            starts.delete(String(data.compactionId));
            return;
          }
          if (event.type !== 'compaction/summary') return;

          const id = String(data.compactionId ?? '');
          // 同步读完原文再丢给微任务：替换消息紧跟着这一条追加，异步读就是读压缩后的面位。
          const job = {
            id,
            sid: session?.id ? String(session.id) : null,
            // undefined = 没见到配对的 start，null = 手动压缩
            turn: starts.has(id) ? starts.get(id) : undefined,
            shadowed: Number(data.shadowedTokenCount ?? 0),
            seqs: Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.map(Number) : [],
            summary: summaryCandidates(data.summary),
            user: droppedUserCandidates(session, data.shadowedSeqs),
          };
          // 只把纯字符串/数字带进异步：这条路径不往事件数据里塞任何东西，
          // 也就不存在 snapshotJsonValue 校验（undefined / NaN / Date / class 实例）的问题。
          queueMicrotask(() => digestCompaction(job));
        } catch (err) {
          hookLog(err, 'compaction hook failed');
        }
      };
      SHARED.compactionHook = onCompactionEvent;
    } catch (err) {
      hookLog(err, 'compaction listener failed');
    }
  }

  // ---- 故事沉淀池：先记下来，被再提起才转正 ----
  // 不问「这件要不要记住」：问一句就把自然的事变成了命令，还打断人。
  // 也不一见就写：「我们之间」要是每句闲聊都进，那一栏就不叫"我们"了。
  // 池子上限：超了就先退最老的候选。池子只是个等候室，不该无限长——
  // 长到装不下的那天，"记得住"就变成了"存得满"。
  const MAX_SEEDS = 40;
  const capSeeds = (sessionId) => {
    const cands = ledger
      .active('story')
      .filter((c) => Number(c.salience ?? 1) < 1 && (c.sessionId ?? null) === (sessionId ?? null))
      .sort((a, b) => Number(a.validFrom ?? 0) - Number(b.validFrom ?? 0));
    while (cands.length > MAX_SEEDS) {
      const old = cands.shift();
      if (old) ledger.supersede(old.id, null, '沉淀池满了，最老的先退场');
    }
  };

  const seedStories = (human, sessionId) => {
    const pool = ledger
      .active('story')
      .filter((c) => Number(c.salience ?? 1) < 1 && (c.sessionId ?? null) === (sessionId ?? null));
    const hit = pool.find((c) => sameStory(human, c.aiw));
    if (hit) {
      const next = Number((Number(hit.salience ?? 0.4) + SEED_STEP).toFixed(3));
      if (next >= SEED_PROMOTE_AT) {
        // 转正：取消 90 天寿命，进「我们之间」。行还是同一行，不改正文——
        // 改一个字就等于把"当时说的话"换了，那才是真的编。
        ledger.touch(hit.id, { salience: 1, validUntil: null });
        return `seed-promote ${hit.id.slice(0, 8)}`;
      }
      ledger.touch(hit.id, { salience: next });
      return `seed-touch ${hit.id.slice(0, 8)} ${next}`;
    }
    // 两种收法：回顾型（"上次…"）与反应型（"唉"/"不错"这类有分量的短话）。
    // 反应型更容易收错，但同样要等被再提起才转正，错的代价只是一行池子。
    const cand = pickSeed(human) ?? pickReactionSeed(human);
    if (!cand) return null;
    const r = ingest({
      line: cand.text,
      body: String(human ?? '').slice(0, 200),
      kind: 'story',
      epochId: 'ep-live',
      ledger,
      title: makeTitle(cand.text),
      source: { eventId: '#沉淀' },
      sessionId: sessionId ?? null,
      salience: 0.4,
      validUntil: Date.now() + SEED_TTL_MS,
    });
    if (r.ok) capSeeds(sessionId);
    return r.ok ? `seed-new ${r.claim.id.slice(0, 8)}` : null;
  };

  // ---- 写 ----
  ctx.tools.register({
    name: 'memory_write',
    description:
      '把一条记忆写进 LOOM。line 用 AI文 正文，可选尾部（@时间 #来源 置信，置信可写 ! ? ~ 或 高 中 低）。' +
      '不传 original 时只做格式校验；传了 original 会做保真与编造校验，不合格会被拒。',
    parameters: {
      type: 'object',
      properties: {
        line: { type: 'string', description: 'AI文 正文，可选 @时间 #来源 置信 尾部' },
        body: { type: 'string', description: '白话正文，用于审计（可省略）' },
        kind: {
          type: 'string',
          description:
            'fact/pref/rule/proc/relation/decision/open/story/env；core=核心记忆（身份/语气/长期约定，每轮必带，单独 600 字节上限）',
        },
        original: { type: 'string', description: '原文，用于保真校验' },
        deadline: {
          type: 'string',
          description: '可选：截止日期 YYYY-MM-DD。会被拼进 AI文，「该想起的」才会在到期前提醒',
        },
        hints: {
          type: 'string',
          description:
            '可选：口语线索，用「以后可能怎么被问起」的说法写，｜分隔（如「上次那首歌｜不是语音的不认」）。只进检索索引，不进注入正文',
        },
      },
      required: ['line'],
    },
    output: OUT,
    async execute(args, exec = {}) {
      const line = appendDeadline(args.line, args.deadline);
      const r = ingest({
        line,
        body: args.body ?? args.original ?? line,
        kind: args.kind ?? 'fact',
        epochId: 'ep-live',
        ledger,
        original: args.original,
        title: makeTitle(line),
        // 没写 #来源 时默认记成「会话」：工具调用天然来自当前对话，
        // 让使用者为了过校验去编一个来源，是把结构信息推给人填。
        source: { eventId: parseTail(line)?.source ?? '#会话' },
        sessionId: exec?.agent?.id ?? null,
        hints: args.hints ?? null,
        ...(freshnessOf(line).snapshot ? { validUntil: Date.now() + freshnessOf(line).ttlMs } : {}),
      });
      let near = [];
      let linked = [];
      if (r.ok) {
        epoch = chronicle.currentEpoch({ everyDays: epochDays });
        chronicle.append(epoch, {
          claimId: r.claim.id,
          kind: r.claim.kind,
          aiw: r.claim.aiw,
          at: Date.now(),
        });
        // 手写一条重复的也算重复：同一个意思留两条，召回时必然出现两遍
        // 顺带取回「像但没合并」的旧条：若是同一件事的旧说法，得由调用方顶掉
        const absorbed = absorb(r.claim);
        near = absorbed.adjacent ?? [];
        linked = absorbed.linked ?? [];
        // 写透：新记忆立刻补向量，否则语义召回会随着新写入变陈。
        // 向量由本地服务算，落库由 node 自己写——`.dsh/loom` 对 python 是只读的
        // （DSH 把记忆库挡在沙箱外面），所以 /index 那条路走不通。
        try {
          void (async () => {
            const resp = await fetch('http://127.0.0.1:8791/embed', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                texts: [`${r.claim.title ? r.claim.title + '：' : ''}${r.claim.aiw}`],
              }),
              signal: AbortSignal.timeout(2500),
            });
            if (!resp.ok) return;
            const vec = (await resp.json())?.vecs?.[0];
            if (!Array.isArray(vec) || vec.length !== 512) return;
            const { DatabaseSync } = await import('node:sqlite');
            const p =
              config.dbPath && String(config.dbPath).trim()
                ? String(config.dbPath)
                : path.join(
                    process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'),
                    'loom',
                    'loom.db'
                  );
            const db = new DatabaseSync(p);
            db.prepare(
              'INSERT OR REPLACE INTO claim_vec(claim_id, dim, vec, model, updated_at) VALUES(?,?,?,?,?)'
            ).run(
              r.claim.id,
              vec.length,
              Buffer.from(new Float32Array(vec).buffer),
              'bge-small-zh-v1.5',
              Date.now()
            );
            db.close();
          })().catch(() => {});
        } catch {
          /* 忽略：向量是增强，不是写入的前置条件 */
        }
      }
      return {
        ok: r.ok,
        verdict: r.gate.verdict,
        id: r.claim?.id ?? null,
        missing: r.gate.missing ?? [],
        issues: r.gate.issues.map((i) => i.code),
        // 以前只回 code（B1/B1b/B3…），调用方知道被拒但不知道错在哪、怎么改。
        // 把可读原因一起带回去；失败时 fix 直接是 ERROR 级原因拼成的一句改法提示。
        issueDetails: r.gate.issues.map((i) => ({ level: i.level, code: i.code, msg: i.msg })),
        ...(r.ok
          ? {}
          : {
              fix:
                r.gate.issues
                  .filter((i) => i.level === 'ERROR')
                  .map((i) => i.msg)
                  .join('；') || '检查 AI文 格式与保真约束',
            }),
        ...(near.length
          ? {
              near: near.map((n) => ({
                id: n.id.slice(0, 8),
                score: Number(n.score.toFixed(2)),
                text: String(n.aiw ?? '').slice(0, 40),
              })),
              note: '这几条像但不是重复；若是同一件事的旧说法，用 memory_supersede 顶掉它',
            }
          : {}),
        ...(linked.length ? { linked } : {}),
      };
    },
  });

  // 改写旧记忆：新的一条顶掉旧的。
  // 为什么需要它：absorb() 只在措辞足够像时才会判成「重复」并 supersede；而「这条说错了」
  // 「我改主意了」往往换了说法，词面相似度不够 → 旧条目留在池子里，新条目并排加进来，
  // 于是注入里同时躺着互相矛盾的两句，而且条数还多一条。这个坑今天真实发生过一次。
  ctx.tools.register({
    name: 'memory_supersede',
    description:
      '改写一条旧记忆：写一条新的，并让旧的失效（旧条目留档，标 valid_to 与 superseded_by，不删正文）。' +
      'of 给旧条目的 id（可只给前 8 位）或标题/正文片段。用于「这条说错了」「我改主意了」——' +
      '和 memory_forget 的区别是忘掉没有下文，改写有下文。',
    parameters: {
      type: 'object',
      properties: {
        of: { type: 'string', description: '旧条目：id（可前 8 位）或标题/正文片段' },
        line: { type: 'string', description: '新的 AI文 正文' },
        body: { type: 'string', description: '白话正文，用于审计（可省略）' },
        kind: { type: 'string', description: '类型，省略则沿用旧条目的' },
        reason: { type: 'string', description: '为什么改（会记进 supersede_log）' },
      },
      required: ['of', 'line'],
    },
    output: OUT,
    async execute(args, exec = {}) {
      const sid = exec?.agent?.id ?? null;
      const needle = String(args.of ?? '').trim();
      if (!needle) return { ok: false, error: 'of 不能为空' };

      const hits = ledger
        .active(undefined, scopeFilter(sid))
        .filter(
          (c) =>
            String(c.id).startsWith(needle) ||
            String(c.title ?? '').includes(needle) ||
            String(c.aiw ?? '').includes(needle)
        );
      if (!hits.length) return { ok: false, error: `没找到匹配「${needle}」的有效条目` };
      if (hits.length > 1) {
        // 宁可让它失败也不猜：改错一条比不改更糟，人会以为已经改好了
        return {
          ok: false,
          error: `「${needle}」匹配到 ${hits.length} 条，请给更精确的 id`,
          candidates: hits.slice(0, 5).map((c) => ({
            id: String(c.id).slice(0, 8),
            kind: c.kind,
            aiw: c.aiw,
          })),
        };
      }

      const old = hits[0];
      const r = ingest({
        line: args.line,
        body: args.body ?? args.line,
        kind: args.kind ?? old.kind ?? 'fact',
        epochId: 'ep-live',
        ledger,
        title: makeTitle(args.line),
        source: { eventId: parseTail(args.line)?.source ?? '#会话' },
        sessionId: sid,
        ...(freshnessOf(args.line).snapshot
          ? { validUntil: Date.now() + freshnessOf(args.line).ttlMs }
          : {}),
      });
      if (!r.ok) {
        return {
          ok: false,
          verdict: r.gate.verdict,
          issues: r.gate.issues.map((i) => i.code),
          issueDetails: r.gate.issues.map((i) => ({ level: i.level, code: i.code, msg: i.msg })),
          fix:
            r.gate.issues
              .filter((i) => i.level === 'ERROR')
              .map((i) => i.msg)
              .join('；') || '检查 AI文 格式与保真约束',
        };
      }

      ledger.supersede(old.id, r.claim.id, String(args.reason ?? '改写'));
      epoch = chronicle.currentEpoch({ everyDays: epochDays });
      chronicle.append(epoch, {
        claimId: r.claim.id,
        kind: r.claim.kind,
        aiw: r.claim.aiw,
        at: Date.now(),
      });

      return {
        ok: true,
        replaced: String(old.id).slice(0, 8),
        replacedTitle: old.title ?? null,
        id: r.claim.id,
        verdict: r.gate.verdict,
      };
    },
  });

  // ---- 读 ----
  ctx.tools.register({
    name: 'memory_recall',
    description:
      '按问题从 LOOM 取回证据。预算内先给正文，装不下降级成标题，再装不下只给指针。' +
      '返回里既有结构化字段，也有可直接拼进上下文的 rendered 文本。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '当前问题或检索线索' },
        budget: { type: 'number', description: 'token 预算，默认取插件配置' },
      },
      required: ['query'],
    },
    output: OUT,
    async execute(args, exec) {
      const r = recall({
        query: args.query,
        search: (q) => ledger.search(q, { limit: 50, ...scopeFilter(exec?.agent?.id) }),
        budget: Number(args.budget ?? budget),
      });
      // 语义召回：字面检索换一种说法就漏（「没认出来的歌」找不到「未识别片段」）。
      // 本地向量服务在 127.0.0.1:8791，没起或超时就静默退回纯字面，不影响主流程。
      let semantic = [];
      let semanticDown = false;
      // P5.1 语义后端适配：默认 127.0.0.1:8791；可用 config.semanticUrl 或 LOOM_SEMANTIC_URL 换后端。
      // 超时/5xx 重试一次，两次都失败才降级为纯字面。
      try {
        const sr = await semanticSearch({
          query: args.query,
          limit: Number(SHARED.config?.semanticLimit ?? 4),
          min: Number(SHARED.config?.semanticMin ?? 0.35), // CPU 上同一批问句首名 0.4–0.9，0.5 会白白丢一半
          exclude: r.items.map((i) => i.claimId),
          endpoint: SHARED.config?.semanticUrl,
        });
        semantic = sr.hits;
        semanticDown = sr.down;
      } catch {
        semanticDown = true;
        semantic = [];
      }
      // 你问的那句话，就是下次的线索。学在「找得到」的那一次上：
      // 找不到时没有对象可挂，硬编一条就是编造。
      if (learnHintsOn) {
        try {
          // 只学第一名。以前是把这次的问题写进**每一条**返回结果的线索里，
          // 于是「剪得比歌长」这句话被四首不相干的规矩各记了一遍，下一轮
          // 它们又靠「自己身上那句话」挤回前排（实测 0.47 的假重合）。
          // 被取出来的搭子没有资格证明「我靠这句话被找到」。
          for (const it of r.items.slice(0, 1)) {
            // 只有「凭本事找到」的第一名才配学这句问法。分数很低的（靠线索、
            // 靠回声、靠套话撞上的）学进去就成了自我确认：下一轮它凭这句话
            // 又排第一（实测把「我要给你唱首歌」钉在「剪得比歌长」的问题上）。
            if (!(Number(it.score) >= 0.4)) continue;
            const c = ledger.get(it.claimId);
            if (!c) continue;
            const merged = learnHints(c, args.query);
            if (merged) ledger.setHints(c.id, merged);
          }
        } catch (err) {
          hookLog(err, 'learnHints failed');
        }
      }
      // 「被取出来」本身就算用过。以前只有手动 memory_settle 才写 use_count /
      // last_used_at，于是两条依赖它的判断都在说假话：热记忆说「没被 recall 过所以
      // 还该催」，自检说「从没被想起过」——可它明明刚被取出去用过。
      try {
        const now = Date.now();
        for (const it of r.items) {
          const c = ledger.get(it.claimId);
          if (!c) continue;
          ledger.touch(c.id, { useCount: Number(c.useCount ?? 0) + 1, lastUsedAt: now });
        }
      } catch (err) {
        hookLog(err, 'mark recall usage failed');
      }
      // 长文档也进召回：断言只有一句话，真正的答案常常躺在 doc 里（库里 79 篇一直没人查）。
      let docs = [];
      try {
        docs = [];
      } catch (err) {
        hookLog(err, 'searchDocs failed');
        docs = [];
      }
      // 语义命中里混着长文档（id 前缀 doc:）：文档是长文，不该挤掉一句话的结论，
      // 单独列成「相关笔记」，只在分数够高时出现。
      const docHits = semantic.filter((h) => String(h.id || '').startsWith('doc:'));
      // 已经在热块里念过的，不要在下面再念一遍：bge-small 对「具体的东西」
      // 「规矩」这类通用句式打分虚高，实测它把「评论第一句要具体」在
      // 「剪得比歌长怎么知道剪错」这种问句上算成 0.76 顶到最前。
      // 判断方式很笨但可靠：这条正文的前 24 字已经出现在这轮的热块里。
      const hotStr = hotText(exec?.agent?.id) || '';
      const semanticBefore = semantic.length;
      semantic = semantic.filter(
        (h) =>
          !String(h.id || '').startsWith('doc:') &&
          // story 平时不放进语义块（bge-small 对旧事的分数常虚高），但 ≥0.70 的高分例外：
          // 实测 R15「帮我搭自动切歌工具」语义第一名是 story 9df0fa01(0.75)，一刀切藏掉会漏正主。
          (h.kind !== 'story' || Number(h.score) >= 0.7) &&
          !(h.text && hotStr.includes(String(h.text).slice(0, 24)))
      );
      const semanticAfterDedupe = semantic.length;
      // 阈值放到 0.35 是为了别漏真命中，但 0.45–0.55 这一段几乎全是「同主题不同事」：
      // 问录播路径，它给「QQ 语音条走 OneBot」。展示层只留 0.55 以上，最多两条。
      // 必须放在 semBlock 之前筛，否则上面那行注释骗人。
      semantic = semantic.filter((h) => Number(h.score) >= 0.55).slice(0, 2);
      if (docHits.length) {
        docs = docHits
          .filter((h) => Number(h.score) >= 0.45)
          .slice(0, 2)
          .map((h) => {
            const text = String(h.text || '');
            // 文档的 text 是「标题：正文」，标题自己也可能带冒号，所以优先按标题原文切。
            if (h.title && text.startsWith(String(h.title))) {
              const rest = text.slice(String(h.title).length).replace(/^：/, '');
              return { id: h.id, title: String(h.title), body: rest };
            }
            const cut = text.indexOf('：');
            return {
              id: h.id,
              title: h.title || (cut > 0 ? text.slice(0, cut) : text.slice(0, 24)),
              body: cut > 0 ? text.slice(cut + 1) : text,
            };
          });
      }
      const strong = Number(semantic[0]?.score ?? 0) >= 0.55;
      // 语义块什么时候出现：
      // - 字面不足三条时，强的语义命中排在前面（沿用原行为）；
      // - 字面已经凑出三条以上，但语义里有 ≥0.55 的强命中时，仍然把语义块放出来，
      //   只是排在字面之后作补充——真实问句里字面常凑出 3 条噪声，而语义第一名才是对的
      //   （2026-12-14 实测：R11/R15/R21 三题语义第一名正确，却被整块藏掉）。
      // 仍然不把语义顶到足够的字面之前：bge-small 对长中文句子的分数不可靠，
      // 实测「剪得比歌长」这个问句里，它把「评论第一句要具体」算成 0.76 顶在最前面。
      const semFirst = semantic.length > 0 && strong && r.items.length < 3;
      const semShown = semantic.length > 0 && (strong || r.items.length < 3);
      const semBlock = semShown
        ? (semFirst
            ? '**【先看】语义命中（换个说法也对得上）**\n'
            : strong
              ? '**语义命中（换个说法也对得上，排在字面结果之后供对照）**\n'
              : '**语义命中（分数偏低，只作参考）**\n') +
          semantic
            .map((h) => `- ${String(h.text || '').slice(0, 70)}（${Number(h.score).toFixed(2)}）`)
            .join('\n')
        : '';
      // 语义本来是能召到的，但每条都已经在热块里了：说一声，免得你以为库里没这条。
      // 只有「去重后本来就一条不剩」才算都在热记忆里；被分数门槛筛掉是另一回事，
      // 不能拿「已在热块」去解释（那句提示会骗人）。
      const onlyInHot = semanticBefore > 0 && semanticAfterDedupe === 0 && docs.length === 0;
      const docBlock = docs.length
        ? '**相关笔记（长文，库里已存）**\n' +
          docs
            .map(
              (d) =>
                `- ${d.title}（${String(d.body || '')
                  .replace(/\s+/g, ' ')
                  .slice(0, 60)}…）`
            )
            .join('\n')
        : '';
      // P3.3 图扩展：顺着自动连边/手工连边，从字面头部跳 1 步拿最多 2 条邻居，去重后附在最后。
      const graph = [];
      try {
        const seenG = new Set([
          ...r.items.map((i) => String(i.claimId)),
          ...semantic.map((h) => String(h.id || '')),
          ...docs.map((d) => String(d.id || '')),
        ]);
        for (const seed of r.items.slice(0, 2)) {
          for (const nb of ledger.related(seed.claimId, { depth: 1 })) {
            const cid = String(nb.id || '');
            if (!cid || seenG.has(cid)) continue;
            seenG.add(cid);
            const c = ledger.get(cid);
            if (!c || !c.aiw || c.cold) continue;
            graph.push({
              id: cid.slice(0, 8),
              type: nb.type,
              distance: nb.distance,
              text: String(c.aiw).slice(0, 70),
            });
            if (graph.length >= 2) break;
          }
          if (graph.length >= 2) break;
        }
      } catch (err) {
        hookLog(err, 'graph expansion failed');
      }
      const graphBlock = graph.length
        ? '**顺着关系找到的（图扩展）**\n' + graph.map((g) => `- ${g.text}（${g.type}）`).join('\n')
        : '';
      // P3.4 实体扩展：问句里提到的专名（如「微醺」「大肥鱼」）把挂在它名下的旧记忆带出来，
      // 哪怕字面和语义都没直接撞上；最多 2 条、和已有结果去重。
      const entityHits = [];
      try {
        const seenEnt = new Set([
          ...r.items.map((i) => String(i.claimId)),
          ...semantic.map((h) => String(h.id || '')),
          ...docs.map((d) => String(d.id || '')),
          ...graph.map((g) => String(g.id || '')),
        ]);
        for (const ent of ledger.entitiesMentioned(args.query)) {
          for (const c of ledger.claimsOfEntity(ent.name)) {
            const cid = String(c.id || '');
            if (!cid || seenEnt.has(cid) || c.cold) continue;
            seenEnt.add(cid);
            entityHits.push({
              id: cid.slice(0, 8),
              entity: ent.name,
              text: String(c.aiw || '').slice(0, 80),
            });
            if (entityHits.length >= 2) break;
          }
          if (entityHits.length >= 2) break;
        }
      } catch (err) {
        hookLog(err, 'entity expansion failed');
      }
      const entityBlock = entityHits.length
        ? '**提到「' +
          [...new Set(entityHits.map((h) => h.entity))].join('」「') +
          '」的旧记忆**\n' +
          entityHits.map((h) => `- ${h.text}`).join('\n')
        : '';
      const bodyText = render(r, { policy });
      const notes = [];
      if (onlyInHot) notes.push('**（检索到的相关条目都在本轮热记忆里，不重复了）**');
      // 服务挂掉时静默退回字面是对的，但别让「空」看起来像「库里没有」。
      if (semanticDown)
        notes.push('（语义召回这次没跑：本地向量服务没连上，上面的字面结果照样可用）');
      const hotNote = notes.join(' ');
      const baseText = semFirst
        ? semBlock + '\n\n' + bodyText + (docBlock ? '\n\n' + docBlock : '')
        : bodyText + (docBlock ? '\n\n' + docBlock : '') + (semBlock ? '\n\n' + semBlock : '');
      const withGraph =
        baseText +
        (graphBlock ? '\n\n' + graphBlock : '') +
        (entityBlock ? '\n\n' + entityBlock : '');
      const renderedText = hotNote ? withGraph + '\n' + hotNote : withGraph;
      return {
        skipped: r.skipped,
        reason: r.admission?.reason,
        route: r.route?.reason ?? null,
        outline: r.outline?.nodes?.map((n) => n.title) ?? [],
        items: r.items.map((i) => ({ id: i.claimId.slice(0, 8), level: i.level, text: i.text })),
        semantic: semantic.map((h) => ({
          id: String(h.id || '').slice(0, 8),
          score: Number(Number(h.score).toFixed(2)),
          text: String(h.text || '').slice(0, 80),
        })),
        pointers: r.pointers.map((p) => p.title),
        docs: docs.map((d) => ({ id: String(d.id).slice(0, 8), title: d.title })),
        ...(graph.length ? { graph } : {}),
        ...(entityHits.length ? { entityHits } : {}),
        usedTokens: r.usedTokens,
        rendered: renderedText,
      };
    },
  });

  // ---- 结算 ----
  ctx.tools.register({
    name: 'memory_settle',
    description:
      '给这一轮用到的记忆结账：哪些被用到了、结果对不对。' +
      '被用到且正确的涨权，用到但错的降权，没用到的轻微衰减。',
    parameters: {
      type: 'object',
      properties: {
        used: {
          type: 'array',
          items: { type: 'string' },
          description: '被引用的记忆 id（可只给前 8 位）',
        },
        correct: { type: 'boolean', description: '这轮结果是否正确；未知可省略' },
        answer: { type: 'string', description: '模型回答，用于自动归因（与 used 二选一或并用）' },
        items: { type: 'array', items: { type: 'string' }, description: '本轮注入的记忆 id 列表' },
      },
      required: ['used'],
    },
    output: OUT,
    async execute(args, _exec = {}) {
      const ids = [...new Set([...(args.items ?? []), ...(args.used ?? [])])];
      const active = ledger.active();
      const items = ids
        .map((id) => {
          if (!id) return null;
          const claim = ledger.get(id) ?? active.find((c) => c.id.startsWith(id));
          return claim ? { claimId: claim.id, text: claim.aiw } : null;
        })
        .filter(Boolean);

      if (!items.length) return { ok: false, reason: '没有可结算的条目' };

      // used 里只给前缀时，补成全 id
      const usedFull = (args.used ?? []).map(
        (u) => items.find((i) => i.claimId.startsWith(u))?.claimId ?? u
      );
      const answer = args.answer ?? usedFull.map((u) => `[#${u.slice(0, 8)}]`).join(' ');

      const r = settleTurn({ answer, items, ledger, correct: args.correct ?? null });
      return { ok: true, used: r.used.map((u) => u.slice(0, 8)), updated: r.updated.length };
    },
  });

  // ---- 遗忘扫描 ----
  ctx.tools.register({
    name: 'memory_decay',
    description:
      '按时间与使用频次扫描记忆，给出降级建议（keep/summarize/pointerize/archive）。默认只预览。',
    parameters: {
      type: 'object',
      properties: { apply: { type: 'boolean', description: 'true 才真的标 cold' } },
    },
    output: OUT,
    async execute(args = {}, _exec = {}) {
      const r = sweep(ledger, { apply: args.apply === true });
      return { applied: r.applied, counts: r.counts, rows: r.rows.slice(0, 20) };
    },
  });

  // ---- 面板数据：/loom/state 路由 + 首屏种子 ----
  // webServer 不是启动即有：Cordis 文档明确说依赖它的注册要"服务就绪时"才发生。
  // 所以用 ctx.inject 等它，而不是在 apply 里 get() 一次（那样拿到 undefined，静默失败）。
  //
  // 读取成本必须和「打开面板」这件事相称。原来这里每次都要：
  // hydrate 全部 active 条目、把 6.7MB 档案解密 3 遍、再全链重算一遍 —— 一次 100ms+。
  // 现在换成 O(1) 或增量，理由分别是：
  //   · 总数/分类   → SQL 聚合，不把正文搬进内存（ledger.stats）
  //   · 档案规模   → 读 meta 锚点里的计数（chronicle.stats），不解密
  //   · 最近消息   → 只解密尾部若干条，并按文件大小缓存（chronicle.tail）
  //   · 链状态     → 只算上次验过之后的增量（chronicle.verifyFast）

  // 「最近消息」缓存：键是文件大小 —— 没新写入就直接复用，不必再读尾部
  const recentCache = createRecentCache();

  const snapshotForPanel = () =>
    buildPanelState({
      ledger,
      chronicle,
      epoch,
      hot: hotNow(),
      recent: recentMessages({ chronicle, epoch, cache: recentCache, want: 30 }),
      config: {
        budget,
        hot: config.hot !== false,
        hotBytes,
        protocol: config.protocol !== false,
        autoCapture: config.autoCapture !== false,
        autoCaptureLevel,
        epochDays,
        render: policy,
        scope: config.scope === 'workspace' ? 'workspace' : 'global',
        memoryScope: isolateAll ? 'session' : 'shared',
        isolatedSessions: [...isolatedSet],
        // 面板要显示「当前真正用哪个库」：配置里可能是空串（用默认位置），
        // 直接回显空串的话，用户看不出到底落在哪，换路径时也没有对照。
        dbPath: String(config.dbPath ?? ''),
        dbPathEffective: dbPath,
      },
    });

  // 面板快照挂到「当前实例」上：首屏种子和路由都经由它取，重载后自动指向新实例
  myLive.snapshot = snapshotForPanel;

  const mountedRoutes = [];

  const mountPanelData = (scope) => {
    // 跨源 POST 会先发预检；allow-headers 少一个 content-type，浏览器就直接拒绝。
    const CORS_JSON = {
      'access-control-allow-origin': '*',
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    };
    const CORS_PREFLIGHT = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      // 少一个自定义头，浏览器就直接拒发真正的请求（预检失败 = Failed to fetch）
      'access-control-allow-headers': 'content-type, x-loom-token',
      'access-control-max-age': '600',
    };
    // Cordis 的服务代理对未 inject 的属性访问会抛错，所以每条路都单独兜
    const resolveWeb = (from) => {
      let got;
      try {
        got = from?.webServer;
      } catch {
        got = undefined;
      }
      if (!got) {
        try {
          got = typeof from?.get === 'function' ? from.get('webServer') : undefined;
        } catch {
          got = undefined;
        }
      }
      return got;
    };
    // ctx.inject 给的子上下文若取不到服务，退回插件自身的 ctx 再试一次
    const web = resolveWeb(scope) ?? resolveWeb(ctx);
    if (!web?.register) return;

    // 宿主自己的 origin：同源请求（面板、地址栏、curl）直接放行，不需要令牌
    const ownOrigin = (() => {
      try {
        return typeof web.getOrigin === 'function' ? String(web.getOrigin() ?? '') : '';
      } catch {
        return '';
      }
    })();

    /**
     * 两个 origin 是不是同一台机器上的同一个服务。
     * 环回地址（127.0.0.1 / localhost / [::1] / 0.0.0.0）互相等价，端口必须一致。
     */
    const sameOrigin = (a, b) => {
      if (!a || !b) return false;
      if (a === b) return true;
      try {
        const ua = new URL(a);
        const ub = new URL(b);
        if (ua.protocol !== ub.protocol) return false;
        if (ua.port !== ub.port) return false;
        return LOOPBACK.has(ua.hostname) && LOOPBACK.has(ub.hostname);
      } catch {
        return false;
      }
    };

    /**
     * 访问门禁。所有路由共用这一个判断（在 dispatch 里），不各写一遍。
     *
     * 为什么必须有：这些路由能读全量记忆、能改配置、能删、能导入 ——
     * 而它们是本机 HTTP 端口上的，任何网页都能 fetch 到。
     * CORS 只决定「能不能读响应」，挡不住「请求已经执行」：
     *   POST /loom/forget 是简单请求之外的 JSON POST，会先预检，
     *   但预检我们自己发了 allow-origin: * —— 等于自己把门开开。
     *
     * 放行条件（满足其一）：
     *   1. 带对令牌（面板从页面里拿；跨源页面读不到宿主 HTML，拿不到）
     *   2. 没有 Origin 头（curl、服务端调用；跨源 fetch 一定带 Origin）
     *   3. Origin 就是宿主自己（同源页面）
     *   4. Origin 是桌面壳的自定义协议（dsh-app://app，见 isShellOrigin）
     * OPTIONS 直接放行：预检不带自定义头，真正的请求还会再过一次这里。
     */
    const denied = (req) => {
      if (req?.method === 'OPTIONS') return null;
      let url;
      try {
        url = new URL(req?.url ?? '/', 'http://localhost');
      } catch {
        return 'bad-url';
      }
      const token = req?.headers?.['x-loom-token'] || url.searchParams.get('t');
      if (token && token === SHARED.token) return null;
      const origin = req?.headers?.origin;
      if (!origin) return null;
      // 桌面壳（dsh-app://app）：宿主自己的界面，永远是"跨源"，也永远拿不到
      // 注入的令牌 —— 不放行就等于面板全废。理由见 isShellOrigin。
      if (isShellOrigin(origin)) return null;
      // 同源判定。127.0.0.1 / localhost / [::1] 是同一台机器的三种写法：
      // 页面从 localhost:2277 打开、宿主自认 127.0.0.1:2277，按字符串比就
      // 判成跨源 —— 面板每个 POST 都 403（真踩过）。所以按 host+port 比，
      // 环回地址互相等价；再用请求自己的 Host 头兜底（getOrigin 拿不到时）。
      if (sameOrigin(origin, ownOrigin)) return null;
      const hostHeader = String(req?.headers?.host ?? '');
      if (hostHeader && sameOrigin(origin, 'http://' + hostHeader)) return null;
      return 'cross-origin';
    };

    // 逐条注册：一条失败不该带走其余，而且失败必须留痕
    // （之前整块 try 包住 8 条 register，任何一条抛错其余全部静默失踪）
    //
    // 每条路在本进程里只向 webServer 注册一次，之后重载只替换 handler：
    //   - 不然每次重载都撞 "duplicate exact route"，而且被拒的是新实例，
    //     浏览器那边一直连着上一代实例 → 请求空响应
    //   - 分发时取 SHARED.routes 里的当前 handler，所以路由永远服务最新实例
    //   - 已注册的路由不重复注册，只更新 SHARED.routes 里那一项
    const safeRegister = (spec) => {
      const p = spec.path;
      SHARED.routes.set(p, spec.handler);
      mountedRoutes.push(p);

      const dispatch = async (req, res) => {
        const handler = SHARED.routes.get(p);
        // 插件被卸载/正在重载：给一个能看懂的答案，别让浏览器等到超时
        const bail = (code, error, errid) => {
          try {
            if (!res.headersSent) res.writeHead(code, CORS_JSON);
            res.end(JSON.stringify({ ok: false, code: errid, error }));
          } catch {}
        };
        if (!SHARED.live) return bail(503, 'loom 插件已停用或正在重载，稍后再试', ERR.notReady);
        const blocked = denied(req);
        if (blocked) {
          // 403 是「看不清现场就没法修」的那类故障：把 origin / host / 有没有
          // 令牌一起写进日志，下次再被拦就能直接判断是哪种跨源
          const origin = req?.headers?.origin ?? '无';
          const key = `${blocked} ${req?.method ?? '?'} ${String(req?.url ?? '').split('?')[0]} ${origin}`;
          const d = shouldLogDenial(key);
          if (d.log) {
            hookLog(
              new Error(
                `denied(${blocked}) ${req?.method ?? '?'} ${String(req?.url ?? '')}` +
                  ` origin=${origin} host=${req?.headers?.host ?? '无'}` +
                  ` token=${req?.headers?.['x-loom-token'] ? '有' : '无'}` +
                  (d.repeat ? `（前 ${DENY_WINDOW_MS / 1000} 秒内同类已抑制 ${d.repeat} 次）` : '')
              ),
              'route denied'
            );
          }
          return bail(
            403,
            `拒绝访问：跨源请求（origin=${origin}）没有携带 x-loom-token`,
            ERR.crossOrigin
          );
        }
        if (typeof handler !== 'function') return bail(503, 'loom 路由还没有就绪', ERR.notReady);
        try {
          return await handler(req, res);
        } catch (err) {
          // handler 自己没兜住的异常，绝不能变成"空响应"（浏览器只会报 ERR_EMPTY_RESPONSE）
          hookLog(err, `route crashed: ${p}`);
          return bail(500, String(err?.message ?? err), ERR.internal);
        }
      };

      try {
        web.register({ ...spec, handler: dispatch });
      } catch (err) {
        // "已存在"不是失败：那一定是上一代实例挂的同一个 dispatch，
        // 它也走 SHARED.routes，功能完全等价，安静复用即可。
        // 不预先记账（宿主的服务代理每次 apply 都是新对象，记不住），
        // 而是每次都试注册、把 duplicate 当成功——万一 webServer 真被重建，也能自动补挂。
        if (!String(err?.message ?? err).includes('duplicate exact route')) {
          hookLog(err, `route failed: ${p}`);
        }
      }
    };
    // 设置写入：面板表单 -> 宿主 configEditor 持久化
    safeRegister({
      kind: 'exact',
      path: '/loom/config',
      handler: async (req, res) => {
        const cors = CORS_JSON;
        if (req?.method === 'OPTIONS') {
          res.writeHead(204, CORS_PREFLIGHT);
          res.end();
          return;
        }
        const reply = (code, obj) => {
          res.writeHead(code, cors);
          res.end(JSON.stringify(obj));
        };
        try {
          const body = await readJson(req, BODY_LIMITS.json);
          const key = String(body.key ?? '');
          // 白名单以 SETTING_SPECS 为唯一来源：加一个设置项只改那张表
          if (!SETTING_SPECS[key])
            return reply(400, {
              ok: false,
              code: ERR.unknownSetting,
              error: '不可设置的键：' + key,
            });

          const value = body.value;
          // 校验放在写之前，并且校验的是「当前配置 + 本次改动」后的整份配置：
          // 一项不合规就整次拒绝，磁盘上那份能用的配置原样保留。
          // 顺序有意放在「找 configEditor」之前：入参不合法的请求，
          // 该回 400（请求的错），而不是 503（宿主的错）。
          const pre = normalizeSetting(key, value);
          if (!pre.ok) return reply(400, { ok: false, code: ERR.badArgument, error: pre.error });

          const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined;
          if (!editor?.edit || !editor?.entries)
            return reply(503, {
              ok: false,
              code: ERR.unavailable,
              error: '本宿主没有 configEditor',
            });

          const list = editor.entries();
          const entry =
            list.find((e) => e?.options?.id === 'loom-memory') ??
            list.find((e) => e?.id === 'loom-memory') ??
            list.find((e) => e?.name === 'loom-memory');
          if (!entry)
            return reply(404, {
              ok: false,
              code: ERR.notFound,
              error: '找不到 loom-memory 这一行配置',
            });

          let applied = null;
          try {
            await editor.edit(entry, (current) => {
              const check = validateChange(current, key, pre.value);
              // 在 updater 里抛，等于「还没落盘就中止」——不会写出半份配置
              if (!check.ok) throw Object.assign(new Error(check.error), { invalidSetting: true });
              applied = check;
              // 整份写回：顺手把配置里历史遗留的坏值剔掉，回退到默认
              return check.merged;
            });
          } catch (e) {
            if (e?.invalidSetting)
              return reply(400, {
                ok: false,
                code: ERR.badArgument,
                error: String(e.message),
              });
            // 宿主重载插件时的告警（别的插件重复注册之类）会当成异常抛出来。
            // 配置已经写进文件了，重载没走完不等于保存失败 —— 报成失败会让人
            // 反复点保存，而真正该做的是重启。分开说清楚。
            const msg = String(e?.message ?? e);
            if (/did not activate|^dsh:\s*warning/i.test(msg)) {
              hookLog(e, 'config saved but reload incomplete');
              return reply(200, {
                ok: true,
                partial: true,
                key,
                value: pre.value,
                note: '已保存到配置文件；宿主重载没走完，新值要等重启 DSH 后才生效',
                detail: msg.split('\n').slice(0, 4).join(' / '),
              });
            }
            throw e;
          }

          const dropped = applied?.dropped ?? [];
          if (dropped.length) {
            hookLog(
              new Error(
                `config 里这些键不合规，已回退默认：${dropped.map((d) => d.key).join(', ')}`
              ),
              'config pruned'
            );
          }
          return reply(200, {
            ok: true,
            key,
            value: applied?.value ?? pre.value,
            note: dropped.length
              ? `已保存；顺手修正了 ${dropped.length} 个不合规的旧值（${dropped.map((d) => d.key).join(', ')}）`
              : '已保存；部分设置需要重启或刷新页面生效',
          });
        } catch (e) {
          return replyError(res, cors, e);
        }
      },
    });

    // 写操作统一入口：/loom/forget、/loom/doc-save、/loom/import
    // 读取统一走模块级 readJson/readBody（带 body 上限），这里不再各自实现。

    safeRegister({
      kind: 'exact',
      path: '/loom/forget',
      handler: async (req, res) => {
        const cors = CORS_JSON;
        if (req?.method === 'OPTIONS') {
          res.writeHead(204, CORS_PREFLIGHT);
          res.end();
          return;
        }
        const reply = (code, obj) => {
          res.writeHead(code, cors);
          res.end(JSON.stringify(obj));
        };
        try {
          const body = await readJson(req, BODY_LIMITS.json);
          const key = String(body.id ?? '').trim();
          if (!key) return reply(400, { ok: false, code: ERR.badArgument, error: '缺少 id' });
          const claim = ledger.get(key) ?? ledger.active().find((c) => c.id.startsWith(key));
          if (!claim) return reply(404, { ok: false, code: ERR.notFound, error: '找不到这条记忆' });
          ledger.supersede(claim.id, null, body.reason ?? '面板删除');
          for (const d of ledger.docsByBody(claim.body)) ledger.setDocCold(d.id, true);
          chronicle.append(epoch, {
            forget: claim.id,
            reason: body.reason ?? '面板删除',
            at: Date.now(),
          });
          return reply(200, { ok: true, id: claim.id.slice(0, 8) });
        } catch (e) {
          return replyError(res, cors, e);
        }
      },
    });

    safeRegister({
      kind: 'exact',
      path: '/loom/doc-save',
      handler: async (req, res) => {
        const cors = CORS_JSON;
        if (req?.method === 'OPTIONS') {
          res.writeHead(204, CORS_PREFLIGHT);
          res.end();
          return;
        }
        const reply = (code, obj) => {
          res.writeHead(code, cors);
          res.end(JSON.stringify(obj));
        };
        try {
          const body = await readJson(req, BODY_LIMITS.json);
          const title = String(body.title ?? '').trim();
          const docText = String(body.body ?? '');
          if (!title)
            return reply(400, { ok: false, code: ERR.badArgument, error: '标题不能为空' });
          if (!docText.trim())
            return reply(400, { ok: false, code: ERR.badArgument, error: '正文不能为空' });
          const doc = ledger.putDoc({
            id: body.id || undefined,
            title,
            body: docText,
            tags: body.tags ?? '',
          });
          chronicle.append(epoch, { doc: doc.id, title: doc.title, at: Date.now() });
          return reply(200, { ok: true, id: doc.id, title: doc.title, chars: doc.body.length });
        } catch (e) {
          return replyError(res, cors, e);
        }
      },
    });

    safeRegister({
      kind: 'exact',
      path: '/loom/import',
      handler: async (req, res) => {
        const cors = CORS_JSON;
        if (req?.method === 'OPTIONS') {
          res.writeHead(204, CORS_PREFLIGHT);
          res.end();
          return;
        }
        const reply = (code, obj) => {
          res.writeHead(code, cors);
          res.end(JSON.stringify(obj));
        };
        try {
          const raw = await readBody(req, BODY_LIMITS.import);
          if (!raw.length) return reply(400, { ok: false, code: ERR.badArgument, error: '空文件' });
          const counts = importBundle(ledger, zipToBundle(raw));
          return reply(200, { ok: true, counts });
        } catch (e) {
          // 体积超限/JSON 坏掉是 HttpError，要原样回 413/400；其余当压缩包坏了解释
          if (e instanceof HttpError) return replyError(res, cors, e);
          return reply(400, {
            ok: false,
            code: ERR.badArchive,
            error: String(e?.message ?? e),
          });
        }
      },
    });

    // 文档详情：/loom/doc?id=xxx（含历史版本）
    safeRegister({
      kind: 'exact',
      path: '/loom/doc',
      handler: async (req, res) => {
        const cors = CORS_JSON;
        try {
          const url = new URL(req?.url ?? '/', 'http://localhost');
          const id = String(url.searchParams.get('id') ?? '').trim();
          if (!id) {
            res.writeHead(400, cors);
            res.end(JSON.stringify({ ok: false, code: ERR.badArgument, error: '缺少 id' }));
            return;
          }
          const doc = ledger.getDoc(id);
          if (!doc) {
            res.writeHead(404, cors);
            res.end(JSON.stringify({ ok: false, code: ERR.notFound, error: '找不到这篇文档' }));
            return;
          }
          const revs = (ledger.docRevisions?.(id) ?? []).map((r) => ({
            rev: r.rev,
            at: r.at,
            title: r.title,
            body: String(r.body ?? '').slice(0, 4000),
          }));
          res.writeHead(200, cors);
          res.end(
            JSON.stringify({
              ok: true,
              doc: {
                id: doc.id,
                title: doc.title,
                body: doc.body,
                tags: doc.tags,
                updatedAt: doc.updated_at,
              },
              revs,
            })
          );
        } catch (e) {
          res.writeHead(500, cors);
          res.end(
            JSON.stringify({ ok: false, code: ERR.internal, error: String(e?.message ?? e) })
          );
        }
      },
    });

    // 打包下载：/loom/export.zip
    safeRegister({
      kind: 'exact',
      path: '/loom/export.zip',
      handler: async (req, res) => {
        try {
          const zip = bundleToZip(exportBundle(ledger));
          res.writeHead(200, {
            'content-type': 'application/zip',
            'content-disposition': 'attachment; filename="loom-memory.zip"',
            'access-control-allow-origin': '*',
            'cache-control': 'no-store',
          });
          res.end(zip);
        } catch (e) {
          res.writeHead(500, {
            'content-type': 'application/json',
            'access-control-allow-origin': '*',
          });
          res.end(
            JSON.stringify({ ok: false, code: ERR.internal, error: String(e?.message ?? e) })
          );
        }
      },
    });

    // 原文检索：/loom/archive?q=关键词
    safeRegister({
      kind: 'exact',
      path: '/loom/archive',
      handler: async (req, res) => {
        const cors = CORS_JSON;
        try {
          const url = new URL(req?.url ?? '/', 'http://localhost');
          const q = String(url.searchParams.get('q') ?? '').trim();
          const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 200);
          // 默认只看对话（user/assistant）；要工具输出显式传 roles=user,assistant,tool
          const rolesParam = String(url.searchParams.get('roles') ?? 'user,assistant');
          const sessionFilter = String(url.searchParams.get('session') ?? '').trim() || null;
          const roles = new Set(
            rolesParam
              .split(',')
              .map((r) => r.trim())
              .filter(Boolean)
          );
          const hits = [];
          for (const e of chronicle.epochs()) {
            if (e.destroyed) continue;
            let events = [];
            try {
              events = chronicle.read(e.id);
            } catch {
              continue;
            }
            for (const ev of events) {
              const m = ev?.event;
              if (m?.kind !== 'msg') continue;
              if (sessionFilter && m.session && m.session !== sessionFilter) continue;
              if (roles.size && !roles.has(m.role)) continue;
              if (q && !String(m.text ?? '').includes(q)) continue;
              hits.push({ role: m.role, text: String(m.text ?? '').slice(0, 500), at: m.at });
              if (hits.length >= limit) break;
            }
            if (hits.length >= limit) break;
          }
          res.writeHead(200, cors);
          res.end(JSON.stringify({ ok: true, q, total: hits.length, hits }));
        } catch (e) {
          res.writeHead(500, cors);
          res.end(
            JSON.stringify({ ok: false, code: ERR.internal, error: String(e?.message ?? e) })
          );
        }
      },
    });

    // ---- 对话列表：给「把某个对话设成独立记忆」那个下拉框用 ----
    // 优先问宿主的 sessionQuery（有真标题），拿不到就退回归档里见过的会话 id。
    // 退路很重要：精简组合里没有 sessionQuery，面板不该因此打不开。
    const listConversations = async () => {
      const counts = new Map();
      const firstText = new Map();
      try {
        for (const e of chronicle.epochs()) {
          if (e.destroyed) continue;
          let events = [];
          try {
            events = chronicle.read(e.id);
          } catch {
            continue;
          }
          for (const ev of events) {
            const m = ev?.event;
            if (m?.kind !== 'msg' || !m.session) continue;
            const k = String(m.session);
            counts.set(k, (counts.get(k) || 0) + 1);
            if (m.role === 'user' && !firstText.has(k)) firstText.set(k, String(m.text ?? ''));
          }
        }
      } catch (err) {
        hookLog(err, 'archive scan failed');
      }

      let rows = [];
      let source = 'archive';
      try {
        const sq = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
        if (sq?.listSessions) {
          const records = (await sq.listSessions()) || [];
          source = 'sessionQuery';
          // 子代理会话是实现细节，不进给人选的列表
          const roots = records.filter(
            (r) => r?.header?.id && !r.header.parentSession && r.header.origin !== 'subagent'
          );
          const titles = new Map();
          try {
            if (sq.readTitleSnapshots && roots.length) {
              const got = await sq.readTitleSnapshots(roots.map((r) => r.header.id));
              for (const one of got || []) {
                const t = one?.status === 'fulfilled' ? one.value?.title?.title : '';
                if (t) titles.set(String(one.sessionId), String(t));
              }
            }
          } catch (err) {
            hookLog(err, 'readTitleSnapshots failed');
          }
          rows = roots.map((r) => {
            const id = String(r.header.id);
            return {
              id,
              title: titles.get(id) || '',
              createdAt: Number(r.header.createdAt ?? 0),
              cwd: r.header.cwd ?? '',
              live: !!r.live,
              messages: counts.get(id) || 0,
            };
          });
        }
      } catch (err) {
        hookLog(err, 'sessionQuery unavailable, falling back to archive');
      }

      if (!rows.length) {
        rows = [...counts.keys()].map((id) => ({
          id,
          title: '',
          createdAt: 0,
          cwd: '',
          live: false,
          messages: counts.get(id) || 0,
        }));
      }

      for (const r of rows) {
        if (!r.title) {
          const t = String(firstText.get(r.id) ?? '')
            .replace(/\s+/g, ' ')
            .trim();
          r.title = t ? (t.length > 20 ? t.slice(0, 20) + '…' : t) : '未命名对话';
        }
        r.isolated = isIsolated(r.id);
        r.short = r.id.slice(0, 8);
      }
      return {
        source,
        sessions: rows
          // 保留：在线会话、归档里有消息的会话、以及被划成「独立记忆」的会话。
          // 第三条是为了让人能把它从名单里取出来——离线且没归档过消息的独立会话，
          // 一旦被这里的 liveness 过滤掉，面板上就再也选不到它，等于单向门。
          .filter((r) => r.isolated || r.live || r.messages > 0)
          .sort(
            (a, b) =>
              (b.live ? 1 : 0) - (a.live ? 1 : 0) ||
              b.createdAt - a.createdAt ||
              b.messages - a.messages
          )
          .slice(0, 80),
      };
    };

    const CONFIG_ENTRY = (editor) => {
      const list = editor.entries();
      return (
        list.find((e) => e?.options?.id === 'loom-memory') ??
        list.find((e) => e?.id === 'loom-memory') ??
        list.find((e) => e?.name === 'loom-memory')
      );
    };

    safeRegister({
      kind: 'exact',
      path: '/loom/sessions',
      handler: async (req, res) => {
        const cors = CORS_JSON;
        if (req?.method === 'OPTIONS') {
          res.writeHead(204, CORS_PREFLIGHT);
          res.end();
          return;
        }
        try {
          const data = await listConversations();
          res.writeHead(200, cors);
          res.end(JSON.stringify({ ok: true, ...data }));
        } catch (e) {
          res.writeHead(500, cors);
          res.end(
            JSON.stringify({ ok: false, code: ERR.internal, error: String(e?.message ?? e) })
          );
        }
      },
    });

    // 把一个会话加进/移出「独立记忆」名单。
    // 走 configEditor 的 read-modify-write，不做前端算全量数组再覆盖——那是竞态。
    safeRegister({
      kind: 'exact',
      path: '/loom/isolate',
      handler: async (req, res) => {
        const cors = CORS_JSON;
        if (req?.method === 'OPTIONS') {
          res.writeHead(204, CORS_PREFLIGHT);
          res.end();
          return;
        }
        const reply = (code, obj) => {
          res.writeHead(code, cors);
          res.end(JSON.stringify(obj));
        };
        try {
          const body = await readJson(req, BODY_LIMITS.json);
          const id = String(body.id ?? '').trim();
          const on = body.isolated !== false;
          if (!id) return reply(400, { ok: false, code: ERR.badArgument, error: '缺少会话 id' });

          const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined;
          if (!editor?.edit || !editor?.entries)
            return reply(503, {
              ok: false,
              code: ERR.unavailable,
              error: '本宿主没有 configEditor',
            });
          const entry = CONFIG_ENTRY(editor);
          if (!entry)
            return reply(404, {
              ok: false,
              code: ERR.notFound,
              error: '找不到 loom-memory 这一行配置',
            });

          let next = [];
          await editor.edit(entry, (current) => {
            const set = new Set(
              (Array.isArray(current.isolatedSessions) ? current.isolatedSessions : [])
                .map(String)
                .filter(Boolean)
            );
            if (on) set.add(id);
            else set.delete(id);
            next = [...set];
            return { ...current, isolatedSessions: next };
          });
          // 本次 apply 内部的缓存也要立刻跟着变，否则要等重启才生效
          if (on) isolatedSet.add(id);
          else isolatedSet.delete(id);
          return reply(200, {
            ok: true,
            id,
            isolated: on,
            isolatedSessions: next,
            note: '已保存；新的召回与注入立即按新范围走',
          });
        } catch (e) {
          return replyError(res, cors, e);
        }
      },
    });

    safeRegister({
      kind: 'exact',
      path: '/loom/state',
      handler: async (req, res) => {
        // 页面可能来自 dsh-app:// 这类自定义协议，属于跨源：要显式允许
        if (req?.method === 'OPTIONS') {
          res.writeHead(204, {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, OPTIONS',
            'access-control-max-age': '600',
          });
          res.end();
          return;
        }
        try {
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
          });
          res.end(JSON.stringify(snapshotForPanel()));
        } catch (e) {
          res.writeHead(500, { 'content-type': 'application/json' });

          res.end(JSON.stringify({ ok: false, code: ERR.internal, error: e.message }));
        }
      },
    });

    // 自检端点：出问题时先看这里，不必再让用户手动 cat 日志。
    // 只读、便宜（全是 O(1) 计数与增量验链），并且**不放任何秘密**：
    // 令牌只说「有」，档案只说「多少条、链对不对」。
    safeRegister({
      kind: 'exact',
      path: '/loom/diagnostics',
      handler: async (req, res) => {
        try {
          const payload = buildDiagnostics({
            dbPath,
            epoch,
            chronicle,
            ledger,
            config,
            gate: {
              // 令牌本身绝不外泄：只说在不在
              tokenSet: typeof SHARED.token === 'string' && SHARED.token.length >= 16,
              ownOrigin,
              shellOrigins: ['dsh-app://app'],
              deniedDistinct: SHARED.denySeen.size,
            },
          });
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
          });
          res.end(JSON.stringify(payload));
        } catch (e) {
          replyError(res, { 'access-control-allow-origin': '*' }, e);
        }
      },
    });

    // 首屏种子：路由万一被鉴权挡住，面板也先有数据可看
    // 同一个理由：只装一次，取当前实例的快照（否则每次重载都往 </head> 里多插一段）
    if (typeof web.tapIndex === 'function' && !SHARED.seedInstalled) {
      SHARED.seedInstalled = true;
      web.tapIndex((html) => {
        let json = '{}';
        try {
          const snap = SHARED.live?.snapshot?.();
          if (snap) json = JSON.stringify(snap).replace(/</g, '\\u003c');
        } catch (err) {
          // 快照失败只影响首屏预填，面板会自己再拉一次 /loom/state；但不能悄无声息，
          // 否则「首屏一直是空的」会被误当成前端 bug。
          SHARED.log?.(err, 'seed snapshot failed');
        }
        const tag = `<script>window.__LOOM_SEED__=${json};window.__LOOM_TOKEN__=${JSON.stringify(SHARED.token)};</script></head>`;
        return html.includes('</head>') ? html.replace('</head>', tag) : html + tag;
      });
    }
  };

  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (inner) => mountPanelData(inner));
    } else {
      mountPanelData(ctx);
    }
  } catch {
    // 没有 webServer 就不提供面板数据，工具照常可用
  }

  // ---- 斜杠命令：不开界面也能查 ----
  ctx.effect(() => {
    let dispose = () => {};
    try {
      const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined;
      if (commands?.register) {
        dispose = commands.register({
          name: 'loom',
          description: 'LOOM 记忆：stats / outline / verify / hot / search',
          input: { hint: 'stats | outline | verify | hot | search <关键词>' },
          handler: (invocation) =>
            runLoomCommand(invocation?.rawInput ?? '', {
              ledger,
              hot: hotNow,
              verify: () => {
                const rows = chronicle.epochs().map((e) => {
                  if (e.destroyed) return { ok: true, events: 0, destroyed: true };
                  const v = chronicle.verify(e.id);
                  // 读不出来（密钥没了 / 文件坏了）不能当成「这个 epoch 是空的」：
                  // 以前这里吞掉异常填 0，于是整份档案解不开也报 ok:true、events:0，
                  // 看似一切正常，其实一条都读不出来。
                  let n = 0;
                  /** @type {string|null} */
                  let readError = null;
                  try {
                    n = chronicle.read(e.id).length;
                  } catch (readErr) {
                    readError = String(/** @type {any} */ (readErr)?.message ?? readErr);
                    SHARED.log?.(readErr, `chronicle.read(${e.id}) in memory_verify`);
                  }
                  const row = { ok: v.ok && readError === null, events: n };
                  return readError === null ? row : { ...row, error: readError };
                });
                return {
                  ok: rows.every((r) => r.ok),
                  epochs: rows.length,
                  events: rows.reduce((n, r) => n + r.events, 0),
                  failed: rows.filter((r) => !r.ok).length,
                  current: epoch,
                };
              },
            }),
        });
      }
    } catch {
      // 命令注册失败不影响工具
    }
    return dispose;
  });

  // ---- 关系边 ----
  ctx.tools.register({
    name: 'memory_link',
    description: '给两条记忆连一条边（temporal/semantic/causal/entity）。关系本身也是记忆。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '起点 id（可给前 8 位）' },
        to: { type: 'string', description: '终点 id（可给前 8 位）' },
        type: { type: 'string', description: 'temporal | semantic | causal | entity' },
        validDays: {
          type: 'number',
          description: '可选：这条关系有效多少天（到期后 related 不再遍历，历史仍留在表里）',
        },
      },
      required: ['from', 'to'],
    },
    output: OUT,
    async execute(args, _exec = {}) {
      const a = ledger.get(args.from) ?? ledger.active().find((c) => c.id.startsWith(args.from));
      const b = ledger.get(args.to) ?? ledger.active().find((c) => c.id.startsWith(args.to));
      if (!a || !b) return { ok: false, reason: '端点不存在' };
      const now = Date.now();
      const validTo = Number(args.validDays) > 0 ? now + Number(args.validDays) * 86_400_000 : null;
      const e = ledger.link(a.id, b.id, {
        type: args.type ?? 'semantic',
        now,
        validFrom: now,
        validTo,
      });
      return {
        ok: true,
        from: a.id.slice(0, 8),
        to: b.id.slice(0, 8),
        type: e.type,
        validFrom: e.validFrom,
        validTo: e.validTo,
      };
    },
  });

  ctx.tools.register({
    name: 'memory_related',
    description: '顺着边找相邻的记忆（BFS），返回距离与类型。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '起点 id（可给前 8 位）' },
        depth: { type: 'number', description: '深度，默认 1' },
        type: { type: 'string', description: '只看某类边' },
      },
      required: ['id'],
    },
    output: OUT,
    async execute(args, _exec = {}) {
      const c = ledger.get(args.id) ?? ledger.active().find((x) => x.id.startsWith(args.id));
      if (!c) return { ok: false, reason: '找不到这条记忆' };
      const rows = ledger.related(c.id, { depth: Number(args.depth ?? 1), type: args.type });
      return { ok: true, from: c.id.slice(0, 8), found: rows.length, related: rows };
    },
  });

  // ---- 原样捕获（不会拒绝） ----
  ctx.tools.register({
    name: 'memory_note',
    description:
      '把用户一句话原样收下：先存成文档，短的话再顺手提炼成一条记忆。' +
      '与 memory_write 的区别是它**不会拒绝**——格式不对、太长都只是不进 claim，文档一定留下。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '用户原话，可以带「记住」这类指令词' },
        kind: { type: 'string', description: '强制指定类型，省略则按内容猜' },
        title: { type: 'string', description: '文档标题，省略取前 16 字' },
      },
      required: ['text'],
    },
    output: OUT,
    async execute(args, exec = {}) {
      const intent = detectIntent(args.text);
      const content = stripCue(args.text) || String(args.text ?? '');
      const kind = args.kind ?? intent.kind;

      const doc = ledger.putDoc({
        title: args.title ?? makeTitle(content, { max: 24 }),
        body: content,
        tags: kind,
      });
      chronicle.append(epoch, { doc: doc.id, title: doc.title, at: Date.now() });

      let claimId = null;
      let rejected = null;
      /** @type {string|null} */
      let why = null;
      const r = ingest({
        line: content,
        body: content,
        kind,
        epochId: 'ep-live',
        ledger,
        title: makeTitle(content),
        source: { eventId: '#会话' },
        // 会话 id 必须带上：不带就是 session_id=NULL，而过滤条件是
        // 「session_id 为空 或 等于本会话」——不带等于把这条记忆发给所有窗口。
        // 之前这里漏了，memory_write 却带了，于是同一天写的两条记忆，
        // 一条只在本会话可见、一条全窗口可见，看起来像"记忆自己乱跑"。
        sessionId: exec?.agent?.id ?? null,
      });
      if (r.ok) {
        claimId = r.claim.id;
        epoch = chronicle.currentEpoch({ everyDays: epochDays });
        chronicle.append(epoch, { claimId, kind, aiw: r.claim.aiw, at: Date.now() });
      } else {
        rejected = r.gate.verdict;
        // 光说「被拒了」等于没说：把第一条具体原因带出来，才知道要不要改写、怎么改。
        // 文档已经存下了，这里丢掉的只是那一条短断言。
        const first = (r.gate.issues ?? []).find((i) => i.level === 'ERROR' || i.level === 'WARN');
        why = first
          ? `${first.level} ${first.code ?? ''} ${first.msg ?? ''}`.replace(/\s+/g, ' ').trim()
          : null;
      }

      return {
        ok: true,
        docId: doc.id,
        claimId: claimId ? claimId.slice(0, 8) : null,
        kind,
        due: intent.due,
        rejected,
        ...(why ? { rejectedWhy: why } : {}),
      };
    },
  });

  // ---- 项目文档 ----
  ctx.tools.register({
    name: 'memory_doc_write',
    description:
      '写一篇项目文档（长文，不受 AI文 短断言限制）。同标题视为同一篇，会更新而不是堆叠。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '文档标题（也是身份）' },
        body: { type: 'string', description: '正文，可以很长' },
        tags: { type: 'string', description: '逗号分隔的标签，可省略' },
      },
      required: ['title', 'body'],
    },
    output: OUT,
    async execute(args, _exec = {}) {
      const d = ledger.putDoc({ title: args.title, body: args.body, tags: args.tags ?? '' });
      chronicle.append(epoch, { doc: d.id, title: d.title, at: Date.now() });
      return { ok: true, id: d.id, title: d.title, chars: d.body.length };
    },
  });

  ctx.tools.register({
    name: 'memory_doc_search',
    description: '在项目文档里检索（bigram + bm25），返回标题与正文片段。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词' },
        limit: { type: 'number', description: '默认 5' },
      },
      required: ['query'],
    },
    output: OUT,
    async execute(args, _exec = {}) {
      const hits = ledger.searchDocs(args.query, { limit: Number(args.limit ?? 5) });
      return {
        hits: hits.map((h) => ({
          id: h.id,
          title: h.title,
          excerpt: String(h.body).slice(0, 160),
        })),
        total: hits.length,
      };
    },
  });

  // ---- 热记忆预览 ----
  ctx.tools.register({
    name: 'memory_hot',
    description:
      '看这一轮被自动注入了什么（热记忆原文 + 统计），用来调 hotBytes 或验证注入是否生效。',
    parameters: { type: 'object', properties: {} },
    output: OUT,
    async execute(args, exec = {}) {
      // 必须按当前会话过滤：hotNow() 走的是 hotFor(null)，那是「共享视图」，
      // 也就是没有隔离时才会注入的东西。验收时拿它对照真实注入会得出相反结论
      // ——我刚就这么被骗过一次：它列 11 条（含别的窗口的），实际注入只有 10 条。
      const hot = hotFor(exec?.agent?.id ?? null);
      return {
        injected: config.hot !== false,
        budgetBytes: hotBytes,
        // 这两个字段兼作「补丁是否已加载」的探针：老模块不返回它们
        appendOnly: hotAppendOnly,
        sectionOrder: hotOrder,
        bytes: hot.bytes,
        counts: hot.counts,
        omitted: hot.omitted,
        // 遗忘/想起这一层自己的状态：不报出来就又是「看起来像 bug」
        decay: decayOn ? lastDecay : null,
        agedNudge: agedNudgeOn,
        aged: hot.aged ?? 0,
        due: hot.due ?? 0,
        // 情绪触发的定向回想：这次挑到的是哪个情绪（没挑到就是 null）
        moodNudge: moodNudgeOn,
        mood: hot.mood ?? null,
        text: hot.text,
      };
    },
  });

  // ---- 自检：把「看起来像 bug 的数据」一次列出来 ----
  // 之前全靠人肉在注入里看出脏条目：请求被当事实收、标题是一截路径、
  // 机器文本被当情绪起因……每一次都是被人先看见，我才知道。
  // 工具化之后是我自己查，而不是等人来指。
  ctx.tools.register({
    name: 'memory_selfcheck',
    description:
      '自检当前生效的记忆：列出可疑条目（正文混进宿主文本、标题是路径碎片、断言过长、没有正文、已冷却）、' +
      '词面高度相近的重复嫌疑、待办有没有写截止日（undated）、存了但从没被想起过的（dormant），以及各类计数。只读，不改任何数据。',
    parameters: { type: 'object', properties: {} },
    output: OUT,
    async execute(args, exec = {}) {
      const sid = exec?.agent?.id ?? null;
      const claims = ledger.active(undefined, scopeFilter(sid));
      const HOST_TEXT =
        /<goal_round>|<untrusted-memory>|Current runtime context\.|MNEMON RUNTIME MEMORY|Tokens prefixed by @/;
      const problems = [];
      for (const c of claims) {
        const why = [];
        if (HOST_TEXT.test(String(c.body ?? ''))) why.push('正文里有宿主注入文本');
        if (/^["']?[A-Za-z]:[\\/]/.test(String(c.title ?? ''))) why.push('标题是路径碎片');
        if (String(c.aiw ?? '').length > 160) why.push('断言过长（>160 字）');
        if (!String(c.aiw ?? '').trim()) why.push('没有正文');
        if (c.cold) why.push('已冷却');
        if (why.length) {
          problems.push({
            id: String(c.id).slice(0, 8),
            kind: c.kind,
            title: c.title,
            why,
          });
        }
      }
      /** @type {Record<string, number>} */
      const counts = {};
      for (const c of claims) counts[c.kind] = (counts[c.kind] ?? 0) + 1;

      // 重复嫌疑：同一类里两条断言词面高度相近，多半在说同一件事。
      // 注入变长最隐蔽的原因不是条目多，是同一件事分三条说——每轮都在念三遍。
      // 只提示、不自动合并：合并要靠语义，词面相近也可能是"同一条规则的两个例外"。
      const bigrams = (s) => {
        const t = String(s ?? '').replace(/[\s。，、；：！？""''（）()《》「」【】]/g, '');
        const out = new Set();
        for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
        return out;
      };
      const jaccard = (a, b) => {
        if (!a.size || !b.size) return 0;
        let inter = 0;
        for (const g of a) if (b.has(g)) inter++;
        return inter / (a.size + b.size - inter);
      };
      const pool = claims.filter((c) => c.kind !== 'state');
      const pairs = [];
      for (let i = 0; i < pool.length; i++) {
        const ga = bigrams(pool[i].aiw);
        for (let j = i + 1; j < pool.length; j++) {
          if (pool[i].kind !== pool[j].kind) continue;
          const s = jaccard(ga, bigrams(pool[j].aiw));
          if (s >= 0.45) {
            pairs.push({
              a: String(pool[i].id).slice(0, 8),
              b: String(pool[j].id).slice(0, 8),
              kind: pool[i].kind,
              score: Number(s.toFixed(2)),
              titles: [pool[i].title, pool[j].title],
            });
          }
        }
      }
      pairs.sort((x, y) => y.score - x.score);

      // 「该想起的」里只认带日期的条目。待办写了却没写日期，就等于永远不会响——
      // 这不是脏数据，所以单列一份，别混进 problems 吓人。真正要修的是两种：
      // 完全没日期（补一个截止日），和写了日期但写法认不出（写法对不上规则）。
      // 只看 open：结论和流程本来就没有"交期"，拿这个去点它们的名只会制造噪音。
      const nowMs = Date.now();
      const undated = [];
      for (const c of claims) {
        if (String(c.kind) !== 'open') continue;
        const aiw = String(c.aiw ?? '');
        if (!aiw.trim()) continue;
        if (dueInDays(aiw, nowMs) !== null) continue;
        const hasDate = /\b\d{4}-\d{2}-\d{2}\b/.test(aiw);
        undated.push({
          id: String(c.id).slice(0, 8),
          kind: c.kind,
          title: c.title,
          why: hasDate
            ? '日期没被认成截止日：紧挨着写「截止/到期」，或让日期在句首'
            : '没写日期，时间针不会提醒',
        });
      }

      // 存进来之后再没被任何一次 recall 命中过的——热记忆、时间针、recall 三套
      // 都管不到它们，只能靠这份清单，否则它们会一直占着位置却从不出现。
      const dormant = findDormant(claims, { now: nowMs });

      return {
        ok: true,
        session: sid ? String(sid).slice(0, 12) : 'global',
        total: claims.length,
        counts,
        cold: claims.filter((c) => c.cold).length,
        problems,
        undated,
        dormant,
        similar: pairs.slice(0, 5),
        hint:
          problems.length || pairs.length || undated.length || dormant.length
            ? '可疑条目用 memory_forget / memory_supersede 处理；词面相近的可以 memory_supersede 合成一条；undated 的补个截止日，时间针才会响；dormant 的要么删掉、要么给它补 hints（下次换个说法也找得到）'
            : '没发现可疑条目',
      };
    },
  });

  // ---- 原文检索：从归档里把上下文捞回来 ----
  ctx.tools.register({
    name: 'memory_archive_search',
    description: '在原文归档里检索（逐字，不过滤寒暄与粘贴）。返回命中的对话片段，用于还原上下文。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找回的字词' },
        limit: { type: 'number', description: '默认 10' },
        role: { type: 'string', description: '只看 user / assistant / system' },
      },
      required: ['query'],
    },
    output: OUT,
    async execute(args, exec = {}) {
      const q = String(args.query ?? '').trim();
      const sid = exec?.agent?.id ?? null;
      const onlySession = isIsolated(sid) ? sid : null;
      const limit = Number(args.limit ?? 10);
      if (!q) return { ok: false, reason: '给个关键词' };
      const hits = [];
      // 读不出来的 epoch 要如实报出来：「没搜到」和「这段档案根本解不开」是两件事，
      // 以前一律 continue，用户只会以为记忆里没有这句话。
      /** @type {Array<{epoch:string,error:string}>} */
      const skipped = [];
      for (const e of chronicle.epochs()) {
        if (e.destroyed) continue;
        let events = [];
        try {
          events = chronicle.read(e.id);
        } catch (err) {
          skipped.push({ epoch: e.id, error: String(/** @type {any} */ (err)?.message ?? err) });
          SHARED.log?.(err, `chronicle.read(${e.id}) in memory_archive_search`);
          continue;
        }
        for (const ev of events) {
          const m = ev.event;
          if (m?.kind !== 'msg') continue;
          if (onlySession && m.session && m.session !== onlySession) continue;
          if (args.role && m.role !== args.role) continue;
          if (!String(m.text ?? '').includes(q)) continue;
          hits.push({ role: m.role, at: m.at, text: String(m.text).slice(0, 300), epoch: e.id });
          if (hits.length >= limit) break;
        }
        if (hits.length >= limit) break;
      }
      return skipped.length
        ? { ok: true, hits, total: hits.length, skipped }
        : { ok: true, hits, total: hits.length };
    },
  });

  // ---- 自检：这个宿主里哪些服务可用 ----
  ctx.tools.register({
    name: 'memory_diag',
    description:
      '插件自检：本宿主里 systemPrompt / webServer / commands 是否可用，以及注入与面板的挂载状态。',
    parameters: { type: 'object', properties: {} },
    output: OUT,
    async execute(args, _exec = {}) {
      const has = (name) => {
        try {
          const v = typeof ctx.get === 'function' ? ctx.get(name) : undefined;
          return !!v;
        } catch {
          return false;
        }
      };
      const hot = hotNow();
      let origin = null;
      try {
        const web = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
        if (web?.getOrigin) origin = web.getOrigin();
      } catch {}
      return {
        origin,
        routes: mountedRoutes,
        services: {
          systemPrompt: has('systemPrompt'),
          webServer: has('webServer'),
          commands: has('commands'),
        },
        injection: { enabled: config.hot !== false && config.protocol !== false, bytes: hot.bytes },
        dbPath,
        epoch,
        total: ledger.active().length,
      };
    },
  });

  // ---- 目录 ----
  ctx.tools.register({
    name: 'memory_outline',
    description:
      '先看目录再决定查什么：按类型列出分组与条目标题，可选只看某一类。' +
      '适合「我不确定自己记过什么」的场景。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: '只看这一类，例如 rule / fact / pref' },
        limit: { type: 'number', description: '每组最多列出几条标题，默认 5' },
      },
    },
    output: OUT,
    async execute(args = {}, exec = {}) {
      const limit = Number(args.limit ?? 5);
      const active = ledger.active(args.kind, scopeFilter(exec?.agent?.id));
      const groups = {};
      for (const c of active) {
        groups[c.kind] ??= { count: 0, titles: [] };
        groups[c.kind].count++;
        if (groups[c.kind].titles.length < limit) groups[c.kind].titles.push(c.title);
      }
      return { total: active.length, groups };
    },
  });

  // ---- 观测 ----
  ctx.tools.register({
    name: 'memory_stats',
    description: 'LOOM 账本概况：条目数、按类型分布、数据库路径。',
    parameters: { type: 'object', properties: {} },
    output: OUT,
    async execute(args, exec = {}) {
      const active = ledger.active(undefined, scopeFilter(exec?.agent?.id));
      const byKind = {};
      for (const c of active) byKind[c.kind] = (byKind[c.kind] ?? 0) + 1;
      return { dbPath, total: active.length, byKind, render: policy, epoch };
    },
  });

  // ---- 编年层校验 ----
  ctx.tools.register({
    name: 'memory_verify',
    description: '校验 L0 哈希链：条目数、链是否连续、有没有被改写。',
    parameters: { type: 'object', properties: {} },
    output: OUT,
    async execute(args, _exec = {}) {
      const epochs = chronicle.epochs();
      const rows = epochs.map((e) => {
        if (e.destroyed) return { id: e.id, destroyed: true, events: 0, ok: true };
        const v = chronicle.verify(e.id);
        // 读不出来（文件被改 / 格式不对）不能只把条数写成 -1 还报 ok：
        // 「链自洽」和「读得出来」是两件事，后者不成立时 ok 要变 false 并带上原因。
        // 反过来，链校验失败本身也是原因（v.reason），别把它丢成一个没有说明的 false。
        let events = 0;
        /** @type {string|null} */
        let error = null;
        try {
          events = chronicle.read(e.id).length;
        } catch (readErr) {
          events = -1;
          error = String(/** @type {any} */ (readErr)?.message ?? readErr);
          SHARED.log?.(readErr, `chronicle.read(${e.id}) in memory_verify`);
        }
        if (error === null && !v.ok) error = v.reason ?? '链校验未通过';
        const row = { id: e.id, destroyed: false, events, ok: v.ok && error === null };
        return error === null ? row : { ...row, error };
      });
      const events = rows.reduce((n, r) => n + Math.max(0, r.events), 0);
      return {
        ok: rows.every((r) => r.ok),
        events,
        epochs: rows.length,
        failed: rows.filter((r) => !r.ok).length,
        current: epoch,
        detail: rows,
      };
    },
  });

  // ---- 遗忘单条 ----
  ctx.tools.register({
    name: 'memory_forget',
    description:
      '让一条记忆失效（不物理删除）：标 validTo、指向一条墓碑，并在 L0 记一笔。' +
      '要删掉一整段原文，用命令行 loom shred <编号>（直接把文件删了），这里只处理单条。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 id（可只给前 8 位）' },
        reason: { type: 'string', description: '为什么删，会留档' },
      },
      required: ['id'],
    },
    output: OUT,
    async execute(args, _exec = {}) {
      const id = String(args.id ?? '').trim();
      const claim = ledger.get(id) ?? ledger.active().find((c) => c.id.startsWith(id));
      if (!claim) return { ok: false, reason: '找不到这条记忆' };

      // 不要造墓碑条目：墓碑一旦入库就成了"正常记忆"，会出现在列表和计数里。
      // 失效信息已经由 valid_to + supersede_log + L0 事件三处记录，足够回查。
      ledger.supersede(claim.id, null, args.reason ?? '用户要求');
      // 一起写下的文档也要失活，否则记忆能靠文档检索"复活"
      const docs = ledger.docsByBody(claim.body);
      for (const d of docs) ledger.setDocCold(d.id, true);
      chronicle.append(epoch, {
        forget: claim.id,
        reason: args.reason ?? '用户要求',
        at: Date.now(),
      });

      return { ok: true, id: claim.id.slice(0, 8), supersededBy: null };
    },
  });
}

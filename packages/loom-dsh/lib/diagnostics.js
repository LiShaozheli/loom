/**
 * `/loom/diagnostics` 的负载构造：只读自检。
 *
 * 单独成文件的两个理由：
 *  1. 这段逻辑原本长在 index.js 的路由闭包里，一百多行埋在 2000 行中间，
 *     想单独验证「档案文件失踪时的输出」只能起整个插件；
 *  2. 自检最怕自己先炸。把它写成「给依赖、拿 JSON」的纯构造，参数缺了会立刻
 *     在测试里暴露，而不是等用户来问「为什么诊断页 500」。
 *
 * 约定：**不放任何秘密**。令牌只说「在不在」，档案只说「多少条、链对不对」。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 读 package.json 的版本号；读不到就说 unknown，不抛。 */
function readVersion() {
  try {
    const pkg = new URL('../package.json', import.meta.url);
    return String(JSON.parse(fs.readFileSync(pkg, 'utf8')).version);
  } catch {
    return 'unknown';
  }
}

/** 文件大小，读不到算 0（WAL 可能不存在，这是正常的）。 */
function fileBytes(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * 日志概况：只看尾部 8KB。
 * 日志本身可能已经长成大文件、甚至被写坏，自检不能因此跟着变慢。
 */
function readLogInfo(logPath) {
  try {
    const size = fs.statSync(logPath).size;
    const fd = fs.openSync(logPath, 'r');
    let tail = '';
    try {
      const len = Math.min(size, 8192);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, Math.max(0, size - len));
      tail = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const nl = String.fromCharCode(10);
    const lines = tail.split(nl).filter(Boolean);
    const lastError = [...lines].reverse().find((l) => l.includes(' ERROR ')) ?? null;
    return { path: logPath, bytes: size, lastError };
  } catch {
    return { path: logPath, bytes: 0, lastError: null };
  }
}

/**
 * @param {object} deps
 * @param {string} deps.dbPath SQLite 路径（WAL / SHM 由它派生）
 * @param {string} deps.epoch 当前 epoch id
 * @param {{dir:string, epochs:()=>Array<{id:string,destroyed?:boolean}>, verifyFast:(id:string)=>any, stats:(id:string)=>any}} deps.chronicle
 * @param {{stats:()=>{total:number,byKind:Record<string,number>}, schemaVersion:()=>number|null}} deps.ledger
 * @param {Record<string, any>} deps.config
 * @param {{tokenSet:boolean, ownOrigin:string|null, shellOrigins:string[], deniedDistinct:number}} deps.gate
 * @returns {Record<string, any>}
 */
export function buildDiagnostics({ dbPath, epoch, chronicle, ledger, config, gate }) {
  const logPath = path.join(path.dirname(dbPath), 'hook-errors.log');

  const epochs = chronicle.epochs().map((e) => {
    if (e.destroyed) return { id: e.id, destroyed: true, bytes: 0, records: 0, ok: true };
    // 文件不见了（被手删、被同步工具搬走）不该长得跟「空档案」一样：
    // 这里如实标出来，配合 ok 一起看。
    let bytes = 0;
    /** @type {string|null} */
    let missing = null;
    try {
      bytes = fs.statSync(path.join(chronicle.dir, 'epochs', `${e.id}.jsonl`)).size;
    } catch (err) {
      missing = String(/** @type {any} */ (err)?.code ?? err);
    }
    const verified = chronicle.verifyFast(e.id).ok;
    return {
      id: e.id,
      destroyed: false,
      bytes,
      records: chronicle.stats(e.id).records,
      ok: missing === null && verified,
      ...(missing === null ? {} : { missing }),
    };
  });

  const counts = (() => {
    try {
      return ledger.stats();
    } catch {
      return { total: 0, byKind: {} };
    }
  })();

  // 三档口径分开报：用户看板最容易混的就是这几个数字。
  // 断言池 = SQLite 里能注入上下文的短断言；
  // 状态行 = 同一张表里的 kind=state，只是那个「最近状态」，不该算进断言数；
  // 原文 = 编年层当前分片的条数，是原话，不是断言。
  // 外来面板（别的插件）里的「存疑/rej_」不是这里产出的，别和我们混着看。
  const stateLines = Number(/** @type {any} */ (counts.byKind)?.state ?? 0);
  const currentEpochRecords = epochs.find((e) => e.id === epoch)?.records ?? 0;

  return {
    ok: true,
    at: new Date().toISOString(),
    version: readVersion(),
    node: process.versions.node,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    gate,
    db: {
      path: dbPath,
      bytes: fileBytes(dbPath),
      walBytes: fileBytes(dbPath + '-wal'),
      schemaVersion: (() => {
        try {
          return ledger.schemaVersion();
        } catch {
          return null;
        }
      })(),
      total: counts.total,
      byKind: counts.byKind,
      // 明确口径，免得看到两个「条数」就以为系统自相矛盾
      claimsActive: Math.max(0, Number(counts.total) - stateLines),
      stateLines,
      archiveRecords: currentEpochRecords,
      note: 'claimsActive=可注入上下文的断言；stateLines=最近状态那一行；archiveRecords=当前分片原话条数',
    },
    chronicle: {
      dir: chronicle.dir,
      epoch,
      verifyOk: epochs.every((e) => e.ok),
      epochs,
    },
    log: readLogInfo(logPath),
    // 默认值写在这里而不是指望 config 一定有 —— 宿主没填的项在 apply 时就是
    // undefined，JSON 里整个键会消失，自检反而看不出「实际在用什么」。
    // 这些数字必须和 index.js 里 Config schema 的 .default(...) 保持一致。
    config: {
      budget: config.budget ?? 300,
      hotBytes: config.hotBytes ?? 2048,
      autoCapture: config.autoCapture ?? true,
      memoryScope: config.memoryScope ?? 'shared',
      scope: config.scope ?? 'global',
      render: config.render ?? 'legend',
    },
  };
}

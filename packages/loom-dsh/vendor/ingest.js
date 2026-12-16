/**
 * 写入路径的唯一入口。
 *
 * 存在的理由：stripTail 必须在**一个**地方发生，否则迟早有人绕过它，
 * 于是尾部又回到正文里、token 又涨回去。所以 ingest() 是收口点：
 *
 *   作者格式（带尾） → ingest → 剥尾 + 拆字段 → 闸门 → 入库
 *
 * 任何想写入 claim 的代码都必须经过这里；直接调 ledger.put 的地方只有测试。
 */

import crypto from 'node:crypto';
import { stripTail, parseTail, contentKey } from './aiw.js';
import { gate } from './gate.js';
import { boundednessOf } from './bounded.js';

/** 内容哈希：天然幂等，同一条记忆重复写入不会产生两条 */
export function claimId(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * @param {{
 *   line?: string,            // 作者格式：正文 + @时间 #来源 置信
 *   body: string,             // 白话正文（审计用）
 *   kind?: string,
 *   title?: string,
 *   epochId: string,
 *   ledger: { put(c:any):any },
 *   original?: string,        // 原文，用于保真校验
 *   mustKeep?: string[],
 *   minRecall?: number,
 *   confidence?: 'high'|'medium'|'low',
 *   source?: { eventId?: string },
 *   sessionId?: string|null,
 *   tier?: string,
 *   taint?: string|null,
 *   validFrom?: number,
 *   validUntil?: number|null,
 *   temporal?: string|null,
 *   salience?: number,
 *   hints?: string|null,
 * }} input
 * @returns {{ ok: boolean, claim?: any, gate: import('./contracts.js').GateResult, stripped: string }}
 */
export function ingest(input) {
  const {
    line,
    body,
    kind = 'fact',
    epochId,
    ledger,
    original,
    mustKeep,
    minRecall,
    title,
  } = input;

  // 1) 剥尾 —— 整个系统里唯一一次
  const aiw = stripTail(line ?? body ?? '');
  const tail = line ? parseTail(line) : null;

  // 2) 尾部变成字段
  const draft = {
    aiw,
    confidence: input.confidence ?? tail?.confidence ?? 'medium',
    source: { eventId: input.source?.eventId ?? tail?.source ?? null },
    tier: input.tier ?? 'full',
  };

  // 3) 闸门（格式 + 元数据 + 保真 + 编造）
  const result = gate(draft, { original, mustKeep, minRecall });

  if (result.verdict === 'REJECT') {
    return { ok: false, gate: result, stripped: aiw };
  }

  // 4) 入库
  // valid_from 仍是写入时刻（衰减基线 + 注入排序键，语义不动）。
  // 「最近少喝咖啡」这类有时限的说法在收下时就带上 14 天窗口；
  // 调用方显式给了 validUntil（快照 3 天、状态 48 小时、沉淀池 90 天）时以它为准。
  const now = input.validFrom ?? Date.now();
  const bounded = boundednessOf(aiw);
  const validUntil = input.validUntil ?? (bounded.bounded ? now + bounded.ttlMs : null);
  // 到期原因：谁给的到期日就按谁算。hot.js 只给 'bounded' 加「最近，至」标注——
  // 只有「最近少喝咖啡」这类句子是被说成有时限的；读数的到期是我们自己设的，
  // 把它标成「最近」等于把一句读数伪装成一条临时偏好。
  const temporal =
    input.temporal ?? (input.validUntil != null ? 'ttl' : bounded.bounded ? 'bounded' : null);

  const claim = {
    // 内容指纹决定身份：标点、kind 的差异都不该产生第二条记忆
    id: claimId(contentKey(aiw)),
    kind,
    body: body ?? aiw,
    aiw,
    title: title ?? aiw.slice(0, 12),
    confidence: draft.confidence,
    source: draft.source,
    epochId,
    taint: input.taint ?? 'none',
    validFrom: now,
    // 未来时间 = 到期自动失效；null = 一直有效。
    // 一条「现在有几条记忆」的读数三天后就是假话，必须能自己过期。
    validUntil,
    // 沉淀池里的候选故事从 0.4 起：爬到 1 才算"这件事反复出现过"，才进注入
    salience: input.salience ?? 1,
    useCount: 0,
    cold: false,
    sessionId: input.sessionId ?? null,
    // 口语线索：以后可能怎么被问起（"上次那首歌"、"不是语音的不认"）。
    // 它只进检索索引，不进注入正文——注入要短，回想要宽。
    // 自动的那份不在这里产生：它来自「你问它的原话」（memory_recall 时学），
    // 从正文里抽是无效功——body 本来就在索引里。
    hints: input.hints ?? null,
    temporal,
  };
  ledger.put(claim);

  return { ok: true, claim, gate: result, stripped: aiw };
}

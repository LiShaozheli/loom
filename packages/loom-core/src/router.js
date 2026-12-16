/**
 * 第二问：查哪类？
 *
 * 先按意图选池子（偏好问题去 pref 池），再用实体和词面重合度排序。
 * 只用类型不给词面分，会遇到"问的是环境，但条目 kind 叫 env"这种漏召回。
 */

import { identifiers, bigrams, contentBigrams, unigrams } from './aiw.js';

const COMMON_BIGRAMS = new Set([
  '路径',
  '上次',
  '那个',
  '这个',
  '时候',
  '现在',
  '可以',
  '什么',
  '怎么',
  '一个',
  '我们',
  '他们',
  '不是',
  // 抽象的常用词：问「叫什么名字」「每天吃几次」「第一次去某地」时，只靠这些词撞上的旧条
  // 不能算证据（abstain 误答实测：猫的名字、火星山名、降压药频次、冰岛行程）。
  '第一',
  '一次',
  '名字',
  '每天',
  '游戏',
  // 泛化词：只沾「喜欢/密码/姐姐/工作」这类词不足以证明是同一件事（30 题 abstain 实测）
  '喜欢',
  '欢看',
  '看的',
  '密码',
  '姐姐',
  '工作',
]);

// 不会因为「旧」而失效的类型：规矩/红线/偏好/环境。
const DURABLE_KINDS = new Set(['rule', 'pref', 'env']);

const KIND_HINTS = [
  ['pref', /喜欢|偏好|习惯|不喜欢|倾向|希望/],
  ['rule', /必须|禁止|不能|不要|红线|规矩|务必/],
  ['proc', /步骤|流程|怎么|如何|先.*再|顺序/],
  ['relation', /谁|负责|对接|团队|关系|负责人/],
  ['decision', /决定|定了|拍板|选型|采用/],
  ['open', /未定|待定|还没定|悬而未决/],
  ['fact', /版本|配置|端口|路径|地址|参数|错误|报错/],
];

const TIME_HINT = [
  [/上周|上个?星期/, 7 * 864e5],
  [/上个月/, 30 * 864e5],
  [/三个月|3 个月/, 90 * 864e5],
  [/半年/, 180 * 864e5],
];

/**
 * @param {string} query
 * @param {{now?:number}} [opts]
 */
export function routeQuery(query, opts = {}) {
  const q = String(query ?? '');
  const hits = KIND_HINTS.filter(([, re]) => /** @type {RegExp} */ (re).test(q)).map(([k]) => k);
  const kinds = hits.length ? [...new Set(hits)] : ['fact'];
  // 没问出类型时退回 fact 只是「兜底池」，不是「这题是事实题」——不能拿它给 fact 加 0.2 的偏袒分。
  const kindFallback = hits.length === 0;

  const entities = identifiers(q);

  let since;
  const now = opts.now ?? Date.now();
  for (const [re, span] of TIME_HINT) {
    if (/** @type {RegExp} */ (re).test(q)) {
      since = now - Number(span);
      break;
    }
  }

  return {
    query: q,
    kinds,
    kindFallback,
    entities,
    since,
    reason: `kinds=${kinds.join('|')}${kindFallback ? '(fallback)' : ''}${entities.length ? ` entities=${entities.join('|')}` : ''}${since ? ' +time' : ''}`,
  };
}

/** 词面重合度：去掉疑问词后再切 bigram，避免"是多少"把分母撑大 */
export function lexicalScore(query, text) {
  const q = new Set(contentBigrams(query).split(' ').filter(Boolean));
  if (!q.size) return 0;
  const t = new Set(bigrams(String(text)).split(' ').filter(Boolean));
  let hit = 0;
  for (const g of q) if (t.has(g)) hit++;
  return hit / q.size;
}

/**
 * 实体比类型更具体：命中 JWT 比"它属于 decision 类"更有说服力。
 * 词面分是底座——没有它，kind 名称与意图对不上时（env vs fact）会整条漏掉。
 */
export function scoreClaim(claim, route) {
  // 打分必须看**被索引过的字段**。之前只拼 aiw + title，而 FTS 索引里还有 body（原文），
  // 于是「问 Python 版本」这类题：FTS 靠原文找到了，这里用压缩文本一字不差地打 0 分，
  // 整条被 minScore 滤掉。实测这一处丢了 12.8 个百分点的 recall@1。
  //
  // 但把原文整个塞进词面分又会把 abstain 判空率打下来（64% → 41%）：原文字长、
  // 与任何问题的 bigram 重合都更多，于是"没有答案"的题也能蹭到分。
  // 所以拆开用：**词面重合看压缩文本**（短、稠密、噪声低），
  // **实体命中看原文**（专名与标识符是精确匹配，长的原文只会提高召回，不会提高误召）。
  // 线索（hints）也进 core：它写的就是「以后可能怎么被问起」，与问题天然同构，
  // 放进原文那边的分量里反而会被长文本稀释。只在线索里出现的词，这里必须给分，
  // 否则会出现「FTS 找到了、打分打 0 分、于是 memory_recall 什么都不给」的假空手。
  // 真正会害人的是「线索就是这句问题」——上一轮它被这句话搜到，系统把问题抄进了线索，
  // 下一轮同一句话再来，它就凭着自己身上那句话词面完美重合（实测 0.68）。
  // 换个说法的线索是合法的（「我嫌剪出来的东西比歌长」和「剪得比歌长」就该互相找到），
  // 所以只在「线索与当前问题几乎是同一句」时才打折，别一刀切。
  const hintParts = String(claim.hints ?? '')
    .split('｜')
    .map((s) => s.trim())
    .filter(Boolean);
  const hintEcho = hintParts.reduce(
    (max, h) => Math.max(max, cosineBigram(route.query ?? '', h)),
    0
  );
  const coreNoHints = `${claim.aiw ?? ''} ${claim.title ?? ''}`;
  const core = `${coreNoHints} ${claim.hints ?? ''}`;
  const full = `${core} ${claim.body ?? ''}`;
  const lexCore = cosineBigram(route.query ?? '', core);
  const lexOwn = cosineBigram(route.query ?? '', coreNoHints);
  const lexEff = hintEcho >= 0.75 ? lexCore * 0.5 : lexCore;
  const entHits = route.entities.length
    ? route.entities.filter((e) => full.toLowerCase().includes(e.toLowerCase())).length /
      route.entities.length
    : 0;

  // 单字兜底也分两路：换说法的线索该算进来，单纯回声不算。
  const uniCore = unigramScore(route.query ?? '', core);
  const uniOwn = unigramScore(route.query ?? '', coreNoHints);
  const uni = hintEcho >= 0.75 ? uniOwn : uniCore;

  //「该不该答」与「排第几」是两个判断，不能用一个分数兼着：
  //   该不该答——压缩文本里要真有重合。用余弦而不是命中率：命中率按问题切词数做分母，
  //             原文越长越容易蹭到，实测判空率会被打下来（64% → 41%）。
  //             余弦在分母里带上了文档长度，长原文自动被折价。
  //   排第几——  可以看原文。FTS 本来就是靠原文找到的，排序不用它等于白找。
  // 只靠回声、自己一个字都不沾的条目，别让它进候选——它证明的只是「这句话被搜到过」。
  // 真正靠换个说法的线索找到的（lexOwn/uniOwn 也有分）照旧保留，那是它的价值。
  // 线索只帮「同一个东西换个说法」这种情形，不能自己造候选。正文一个字都对不上时
  // 说明只是问句套话撞了旧问法（「上次说…」），这种条目别混进结果。
  if (hintEcho >= 0.75 && lexOwn === 0 && entHits === 0 && uniOwn === 0) return 0; // 只靠「几乎是同一句」的回声活着，不算候选

  //「该不该答」和「排第几」分开：门槛仍看原始证据（靠线索找到的也算找到了，
  // 只是不配排在前面），排序才用打了折的 lexEff。
  if (lexCore === 0 && entHits === 0 && uni === 0) return 0;

  // 排序那一路也不能被回声借力：回声条只能用自己的正文去争名次。
  const fullForRank = hintEcho >= 0.75 ? `${coreNoHints} ${claim.body ?? ''}` : full;
  const lex = Math.max(lexEff, cosineBigram(route.query ?? '', fullForRank));

  let score = 0.5 * lex + entHits * 0.5 + 0.15 * uni;
  if (!route.kindFallback && route.kinds.includes(claim.kind)) score += 0.2;
  if (route.since && claim.validFrom >= route.since) score += 0.1;
  // 光一条文件路径的「记忆」（用户把一段命令行原样贴进来）在问别的事时会靠共用的
  // 「切」「视频」抢分：实测六条路径占了前六名，把「超过五分钟就是切错了」压到第七。
  // 问题里没带路径时，这种条目降一半权重。
  const pathish = /[A-Za-z]:\\|\.(flv|mp4|mp3|wav|m4a|png|jpe?g|zip)\b/i.test(claim.aiw ?? '');
  if (pathish && route.entities.length === 0) score *= 0.5;
  // 同理：story 是他自己说过的话（「我要给你唱首歌」「可惜了」），只因为共用「音乐」
  // 「切」就排到规则前面。问的不是往事时降一半；问的若是往事（上次/当时/我们说），
  // 这些原话恰恰就是答案，不能压。
  const pastish = /上次|之前|当时|那次|我们|一起|记得|说过|你说|跟我说|答应|你自己|可以自己/.test(
    route.query ?? ''
  );
  // 一个通用二元词（「路径」「上次」）就够进候选：问「录播路径在哪个盘」，
  // 命中的是讲「路径开头标题截断」的 bug 记录；单看 unigram 重合它还有 0.42，
  // 所以只认内容二元词：长问句至少同时撞上两个，才算相关。
  const _qBigs = contentBigrams(route.query ?? '')
    .split(' ')
    .filter(Boolean);
  // 内容二元词（含 hints：换说法的线索也是证据）至少撞上一个实词，才算字面命中。
  // 以前只看 lexOwn<0.15 且 shared<2：短查询一个「名字」的余弦就 0.18 绕过门槛；
  // 一个都没撞上、只靠单字重合（名/字/第/次）也能进候选——abstain 误答就是这么来的。
  if (entHits === 0 && _qBigs.length >= 3) {
    const _cBig = new Set(contentBigrams(core).split(' ').filter(Boolean));
    const _shared = _qBigs.filter((g) => _cBig.has(g));
    // 撞上的全是套话/抽象词（路径、上次、第一、名字、每天……）也不算证据。
    if (_shared.length === 0 || _shared.every((g) => COMMON_BIGRAMS.has(g))) return 0;
  }
  // 时间衰减：同一句事实放久了更难被想起（唐国梁那套 BM25 7:3 + 30 天半衰的简化版）。
  // 规矩、偏好、环境这类「不会因为旧而失效」的条目不衰减——把红线按年龄压下去是错的。
  const DECAY_DAYS = Number(process.env.LOOM_DECAY_DAYS ?? 180);
  // validFrom 为 0/缺失时不能当成「1970 年的记忆」：那样 exp(-∞) 会把整条压成 0，
  // 测试库里刚插入的条就是这样凭空消失的（recall.test.js:95 抓到）。
  const _vf = Number(claim.validFrom);
  if (DECAY_DAYS > 0 && !DURABLE_KINDS.has(claim.kind) && _vf > 1e12) {
    const ageDays = (Date.now() - _vf) / 86400000;
    if (ageDays > 0) score *= Math.exp((-ageDays * Math.LN2) / DECAY_DAYS);
  }
  if (claim.kind === 'story' && !route.kinds.includes('story') && !pastish) {
    // 只靠一个词（「一段」「音乐」）对上的原话，不算相关：问剪歌却回一句
    // 「我要给你唱首歌」，就是这一条在作怪。往事的问句不在此列。
    if (lexOwn < 0.1 && entHits === 0) return 0;
    score *= 0.7;
  }
  return score;
}

/** bigram 余弦：分母带文档长度，长文本不会靠"蹭到得多"取胜 */
function cosineBigram(query, text) {
  const q = contentBigrams(query).split(' ').filter(Boolean);
  if (!q.length) return 0;
  const t = bigrams(String(text)).split(' ').filter(Boolean);
  if (!t.length) return 0;
  const ts = new Set(t);
  let hit = 0;
  for (const g of q) if (ts.has(g)) hit += 1;
  return hit / Math.sqrt(q.length * new Set(t).size);
}

/** 单字重合度：bigram 全落空时的兜底信号，权重必须低于词面 */
function unigramScore(query, text) {
  const q = unigrams(query);
  if (!q.length) return 0;
  const t = new Set(unigrams(text));
  let hit = 0;
  for (const ch of q) if (t.has(ch)) hit++;
  return hit / q.length;
}

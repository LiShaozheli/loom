import { contentBigrams } from './packages/loom-core/src/aiw.js';
const q = '上次说那个录播路径是哪个盘';
const t = 'LOOM 自动捕获已修三处 bug：请求被当事实收、路径开头标题截断、状态条目标题只有「状态」。';
const qb = contentBigrams(q).split(' ').filter(Boolean);
const tb = contentBigrams(t).split(' ').filter(Boolean);
const set = new Set(tb);
const shared = qb.filter((g) => set.has(g));
console.log('q内容二元词', qb.length, qb.join(','));
console.log('t内容二元词', tb.length);
console.log('共享', shared.length, shared.join(','));
const dot = shared.length,
  nq = qb.length,
  nt = tb.length;
console.log('余弦≈', (dot / Math.sqrt(nq * nt)).toFixed(3));

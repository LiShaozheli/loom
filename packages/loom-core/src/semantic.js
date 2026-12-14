/**
 * P5.1 语义召回后端适配（最小接口）：默认本机 bge-small 服务 127.0.0.1:8791。
 * 换后端只需改 endpoint（或设置 LOOM_SEMANTIC_URL 环境变量），请求/应答约定保持：
 *   POST { endpoint }/search {query, limit, min, exclude} → { hits: [{id, kind, text, score}] }
 * 超时/5xx 重试一次；两次失败返回 { hits: [], down: true }，调用方退回纯字面。
 */
export const DEFAULT_SEMANTIC_ENDPOINT = 'http://127.0.0.1:8791';

export function resolveSemanticEndpoint(configured) {
  const c = String(configured ?? '').trim();
  if (c) return c.replace(/\/+$/, '');
  const env = String(process.env.LOOM_SEMANTIC_URL ?? '').trim();
  return (env || DEFAULT_SEMANTIC_ENDPOINT).replace(/\/+$/, '');
}

/**
 * @param {{query:string, limit?:number, min?:number, exclude?:string[], endpoint?:string, timeouts?:number[]}} opts
 * @returns {Promise<{hits:any[], down:boolean}>}
 */
export async function semanticSearch(opts) {
  const { query, limit = 4, min = 0.35, exclude = [], timeouts = [1200, 1800] } = opts;
  const endpoint = resolveSemanticEndpoint(opts.endpoint);
  const body = JSON.stringify({ query, limit, min, exclude });
  for (const timeoutMs of timeouts) {
    try {
      const resp = await fetch(`${endpoint}/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) continue;
      const j = await resp.json();
      return { hits: Array.isArray(j?.hits) ? j.hits : [], down: false };
    } catch {
      /* retry next timeout */
    }
  }
  return { hits: [], down: true };
}

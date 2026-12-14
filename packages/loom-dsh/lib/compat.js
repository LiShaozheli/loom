/**
 * DSH 版本兼容垫片集中处（升级 DSH 或换宿主时先看这里）。
 * 目前覆盖：
 *  1. agent/created 事件里读取工作目录：0.3 的 cordis 代理读未声明 inject 的 ctx.cwd 会抛，
 *     统一用 readAgentCwd 包 try/catch，拿不到交给异步补全。
 *  2. 面板请求的同源地址：client.js 的 hostOrigin() 在 dsh-app://app 下必须用页面自己的
 *     protocol//host（桌面壳会把 dsh-app://app/* 转发到宿主），不能用固定 127.0.0.1。
 */
export function readAgentCwd(agent) {
  try {
    return agent?.cwd ?? agent?.session?.cwd ?? agent?.ctx?.cwd ?? null;
  } catch {
    return null;
  }
}

export const DSH_COMPAT_NOTES = Object.freeze({
  testedDsh: '0.3.0-rc.1',
  shims: ['agent/created ctx.cwd guarded', 'panel hostOrigin prefers location.protocol//host'],
});

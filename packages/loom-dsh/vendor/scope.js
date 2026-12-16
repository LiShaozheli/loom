/**
 * 会话隔离的路径规则。
 *
 * 为什么按目录名而不是会话 id：像 QQ 这种通道是「一个群一个工作目录」，
 * 群是会新增的；用 id 名单去隔离，等于永远在追着新群改配置。
 * 而目录名（`会话/群_955659558`）是插件自己定的、稳定的约定。
 */

export const DEFAULT_ISOLATED_DIRS = ['群_'];

/** 取路径最后一段；去掉尾部分隔符，两种分隔符都认（Windows 下混着都有）。 */
export function cwdBaseName(cwd) {
  const s = String(cwd ?? '')
    .trim()
    .replace(/[\\/]+$/, '');
  if (!s) return '';
  const cut = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return cut >= 0 ? s.slice(cut + 1) : s;
}

/** 这个 cwd 是不是该单独记账（当作独立会话处理）。大小写不敏感。 */
export function matchesIsolatedCwd(cwd, prefixes = DEFAULT_ISOLATED_DIRS) {
  const base = cwdBaseName(cwd).toLowerCase();
  if (!base) return false;
  const list = Array.isArray(prefixes) ? prefixes : DEFAULT_ISOLATED_DIRS;
  return list
    .map((p) =>
      String(p ?? '')
        .trim()
        .toLowerCase()
    )
    .filter(Boolean)
    .some((p) => base.startsWith(p));
}

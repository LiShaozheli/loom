/**
 * 自动捕获判定：从一段用户输入里挑出「值得记」的内容。
 *
 * 保守优先——宁可漏，不可脏。记忆被闲聊污染之后，
 * 注入的每一轮都在付 token，而且会误导模型。
 *
 * 判据（全部是规则，不调模型）：
 *   强线索   「记住 / 以后 / 约定 / 必须 / 不要 / 决定用」——几乎一定是记忆
 *   弱线索   含标识符或参数的断言句（端口 8081、用 pnpm、路径 …）
 *   具体标记 IP / 绝对路径 / 端口 / 版本号 / 单号——不用线索词也值得记
 *   排除     疑问句、纯指令（帮我改…）、太短、太长、纯寒暄
 */

// 强线索 = 「这不是随口一问，是在交代事情」。
// 补进来的词都是同一个意思的变体：以后凡/以后一律/都要/不准/别再/只能/永远别。
// 少一个「以后凡」，用户说的「以后凡是面板文案都用中文」就整句漏掉了。
const STRONG =
  /记住|记一下|记下|记着|以后凡|以后都|以后要|以后别|以后不|以后一律|约定|我们说好|必须|禁止|一律|不准|别再|只能|都要|永远别|不要用|决定用|默认用|统一用/;
// strict：只认标识符与参数（旧行为）
const WEAK_STRICT =
  /端口|路径|版本|地址|密码|账号|用\s?(?:pnpm|npm|yarn|bun|node|deno|python|pip|git|docker|curl|vite|jest|vitest|tsc|biome|eslint|prettier|rust|go|java|react|vue|svelte|tailwind)|改成|换成|固定在|定在|配置/;
// normal：把"关于项目和偏好"的第一人称陈述也算进来——漏记比脏记更让人失望
const WEAK_NORMAL =
  /喜欢|不喜欢|习惯|偏好|希望|讨厌|受不了|一般|通常|总是|从不|这个项目|本项目|我们|我这边|我的|团队|规范|约定|风格/;
// 具体标记：IP、绝对路径、端口、版本号、单号。
// 这类句子不用任何线索词也值得记——「预发机走跳板机 10.8.2.4」里没有
// 「记住/必须」这些词，但它就是一条以后会用上的事实。只按线索词收，
// 库里的条数永远长不起来，用户看到的还是「就记了几条」。
const MAX_CLAIM_CHARS = 160;

const IDENT =
  /\d{1,3}(?:\.\d{1,3}){3}|[A-Za-z]:[\\/][^\s，。；]+|\d{2,5}\s*端口|:\d{2,5}|v?\d+\.\d+\.\d+|#\d{2,}/;
// 密钥不进断言层。原文归档里照旧有（那是用户自己贴的），但把它变成一条
// 「事实」再注入到每一轮上下文，等于把凭据散到所有后续会话里。
// 门槛必须够长：`sk-` 后面只要求 8 个字符时，`task-aiw-03.txt` 里的
// "sk-aiw-03.txt" 会被当成 OpenAI 密钥，真实档案 243 条用户消息里
// 有 57 条（23%）就这么被静默丢掉——用户看到的现象是"怎么还是只记几条"。
const SECRET =
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9._-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}|(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:：=]\s*\S{8,}|(?:密码|口令)\s*[:：=]\s*\S{4,}/i;

const QUESTION = /[?？]|吗|呢|怎么|如何|为什么|是不是|能不能|有没有|对不对|行不行|好不好|咋回事/;
const PURE_TASK =
  /^(帮|请|把|改|写|实现|修复|跑|执行|加|删|部署|提交|重跑|生成|整理|格式化|看看|检查)/;
// 句中的「让我去做点什么」：不靠开头，靠动词本身。
// 真实踩过：「"C:\Users\…\hook-errors.log" 还是报一样的错，你看看错误日志吧」——
// 它以带引号的路径开头，命中了具体标记，于是被当成一条「事实」收进断言层。
// 它不是事实，是一句请求。请求可以归档，但不该变成每轮注入的断言。
const TASK_VERB =
  /看看|看一下|看下|查一下|查查|试试|试一下|处理一下|修一下|排查一下|帮我看|麻烦你|给我看|给我查/;
const AFFIRM = /^(好|行|可以|嗯|收到|谢谢|继续|ok)[。！!.~]*$/i;

// 开头的引号引用 / 裸路径 / 链接：是「引用」，不是这句话的主语。
// 判定请求要看去掉它之后剩下的人话，否则一句「你看看日志」会被路径挡住。
const LEAD_REFERENCE =
  /^\s*(?:"[^"]*"|'[^']*'|「[^」]*」|『[^』]*』|[A-Za-z]:[\\/][^\s，。；、!！?？]*)\s*/u;

/** @type {[string, RegExp][]} */
const KIND_HINT = [
  ['rule', /必须|禁止|不能|不要|一律|红线|务必/],
  ['pref', /喜欢|偏好|习惯|倾向|以后凡|以后都|以后要|以后一律|都要|统一用|默认用|一律用/],
  ['proc', /流程|步骤|先.*再|顺序/],
  ['decision', /决定|定了|拍板|改成|换成|采用/],
];

/**
 * 去掉宿主塞进来的运行时上下文。
 *
 * 真实会话里，user 消息常常是「用户原话 + 一大段注入内容」（时间戳、记忆快照、
 * 子代理的 checkpoint）。不剥掉它们，判定就只会看到"一坨多行长文"，
 * 于是全部判成 pasted-block / too-long——记忆一条都长不出来。
 *
 * 归档仍然存原文；这里只影响"要不要记"的判断。
 */
const RUNTIME_NOISE = [
  /^\[dsh-mnemon:/m,
  /^MNEMON RUNTIME MEMORY/m,
  /^\s*Time sampled while preparing turn/m,
  /^\s*Current runtime context\./m,
  /^\s*Tokens prefixed by @/m,
  /^\s*<runtime-memory-file/m,
  /^\s*\[MNEMON\]/m,
  /^\s*Current working directory:/m,
  // 宿主自动续轮时塞进来的机器文本：它不是"用户说的话"。
  // 之前漏了这一条，state 层的「起因」被写成 `<goal_round> Objective: "把 L…`，
  // 于是每轮注入的最后一行都在描述一个机器的任务书。
  /^\s*<goal_round>/m,
  /^\s*<\/goal_round>/m,
  // 收尾轮的那段也是机器写的，同样不该被当成人说的话。
  /^\s*<goal_complete>/m,
  /^\s*<\/goal_complete>/m,
  /^\s*<goal_(round|complete)>[\s\S]*$/m,
  /^\s*<untrusted-memory>/m,
  /^\s*以下由 untrusted-memory 标签包裹/m,
  // 宿主自动塞进来的工作区规矩 / 技能目录 / 系统提醒：是给模型看的指令，不是用户交代的事实。
  // 2026-12-14 压缩沉淀把 AGENTS.md 的规矩片段当成 #压缩 规则收进了断言层（"任何查/试/诊断的轮次…"）。
  /^\s*Instructions from: [^\n]*\.md\s*$/m,
  /^\s*The following workspace instructions may be relevant/m,
  /^\s*<system-reminder>/m,
  /^\s*\[SCHEDULE REMINDER BATCH\]/m,
  /^\s*### Updated Tool Schemas/m,
  /^\s*## LOOM 记忆/m,
  /^\s*## 该想起的/m,
];

export function stripRuntimeNoise(text) {
  const raw = String(text ?? '');
  let cut = raw.length;
  for (const re of RUNTIME_NOISE) {
    const m = raw.match(re);
    if (m && m.index !== undefined && m.index < cut) cut = m.index;
  }
  return raw.slice(0, cut).trim();
}

/**
 * @param {string} text
 * @param {{level?: string}} [opts]
 * @returns {{capture:boolean, kind:string, reason:string, text:string}}
 */
export function pickDurable(text, { level = 'normal' } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) return { capture: false, kind: 'fact', reason: 'empty', text: '' };
  if (raw.length < 6) return { capture: false, kind: 'fact', reason: 'too-short', text: raw };
  if (raw.length > 400) return { capture: false, kind: 'fact', reason: 'too-long', text: raw };
  if (AFFIRM.test(raw)) return { capture: false, kind: 'fact', reason: 'affirmation', text: raw };
  if (SECRET.test(raw)) return { capture: false, kind: 'fact', reason: 'secret', text: raw };

  // 粘贴块（多行）不自动记：用户贴的是日志/报错/界面文字，不是陈述
  if ((raw.match(/\n/g) || []).length >= 2) {
    return { capture: false, kind: 'fact', reason: 'pasted-block', text: raw };
  }

  // 强线索优先于「像不像问句」：以前只要句子里出现「为什么/吗」，整句就丢，
  // 于是「禁止一切加密功能！！完全不理解为什么会出现」这种硬规则被当成疑问扔掉。
  // 强线索命中就算数，只有「通篇是个问号结尾的疑问句、且没有感叹」才丢。
  // 引号里的话不算数：「文档里写着『记住要先备份』」是在引用，不是在交代。
  // 「像句话」：有具体标记还不够，还得是人在交代事情。
  // 真档案里标识符命中过两条纯噪声（后台任务串、裸盘符路径），
  // 收进断言层只会污染上下文。
  const talks = /[一-龥]{4,}/.test(raw) && !/^\s*["']?[A-Za-z]:[\\/]/.test(raw);
  // 去掉开头的引用/路径后剩下的人话——判断「这是请求还是交代」看的是它。
  // 反斜杠路径也算盘符路径：以前只认 `C:/`，于是 `"C:\…\x.log" 你看看`
  // 既像人话又带标记，就被当成事实收走了。
  const subject = raw.replace(LEAD_REFERENCE, '').trim();
  const unquoted = raw.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g, ' ');
  const strong = STRONG.test(unquoted);
  if (strong) {
    const asked = /[?？]\s*$/.test(raw) && !/[!！]/.test(raw);
    if (asked) return { capture: false, kind: 'fact', reason: 'asked-not-told', text: raw };
  } else {
    if (QUESTION.test(raw)) return { capture: false, kind: 'fact', reason: 'question', text: raw };
    if (PURE_TASK.test(raw) || (subject && PURE_TASK.test(subject)))
      return { capture: false, kind: 'fact', reason: 'pure-task', text: raw };
    // 句中出现「你帮我看看 / 查一下」这类祈使动词：这是在派活，不是交代事实。
    // 宁可漏一条，也不要让每轮注入里躺着一句「请你去查日志」。
    if (TASK_VERB.test(subject || raw))
      return { capture: false, kind: 'fact', reason: 'pure-task', text: raw };
    const weak =
      WEAK_STRICT.test(raw) ||
      (talks && IDENT.test(raw)) ||
      (level !== 'strict' && WEAK_NORMAL.test(raw));
    if (!weak) return { capture: false, kind: 'fact', reason: 'no-signal', text: raw };
    // 弱线索里照样有问句混进来（「这个项目为什么用 pnpm？」），那是在问不是交代
    if (QUESTION.test(raw)) return { capture: false, kind: 'fact', reason: 'question', text: raw };
  }

  // 一条断言该是一句话。长段落里往往混着几件事（假设、举例、反问、两个不同的话题），
  // 整段压成一行既不像断言，也没法在需要时被单独想起——回填旧档时就有一条 230 字的
  // 技术设想被当成「规则」收了进来。长内容留给原话回捞去命中原文，不进断言层。
  if (raw.length > MAX_CLAIM_CHARS)
    return { capture: false, kind: 'fact', reason: 'too-long-to-assert', text: raw };

  // 带具体标记的句子按「事实」收：不要因为句中有"改成/换成"就被算成决策记录。
  // 「端口改成 8081」是事实，不是拍板。（talks 已在上面判定过，这里只决定 reason）
  const identifiable = !strong && IDENT.test(raw) && talks;
  const hits = KIND_HINT.filter(([, re]) => re.test(raw)).map(([k]) => k);
  return {
    capture: true,
    kind: strong ? (hits[0] ?? 'fact') : 'fact',
    reason: strong ? 'explicit' : identifiable ? 'identifier' : 'weak-signal',
    text: raw,
  };
}

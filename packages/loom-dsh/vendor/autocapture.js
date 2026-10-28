/**
 * 自动捕获判定：从一段用户输入里挑出「值得记」的内容。
 *
 * 保守优先——宁可漏，不可脏。记忆被闲聊污染之后，
 * 注入的每一轮都在付 token，而且会误导模型。
 *
 * 判据（全部是规则，不调模型）：
 *   强线索   「记住 / 以后 / 约定 / 必须 / 不要 / 决定用」——几乎一定是记忆
 *   弱线索   含标识符或参数的断言句（端口 8081、用 pnpm、路径 …）
 *   排除     疑问句、纯指令（帮我改…）、太短、太长、纯寒暄
 */

// 强线索 = 「这不是随口一问，是在交代事情」。
// 补进来的词都是同一个意思的变体：以后凡/以后一律/都要/不准/别再/只能/永远别。
// 少一个「以后凡」，用户说的「以后凡是面板文案都用中文」就整句漏掉了。
const STRONG =
  /记住|记一下|记下|记着|以后凡|以后都|以后要|以后别|以后不|以后一律|约定|我们说好|必须|禁止|一律|不准|别再|只能|都要|永远别|不要用|决定用|默认用|统一用/;
// strict：只认标识符与参数（旧行为）
const WEAK_STRICT = /端口|路径|版本|地址|密码|账号|用\s?[A-Za-z]|改成|换成|固定在|定在|配置/;
// normal：把"关于项目和偏好"的第一人称陈述也算进来——漏记比脏记更让人失望
const WEAK_NORMAL =
  /喜欢|不喜欢|习惯|偏好|希望|讨厌|受不了|一般|通常|总是|从不|这个项目|本项目|我们|我这边|我的|团队|规范|约定|风格/;
// 密钥不进断言层。原文归档里照旧有（那是用户自己贴的），但把它变成一条
// 「事实」再注入到每一轮上下文，等于把凭据散到所有后续会话里。
const SECRET =
  /sk-[A-Za-z0-9._-]{8,}|Bearer\s+[A-Za-z0-9._-]{10,}|api[_-]?key\s*[:：=]\s*\S{6,}|密码\s*[:：=]\s*\S{4,}/i;

const QUESTION = /[?？]|吗|呢|怎么|如何|为什么|是不是|能不能|有没有|对不对|行不行|好不好|咋回事/;
const PURE_TASK =
  /^(帮|请|把|改|写|实现|修复|跑|执行|加|删|部署|提交|重跑|生成|整理|格式化|看看|检查)/;
const AFFIRM = /^(好|行|可以|嗯|收到|谢谢|继续|ok)[。！!.~]*$/i;

const KIND_HINT = [
  ['rule', /必须|禁止|不能|不要|一律|红线|务必/],
  ['pref', /喜欢|偏好|习惯|倾向|以后凡|以后都|以后要|以后一律|都要|统一用|默认用|一律用/],
  ['proc', /流程|步骤|先.*再|顺序/],
  ['decision', /决定|定了|拍板|改成|换成|采用/],
];

/**
 * @param {string} text
 * @returns {{capture:boolean, kind:string, reason:string, text:string}}
 */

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
  const unquoted = raw.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g, ' ');
  const strong = STRONG.test(unquoted);
  if (strong) {
    const asked = /[?？]\s*$/.test(raw) && !/[!！]/.test(raw);
    if (asked) return { capture: false, kind: 'fact', reason: 'asked-not-told', text: raw };
  } else {
    if (QUESTION.test(raw)) return { capture: false, kind: 'fact', reason: 'question', text: raw };
    if (PURE_TASK.test(raw))
      return { capture: false, kind: 'fact', reason: 'pure-task', text: raw };
    const weak = WEAK_STRICT.test(raw) || (level !== 'strict' && WEAK_NORMAL.test(raw));
    if (!weak) return { capture: false, kind: 'fact', reason: 'no-signal', text: raw };
    // 弱线索里照样有问句混进来（「这个项目为什么用 pnpm？」），那是在问不是交代
    if (QUESTION.test(raw)) return { capture: false, kind: 'fact', reason: 'question', text: raw };
  }

  const hits = KIND_HINT.filter(([, re]) => /** @type {RegExp} */ (re).test(raw)).map(([k]) => k);
  return {
    capture: true,
    kind: hits[0] ?? 'fact',
    reason: strong ? 'explicit' : 'weak-signal',
    text: raw,
  };
}

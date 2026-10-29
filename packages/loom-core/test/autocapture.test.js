import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickDurable, stripRuntimeNoise } from '../src/autocapture.js';

test('强线索：明确说了要记', () => {
  assert.equal(pickDurable('记住：预发端口 8081').capture, true);
  assert.equal(pickDurable('以后都用 pnpm，不要 npm').capture, true);
  assert.equal(pickDurable('我们约定周五发版').capture, true);
});

test('弱线索：含标识符或参数的断言', () => {
  assert.equal(pickDurable('预发环境端口是 8081，日志在 var/log 下').capture, true);
  assert.equal(pickDurable('这个项目用 pnpm 管理依赖').capture, true);
});

test('疑问句不记', () => {
  assert.equal(pickDurable('预发端口是多少？').capture, false);
  assert.equal(pickDurable('这个怎么配').capture, false);
});

test('纯任务不记', () => {
  assert.equal(pickDurable('帮我把这段代码改成异步的').capture, false);
  assert.equal(pickDurable('跑一下测试看看').capture, false);
});

test('寒暄与短句不记', () => {
  assert.equal(pickDurable('好的').capture, false);
  assert.equal(pickDurable('继续').capture, false);
  assert.equal(pickDurable('嗯').capture, false);
});

test('太长的粘贴不自动记（避免把整段代码塞进记忆）', () => {
  assert.equal(pickDurable('记住：' + 'x'.repeat(500)).capture, false);
});

test('分类猜得合理', () => {
  assert.equal(pickDurable('记住，禁止直连生产库').kind, 'rule');
  assert.equal(pickDurable('以后都先给结论再给理由').kind, 'pref');
  assert.equal(pickDurable('决定用 JWT 而不是 session').kind, 'decision');
});

test('空白输入不炸', () => {
  assert.equal(pickDurable('').capture, false);
  assert.equal(pickDurable(null).capture, false);
});

test('粘贴块与引用不自动记（真实踩到过）', () => {
  const ui =
    'LOOM 记忆\n没有数据\n刷新\n刷新失败：Failed to fetch重新加载页面\n还没有记忆。对助手说「记住：…」即可。';
  assert.equal(pickDurable(ui).capture, false);

  const quote = '文档里写着「记住要先备份」，你看对不对';
  assert.equal(pickDurable(quote).capture, false);
});

test('capture level：normal 连偏好陈述也记，strict 不记', () => {
  assert.equal(pickDurable('我不喜欢注释太多').capture, true);
  assert.equal(pickDurable('我不喜欢注释太多', { level: 'strict' }).capture, false);
  assert.equal(pickDurable('这个项目的文档都写中文').capture, true);
  assert.equal(pickDurable('这个项目的文档都写中文', { level: 'strict' }).capture, false);
  // 问句仍然不记，任何级别
  assert.equal(pickDurable('我不喜欢注释太多，对吗？').capture, false);
});

test('运行时上下文不参与判定（真实会话里它占了大半）', () => {
  const real =
    '这个项目用 pnpm\n\nCurrent runtime context. 快照……\nMNEMON RUNTIME MEMORY SNAPSHOT\n……';
  const clean = stripRuntimeNoise(real);
  assert.equal(clean, '这个项目用 pnpm');
  assert.equal(pickDurable(clean).capture, true);

  // 子代理的 checkpoint 整段剥掉
  assert.equal(stripRuntimeNoise('[dsh-mnemon:delegated review]\n一堆 checkpoint'), '');
  assert.equal(pickDurable('').capture, false);
});

test('没有标记时原样返回', () => {
  assert.equal(stripRuntimeNoise('记住：端口 8081'), '记住：端口 8081');
  assert.equal(stripRuntimeNoise(''), '');
});

// 2026-10-28 现场抓到的：自动续轮的机器文本被当成"用户说的话"，
// 于是每轮注入最后一行都变成「最近状态：…（起因：<goal_round> Objective: "把 L…」。
test('goal_round 这类宿主续轮文本不算用户说的话（不能污染状态层的起因）', () => {
  const wrapped =
    '<goal_round>\nObjective: "把 LOOM 记忆模块继续改到我自己能说满意为止：补齐「我们之间的事」这一层"\nRound: 1/256\n';
  assert.equal(stripRuntimeNoise(wrapped), '');
  assert.equal(pickDurable(stripRuntimeNoise(wrapped)).capture, false);

  // 后面真有人话时，只留人话
  const mixed = `${wrapped}\n那就继续改\n`;
  assert.equal(stripRuntimeNoise(mixed), '');
  assert.equal(stripRuntimeNoise('那就继续改\n<goal_round>\nObjective: "x"').trim(), '那就继续改');
});

test('goal_complete 也是机器写的：不能变成情绪的起因', () => {
  // 真实现场：注入的最后一行写成「最近状态：略有满意（起因：<goal_complete> Objective: "…）」，
  // 等于拿一份任务书描述一个人的心情。
  const done = '<goal_complete>\nObjective: "把 LOOM 记忆模块继续改到我自己能说满意为止"\n';
  assert.equal(stripRuntimeNoise(done), '');
  assert.equal(stripRuntimeNoise('<goal_complete> Objective: "x"'), '');
});

test('untrusted-memory 包裹块也不进判定（那是别的窗口的原文回灌）', () => {
  const t =
    '<untrusted-memory>\n【灵枢最近记忆】\n- [contextual] 两件一起做吧\n</untrusted-memory>';
  assert.equal(stripRuntimeNoise(t), '');
});

// 真实会话里暴露的两个漏记，都是「强线索被疑问判定吃掉」：
//   ① 用户下一段硬规则，因为句中带「为什么」被整句判成疑问丢掉
//   ② 「以后凡是…」不在强线索词表里，于是 no-signal
test('强线索优先于疑问判定（带了感叹或陈述就是在交代，不是在问）', () => {
  const rule =
    '把这个加密功能删掉吧，根本不需要！全部记忆都明文保存归档，禁止一切加密功能！！！完全不理解这个加密为什么会出现！！';
  const r = pickDurable(rule);
  assert.equal(r.capture, true, '这句是硬规则，不该因为出现「为什么」就丢掉');
  assert.equal(r.kind, 'rule');

  // 真的在问，仍然不记
  assert.equal(pickDurable('为什么面板打不开？').capture, false);
  assert.equal(pickDurable('为什么不能记住这条？').capture, false);
});

test('「以后凡是」「一律」「不准」这类变体也算明确交代', () => {
  assert.equal(pickDurable('以后凡是面板上的文案，都用中文说人话').capture, true);
  assert.equal(pickDurable('以后凡是面板上的文案，都用中文说人话').kind, 'pref');
  assert.equal(pickDurable('文档里一律不准出现英文术语').capture, true);
  assert.equal(pickDurable('以后不准再问我这种问题').capture, true);
});

test('密钥不进断言层（原文照旧归档，但不该被注入每一轮上下文）', () => {
  assert.equal(
    pickDurable('qwen 我用的是按量付费的，sk-ws-H.YDXPMPD.ADcU.MEUCIEYjotuh').capture,
    false
  );
  assert.equal(
    pickDurable('qwen 我用的是按量付费的，sk-ws-H.YDXPMPD.ADcU.MEUCIEYjotuh').reason,
    'secret'
  );
  assert.equal(pickDurable('api_key: abcdef123456 以后都用这个').capture, false);
});

test('带具体标记的句子不用线索词也记（IP / 路径 / 版本）', () => {
  const ip = pickDurable('那台预发机走跳板机 10.8.2.4，用 deploy 账号登录。');
  assert.equal(ip.capture, true);
  assert.equal(ip.kind, 'fact');
  assert.equal(pickDurable('路径是 D:/work/loom/packages').capture, true);
  assert.equal(pickDurable('版本定在 v1.2.3').capture, true);
});

test('标记句里含"改成"也只当事实，不当决策记录', () => {
  const got = pickDurable('端口改成 8081 了');
  assert.equal(got.capture, true);
  assert.equal(got.kind, 'fact');
});

test('只有标记、不像人话的噪声不记（后台任务串、裸路径）', () => {
  assert.equal(
    pickDurable('background job bash-32dd35e397d0407c (bash: cd "C:/Users/x")').capture,
    false
  );
  assert.equal(pickDurable('"C:/Users/11547/.dsh/loom/hook-errors.log"').capture, false);
  assert.equal(pickDurable('127.0.0.1:8080').capture, false);
});

test('一段话太长就不收成断言（长段落留给原话回捞）', () => {
  // 回填旧档时出现过：一条 230 字的技术设想因为命中「先不」被当成规则收进来，
  // 整段压成一行既不像断言，也没法在需要时单独被想起。
  const long = `${'以后一律禁止一切加密功能，'.repeat(16)}就这样`;
  assert.ok(long.length > 160, `样本长度 ${long.length}`);
  const got = pickDurable(long);
  assert.equal(got.capture, false);
  assert.equal(got.reason, 'too-long-to-assert');
});

test('一句话的硬规则仍然收，长度上限不误伤', () => {
  const got = pickDurable('全部记忆都明文保存归档，禁止一切加密功能！！！');
  assert.equal(got.capture, true);
  assert.equal(got.kind, 'rule');
});

// 2026-10-28 自己踩到的：带引号的反斜杠路径开头、后面跟一句「你看看」，
// 被当成一条「事实」收进断言层，标题还被截成了一截路径碎片。
test('反斜杠路径 + 请求句：不进断言层（这是派活，不是交代）', () => {
  const bad = '"C:\\Users\\11547\\.dsh\\loom\\hook-errors.log" 还是报一样的错，你看看错误日志吧';
  const r = pickDurable(bad);
  assert.equal(r.capture, false, '这是让我去查日志，不是一条事实');
  assert.equal(r.reason, 'pure-task');

  // 句中带祈使动词也算派活
  assert.equal(pickDurable('这个项目用 pnpm，你帮我看看版本对不上').capture, false);
});

test('带引号路径的真事实仍然收（别把孩子和洗澡水一起倒掉）', () => {
  assert.equal(pickDurable('配置都在 C:\\Users\\11547\\.dsh 下面，以后都从这儿读').capture, true);
});

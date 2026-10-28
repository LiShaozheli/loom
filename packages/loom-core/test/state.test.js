/**
 * 面板快照（/loom/state）负载的单元测试。
 *
 * 这些用例以前写不出来：负载在 index.js 的闭包里现拼，要验证「库打不开时面板
 * 显示什么」「缓存到底有没有省下一次读档案」得把整个插件拖起来。
 * 抽成 lib/state.js 之后，给几个假依赖就能逐条钉住。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPanelState, createRecentCache, recentMessages } from '../../loom-dsh/lib/state.js';

/** 一条 msg 事件 */
const msg = (role, text, at = '2026-10-28T00:00:00Z') => ({
  event: { kind: 'msg', role, text, at },
});

/** 一条非消息事件 */
const evt = (kind) => ({ event: { kind, id: 'x' } });

const CONFIG = {
  budget: 300,
  hot: true,
  hotBytes: 2048,
  protocol: true,
  autoCapture: true,
  autoCaptureLevel: 'normal',
  epochDays: 7,
  render: 'legend',
  scope: 'global',
  memoryScope: 'shared',
  isolatedSessions: [],
  dbPath: '',
  dbPathEffective: '/home/u/.dsh/loom/loom.db',
};

/** 纪录 chronicle 被调用了什么，用来验证缓存真的生效 */
/**
 * @param {object} [opts]
 * @param {Array<{id: string, destroyed?: boolean}>} [opts.epochs]
 * @param {number} [opts.records]
 * @param {Record<string, number>} [opts.kinds]
 * @param {boolean} [opts.verifyOk]
 * @param {(n: number) => Array<any>} [opts.tail]
 */
function spyChronicle({
  epochs = [{ id: 'ep-1' }],
  records = 7,
  kinds = { msg: 4 },
  verifyOk = true,
  tail,
} = {}) {
  const calls = { head: 0, tail: 0 };
  return {
    calls,
    dir: '/tmp/chronicle',
    head: () => {
      calls.head += 1;
      return { size: 1000, seq: 100 };
    },
    tail: (epoch, n) => {
      calls.tail += 1;
      return tail ? tail(n) : [];
    },
    epochs: () => epochs,
    verifyFast: () => ({ ok: verifyOk }),
    stats: () => ({ records, kinds }),
  };
}

const fakeLedger = () => ({
  stats: () => ({ total: 12, byKind: { fact: 9, pref: 3 } }),
  recent: (n) =>
    Array.from({ length: n }, (_, i) => ({
      id: `abcdef123456${i}`,
      kind: 'fact',
      aiw: `fact-${i}`,
    })),
  docs: () => [{ id: 'doc-1', title: '标题', tags: ['a'], updated_at: '2026-10-27T00:00:00Z' }],
});

test('快照字段齐全，热记忆计数是数字而不是 undefined', () => {
  const out = buildPanelState({
    ledger: fakeLedger(),
    chronicle: spyChronicle(),
    epoch: 'ep-1',
    hot: { bytes: 512, counts: { rule: 1, pref: 2, fact: 3 } },
    recent: [],
    config: CONFIG,
  });

  assert.equal(out.total, 12);
  assert.equal(out.archived, 4, 'archived 取当前 epoch 的 msg 计数');
  assert.deepEqual(out.byKind, { fact: 9, pref: 3 });
  assert.equal(out.epoch, 'ep-1');
  assert.deepEqual(out.hot, { bytes: 512, rule: 1, pref: 2, fact: 3 });
  assert.equal(out.verify.ok, true);
  assert.equal(out.verify.events, 7);
  assert.equal(out.items.length, 50);
  assert.equal(out.items[0].id, 'abcdef12', '面板只显示 8 位 id');
  assert.equal(out.docs[0].updatedAt, '2026-10-27T00:00:00Z');
  assert.equal(out.config.dbPathEffective, '/home/u/.dsh/loom/loom.db');
});

test('hot.counts 缺字段时不炸，也不出现 undefined', () => {
  const out = buildPanelState({
    ledger: fakeLedger(),
    chronicle: spyChronicle(),
    epoch: 'ep-1',
    hot: { bytes: 0, counts: {} },
    recent: [],
    config: CONFIG,
  });
  assert.deepEqual(out.hot, { bytes: 0, rule: 0, pref: 0, fact: 0 });
});

test('库打不开：面板降级成空列表，而不是整页 500', () => {
  const out = buildPanelState({
    ledger: {
      stats: () => {
        throw new Error('database is not open');
      },
      recent: () => {
        throw new Error('database is not open');
      },
      docs: () => {
        throw new Error('database is not open');
      },
    },
    chronicle: spyChronicle(),
    epoch: 'ep-1',
    hot: { bytes: 0, counts: {} },
    recent: [],
    config: CONFIG,
  });
  assert.equal(out.total, 0);
  assert.deepEqual(out.byKind, {});
  assert.deepEqual(out.items, []);
  assert.deepEqual(out.docs, []);
});

test('验链失败与已销毁的 epoch：一个让 ok 变红，另一个不参与计数', () => {
  const out = buildPanelState({
    ledger: fakeLedger(),
    chronicle: spyChronicle({
      epochs: [{ id: 'ep-1' }, { id: 'ep-old', destroyed: true }],
      verifyOk: false,
      records: 3,
    }),
    epoch: 'ep-1',
    hot: { bytes: 0, counts: {} },
    recent: [],
    config: CONFIG,
  });
  assert.equal(out.verify.ok, false);
  assert.equal(out.verify.events, 3, '已销毁的 epoch 不计入 events');
});

test('最近消息：同一个文件大小直接复用缓存，不再读尾部', () => {
  const chronicle = spyChronicle({
    tail: (n) => [msg('user', '你好'), msg('assistant', '在')].slice(0, n),
  });
  const cache = createRecentCache();

  const first = recentMessages({ chronicle, epoch: 'ep-1', cache, want: 2 });
  assert.equal(chronicle.calls.tail, 1);
  assert.equal(first.length, 2);
  assert.equal(first[0].role, 'assistant', '最新的在前');

  const second = recentMessages({ chronicle, epoch: 'ep-1', cache, want: 2 });
  assert.equal(chronicle.calls.tail, 1, '大小没变就不该再读');
  assert.equal(second, first, '直接返回同一个数组，连拷贝都不做');
});

test('最近消息：档案长大之后必须重读', () => {
  let size = 1000;
  const chronicle = spyChronicle({ tail: () => [msg('user', 'hi')] });
  chronicle.head = () => ({ size, seq: 100 });
  const cache = createRecentCache();

  recentMessages({ chronicle, epoch: 'ep-1', cache, want: 1 });
  assert.equal(chronicle.calls.tail, 1);
  size = 2048;
  recentMessages({ chronicle, epoch: 'ep-1', cache, want: 1 });
  assert.equal(chronicle.calls.tail, 2, '文件变了就要重读');
});

test('最近消息：尾部凑不够目标条数时放大窗口，但不超过总条数', () => {
  const seen = [];
  const chronicle = spyChronicle({
    tail: (n) => {
      seen.push(n);
      // 模拟「窗口里大多是事件，只有最后一条是 msg」
      return Array.from({ length: n }, (_, i) =>
        i === n - 1 ? msg('user', '最后一句') : evt('doc')
      );
    },
  });
  // 真实档案里 seq 远大于一次窗口能取回的条数，这才是「放大窗口」的触发条件
  chronicle.head = () => ({ size: 1000, seq: 1000 });
  const cache = createRecentCache();

  const out = recentMessages({ chronicle, epoch: 'ep-1', cache, want: 3 });
  assert.equal(seen.length, 2, '第一窗口不够，应当再取一次');
  assert.ok(seen[1] > seen[0], '第二次窗口更大');
  assert.ok(seen[1] <= 1000, '不能要超过档案里真实条数');
  assert.equal(out.length, 1);
});

test('最近消息：过滤 tool 与非 msg，正文截到 240 字', () => {
  const long = 'x'.repeat(500);
  const chronicle = spyChronicle({
    tail: () => [msg('user', 'a'), msg('tool', '不该出现'), evt('claim'), msg('assistant', long)],
  });
  const out = recentMessages({ chronicle, epoch: 'ep-1', cache: createRecentCache(), want: 10 });
  assert.equal(out.length, 2);
  assert.deepEqual(
    out.map((r) => r.role),
    ['assistant', 'user']
  );
  assert.equal(out[0].text.length, 240);
});

test('最近消息：读档案炸了只让这一块空着', () => {
  const chronicle = spyChronicle();
  chronicle.head = () => {
    throw new Error('epoch 已销毁');
  };
  const out = recentMessages({ chronicle, epoch: 'ep-1', cache: createRecentCache(), want: 5 });
  assert.deepEqual(out, []);
});

// 密钥识别：宁可漏判，也不能把正常句子当成密钥吞掉。
//
// 真实档案里踩过一次：`sk-[A-Za-z0-9._-]{8,}` 里的 8 个字符太短，
// 于是 `paper-aiw/runs/task-aiw-03.txt` 里的 "sk-aiw-03.txt" 被当成
// OpenAI 密钥，243 条用户消息里有 57 条（23%）被静默丢掉——
// 用户看到的就是"怎么还是只记几条"。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickDurable } from '../src/autocapture.js';

const reason = (text) => pickDurable(text).reason;

test('文件名里的 sk- 不算密钥', () => {
  assert.notEqual(
    reason('用 read 工具读取文件 paper-aiw/runs/task-aiw-03.txt，按里面的指示作答。'),
    'secret'
  );
});

test('真的 OpenAI 密钥仍然拦住', () => {
  const key = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
  assert.equal(reason('我的 api key 是 ' + key + '，以后都用它'), 'secret');
});

test('Bearer 令牌仍然拦住', () => {
  assert.equal(reason('请求头用 Bearer abcdef1234567890abcdef，以后都这么发'), 'secret');
});

test('密码赋值仍然拦住', () => {
  assert.equal(reason('数据库密码: hunter2xyz，记住这个'), 'secret');
});

test('普通句子里的 token/secret 字样不算密钥', () => {
  assert.notEqual(reason('令牌刷新的时候总是 401，这个问题一直存在'), 'secret');
});

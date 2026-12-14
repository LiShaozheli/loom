// P5.2 存储后端注册表：默认 sqlite、内存后端、自定义工厂可切换
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStorage, registerStorageBackend, storageBackendNames } from '../src/storage.js';
import { SqliteLedger } from '../src/sqlite-ledger.js';

test('存储后端：sqlite 与 memory 都在注册表里，且可自定义工厂', () => {
  const names = storageBackendNames();
  assert.ok(names.includes('sqlite'));
  assert.ok(names.includes('memory'));
  let made = null;
  registerStorageBackend('dummy-test', (file) => {
    made = file;
    return new SqliteLedger(':memory:');
  });
  const l = createStorage('whatever.db', 'dummy-test');
  assert.equal(made, 'whatever.db');
  assert.equal(l.active().length, 0);
  l.close();
  const mem = createStorage('ignored.db', 'memory');
  assert.equal(mem.active().length, 0);
  mem.close();
});

test('存储后端：未知后端给出可读错误而不是静默落回 sqlite', () => {
  assert.throws(() => createStorage('x.db', 'no-such-backend'), /未知的存储后端/);
});

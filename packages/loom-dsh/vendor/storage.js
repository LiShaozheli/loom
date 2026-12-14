/**
 * P5.2 存储后端适配（最小接口）：
 * 插件只通过 createStorage(path, kind) 取得账本；默认 sqlite（SqliteLedger）。
 * 其他后端（如未来接外部 DB/服务）可 registerStorageBackend('name', factory) 注册，
 * 工厂返回与 SqliteLedger 同形的对象（active/get/search/put/link 等），L0 原文审计层仍留在本地。
 */
import { SqliteLedger } from './sqlite-ledger.js';

const factories = new Map();
export function registerStorageBackend(name, factory) {
  if (!name || typeof factory !== 'function') throw new TypeError('需要 name 与 factory');
  factories.set(String(name), factory);
}
registerStorageBackend('sqlite', (file) => new SqliteLedger(file));
// 内存后端（测试/临时会话用）：同形 SqliteLedger，进程退出即丢，不落盘。
registerStorageBackend('memory', () => new SqliteLedger(':memory:'));

export function createStorage(file, kind = 'sqlite') {
  const name = String(kind || 'sqlite');
  const factory = factories.get(name);
  if (!factory) {
    throw new Error(`未知的存储后端：${name}（可用：${[...factories.keys()].join('、')}）`);
  }
  return factory(file);
}

export function storageBackendNames() {
  return [...factories.keys()];
}

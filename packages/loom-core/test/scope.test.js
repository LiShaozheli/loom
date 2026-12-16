import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cwdBaseName, matchesIsolatedCwd, DEFAULT_ISOLATED_DIRS } from '../src/scope.js';

test('cwdBaseName 取最后一段，两种分隔符都认', () => {
  assert.equal(
    cwdBaseName('C:\\Users\\x\\.dsh\\profiles\\desktop\\会话\\群_955659558'),
    '群_955659558'
  );
  assert.equal(cwdBaseName('/home/u/sessions/群_465537728/'), '群_465537728');
  assert.equal(cwdBaseName('C:\\Users\\x\\im'), 'im');
  assert.equal(cwdBaseName(''), '');
  assert.equal(cwdBaseName(undefined), '');
});

test('群目录默认算独立', () => {
  assert.equal(matchesIsolatedCwd('C:\\a\\会话\\群_955659558'), true);
  assert.equal(matchesIsolatedCwd('C:\\a\\会话\\群_465537728'), true);
});

test('私聊目录与普通工作区不算独立', () => {
  assert.equal(matchesIsolatedCwd('C:\\a\\会话\\私聊_1154736596'), false);
  assert.equal(matchesIsolatedCwd('C:\\Users\\11547\\.dsh\\im'), false);
  assert.equal(matchesIsolatedCwd(''), false);
  // 只在目录名以它开头时才算，路径中间出现不算
  assert.equal(matchesIsolatedCwd('C:\\群_某处\\im'), false);
});

test('前缀可配置、大小写不敏感', () => {
  assert.equal(matchesIsolatedCwd('C:\\a\\GROUP_chat', ['group_']), true);
  assert.equal(matchesIsolatedCwd('C:\\a\\群_955659558', ['私聊_']), false);
  assert.deepEqual(DEFAULT_ISOLATED_DIRS, ['群_']);
  assert.equal(matchesIsolatedCwd('C:\\a\\群_1', []), false);
});

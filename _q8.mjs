import { scoreClaim } from './packages/loom-dsh/vendor/router.js';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('C:/Users/11547/.dsh/loom/loom.db', { readOnly: true });
const q = '上次说那个录播路径是哪个盘';
const route = { query: q, entities: [], kinds: ['fact'] };
for (const id of ['6caa3993', 'a6f60ea7', '36fa722f']) {
  const c = db
    .prepare('select id,kind,aiw,title,hints,body from claim where id like ?')
    .get(id + '%');
  if (!c) {
    console.log(id, '不存在');
    continue;
  }
  console.log(
    id,
    'score',
    scoreClaim({ ...c, hints: c.hints ?? null }, route).toFixed(3),
    '| hints:',
    JSON.stringify(c.hints)
  );
}
db.close();

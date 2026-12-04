// Worker thread for one filter list update: parse, compare and write with its own database
// connection, so DNS answers on the main thread are not held up. Answers {changed} or {error}.
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { prepareList, applyList } = require('./list-writer');

const { file, id, data, guarded, count } = workerData;
let db;
try {
  const { domains, stats } = prepareList(Buffer.from(data).toString('utf8'), { guarded, count });
  db = new DatabaseSync(file);
  // The DNS thread may be writing its query log; wait for it instead of failing.
  db.exec('PRAGMA busy_timeout=15000; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
  parentPort.postMessage({ changed: applyList(db, id, domains, stats) });
} catch (e) {
  parentPort.postMessage({ error: e.message });
} finally {
  try { db?.close(); } catch { /* already closed */ }
}

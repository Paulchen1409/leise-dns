// Turns a downloaded filter list into rows of list_domains. Used directly (tests, in-memory
// databases) and from list-worker.js, so large lists are parsed and compared off the thread
// that answers DNS. Only depends on node: modules and ./domains (both unpacked from the asar).
const { parseList } = require('./domains');

// Parses the text and applies the guard for unattended updates. Throws with a user-facing message.
function prepareList(text, { guarded = false, count = 0 } = {}) {
  const result = parseList(text);
  if (!result.domains.length) throw new Error('Keine nutzbaren Domain-Regeln gefunden. Die bisherige Liste bleibt erhalten.');
  if (guarded && count >= 1000 && result.domains.length < count / 2) throw new Error(`Die neue Liste ist ungewöhnlich klein (${result.domains.length} statt ${count} Domains). Die bisherige Liste bleibt erhalten; „Aktualisieren“ übernimmt sie trotzdem.`);
  return { domains: result.domains, stats: { skipped: result.skipped, total: result.total, used: result.used } };
}

// Writes only what changed. The comparison reads outside the transaction (WAL lets other
// connections keep writing meanwhile); the write lock is held only for the actual changes.
// Only one update per list runs at a time (Filters.busy), so the read stays valid.
function applyList(db, id, domains, stats = {}, chunk = 5000) {
  if (!db.prepare('SELECT id FROM lists WHERE id=?').get(id)) throw new Error('Liste wurde entfernt.');
  const wanted = new Set(domains);
  const present = new Set(); const removed = []; const added = [];
  for (const { domain } of db.prepare('SELECT domain FROM list_domains WHERE list_id=?').iterate(id)) {
    present.add(domain);
    if (!wanted.has(domain)) removed.push(domain);
  }
  for (const d of wanted) if (!present.has(d)) added.push(d);
  const remove = db.prepare('DELETE FROM list_domains WHERE list_id=? AND domain=?');
  const insert = db.prepare('INSERT OR IGNORE INTO list_domains VALUES(?,?)');
  const changes = [...removed.map(d => [remove, d]), ...added.map(d => [insert, d])];
  // Small transactions keep each write lock short. A run that stops halfway leaves the list
  // partly updated but not marked as updated, so the next update completes it.
  for (let i = 0; i < changes.length || i === 0; i += chunk) {
    const last = i + chunk >= changes.length;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare('SELECT id FROM lists WHERE id=?').get(id)) throw new Error('Liste wurde entfernt.');
      for (const [statement, d] of changes.slice(i, i + chunk)) statement.run(id, d);
      if (last) db.prepare('UPDATE lists SET updated=?,skipped=?,rules=?,used=?,error=NULL WHERE id=?').run(Date.now(), stats.skipped || 0, stats.total || 0, stats.used || 0, id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return changes.length > 0;
}

module.exports = { prepareList, applyList };

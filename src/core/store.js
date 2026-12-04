const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { normalizeDomain, matches } = require('./domains');
const { prepareList, applyList } = require('./list-writer');
// [id, name, url, enabled by default, category]
const PRESETS = [
  ['stevenblack', 'StevenBlack', 'https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts', 1, 'ads'],
  ['easylist', 'EasyList', 'https://easylist.to/easylist/easylist.txt', 0, 'ads'],
  ['easyprivacy', 'EasyPrivacy', 'https://easylist.to/easylist/easyprivacy.txt', 0, 'ads'],
  // URLhaus itself now requires a personal key for downloads; this project republishes its data.
  ['urlhaus', 'URLhaus', 'https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-hosts.txt', 1, 'malware'],
  ['phishingarmy', 'Phishing Army', 'https://phishing.army/download/phishing_army_blocklist.txt', 1, 'phishing']
];
// Malware and phishing blocks lead to the Leise DNS block page instead of a plain DNS error.
const THREATS = { malware: 'Malware', phishing: 'Phishing' };
class Store {
  constructor(file) {
    this.file = file; this.db = new DatabaseSync(file);
    // A list update in the worker thread holds the write lock only briefly; wait for it.
    this.db.exec('PRAGMA busy_timeout=3000;');
    // synchronous=NORMAL is safe with WAL (no corruption, at most the last moments are lost on a power cut)
    // and avoids a disk flush for every commit.
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rules (domain TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('white','black')));
      CREATE TABLE IF NOT EXISTS lists (id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL, preset INTEGER DEFAULT 0, updated INTEGER, skipped INTEGER DEFAULT 0, error TEXT);
      CREATE TABLE IF NOT EXISTS list_domains (list_id TEXT REFERENCES lists(id) ON DELETE CASCADE, domain TEXT, PRIMARY KEY(list_id,domain));
      CREATE TABLE IF NOT EXISTS queries (id INTEGER PRIMARY KEY, time INTEGER NOT NULL, domain TEXT NOT NULL, type TEXT, status TEXT NOT NULL, reason TEXT, ms INTEGER);
      CREATE INDEX IF NOT EXISTS query_time ON queries(time);
      CREATE TABLE IF NOT EXISTS hours (time INTEGER PRIMARY KEY, total INTEGER NOT NULL, blocked INTEGER NOT NULL, errors INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS top_domains (day TEXT, domain TEXT, count INTEGER NOT NULL, PRIMARY KEY(day,domain));`);
    if (!this.db.prepare('PRAGMA table_info(lists)').all().some(c => c.name === 'category')) this.db.exec("ALTER TABLE lists ADD COLUMN category TEXT NOT NULL DEFAULT 'ads'");
    // The program that asked (0.10): filled in when Windows reports it, often a moment later.
    if (!this.db.prepare('PRAGMA table_info(queries)').all().some(c => c.name === 'program')) this.db.exec('ALTER TABLE queries ADD COLUMN program TEXT');
    for (const column of ['rules', 'used']) {
      if (!this.db.prepare('PRAGMA table_info(lists)').all().some(c => c.name === column)) this.db.exec(`ALTER TABLE lists ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    }
    const insert = this.db.prepare('INSERT OR IGNORE INTO lists(id,name,url,enabled,preset,category) VALUES(?,?,?,?,1,?)');
    const category = this.db.prepare('UPDATE lists SET category=? WHERE id=? AND preset=1');
    // Existing installations follow a changed address. IGNORE: a custom list may already use it.
    const address = this.db.prepare('UPDATE OR IGNORE lists SET url=? WHERE id=? AND preset=1');
    PRESETS.forEach(row => { insert.run(...row); category.run(row[4], row[0]); address.run(row[2], row[0]); });
    this.reload(); this.prune();
  }
  get(key, fallback) { const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row ? JSON.parse(row.value) : fallback; }
  set(key, value) { this.db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, JSON.stringify(value)); }
  transaction(fn) { this.db.exec('BEGIN'); try { const r = fn(); this.db.exec('COMMIT'); return r; } catch(e) { this.db.exec('ROLLBACK'); throw e; } }
  // Own rules only: a few entries, fast. Changing them must not reload the large filter lists,
  // which would hold up DNS answers for about a second.
  reloadRules() {
    this.generation = (this.generation || 0) + 1;
    const white = new Set(), black = new Set();
    for (const r of this.db.prepare('SELECT * FROM rules').all()) (r.kind === 'white' ? white : black).add(r.domain);
    this.white = white; this.black = black;
  }
  reload() {
    this.reloadRules(); this.listCounts = null;
    const steps = this.loadLists(); while (!steps.next().done) { /* all at once */ }
  }
  // Same result as reload() for the filter lists, in small steps: DNS answers keep flowing
  // meanwhile. The old sets stay in use until the swap at the end.
  async reloadLists() {
    const generation = this.generation = (this.generation || 0) + 1; this.listCounts = null;
    const pause = () => new Promise(resolve => setImmediate(resolve));
    const steps = this.loadLists(() => generation === this.generation); // A newer reload has fresher data.
    while (!steps.next().done) { await pause(); if (generation !== this.generation) return; }
  }
  // One pass over the enabled lists, row by row (never all rows as objects at once: that peak
  // stayed in the process as unused memory). Each domain string is kept once, and all domains of
  // a list share one frozen info object. A domain on both kinds of list counts as phishing.
  // Yields every 5000 rows; swaps the new sets in at the end unless current() says otherwise.
  *loadLists(current = () => true) {
    const filtered = new Set(); const threats = new Map(); const info = new Map(); let n = 0;
    const rows = this.db.prepare('SELECT d.domain, l.id, l.category, l.name FROM list_domains d JOIN lists l ON l.id=d.list_id WHERE l.enabled=1').iterate();
    for (const r of rows) {
      filtered.add(r.domain);
      if (r.category === 'phishing' || r.category === 'malware') {
        const known = threats.get(r.domain);
        if (!known || (known.category === 'malware' && r.category === 'phishing')) {
          let entry = info.get(r.id);
          if (!entry) info.set(r.id, entry = Object.freeze({ category: r.category, list: r.name }));
          threats.set(r.domain, entry);
        }
      }
      if (++n % 5000 === 0) yield;
    }
    if (current()) { this.filtered = filtered; this.threats = threats; }
  }
  // Malware/phishing match for a domain (including subdomains), unless it is allowed.
  threat(domain) {
    if (matches(this.white, domain)) return null;
    for (let d = String(domain).toLowerCase().replace(/\.$/, ''); d.includes('.'); d = d.slice(d.indexOf('.') + 1)) {
      const hit = this.threats.get(d);
      if (hit) return { ...hit, label: THREATS[hit.category], matched: d };
    }
    return null;
  }
  reason(domain) {
    if (matches(this.white, domain)) return null;
    if (matches(this.black, domain)) return 'Eigene Sperrliste';
    const threat = this.threat(domain);
    if (threat) return `${threat.label} · ${threat.list}`;
    return matches(this.filtered, domain) ? 'Filterliste' : null;
  }
  rules(kind) { if (!['white','black'].includes(kind)) throw new Error('Ungültige Liste.'); return this.db.prepare('SELECT domain FROM rules WHERE kind=? ORDER BY domain').all(kind).map(r => r.domain); }
  addRule(kind, input) {
    if (!['white','black'].includes(kind)) throw new Error('Ungültige Liste.');
    const domain = normalizeDomain(input);
    this.db.prepare('INSERT OR REPLACE INTO rules VALUES(?,?)').run(domain, kind); this.reloadRules(); return domain;
  }
  removeRule(kind, domain) { this.db.prepare('DELETE FROM rules WHERE domain=? AND kind=?').run(domain,kind); this.reloadRules(); }
  // Counting 300,000+ list rows is the expensive part of every dashboard refresh, so the counts
  // are kept until a list's domains change (writeList, importList, reload, reloadLists).
  lists() {
    this.listCounts ??= new Map(this.db.prepare('SELECT list_id, COUNT(*) n FROM list_domains GROUP BY list_id').all().map(r => [r.list_id, r.n]));
    return this.db.prepare('SELECT * FROM lists ORDER BY preset DESC,name').all().map(l => ({ ...l, count: this.listCounts.get(l.id) || 0 }));
  }
  // Writes only what changed, which keeps the transaction short. Returns whether anything changed.
  // stats may be the old skipped-count or {skipped, total, used}.
  writeList(id, domains, skipped = 0) {
    const stats = skipped && typeof skipped === 'object' ? skipped : { skipped: skipped || 0, total: 0, used: 0 };
    this.flush(); this.listCounts = null;
    return applyList(this.db, id, domains, stats);
  }
  // Downloaded list text → database. With a database file this runs in a worker thread, so
  // parsing and comparing a list of 100,000+ domains does not hold up DNS answers.
  async importList(id, data, { guarded = false, count = 0 } = {}) {
    if (!this.file || this.file === ':memory:') {
      const { domains, stats } = prepareList(Buffer.from(data).toString('utf8'), { guarded, count });
      return this.writeList(id, domains, stats);
    }
    this.flush();
    const script = path.join(__dirname, 'list-worker.js').replace('app.asar', 'app.asar.unpacked');
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(script, { workerData: { file: this.file, id, data, guarded, count } });
      let answer = null;
      worker.once('message', m => { answer = m; });
      worker.once('error', reject);
      worker.once('exit', code => answer ? resolve(answer) : reject(new Error(`Listen-Update abgebrochen (Code ${code}).`)));
    });
    this.listCounts = null;
    if (result.error) throw new Error(result.error);
    return result.changed;
  }
  replaceList(id, domains, skipped) { this.writeList(id, domains, skipped); this.reload(); }
  // Writes one query entry right away (tests, review data). The DNS service uses enqueue().
  log(entry) { this.transaction(() => this.write(entry)); return entry; }
  write(entry) {
    const now = entry.time || Date.now(); const hour = Math.floor(now / 3600000) * 3600000;
    const d = new Date(now); const day = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    const s = this.logStatements ??= {
      query: this.db.prepare('INSERT INTO queries(time,domain,type,status,reason,ms,program) VALUES(?,?,?,?,?,?,?)'),
      hour: this.db.prepare('INSERT INTO hours VALUES(?,?,?,?) ON CONFLICT(time) DO UPDATE SET total=total+excluded.total,blocked=blocked+excluded.blocked,errors=errors+excluded.errors'),
      top: this.db.prepare('INSERT INTO top_domains VALUES(?,?,1) ON CONFLICT(day,domain) DO UPDATE SET count=count+1')
    };
    const row = s.query.run(now,entry.domain,entry.type,entry.status,entry.reason || '', entry.ms || 0, entry.program || null);
    entry.id = Number(row.lastInsertRowid); entry.time = now;
    s.hour.run(hour,1,Number(entry.status === 'blocked'),Number(entry.status === 'error'));
    if (entry.status === 'blocked') s.top.run(day,entry.domain);
  }
  // DNS answers must not wait for the disk: entries are collected and written together
  // a moment later in one transaction. Readers flush first, so they always see everything.
  enqueue(entry) {
    entry.time ||= Date.now();
    (this.pending ??= []).push(entry);
    if (!entry.program && this.tracksPrograms) this.awaitProgram(entry);
    // Never written inline: the caller is about to send a DNS answer. Large batches go out right after it.
    const run = () => { this.flushTimer = null; try { this.flush(); } catch (e) { this.onFlushError?.(e); } };
    if (this.pending.length >= 200 && !this.flushSoon) { this.flushSoon = true; setImmediate(() => { this.flushSoon = false; run(); }); }
    else if (!this.flushTimer) { this.flushTimer = setTimeout(run, 250); this.flushTimer.unref?.(); }
    return entry;
  }
  flush() {
    clearTimeout(this.flushTimer); this.flushTimer = null;
    const batch = this.pending; if (!batch?.length) return;
    this.pending = [];
    // Never wait for the lock here (a list update may hold it briefly): this runs on the DNS
    // thread. If the database is busy, the entries simply go out with the next attempt.
    this.db.exec('PRAGMA busy_timeout=0');
    try { this.transaction(() => { for (const entry of batch) this.write(entry); }); }
    catch (e) {
      if (!/locked|busy/i.test(e.message)) throw e;
      this.pending = batch.concat(this.pending);
      if (!this.flushTimer) { this.flushTimer = setTimeout(() => { this.flushTimer = null; try { this.flush(); } catch (err) { this.onFlushError?.(err); } }, 100); this.flushTimer.unref?.(); }
    }
    finally { this.db.exec('PRAGMA busy_timeout=3000'); }
  }
  // Windows usually reports the asking program a few hundred milliseconds after the query was
  // answered. Entries without one wait here briefly; assignProgram() fills them in, also when
  // they are already written.
  awaitProgram(entry) {
    const waiting = (this.unassigned ??= new Map());
    let list = waiting.get(entry.domain);
    if (!list) waiting.set(entry.domain, list = []);
    list.push(entry);
    if (waiting.size > 3000) {
      const cut = Date.now() - 20000;
      for (const [domain, entries] of waiting) { const kept = entries.filter(e => e.time >= cut); if (kept.length) waiting.set(domain, kept); else waiting.delete(domain); }
    }
  }
  assignProgram(domain, program, at = Date.now()) {
    const list = this.unassigned?.get(domain); if (!list || !program) return 0;
    const matched = list.filter(e => Math.abs(e.time - at) < 20000);
    if (!matched.length) return 0;
    const rest = list.filter(e => !matched.includes(e));
    if (rest.length) this.unassigned.set(domain, rest); else this.unassigned.delete(domain);
    const update = this.db.prepare('UPDATE queries SET program=? WHERE id=? AND program IS NULL');
    for (const e of matched) { e.program = program; if (e.id) { try { update.run(program, e.id); } catch { /* busy: the name stays without program */ } } }
    return matched.length;
  }
  queries({search = '', status = 'all', before = null} = {}) {
    this.flush();
    const term = `%${String(search).slice(0,253).replace(/[!%_]/g,'!$&')}%`;
    return this.db.prepare(`SELECT * FROM queries WHERE (domain LIKE ? ESCAPE '!' OR program LIKE ? ESCAPE '!') AND (?='all' OR status=?) AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT 200`).all(term,term,status,status,before,before);
  }
  stats(days = 1) {
    days = [1,7,30].includes(days) ? days : 1; this.flush();
    const start = new Date(); start.setHours(0,0,0,0); start.setDate(start.getDate()-days+1);
    const from = start.getTime();
    const totals = this.db.prepare('SELECT COALESCE(SUM(total),0) total,COALESCE(SUM(blocked),0) blocked,COALESCE(SUM(errors),0) errors FROM hours WHERE time>=?').get(from);
    const rows = this.db.prepare('SELECT * FROM hours WHERE time>=? ORDER BY time').all(from);
    const map = new Map(rows.map(r=>[r.time,r])); const history=[];
    for(let t=Math.floor(from/3600000)*3600000;t<=Date.now();t+=3600000) history.push(map.get(t)||{time:t,total:0,blocked:0,errors:0,noData:true}); // No row: the PC or the protection was off, which is not the same as zero queries.
    const day = `${start.getFullYear()}-${String(start.getMonth()+1).padStart(2,'0')}-${String(start.getDate()).padStart(2,'0')}`;
    const top = this.db.prepare('SELECT domain,SUM(count) count FROM top_domains WHERE day>=? GROUP BY domain ORDER BY count DESC LIMIT 8').all(day);
    return {...totals, rate:totals.total ? totals.blocked/totals.total*100 : 0, history, top};
  }
  exportQueries({ search = '', status = 'all' } = {}) {
    const term = `%${String(search).slice(0, 253).replace(/[!%_]/g, '!$&')}%`;
    if (!['all', 'allowed', 'blocked', 'error'].includes(status)) throw new Error('Ungültiger Status.');
    this.flush();
    return this.db.prepare(`SELECT time,domain,type,status,reason,ms,program FROM queries WHERE (domain LIKE ? ESCAPE '!' OR program LIKE ? ESCAPE '!') AND (?='all' OR status=?) ORDER BY id DESC LIMIT ?`).all(term, term, status, status, Store.KEEP_MAX);
  }
  prune() {
    // Everything for 7 days at most. Allowed queries: the latest KEEP_ALL entries (about a day of
    // heavy use). Blocked and failed ones, which are what people look up later, stay the full
    // 7 days, with KEEP_MAX as an upper bound for the whole table.
    this.db.prepare('DELETE FROM queries WHERE time<?').run(Date.now()-7*86400000);
    this.db.prepare("DELETE FROM queries WHERE status='allowed' AND id < (SELECT COALESCE(MAX(id),0)-? FROM queries)").run(Store.KEEP_ALL);
    this.db.prepare('DELETE FROM queries WHERE id < (SELECT COALESCE(MAX(id),0)-? FROM queries)').run(Store.KEEP_MAX);
    this.db.prepare('DELETE FROM hours WHERE time<?').run(Date.now()-90*86400000);
    const limit = new Date(Date.now()-90*86400000).toISOString().slice(0,10);
    this.db.prepare('DELETE FROM top_domains WHERE day<?').run(limit);
  }
  memory() {
    const usage = process.memoryUsage();
    return {
      rss: usage.rss, heapUsed: usage.heapUsed,
      filtered: this.filtered.size,
      threats: this.threats.size, rules: this.white.size + this.black.size
    };
  }
  close() { try { this.flush(); } finally { this.db.close(); } }
  exportRules() {
    return {
      leise: 1, kind: 'rules', exported: new Date().toISOString(),
      white: this.rules('white'), black: this.rules('black'),
      upstream: this.get('upstream', 'cloudflare'), autoUpdate: this.get('autoUpdate', true)
    };
  }
  // Validates every domain before anything is written. Whitelist wins over blacklist.
  previewRules(data) {
    if (!data || data.kind !== 'rules' || data.leise !== 1) throw new Error('Diese Datei ist keine Leise-DNS-Sicherung.');
    const whiteIn = Array.isArray(data.white) ? data.white : [];
    const blackIn = Array.isArray(data.black) ? data.black : [];
    if (whiteIn.length + blackIn.length > 20000) throw new Error('Die Sicherung enthält zu viele Regeln.');
    return { white: whiteIn.map(domain => normalizeDomain(String(domain))).length, black: blackIn.map(domain => normalizeDomain(String(domain))).length };
  }
  importRules(data, { mode = 'merge' } = {}) {
    if (!data || data.kind !== 'rules' || data.leise !== 1) throw new Error('Diese Datei ist keine Leise-DNS-Sicherung.');
    const whiteIn = Array.isArray(data.white) ? data.white : [];
    const blackIn = Array.isArray(data.black) ? data.black : [];
    if (whiteIn.length + blackIn.length > 20000) throw new Error('Die Sicherung enthält zu viele Regeln.');
    const white = whiteIn.map(domain => normalizeDomain(String(domain)));
    const black = blackIn.map(domain => normalizeDomain(String(domain)));
    this.transaction(() => {
      if (mode === 'replace') this.db.prepare('DELETE FROM rules').run();
      const insert = this.db.prepare('INSERT OR REPLACE INTO rules VALUES(?,?)');
      for (const domain of black) insert.run(domain, 'black');
      for (const domain of white) insert.run(domain, 'white');
      if (['cloudflare', 'google', 'quad9'].includes(data.upstream)) this.set('upstream', data.upstream);
      if (typeof data.autoUpdate === 'boolean') this.set('autoUpdate', data.autoUpdate);
    });
    this.reloadRules();
    return { white: white.length, black: black.length, mode };
  }
}
Store.KEEP_ALL = 150000;
Store.KEEP_MAX = 500000;
module.exports = { Store, THREATS };

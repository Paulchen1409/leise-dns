// error.log in the user data folder, shared by the app and the DNS service process.
// One entry per line: ISO time, a tab, the source, a tab, the message (stack on the same
// line with " | " separators). Kept small: at 512 KB it moves to error.log.old.
const fs = require('node:fs');
const path = require('node:path');
const LIMIT = 512 * 1024;

function errorLog(dataPath) {
  const file = path.join(dataPath, 'error.log');
  function write(source, error) {
    const text = String(error?.stack || error?.message || error).replace(/\r?\n\s*/g, ' | ').slice(0, 4000);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > LIMIT) fs.renameSync(file, file + '.old');
      fs.appendFileSync(file, `${new Date().toISOString()}\t${source}\t${text}\n`);
    } catch { /* Logging must never take the app down. */ }
  }
  // Newest first. Older lines from error.log.old follow when the current file is short.
  function read(limit = 50) {
    const lines = [];
    for (const f of [file, file + '.old']) {
      try { lines.unshift(...fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)); } catch { /* missing */ }
    }
    const entries = [];
    for (const line of lines) {
      // 0.7.3 wrote "time kind: stack" with the stack on the following, indented lines.
      if (/^\s/.test(line) && entries.length) { entries.at(-1).message += ' | ' + line.trim(); continue; }
      const [time, source, ...rest] = line.split('\t');
      if (rest.length) { entries.push({ time: Date.parse(time) || 0, source: source || '', message: rest.join('\t') }); continue; }
      const old = /^(\S+) (\w+): (.*)$/.exec(line);
      entries.push(old ? { time: Date.parse(old[1]) || 0, source: 'app', message: old[3] } : { time: 0, source: '', message: line });
    }
    // Same millisecond: the later line is the newer one.
    entries.forEach((e, i) => { e.order = i; });
    entries.sort((a, b) => b.time - a.time || b.order - a.order);
    entries.forEach(e => { delete e.order; });
    return { total: entries.length, entries: entries.slice(0, limit) };
  }
  function text() {
    let out = '';
    for (const f of [file + '.old', file]) { try { out += fs.readFileSync(f, 'utf8'); } catch { /* missing */ } }
    return out;
  }
  return { file, write, read, text };
}
module.exports = { errorLog };

// The DNS service in its own process (Electron utilityProcess). The window, tray and dialogs
// stay in the app process; whatever happens there cannot hold up DNS answers, and a crash
// here is restarted by the app (see src/main/service-client.js).
//
// Messages from the app:   {type:'init', ...} once, then {type:'call', id, method, args}
//                          and {type:'response', id, ok, value|error} for our own requests.
// Messages to the app:     {type:'ready'}, {type:'reply', id, ok, value|error},
//                          {type:'changed', status}, {type:'query'} (at most every 400 ms),
//                          {type:'request', id, method, args} (Windows DPAPI via safeStorage).
const path = require('node:path');
const { Service } = require('../core/service');
const { errorLog } = require('../core/error-log');

const port = process.parentPort;
let service, log, init, queryTimer = null;
const send = message => { try { port.postMessage(message); } catch { /* app is gone */ } };

process.on('uncaughtException', e => log ? log.write('dienst', e) : console.error(e));
process.on('unhandledRejection', e => log ? log.write('dienst', e) : console.error(e));

// Requests to the app (safeStorage only exists there).
let nextRequest = 1; const requests = new Map();
function request(method, ...args) {
  const id = nextRequest++;
  return new Promise((resolve, reject) => { requests.set(id, { resolve, reject }); send({ type: 'request', id, method, args }); });
}

// Simulated Windows DNS for the UI smoke test: never touches the system.
function testDns() {
  return { last: { configured: false, partial: false, adapters: [] }, task: { state: 'missing', error: '' },
    async inspect() { return this.last; }, async command() { throw new Error('Im Testmodus sind DNS-Änderungen gesperrt.'); }, async close() {} };
}

const methods = {
  status: () => service.status(),
  invoke: (action, args) => service.invoke(action, args),
  changed: () => service.changed(),
  resumeSaved: () => service.resumeSaved().catch(e => { service.error = e.message; service.changed(); }),
  close: async () => { await service.close(); },
  'lang:set': lang => {
    const next = lang === 'en' ? 'en' : 'de';
    if (service.store.get('lang', 'de') !== next) { service.store.set('lang', next); service.changed(); }
  },
  // The latest check, refreshed if older than an hour, so the installer data is current.
  'update:info': async () => {
    const last = service.updateInfo || service.store.get('updateCheck', null);
    return (!last || !('download' in last) || Date.now() - (last.checked || 0) > 3600000) ? service.checkForUpdate({ force: true }) : last;
  },
  'update:url': () => service.updateInfo?.url || service.store.get('updateCheck', null)?.url || '',
  'blockpage:info': () => ({ status: service.blockPage?.status() || null, port: service.blockPage?.ports.http || 80 }),
  'rules:export': () => service.store.exportRules(),
  'rules:preview': data => service.store.previewRules(data),
  'rules:import': (data, mode) => { const result = service.store.importRules(data, { mode }); service.changed(); return result; },
  'queries:export': filter => service.store.exportQueries(filter)
};
// Only in the smoke test: review data and checks against the isolated test database.
const smokeMethods = {
  'smoke:seed': () => { require('../main/smoke-data').seed(service); service.changed(); },
  'smoke:log': domains => { for (const domain of domains) service.proxy.emit('query', service.store.log({ domain, type: 'A', status: 'blocked', reason: 'Filterliste', ms: 3 })); },
  'smoke:lang': () => service.store.get('lang', 'de')
};

async function start(options) {
  init = options;
  log = errorLog(options.userData);
  const blockPage = {
    protect: s => request('protect', s).then(v => Buffer.from(v)),
    unprotect: b => request('unprotect', new Uint8Array(b)),
    ...(options.smoke ? { ports: { http: 15380, https: 15443 }, certStore: { async has() { return false; }, async add() { throw new Error('Testmodus'); }, async remove() {} } } : {})
  };
  if (options.smoke) for (const f of ['leise.sqlite', 'leise.sqlite-wal', 'leise.sqlite-shm']) require('node:fs').rmSync(path.join(options.userData, f), { force: true });
  service = new Service(options.userData, { port: options.port, dns: options.smoke ? testDns() : undefined, blockPage });
  service.on('changed', status => send({ type: 'changed', status }));
  // The dashboard only needs to know that something happened, not every single query.
  service.on('query', () => { if (!queryTimer) queryTimer = setTimeout(() => { queryTimer = null; send({ type: 'query' }); }, 400); });
  // Malware/phishing blocked: the app shows a Windows notification. Windows usually names the
  // asking program a moment after the answer, so the message waits for it briefly.
  service.on('threat', ({ domain, category, list, entry }) => {
    if (!service.store.get('notifyThreats', true)) return;
    setTimeout(() => send({ type: 'threat', domain, category, list, program: entry.program || service.programs?.lookup(domain) || null }), 1500);
  });
  await service.start({ download: !options.smoke });
  send({ type: 'ready', status: service.status() });
}

port.on('message', async ({ data }) => {
  if (data?.type === 'init') {
    try { await start(data); }
    catch (e) { log?.write('dienst', e); send({ type: 'failed', error: e.message }); }
    return;
  }
  if (data?.type === 'response') {
    const pending = requests.get(data.id); requests.delete(data.id);
    if (pending) data.ok ? pending.resolve(data.value) : pending.reject(new Error(data.error));
    return;
  }
  if (data?.type !== 'call') return;
  const fn = methods[data.method] || (init?.smoke && smokeMethods[data.method]);
  try {
    if (!fn || !service) throw new Error('Unbekannte Aktion.');
    send({ type: 'reply', id: data.id, ok: true, value: await fn(...(data.args || [])) });
  } catch (e) {
    send({ type: 'reply', id: data.id, ok: false, error: e.message });
  }
});

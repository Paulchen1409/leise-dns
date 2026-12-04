// App side of the DNS service process (src/service/host.js). Starts it, forwards calls,
// keeps the latest status for the tray, answers its DPAPI requests and restarts it if it
// ends unexpectedly, so DNS is back within seconds instead of staying broken.
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { utilityProcess } = require('electron');

const HOST = path.join(__dirname, '../service/host.js');
const START_TIMEOUT = 60000;

class ServiceClient extends EventEmitter {
  constructor({ userData, port, smoke = false, safeStorage, log }) {
    super();
    Object.assign(this, { userData, port, smoke, safeStorage, log });
    this.status = null; this.calls = new Map(); this.nextId = 1; this.child = null;
    this.closing = false; this.restarts = []; this.ready = null;
  }
  start() {
    this.ready = new Promise((resolve, reject) => {
      const child = this.child = utilityProcess.fork(HOST, [], { serviceName: 'Leise DNS Dienst', stdio: 'inherit' });
      const timer = setTimeout(() => reject(new Error('Der DNS-Dienst ist nicht rechtzeitig gestartet.')), START_TIMEOUT);
      child.on('spawn', () => child.postMessage({ type: 'init', userData: this.userData, port: this.port, smoke: this.smoke }));
      child.on('message', message => this.receive(message, { resolve, reject, timer }));
      child.on('exit', code => { clearTimeout(timer); this.exited(child, code, reject); });
    });
    return this.ready;
  }
  receive(message, { resolve, reject, timer }) {
    switch (message?.type) {
      case 'ready': clearTimeout(timer); this.status = message.status; this.emit('changed', this.status); resolve(); break;
      case 'failed': clearTimeout(timer); reject(new Error(message.error)); break;
      case 'changed': this.status = message.status; this.emit('changed', this.status); break;
      case 'query': this.emit('query'); break;
      case 'threat': this.emit('threat', { domain: message.domain, category: message.category, list: message.list, program: message.program }); break;
      case 'reply': {
        const call = this.calls.get(message.id); this.calls.delete(message.id);
        if (call) message.ok ? call.resolve(message.value) : call.reject(new Error(message.error));
        break;
      }
      case 'request': this.answer(message); break;
    }
  }
  // Windows DPAPI for the block page key; only these two, nothing else is reachable this way.
  answer({ id, method, args }) {
    try {
      let value;
      if (method === 'protect') value = new Uint8Array(this.safeStorage.encryptString(String(args[0])));
      else if (method === 'unprotect') value = this.safeStorage.decryptString(Buffer.from(args[0]));
      else throw new Error('Unbekannte Anfrage.');
      this.child?.postMessage({ type: 'response', id, ok: true, value });
    } catch (e) { this.child?.postMessage({ type: 'response', id, ok: false, error: e.message }); }
  }
  exited(child, code, reject) {
    if (child !== this.child) return;
    this.child = null;
    for (const call of this.calls.values()) call.reject(new Error('Der DNS-Dienst wurde beendet.'));
    this.calls.clear();
    if (this.closing) { this.emit('closed'); return; }
    reject(new Error(`Der DNS-Dienst wurde beendet (Code ${code}).`));
    this.log?.write('app', `DNS-Dienst unerwartet beendet (Code ${code}), wird neu gestartet.`);
    // At most five restarts in ten minutes: a service that keeps crashing needs a person.
    const now = Date.now(); this.restarts = this.restarts.filter(t => now - t < 600000);
    if (this.restarts.length >= 5) {
      this.status = { ...(this.status || {}), running: false, active: false, busy: false, error: 'Der DNS-Dienst stürzt wiederholt ab. Bitte Leise DNS neu starten und unter Einstellungen → Diagnose nachsehen.' };
      this.emit('changed', this.status); return;
    }
    this.restarts.push(now);
    setTimeout(() => {
      if (this.closing) return;
      this.start().then(() => { this.emit('restarted'); return this.call('resumeSaved'); })
        .catch(e => this.log?.write('app', e));
    }, 1000);
  }
  call(method, ...args) {
    if (!this.child) return Promise.reject(new Error('Der DNS-Dienst läuft gerade nicht. Bitte kurz warten.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.child.postMessage({ type: 'call', id, method, args });
    });
  }
  invoke(action, args) { return this.call('invoke', action, args); }
  // Restores DNS (inside the service) and ends the process.
  async close() {
    if (!this.child) return;
    await this.call('close');
    this.closing = true;
    const child = this.child;
    await new Promise(resolve => { this.once('closed', resolve); child.kill(); setTimeout(resolve, 3000); });
  }
}
module.exports = { ServiceClient };

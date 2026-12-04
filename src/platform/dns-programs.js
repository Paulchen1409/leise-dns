// Which program asked for a name: follows Windows' DNS-Client log through dns-programs.ps1
// and remembers the last caller per name for a short while. Switching the log on or off
// needs administrator rights once (a Windows prompt); everything else runs as the user.
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const run = promisify(execFile);
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const script = path.join(__dirname, 'dns-programs.ps1').replace('app.asar', 'app.asar.unpacked');
const LOG = 'Microsoft-Windows-DNS-Client/Operational';
const KEEP = 20000; // ms a caller stays assigned to a name

const clean = name => String(name || '').toLowerCase().replace(/\.$/, '');

class ProgramWatcher extends EventEmitter {
  constructor({ spawnProcess = spawn, runProcess = run } = {}) {
    super(); Object.assign(this, { spawnProcess, runProcess });
    this.state = process.platform === 'win32' ? 'unknown' : 'unsupported';
    this.error = ''; this.calls = new Map(); this.child = null; this.stopped = true; this.retry = null; this.failures = 0;
  }
  setState(state, error = '') { if (this.state === state && this.error === error) return; this.state = state; this.error = error; this.emit('state', { state, error }); }
  async refresh() {
    if (this.state === 'unsupported') return this.state;
    try {
      const { stdout } = await this.runProcess(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Status'], { windowsHide: true, timeout: 20000 });
      const enabled = String(stdout).trim() === 'enabled';
      if (enabled && this.stopped) this.start();
      if (!enabled) { this.stop(); this.setState('disabled'); }
    } catch (e) { this.setState('error', e.message); }
    return this.state;
  }
  // One Windows prompt; wevtutil switches the log and gives it room for a few minutes of calls.
  async setEnabled(enabled) {
    if (this.state === 'unsupported') throw new Error('Die Programm-Erkennung gibt es nur unter Windows.');
    const args = enabled ? `sl ${LOG} /e:true /ms:16777216` : `sl ${LOG} /e:false`;
    const command = `$ErrorActionPreference='Stop'; try { $p = Start-Process -FilePath '${path.join(system32, 'wevtutil.exe')}' -ArgumentList '${args}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode } catch { exit 1223 }`;
    try { await this.runProcess(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 180000 }); }
    catch { /* cancelled or failed: the check below tells */ }
    await this.refresh();
    if (enabled && this.state === 'disabled') throw new Error('Die Programm-Erkennung wurde nicht eingeschaltet. Die Windows-Abfrage wurde vermutlich abgebrochen.');
    if (!enabled && this.state !== 'disabled') throw new Error('Die Programm-Erkennung ist noch an. Die Windows-Abfrage wurde vermutlich abgebrochen.');
  }
  start() {
    if (this.child) return;
    this.stopped = false; clearTimeout(this.retry); this.setState('starting');
    const child = this.child = this.spawnProcess(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-ParentPid', String(process.pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buffer = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) { this.line(buffer.slice(0, index).replace(/\r$/, '')); buffer = buffer.slice(index + 1); }
      if (buffer.length > 65536) buffer = '';
    });
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
    child.on('error', e => { stderr = e.message; });
    child.on('exit', code => {
      if (this.child !== child) return;
      this.child = null;
      if (this.stopped) return;
      if (code === 2) { this.stopped = true; this.setState('disabled'); return; }
      // Unexpected end: try again, slower each time.
      this.failures++; this.setState('error', stderr.trim() || `Programm-Erkennung beendet (Code ${code}).`);
      this.retry = setTimeout(() => this.start(), Math.min(60000, 2000 * this.failures)); this.retry.unref?.();
    });
  }
  line(text) {
    if (text === '#ready') { this.failures = 0; this.setState('enabled'); return; }
    if (text === '#disabled') return;
    const [time, pid, program, name] = text.split('\t');
    if (!name || !program) return;
    const call = { time: Number(time) || Date.now(), pid: Number(pid) || 0, program: program.slice(0, 120), name: clean(name) };
    this.calls.set(call.name, call);
    if (this.calls.size > 5000) { const cut = Date.now() - KEEP; for (const [k, v] of this.calls) if (v.time < cut) this.calls.delete(k); }
    this.emit('call', call);
  }
  // The program that asked for this name shortly before (or after) the given time.
  lookup(domain, at = Date.now()) {
    const call = this.calls.get(clean(domain));
    return call && Math.abs(call.time - at) < KEEP ? call.program : null;
  }
  stop() { this.stopped = true; clearTimeout(this.retry); const child = this.child; this.child = null; child?.kill(); }
}
module.exports = { ProgramWatcher, LOG };

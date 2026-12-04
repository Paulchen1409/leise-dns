// Downloads the installer of a newer release and checks it before anything runs:
// exact size and SHA-256 from the release (see core/updates.js), GitHub hosts only.
// The install itself happens after Leise DNS has restored DNS and quit (see main.js).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DOWNLOAD_HOSTS } = require('../core/updates');

const PATTERN = /^https:\/\/github\.com\/Paulchen1409\/leise-dns\/releases\/download\/v\d+\.\d+\.\d+\/Leise-DNS-Setup-\d+\.\d+\.\d+\.exe$/;

// fetchImpl: Electron's net.fetch in the app (uses the system proxy settings), fetch in tests.
async function downloadInstaller(download, { dir, fetchImpl = fetch, onProgress = () => {}, signal } = {}) {
  if (!download || !PATTERN.test(download.url) || !/^[a-f0-9]{64}$/.test(download.sha256 || '')) throw new Error('Für dieses Update gibt es keinen geprüften Installer. Bitte die Release-Seite öffnen.');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, download.name);
  // Already downloaded and intact: nothing to do.
  if (fs.existsSync(file) && fs.statSync(file).size === download.size && await hashFile(file) === download.sha256) return file;
  const partial = file + '.part';
  const response = await fetchImpl(download.url, { redirect: 'follow', signal, headers: { 'User-Agent': 'LeiseDNS' } });
  if (!response.ok) throw new Error(`Download fehlgeschlagen (HTTP ${response.status}).`);
  const host = new URL(response.url || download.url).hostname;
  if (new URL(response.url || download.url).protocol !== 'https:' || !DOWNLOAD_HOSTS.has(host)) throw new Error('Der Download wurde an eine unerwartete Adresse umgeleitet.');
  const hash = crypto.createHash('sha256'); const out = fs.createWriteStream(partial);
  let received = 0, lastReport = 0;
  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > download.size) throw new Error('Der Download ist größer als angekündigt.');
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
      if (Date.now() - lastReport > 250) { lastReport = Date.now(); onProgress(received, download.size); }
    }
    await new Promise((resolve, reject) => out.end(err => err ? reject(err) : resolve()));
  } catch (e) { out.destroy(); fs.rmSync(partial, { force: true }); throw e; }
  onProgress(received, download.size);
  if (received !== download.size) { fs.rmSync(partial, { force: true }); throw new Error('Der Download ist unvollständig.'); }
  if (hash.digest('hex') !== download.sha256) { fs.rmSync(partial, { force: true }); throw new Error('Die Prüfsumme des Installers stimmt nicht. Er wird nicht ausgeführt.'); }
  fs.renameSync(partial, file);
  return file;
}
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', d => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}
// Arguments for the electron-builder NSIS installer: silent update of the existing
// installation, then start the app again.
const INSTALL_ARGS = ['/S', '--updated', '--force-run'];
module.exports = { downloadInstaller, hashFile, INSTALL_ARGS, PATTERN };

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compareVersions, parseRelease } = require('../src/core/updates');

test('Versionen werden als major.minor.patch verglichen', () => {
  assert.equal(compareVersions('0.6.1', '0.6.1'), 0);
  assert.equal(compareVersions('v0.7.0', '0.6.1') > 0, true);
  assert.equal(compareVersions('0.6.1', '0.10.0') < 0, true);
  assert.equal(compareVersions('1.0.0-beta', '1.0.0'), 0);
});

test('Ein GitHub-Release wird nur von diesem Projekt übernommen', () => {
  const info = parseRelease({ tag_name: 'v0.8.0', name: 'Leise DNS 0.8.0', html_url: 'https://github.com/Paulchen1409/leise-dns/releases/tag/v0.8.0', body: 'Neu:\n- Cache' }, '0.7.0');
  assert.equal(info.updateAvailable, true);
  assert.equal(info.latest, '0.8.0');
  assert.match(info.notes, /Cache/);
  assert.equal(parseRelease({ tag_name: 'v0.7.0', html_url: 'https://github.com/Paulchen1409/leise-dns/releases/tag/v0.7.0', body: '' }, '0.7.0').updateAvailable, false);
  assert.throws(() => parseRelease({ tag_name: 'v9', html_url: 'https://evil.example/release', body: '' }, '0.7.0'), /Release-Adresse/);
  assert.throws(() => parseRelease({}, '0.7.0'), /unvollständig/);
});

const { releaseDownload } = require('../src/core/updates');
const HASH = 'ab'.repeat(32);
const release = (extra = {}) => ({ tag_name: 'v0.9.0', html_url: 'https://github.com/Paulchen1409/leise-dns/releases/tag/v0.9.0', body: `Notizen\n\nSHA-256: \`${HASH.toUpperCase()}\``,
  assets: [{ name: 'Leise-DNS-Setup-0.9.0.exe', size: 104000000, browser_download_url: 'https://github.com/Paulchen1409/leise-dns/releases/download/v0.9.0/Leise-DNS-Setup-0.9.0.exe', ...extra }] });

test('Installer wird nur mit passendem Namen, Adresse, Größe und Prüfsumme angeboten', () => {
  assert.deepEqual(parseRelease(release(), '0.8.0').download, { name: 'Leise-DNS-Setup-0.9.0.exe', url: 'https://github.com/Paulchen1409/leise-dns/releases/download/v0.9.0/Leise-DNS-Setup-0.9.0.exe', size: 104000000, sha256: HASH });
  assert.equal(releaseDownload(release({ digest: 'sha256:' + HASH }), '0.9.0').sha256, HASH);
  assert.equal(releaseDownload(release({ digest: 'sha256:' + 'cd'.repeat(32) }), '0.9.0'), null);
  assert.equal(releaseDownload({ ...release(), body: 'ohne Prüfsumme' }, '0.9.0'), null);
  assert.equal(releaseDownload({ ...release(), body: '' , assets: [{ ...release().assets[0], digest: 'sha256:' + HASH }] }, '0.9.0').sha256, HASH);
  assert.equal(releaseDownload(release({ browser_download_url: 'https://evil.example/Leise-DNS-Setup-0.9.0.exe' }), '0.9.0'), null);
  assert.equal(releaseDownload(release({ name: 'Leise-DNS-Setup-0.8.9.exe' }), '0.9.0'), null);
  assert.equal(releaseDownload(release({ size: 10 }), '0.9.0'), null);
  assert.equal(parseRelease({ ...release(), assets: undefined }, '0.8.0').download, null);
});

test('Download: Größe und SHA-256 werden geprüft, fremde Umleitungen abgelehnt', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
  const { downloadInstaller } = require('../src/main/updater');
  const data = crypto.randomBytes(2 * 1024 * 1024); const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leise-update-'));
  const download = { name: 'Leise-DNS-Setup-0.9.0.exe', url: 'https://github.com/Paulchen1409/leise-dns/releases/download/v0.9.0/Leise-DNS-Setup-0.9.0.exe', size: data.length, sha256 };
  const serve = (body, url = 'https://release-assets.githubusercontent.com/x') => async () => ({ ok: true, status: 200, url, body: (async function* () { for (let i = 0; i < body.length; i += 65536) yield body.subarray(i, i + 65536); })() });
  try {
    const progress = [];
    const file = await downloadInstaller(download, { dir, fetchImpl: serve(data), onProgress: (r, t) => progress.push([r, t]) });
    assert.equal(fs.readFileSync(file).equals(data), true);assert.deepEqual(progress.at(-1), [data.length, data.length]);
    // Already there and intact: no second download.
    assert.equal(await downloadInstaller(download, { dir, fetchImpl: async () => { throw new Error('nicht erneut laden'); } }), file);
    fs.rmSync(file);
    const broken = Buffer.from(data); broken[5] ^= 1;
    await assert.rejects(downloadInstaller(download, { dir, fetchImpl: serve(broken) }), /Prüfsumme/);
    assert.equal(fs.existsSync(file) || fs.existsSync(file + '.part'), false);
    await assert.rejects(downloadInstaller(download, { dir, fetchImpl: serve(Buffer.concat([data, Buffer.alloc(10)])) }), /größer/);
    await assert.rejects(downloadInstaller(download, { dir, fetchImpl: serve(data.subarray(0, 1000)) }), /unvollständig/);
    await assert.rejects(downloadInstaller(download, { dir, fetchImpl: serve(data, 'https://evil.example/x') }), /unerwartete Adresse/);
    await assert.rejects(downloadInstaller({ ...download, url: 'https://evil.example/Leise-DNS-Setup-0.9.0.exe' }, { dir, fetchImpl: serve(data) }), /keinen geprüften Installer/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

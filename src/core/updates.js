// Update check against the public GitHub releases of this app.
// The release page is only accepted from that one repository.
const RELEASE = 'https://api.github.com/repos/Paulchen1409/leise-dns/releases/latest';
const RELEASE_PAGE = /^https:\/\/github\.com\/Paulchen1409\/leise-dns\/releases\/(?:tag\/[A-Za-z0-9._+-]+|latest)$/;

function parts(value) {
  return String(value || '').replace(/^v/i, '').split('-')[0].split('.').slice(0, 3).map(n => parseInt(n, 10) || 0);
}
function compareVersions(left, right) {
  const a = parts(left), b = parts(right);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
// The installer of a release: only "Leise-DNS-Setup-<version>.exe" of exactly this tag, only from
// this repository's download address, and only with a SHA-256 checksum. The checksum comes from
// GitHub's asset digest and/or the "SHA-256:" line of the release notes; if both exist they must
// agree. Without a checksum there is no in-app install (the release page still works).
const DOWNLOAD_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
function releaseDownload(json, latest) {
  const name = `Leise-DNS-Setup-${latest}.exe`;
  const asset = (Array.isArray(json.assets) ? json.assets : []).find(a => a && a.name === name);
  if (!asset) return null;
  const url = String(asset.browser_download_url || '');
  if (url !== `https://github.com/Paulchen1409/leise-dns/releases/download/v${latest}/${name}`) return null;
  const size = Number(asset.size);
  if (!Number.isSafeInteger(size) || size < 1024 * 1024 || size > 400 * 1024 * 1024) return null;
  const fromNotes = /SHA-256:\s*`?([A-Fa-f0-9]{64})`?/.exec(String(json.body || ''))?.[1]?.toLowerCase() || null;
  const fromDigest = /^sha256:([a-f0-9]{64})$/i.exec(String(asset.digest || ''))?.[1]?.toLowerCase() || null;
  if (fromNotes && fromDigest && fromNotes !== fromDigest) return null;
  const sha256 = fromDigest || fromNotes;
  if (!sha256) return null;
  return { name, url, size, sha256 };
}
function parseRelease(json, current) {
  if (!json || typeof json !== 'object' || !json.tag_name) throw new Error('Die Update-Antwort war unvollständig.');
  const latest = String(json.tag_name).replace(/^v/i, '');
  const url = String(json.html_url || 'https://github.com/Paulchen1409/leise-dns/releases/latest');
  if (!RELEASE_PAGE.test(url)) throw new Error('Unerwartete Release-Adresse.');
  return {
    current: String(current),
    latest,
    url,
    notes: String(json.body || '').replace(/\r/g, '').slice(0, 4000),
    name: String(json.name || latest).slice(0, 160),
    updateAvailable: compareVersions(latest, current) > 0,
    download: /^\d+\.\d+\.\d+$/.test(latest) ? releaseDownload(json, latest) : null
  };
}
module.exports = { compareVersions, parseRelease, releaseDownload, RELEASE, RELEASE_PAGE, DOWNLOAD_HOSTS };

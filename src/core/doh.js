// DNS over HTTPS (RFC 8484) to the chosen provider, over one shared HTTP/2 connection.
// The connection goes straight to the provider's IP address, with the provider's host name
// only for TLS: looking up "dns.google" would otherwise go through Windows DNS, which points
// back to Leise DNS itself. The certificate is checked against that host name as usual.
const http2 = require('node:http2');
const packet = require('dns-packet');

const PROVIDERS = {
  cloudflare: { address: '1.1.1.1', host: 'cloudflare-dns.com', path: '/dns-query', label: 'Cloudflare' },
  google: { address: '8.8.8.8', host: 'dns.google', path: '/dns-query', label: 'Google' },
  quad9: { address: '9.9.9.9', host: 'dns.quad9.net', path: '/dns-query', label: 'Quad9' }
};
const MAX_RESPONSE = 65535;

class DohClient {
  // ca/port: only for tests against a local server.
  constructor({ address, host, path = '/dns-query', port = 443, ca, timeout = 2500, idle = 60000 }) {
    Object.assign(this, { address, host, path, port, ca, timeout, idle });
    this.client = null;
  }
  connection() {
    if (this.client && !this.client.closed && !this.client.destroyed) return this.client;
    const authority = `https://${this.address.includes(':') ? `[${this.address}]` : this.address}:${this.port}`;
    const client = http2.connect(authority, { servername: this.host, ca: this.ca, minVersion: 'TLSv1.2', ALPNProtocols: ['h2'] });
    client.on('error', () => { if (this.client === client) this.client = null; });
    client.on('close', () => { if (this.client === client) this.client = null; });
    client.on('goaway', () => { if (this.client === client) this.client = null; });
    // An unused connection is closed after a while; the next query opens a new one.
    client.setTimeout(this.idle, () => client.close());
    client.unref();
    return this.client = client;
  }
  // raw: a DNS query in wire format. Returns the answer with the caller's ID.
  query(raw) {
    return new Promise((resolve, reject) => {
      const id = raw.readUInt16BE(0);
      // ID 0 as RFC 8484 recommends; the original ID is put back below.
      const body = Buffer.from(raw); body.writeUInt16BE(0, 0);
      let request, done = false;
      const finish = (error, data) => {
        if (done) return; done = true; clearTimeout(timer);
        if (error) { try { request?.close(http2.constants.NGHTTP2_CANCEL); } catch { /* closed */ } reject(error); }
        else resolve(data);
      };
      const timer = setTimeout(() => {
        // A stuck connection must not take the next queries with it.
        const client = this.client; this.client = null; client?.destroy();
        finish(new Error('Der DNS-Anbieter antwortet über HTTPS nicht.'));
      }, this.timeout);
      try {
        request = this.connection().request({
          ':method': 'POST', ':path': this.path, ':authority': this.host,
          'content-type': 'application/dns-message', accept: 'application/dns-message', 'content-length': body.length
        });
      } catch (e) { finish(e); return; }
      const chunks = []; let size = 0, status = 0, type = '';
      request.on('response', headers => { status = Number(headers[':status']); type = String(headers['content-type'] || ''); });
      request.on('data', chunk => { size += chunk.length; if (size > MAX_RESPONSE) finish(new Error('Die HTTPS-Antwort ist zu groß.')); else chunks.push(chunk); });
      request.on('end', () => {
        if (status !== 200) return finish(new Error(`DNS über HTTPS: HTTP ${status || 'ohne Antwort'}.`));
        if (!type.startsWith('application/dns-message')) return finish(new Error('DNS über HTTPS: unerwarteter Inhaltstyp.'));
        const data = Buffer.concat(chunks);
        try {
          const answer = packet.decode(data); const asked = packet.decode(body);
          if (answer.type !== 'response' || answer.questions.length !== asked.questions.length ||
              answer.questions.some((q, i) => q.name.toLowerCase() !== asked.questions[i].name.toLowerCase() || q.type !== asked.questions[i].type || q.class !== asked.questions[i].class)) {
            return finish(new Error('DNS über HTTPS: Antwort passt nicht zur Anfrage.'));
          }
        } catch { return finish(new Error('DNS über HTTPS: ungültige Antwort.')); }
        data.writeUInt16BE(id, 0); finish(null, data);
      });
      request.on('error', e => finish(e));
      request.setTimeout(this.timeout, () => finish(new Error('Der DNS-Anbieter antwortet über HTTPS nicht.')));
      request.end(body);
    });
  }
  close() { const client = this.client; this.client = null; client?.close(); }
}
module.exports = { DohClient, PROVIDERS };

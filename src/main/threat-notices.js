// Decides which blocked malware/phishing requests become a Windows notification.
// The same domain at most every 10 minutes (programs retry constantly), at most three single
// notifications a minute; anything beyond that is collected into one summary a minute later.
class ThreatNotices {
  constructor({ show, now = Date.now, setTimer = setTimeout, window = 60000, perDomain = 600000, max = 3 }) {
    Object.assign(this, { show, now, setTimer, window, perDomain, max });
    this.seen = new Map(); this.shown = []; this.extra = []; this.summaryTimer = null;
  }
  add(threat) {
    const now = this.now();
    if (this.seen.has(threat.domain) && now - this.seen.get(threat.domain) < this.perDomain) return false;
    this.seen.set(threat.domain, now);
    if (this.seen.size > 1000) for (const [domain, at] of this.seen) if (now - at >= this.perDomain) this.seen.delete(domain);
    this.shown = this.shown.filter(t => now - t < this.window);
    if (this.shown.length < this.max) { this.shown.push(now); this.show({ kind: 'single', threat }); return true; }
    this.extra.push(threat);
    if (!this.summaryTimer) {
      this.summaryTimer = this.setTimer(() => {
        this.summaryTimer = null;
        const extra = this.extra; this.extra = [];
        if (extra.length) { this.shown.push(this.now()); this.show({ kind: 'summary', count: extra.length, threats: extra }); }
      }, this.window);
      this.summaryTimer.unref?.();
    }
    return true;
  }
}
module.exports = { ThreatNotices };

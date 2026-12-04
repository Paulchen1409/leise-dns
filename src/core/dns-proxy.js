const dgram = require('node:dgram');
const net = require('node:net');
const { randomInt } = require('node:crypto');
const { EventEmitter } = require('node:events');
const packet = require('dns-packet');
const { matches } = require('./domains');
const { DnsCache } = require('./dns-cache');
const { DohClient } = require('./doh');
const UPSTREAMS = { cloudflare: '1.1.1.1', google: '8.8.8.8', quad9: '9.9.9.9' };
// Firefox asks for this "canary" domain before it turns on DNS over HTTPS by itself. Without an
// answer it stays on the system DNS, so its queries keep going through the filter. A manual DoH
// setting in Firefox ("Increased"/"Max" protection) ignores the canary.
const DOH_CANARY = 'use-application-dns.net';
const DOH_REASON = 'Automatisches verschlüsseltes DNS (Firefox) abgeschaltet';

function reply(query, rcode) {
  return packet.encode({type:'response',id:query.id,flags:(query.flags & packet.RECURSION_DESIRED) | packet.RECURSION_AVAILABLE | rcode,questions:query.questions,answers:[]});
}
// Answer for malware/phishing: A record pointing to the local block page; other types stay empty
// (NOERROR without data), so browsers fall back to IPv4. A short TTL keeps exceptions quick.
function blockPageReply(query, address) {
  const q = query.questions[0];
  const answers = q.type === 'A' ? [{ type: 'A', class: 'IN', name: q.name, ttl: 60, data: address }] : [];
  return packet.encode({type:'response',id:query.id,flags:(query.flags & packet.RECURSION_DESIRED) | packet.RECURSION_AVAILABLE,questions:query.questions,answers});
}
function forward(raw, server, tcp = false, port = 53, timeout = 4000) {
  return new Promise((resolve,reject) => {
    const id=randomInt(65536); const outgoing=Buffer.from(raw); outgoing.writeUInt16BE(id,0);
    let socket, timer, done=false;
    const finish=(err,data)=> { if(done)return; done=true; clearTimeout(timer); if(tcp)socket.destroy(); else socket.close(); err?reject(err):resolve(data); };
    const accept=data=> {
      try {
        const decoded=packet.decode(data); const sent=packet.decode(outgoing);
        if(decoded.id!==id || decoded.type!=='response' || decoded.questions.length!==sent.questions.length || decoded.questions.some((q,i)=>q.name.toLowerCase()!==sent.questions[i].name.toLowerCase() || q.type!==sent.questions[i].type || q.class!==sent.questions[i].class)) return;
        const result=Buffer.from(data); result.writeUInt16BE(raw.readUInt16BE(0),0); finish(null,result);
      } catch { /* Ignore malformed or unrelated upstream responses. */ }
    };
    timer=setTimeout(()=>finish(new Error('Der DNS-Anbieter antwortet nicht.')),timeout);
    if(tcp) {
      socket=net.createConnection({host:server,port}); let buffer=Buffer.alloc(0);
      socket.on('connect',()=>{const header=Buffer.alloc(2);header.writeUInt16BE(outgoing.length);socket.write(Buffer.concat([header,outgoing]));});
      socket.on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);if(buffer.length>=2 && buffer.length>=buffer.readUInt16BE(0)+2)accept(buffer.subarray(2,buffer.readUInt16BE(0)+2));});
      socket.on('end',()=>finish(new Error('DNS-Verbindung vorzeitig geschlossen.')));
    } else {
      socket=dgram.createSocket(net.isIP(server)===6?'udp6':'udp4'); socket.on('message',(data,remote)=>{if(remote.address===server && remote.port===port)accept(data);});
      socket.send(outgoing,port,server,err=>{if(err)finish(err);});
    }
    socket.on('error',err=>finish(err));
  });
}

class DnsProxy extends EventEmitter {
  constructor({store,port=53,hosts=['127.0.0.1','::1'],upstreamPort=53,timeout=4000,cache}={}) {
    super(); Object.assign(this,{store,port,hosts,upstreamPort,timeout}); this.servers=[];this.connections=new Set();this.inflight=0;this.running=false;
    this.cache=new DnsCache(cache);
    this.active=()=>true;this.blockPage=()=>null;this.upstream=()=>UPSTREAMS[this.store.get('upstream','cloudflare')] || UPSTREAMS.cloudflare;
    this.splitDns=()=>[];
    // DNS over HTTPS to the provider: off unless the service turns it on (see Service).
    this.encrypted=()=>false;this.dohProvider=()=>null;
    // The program that asked, if known already (see platform/dns-programs.js).
    this.programFor=()=>null;
    this.doh={clients:new Map(),state:'unknown',error:'',pausedUntil:0};
  }
  // VPN split DNS: names under a VPN adapter's DNS suffix go to that VPN's own DNS server,
  // everything else to the chosen provider. The longest matching suffix wins.
  serverFor(domain) {return this.routeFor(domain).server;}
  routeFor(domain) {
    const route=this.splitDns().filter(r=>domain===r.suffix || domain.endsWith('.'+r.suffix)).sort((a,b)=>b.suffix.length-a.suffix.length)[0];
    return route?.servers[0] ? {server:route.servers[0],vpn:true} : {server:this.upstream(),vpn:false};
  }
  dohState(state,error='') {
    if(this.doh.state===state && this.doh.error===error)return;
    this.doh.state=state;this.doh.error=error;this.emit('doh',{state,error});
  }
  // Encrypted when possible. If HTTPS to the provider fails (blocked port, captive portal),
  // the query goes out unencrypted instead, so the internet keeps working; HTTPS is retried
  // after 30 seconds rather than making every query wait for it to fail again.
  async upstreamAnswer(raw,{server,vpn},tcp) {
    const provider=!vpn && this.encrypted() ? this.dohProvider() : null;
    if(provider && Date.now()>=this.doh.pausedUntil) {
      const id=`${provider.host}|${provider.address}|${provider.port || 443}`;
      let client=this.doh.clients.get(id);
      if(!client)this.doh.clients.set(id,client=new DohClient(provider));
      try {const result=await client.query(raw);this.dohState('ok');return result;}
      catch(e) {this.doh.pausedUntil=Date.now()+30000;this.dohState('fallback',e.message);}
    } else if(!provider) this.dohState(vpn && this.encrypted() ? this.doh.state : 'off');
    let result=await forward(raw,server,tcp,this.upstreamPort,this.timeout);
    if(packet.decode(result).flag_tc && !tcp) result=await forward(raw,server,true,this.upstreamPort,this.timeout);
    return result;
  }
  // Opens the encrypted connection ahead of time, so the first real query does not wait for TLS.
  warmDoh() {
    const provider=this.encrypted() ? this.dohProvider() : null;if(!provider)return;
    const id=`${provider.host}|${provider.address}|${provider.port || 443}`;
    let client=this.doh.clients.get(id);
    if(!client)this.doh.clients.set(id,client=new DohClient(provider));
    try{client.connection();}catch{/* the first query reports it */}
  }
  closeDoh() {for(const c of this.doh.clients.values())c.close();this.doh.clients.clear();this.doh.pausedUntil=0;}
  async handle(raw,tcp=false) {
    let query; const started=Date.now();
    try {query=packet.decode(raw);}catch{return null;}
    if(query.type!=='query')return null;
    if(query.questions.length!==1 || (query.flags & 0x7800))return reply(query,4);
    if(this.inflight>=256)return reply(query,2);
    this.inflight++;
    const q=query.questions[0]; const domain=q.name.toLowerCase().replace(/\.$/,'');let status='allowed',reason='Erlaubt',danger=null;
    try {
      let result; const canary=this.active() && (domain===DOH_CANARY || domain.endsWith('.'+DOH_CANARY)) && !matches(this.store.white,domain);
      const block=canary ? DOH_REASON : this.active() ? this.store.reason(domain) : null;
      if(block) {
        status='blocked';reason=block;
        danger=!canary ? this.store.threat?.(domain) || null : null;
        const page=danger ? this.blockPage() : null;
        result=page?blockPageReply(query,page):reply(query,3);
      }
      else {
        const route=this.routeFor(domain);const server=route.server;
        // Rule changes (generation), pausing and the EDNS/DNSSEC shape of the query all change
        // what a correct answer looks like, so they are part of the key: a stale entry just ages out.
        const opt=query.additionals.find(a=>a.type==='OPT');
        const shape=`${opt?(opt.flags & packet.DNSSEC_OK?'do':'e'):'n'}${query.flags & packet.CHECKING_DISABLED?'c':''}`;
        const key=`${this.store.generation || 0}|${this.active()?1:0}|${shape}|${this.cache.key(q,server)}`;
        const hit=this.cache.get(key);
        if(hit) result=this.cache.withId(hit,query.id);
        else {
          result=await this.upstreamAnswer(raw,route,tcp);
          const response=packet.decode(result);
          if(this.active() && !matches(this.store.white,domain) && response.answers.some(a=>a.type==='CNAME' && this.store.reason(a.data))) {
            status='blocked';reason='Weiterleitung auf gesperrte Domain';result=reply(query,3);
          } else if (['SERVFAIL','REFUSED'].includes(response.rcode)) {status='error';reason='DNS-Anbieter: '+response.rcode;}
          else if(!response.flag_tc && status==='allowed') this.cache.set(key,result,DnsCache.ttlOf(response));
        }
        // A large TCP fallback must not be sent as an oversized UDP response.
        const size=Math.min(4096,Math.max(512,query.additionals.find(a=>a.type==='OPT')?.udpPayloadSize || 512));
        if(!tcp && result.length>size) result=packet.encode({type:'response',id:query.id,flags:packet.TRUNCATED_RESPONSE | packet.RECURSION_AVAILABLE | (query.flags & packet.RECURSION_DESIRED),questions:query.questions});
      }
      return result;
    } catch(e) {status='error';reason=e.message;return reply(query,2);}
    finally {
      this.inflight--;
      // Queued, not written here: the answer goes out without waiting for the database.
      try {
        const entry=this.store.enqueue({domain,type:q.type,status,reason,ms:Date.now()-started,program:this.programFor(domain) || null});this.emit('query',entry);
        // Malware or phishing: the app may show a notification (see Service).
        if(danger)this.emit('threat',{domain,category:danger.category,list:danger.list,entry});
      }catch(e){this.emit('fault',e);}
    }
  }
  async start() {
    if(this.running)return;
    try {
      for(const host of this.hosts) {
        const udp=dgram.createSocket(host.includes(':')?'udp6':'udp4'); this.servers.push({kind:'udp',server:udp});
        udp.on('message',(raw,remote)=>{this.handle(raw).then(response=>{if(response && this.running)udp.send(response,remote.port,remote.address,()=>{});}).catch(e=>this.emit('fault',e));});
        await new Promise((resolve,reject)=>{udp.once('error',reject);udp.bind(this.port,host,()=>{udp.removeListener('error',reject);resolve();});});
        udp.on('error',e=>this.emit('fault',e));
        const tcp=net.createServer(socket=>{
          if(this.connections.size>=64){socket.destroy();return;}
          this.connections.add(socket);let buffer=Buffer.alloc(0),queue=Promise.resolve(),pending=0;
          socket.setTimeout(10000,()=>socket.destroy());socket.on('error',()=>{});socket.on('close',()=>this.connections.delete(socket));
          socket.on('data',chunk=>{
            buffer=Buffer.concat([buffer,chunk]);if(buffer.length>131074){socket.destroy();return;}
            while(buffer.length>=2 && buffer.length>=buffer.readUInt16BE(0)+2) {
              const length=buffer.readUInt16BE(0);if(length<12 || ++pending>64){socket.destroy();return;}
              const raw=Buffer.from(buffer.subarray(2,length+2));buffer=buffer.subarray(length+2);
              queue=queue.then(async()=>{if(socket.destroyed)return;const response=await this.handle(raw,true);if(response && !socket.destroyed){const header=Buffer.alloc(2);header.writeUInt16BE(response.length);socket.write(Buffer.concat([header,response]));}}).catch(()=>socket.destroy()).finally(()=>pending--);
            }
          });
        });this.servers.push({kind:'tcp',server:tcp});
        await new Promise((resolve,reject)=>{tcp.once('error',reject);tcp.listen({port:this.port,host,ipv6Only:host.includes(':')},()=>{tcp.removeListener('error',reject);resolve();});});
        tcp.on('error',e=>this.emit('fault',e));
      }
      this.running=true;
    } catch(e) {await this.stop();throw new Error(`DNS-Dienst konnte Port ${this.port} nicht öffnen (${e.code || e.message}). Läuft bereits ein anderer DNS-Dienst?`);}
  }
  async stop() {
    this.running=false;for(const c of this.connections)c.destroy();this.closeDoh();
    await Promise.all(this.servers.splice(0).map(({server})=>new Promise(resolve=>{try{server.close(()=>resolve());}catch{resolve();}})));
    while(this.inflight) await new Promise(r=>setTimeout(r,20));
  }
  async probe() {
    const raw=packet.encode({type:'query',id:123,flags:packet.RECURSION_DESIRED,questions:[{name:'example.com',type:'A'}]});
    const data=await forward(raw,'127.0.0.1',false,this.port,this.timeout+1000);
    if (packet.decode(data).rcode !== 'NOERROR') throw new Error('Der Verbindungstest ist fehlgeschlagen. Bitte einen anderen DNS-Anbieter wählen.');
  }
}
module.exports={DnsProxy,UPSTREAMS,forward,DnsCache,DOH_CANARY,DOH_REASON};

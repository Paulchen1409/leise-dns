const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const dgram=require('node:dgram');const net=require('node:net');
const packet=require('dns-packet');
const {Store}=require('../src/core/store');const {normalizeDomain,parseList,matches}=require('../src/core/domains');const {Filters}=require('../src/core/filters');const {DnsProxy,forward,DnsCache}=require('../src/core/dns-proxy');const {Service}=require('../src/core/service');

test('Regeln lassen sich sichern und wieder laden; die Erlaubnis gewinnt',()=>{
  const store=new Store(':memory:');
  try {
    store.addRule('white','keep.example.com');store.addRule('black','old.example.com');store.set('upstream','quad9');
    const file=store.exportRules();
    assert.equal(file.kind,'rules');assert.deepEqual(file.white,['keep.example.com']);
    store.addRule('black','extra.example.com');
    const merged=store.importRules({...file,black:['old.example.com','keep.example.com','new.example.com'],white:['keep.example.com']},{mode:'merge'});
    assert.equal(store.reason('keep.example.com'),null);
    assert.equal(store.reason('new.example.com'),'Eigene Sperrliste');
    assert.equal(store.reason('extra.example.com'),'Eigene Sperrliste');
    assert.equal(store.get('upstream'),'quad9');
    assert.equal(merged.mode,'merge');
    store.importRules({leise:1,kind:'rules',white:['only.example.com'],black:[]},{mode:'replace'});
    assert.deepEqual(store.rules('white'),['only.example.com']);assert.deepEqual(store.rules('black'),[]);
    assert.throws(()=>store.importRules({kind:'nope'},{mode:'merge'}),/keine Leise-DNS-Sicherung/);
    assert.throws(()=>store.importRules({leise:1,kind:'rules',white:['https://bad.example'],black:[]}),/Domain/);
    assert.equal(store.rules('white')[0],'only.example.com');
  } finally { store.close(); }
});
test('Speicheranzeige nennt Heap und Filterdomains',()=>{
  const store=new Store(':memory:');
  try {
    store.replaceList('stevenblack',['ads.example.com','tracker.example.com'],0);
    assert.equal(store.filtered.has('ads.example.com'),true);
    assert.equal(store.reason('sub.ads.example.com'),'Filterliste');
    const mem=store.memory();
    assert.equal(typeof mem.heapUsed,'number');assert.ok(mem.heapUsed>0);assert.equal(mem.filtered,2);
  } finally { store.close(); }
});
test('Domain-Eingaben werden normalisiert; URLs und ungültige Namen abgelehnt',()=>{
  assert.equal(normalizeDomain(' BÜCHER.de. '),'xn--bcher-kva.de');
  for(const d of ['https://example.com','example.com/ads','*.example.com','127.0.0.1','a..de','-bad.de','test.de:53'])assert.throws(()=>normalizeDomain(d));
});
test('Filterparser akzeptiert nur sichere ganze Domainregeln',()=>{
  const result=parseList('# Kommentar\n0.0.0.0 ads.example.com tracker.example.com\n||ad.example.org^\nplain.example.com\n||ads.example.com^\n@@||allowed.example.com^\n||unsafe.example.com^$third-party\nexample.com##.ad\nlocalhost\n');
  assert.deepEqual(result.domains.sort(),['ad.example.org','ads.example.com','plain.example.com','tracker.example.com','unsafe.example.com']);
  assert.equal(result.skipped,3);assert.equal(result.used,5);assert.equal(result.total,8);
  const more=parseList([
    '||path.example.com/ads.js^',
    '||only.example.com^$domain=news.example',
    '||typed.example.com^$script,third-party',
    '|https://anchored.example.com^',
    '|https://anchored.example.com/pixel^',
    '||wild*.example.com^',
    '||negated.example.com^$~third-party',
    'plain-opt.example.net$image'
  ].join('\n'));
  assert.deepEqual(more.domains.sort(),['anchored.example.com','plain-opt.example.net','typed.example.com']);
  assert.equal(more.used,3);assert.equal(more.skipped,5);assert.equal(more.total,8);
  assert.throws(()=>parseList('<!DOCTYPE html><html>'),/Webseite/);
});
test('Whitelist hat Vorrang, Domains matchen nur an Labelgrenzen; Daten bleiben gespeichert',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leise-test-'));const file=path.join(dir,'db.sqlite');let store=new Store(file);
  try{
    store.replaceList('stevenblack',['ads.example.com'],2);store.addRule('black','manual.example.com');
    assert.equal(store.reason('sub.ads.example.com'),'Filterliste');assert.equal(store.reason('badads.example.com'),null);
    store.addRule('white','example.com');assert.equal(store.reason('manual.example.com'),null);
    store.removeRule('white','example.com');assert.equal(store.reason('manual.example.com'),'Eigene Sperrliste');
    store.addRule('white','manual.example.com');assert.deepEqual(store.rules('black'),[]);
    store.log({domain:'ads.example.com',status:'blocked',type:'A'});store.log({domain:'good.example.com',status:'allowed',type:'AAAA'});
    assert.equal(store.stats().rate,50);assert.equal(store.queries({status:'blocked'})[0].domain,'ads.example.com');assert.equal(store.queries({search:'%'}).length,0);
    store.close();store=new Store(file);assert.equal(store.reason('ads.example.com'),'Filterliste');assert.equal(store.stats().total,2);assert.equal(store.stats().top[0].count,1);
  }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('Fehlgeschlagene Listenupdates erhalten die letzte funktionierende Version',async()=>{
  const store=new Store(':memory:');const filters=new Filters(store);const original=global.fetch;
  try {
    store.replaceList('stevenblack',['ads.example.com'],0);
    global.fetch=async()=>({ok:true,url:'https://example.com',body:(async function*(){yield Buffer.from('<html>error</html>');})()});
    await assert.rejects(filters.update('stevenblack'));assert.equal(store.reason('ads.example.com'),'Filterliste');assert.ok(store.lists().find(l=>l.id==='stevenblack').error);assert.equal(filters.busy.size,0);
    global.fetch=async()=>({ok:true,url:'https://example.com',body:(async function*(){yield Buffer.from('new.example.com\n');})()});
    await filters.update('stevenblack');assert.equal(store.reason('new.example.com'),'Filterliste');assert.equal(store.reason('ads.example.com'),null);
    await filters.toggle('stevenblack',false);assert.equal(store.reason('new.example.com'),null);
    assert.throws(()=>filters.add('test','http://example.com'),/HTTPS/);
  }finally{global.fetch=original;store.close();}
});
async function mockUpstream() {
  const udp=dgram.createSocket('udp4');await new Promise(r=>udp.bind(0,'127.0.0.1',r));const port=udp.address().port;let calls=0;
  function response(raw,tcp){calls++;const q=packet.decode(raw);const name=q.questions[0].name;
    if(name==='timeout.example.com')return null;
    const answers=name==='alias.example.com'?[{name,type:'CNAME',ttl:30,data:'ads.example.com'}]:[{name,type:'A',ttl:30,data:'203.0.113.10'}];
    return packet.encode({type:'response',id:q.id,flags:packet.RECURSION_AVAILABLE|((name==='truncated.example.com' && !tcp)?packet.TRUNCATED_RESPONSE:0),questions:q.questions,answers: name==='truncated.example.com' && !tcp?[]:answers});
  }
  udp.on('message',(raw,r)=>{const data=response(raw,false);if(data)udp.send(data,r.port,r.address);});
  const sockets=new Set();const tcp=net.createServer(s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));let b=Buffer.alloc(0);s.on('error',()=>{});s.on('data',c=>{b=Buffer.concat([b,c]);if(b.length>=2 && b.length>=b.readUInt16BE(0)+2){const out=response(b.subarray(2,b.readUInt16BE(0)+2),true);if(out){const h=Buffer.alloc(2);h.writeUInt16BE(out.length);s.end(Buffer.concat([h,out]));}}});});
  await new Promise(r=>tcp.listen(port,'127.0.0.1',r));return {port,get calls(){return calls;},async close(){for(const s of sockets)s.destroy();await Promise.all([new Promise(r=>udp.close(r)),new Promise(r=>tcp.close(r))]);}};
}
test('Autoupdate: täglich fällig, holt Verpasstes nach, wartet nach Fehlern und schützt vor kaputten Listen',async()=>{
  const store=new Store(':memory:');const filters=new Filters(store);const original=global.fetch;
  const serve=text=>{global.fetch=async url=>{fetched.push(url);return {ok:true,url:'https://example.com',body:(async function*(){yield Buffer.from(text);})()};};};
  let fetched=[];
  const updated=(id,t)=>store.db.prepare('UPDATE lists SET updated=? WHERE id=?').run(t,id);
  const now=Date.now();
  try {
    // Only enabled lists; easylist/easyprivacy are off by default.
    assert.deepEqual(filters.due(now).map(l=>l.id).sort(),['phishingarmy','stevenblack','urlhaus']);
    updated('stevenblack',now-3600000);updated('urlhaus',now-21*86400000);updated('phishingarmy',now-86400000);
    assert.deepEqual(filters.due(now).map(l=>l.id).sort(),['phishingarmy','urlhaus']);
    await filters.toggle('urlhaus',false);await filters.toggle('phishingarmy',false);
    assert.deepEqual(filters.due(now),[]);
    await filters.toggle('urlhaus',true);
    // Failure: reported at the list in plain words, no new attempt within the hour, one after it.
    global.fetch=async()=>{throw new TypeError('fetch failed');};
    await filters.autoUpdate();
    assert.match(store.lists().find(l=>l.id==='urlhaus').error,/nicht erreichbar/);
    assert.deepEqual(filters.due(),[]);
    assert.deepEqual(filters.due(Date.now()+3600001).map(l=>l.id),['urlhaus']);
    filters.attempts.clear();
    // Success clears the error, and the new domain counts right after the update.
    serve('neu.example.com\n');
    await filters.autoUpdate();
    assert.deepEqual(fetched.length,1);
    assert.equal(store.lists().find(l=>l.id==='urlhaus').error,null);
    assert.equal(store.reason('neu.example.com'),'Malware · URLhaus');
    assert.deepEqual(filters.due(),[]);
    // Stopping (app closes, switch off) ends the run before the next list.
    updated('stevenblack',0);updated('urlhaus',0);filters.attempts.clear();fetched=[];
    await filters.autoUpdate(()=>true);
    assert.equal(fetched.length,0);
    // A broken download must not silently remove protection; by hand it can still be applied.
    const big=Array.from({length:2000},(_,i)=>`d${i}.example.com`);
    store.replaceList('stevenblack',big,0);updated('stevenblack',0);
    serve('nur.example.com\n');
    await filters.update('stevenblack',{guarded:true}).then(()=>assert.fail('muss abgelehnt werden'),e=>assert.match(e.message,/ungewöhnlich klein/));
    assert.equal(store.reason('d5.example.com'),'Filterliste');
    assert.equal(store.lists().find(l=>l.id==='stevenblack').count,2000);
    await filters.update('stevenblack');
    assert.equal(store.lists().find(l=>l.id==='stevenblack').count,1);
    assert.equal(store.reason('d5.example.com'),null);
  }finally{global.fetch=original;store.close();}
});
test('Bestehende Installationen übernehmen eine geänderte Adresse einer vordefinierten Liste',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leise-preset-'));const file=path.join(dir,'x.sqlite');
  const old='https://urlhaus.abuse.ch/downloads/hostfile/';
  const urlhaus=s=>s.lists().find(l=>l.id==='urlhaus');
  let store=new Store(file);
  try {
    const current=urlhaus(store).url;assert.notEqual(current,old);
    // State of an older version: old address, downloaded domains, switched off by the user.
    store.db.prepare('UPDATE lists SET url=?,enabled=0 WHERE id=?').run(old,'urlhaus');
    store.writeList('urlhaus',['bleibt.example.com'],0);store.close();
    store=new Store(file);
    assert.equal(urlhaus(store).url,current);assert.equal(urlhaus(store).count,1);assert.equal(urlhaus(store).enabled,0);
    // A custom list already using the new address must not stop the app from starting.
    store.db.prepare('UPDATE lists SET url=? WHERE id=?').run(old,'urlhaus');
    store.db.prepare('INSERT INTO lists(id,name,url,enabled,preset) VALUES(?,?,?,1,0)').run('eigen','Eigene',current);store.close();
    store=new Store(file);
    assert.equal(urlhaus(store).url,old);assert.equal(store.lists().find(l=>l.id==='eigen').url,current);
  }finally{store.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('Listen-Update schreibt nur Änderungen und liefert dasselbe Ergebnis wie ein volles Neuladen',async()=>{
  const store=new Store(':memory:');
  try {
    assert.equal(store.writeList('stevenblack',['a.example.com','b.example.com'],0),true);
    assert.equal(store.writeList('stevenblack',['b.example.com','a.example.com'],3),false);
    assert.equal(store.lists().find(l=>l.id==='stevenblack').skipped,3);
    assert.equal(store.writeList('stevenblack',['b.example.com','c.example.com'],{skipped:4,total:10,used:6}),true);
    const covered=store.lists().find(l=>l.id==='stevenblack');
    assert.equal(covered.rules,10);assert.equal(covered.used,6);assert.equal(covered.skipped,4);
    store.writeList('phishingarmy',['both.example.com','p.example.com'],0);
    store.writeList('urlhaus',['both.example.com','m.example.com'],0);
    store.writeList('easylist',['off.example.com'],0);
    await store.reloadLists();
    const asyncResult={filtered:[...store.filtered].sort(),threats:[...store.threats.entries()].sort()};
    store.reload();
    assert.deepEqual({filtered:[...store.filtered].sort(),threats:[...store.threats.entries()].sort()},asyncResult);
    assert.equal(store.threats.get('both.example.com').category,'phishing');
    assert.equal(store.filtered.has('off.example.com'),false);assert.equal(store.filtered.has('a.example.com'),false);
    // A rule change during a slow reload wins; the older reload must not overwrite newer data.
    store.writeList('stevenblack',Array.from({length:12000},(_,i)=>`x${i}.example.com`),0);
    const pending=store.reloadLists();
    store.writeList('stevenblack',['neuer.example.com'],0);store.reload();
    await pending;
    assert.equal(store.filtered.has('neuer.example.com'),true);assert.equal(store.filtered.has('x5.example.com'),false);
  }finally{store.close();}
});
test('DNS-Cache: TTL-Obergrenze, Größe, keine Sperren, getrennte Server',async()=>{
  const cache=new DnsCache({maxTtl:60,maxEntries:8});
  cache.now=()=>1000;
  cache.set('a',Buffer.from([0x00,0x11,0,0]),300);
  cache.set('long',Buffer.from([0,9,0,0]),300);
  cache.set('b',Buffer.from([0x00,0x22,0,0]),10);
  assert.equal(cache.get('a').readUInt16BE(0),0x11);
  cache.now=()=>1000+59000;
  assert.ok(cache.get('long'));
  cache.now=()=>1000+60000;
  assert.equal(cache.get('long'),null);
  cache.now=()=>1000+10000;
  assert.equal(cache.get('b'),null);
  cache.now=()=>1000;
  const small=new DnsCache({maxTtl:60,maxEntries:2});
  small.now=()=>1000;
  small.set('a',Buffer.from([0,1]),30);small.set('b',Buffer.from([0,2]),30);small.set('c',Buffer.from([0,3]),30);
  assert.equal(small.size,2);assert.equal(small.get('a'),null);assert.ok(small.get('c'));
  const upstream=await mockUpstream();const store=new Store(':memory:');
  const proxy=new DnsProxy({store,port:0,hosts:['127.0.0.1'],upstreamPort:upstream.port,timeout:100,cache:{maxTtl:60,maxEntries:8}});
  proxy.upstream=()=>'127.0.0.1';
  const started=1_700_000_000_000;
  proxy.cache.now=()=>started;
  const ask=(name,id=1,type='A')=>proxy.handle(packet.encode({type:'query',id,flags:packet.RECURSION_DESIRED,questions:[{name,type}]}));
  try {
    assert.equal(packet.decode(await ask('allowed.example.com',7)).answers[0].data,'203.0.113.10');
    assert.equal(packet.decode(await ask('allowed.example.com',8)).id,8);
    assert.equal(upstream.calls,1);assert.equal(proxy.cache.hits,1);
    const before=upstream.calls;
    await ask('allowed.example.com',9,'AAAA');
    assert.equal(upstream.calls,before+1);
    store.addRule('black','ads.example.com');
    assert.equal(packet.decode(await ask('ads.example.com',4)).rcode,'NXDOMAIN');
    assert.equal(packet.decode(await ask('ads.example.com',5)).rcode,'NXDOMAIN');
    assert.equal(upstream.calls,before+1);
    const errors=upstream.calls;
    assert.equal(packet.decode(await ask('timeout.example.com')).rcode,'SERVFAIL');
    assert.equal(packet.decode(await ask('timeout.example.com')).rcode,'SERVFAIL');
    assert.equal(upstream.calls,errors+2);
    proxy.cache.now=()=>started+31000;
    await ask('allowed.example.com',10);
    assert.equal(upstream.calls,errors+3);
    proxy.cache.now=()=>started;
    await ask('vpn.example.com',11);
    const cached=upstream.calls;
    proxy.splitDns=()=>[{suffix:'example.com',servers:['192.0.2.55']}];
    assert.equal(packet.decode(await ask('vpn.example.com',12)).rcode,'SERVFAIL');
    assert.equal(upstream.calls,cached);
  } finally { await upstream.close(); store.close(); }
});
test('IPv6-DNS eines VPN wird beantwortet',async()=>{
  const udp=dgram.createSocket('udp6');
  await new Promise((resolve,reject)=>udp.once('error',reject).bind(0,'::1',()=>{udp.removeListener('error',reject);resolve();}));
  const port=udp.address().port;
  udp.on('message',(raw,remote)=>{
    const q=packet.decode(raw);
    const data=packet.encode({type:'response',id:q.id,flags:packet.RECURSION_AVAILABLE,questions:q.questions,answers:[{name:q.questions[0].name,type:'A',ttl:30,data:'203.0.113.20'}]});
    udp.send(data,remote.port,remote.address);
  });
  const store=new Store(':memory:');
  const proxy=new DnsProxy({store,port:0,hosts:['127.0.0.1'],upstreamPort:port,timeout:500,cache:{maxEntries:0}});
  proxy.upstream=()=>'192.0.2.1';
  proxy.splitDns=()=>[{suffix:'corp.example',servers:['::1']}];
  try {
    assert.equal(proxy.serverFor('intranet.corp.example'),'::1');
    const answer=packet.decode(await proxy.handle(packet.encode({type:'query',id:3,flags:packet.RECURSION_DESIRED,questions:[{name:'intranet.corp.example',type:'A'}]})));
    assert.equal(answer.answers[0].data,'203.0.113.20');
  } finally { await new Promise(r=>udp.close(r)); store.close(); }
});
test('Split-DNS: Namen unter dem VPN-Suffix gehen an den VPN-Server, Sperren gelten weiter',async()=>{
  const upstream=await mockUpstream();const store=new Store(':memory:');store.addRule('black','ads.corp.example');
  const proxy=new DnsProxy({store,port:0,hosts:['127.0.0.1'],upstreamPort:upstream.port,timeout:100});
  // The normal provider is unreachable here, so an answer can only come through the VPN route.
  proxy.upstream=()=>'192.0.2.1';proxy.splitDns=()=>[{suffix:'corp.example',servers:['127.0.0.1']}];
  const ask=async name=>packet.decode(await proxy.handle(packet.encode({type:'query',id:9,flags:packet.RECURSION_DESIRED,questions:[{name,type:'A'}]})));
  try {
    assert.equal(proxy.serverFor('intranet.corp.example'),'127.0.0.1');
    assert.equal(proxy.serverFor('corp.example'),'127.0.0.1');
    assert.equal(proxy.serverFor('notcorp.example'),'192.0.2.1');
    assert.equal((await ask('intranet.corp.example')).answers[0].data,'203.0.113.10');
    assert.equal(upstream.calls,1);
    assert.equal((await ask('ads.corp.example')).rcode,'NXDOMAIN');assert.equal(upstream.calls,1);
    assert.equal((await ask('example.org')).rcode,'SERVFAIL');assert.equal(upstream.calls,1);
    // The longest suffix wins.
    proxy.splitDns=()=>[{suffix:'example',servers:['192.0.2.2']},{suffix:'corp.example',servers:['192.0.2.3']}];
    assert.equal(proxy.serverFor('a.corp.example'),'192.0.2.3');
    assert.equal(proxy.serverFor('b.example'),'192.0.2.2');
  }finally{await upstream.close();store.close();}
});
test('Statistik: Stunden ohne Aufzeichnung sind keine Nullen',()=>{
  const store=new Store(':memory:');
  try {
    const now=Date.now();const hour=Math.floor(now/3600000)*3600000;
    const earlier=hour-2*3600000;
    store.log({time:earlier,domain:'a.example',type:'A',status:'blocked'});store.log({time:now,domain:'b.example',type:'A',status:'allowed'});
    const history=store.stats(7).history;
    const at=t=>history.find(r=>r.time===t);
    assert.equal(at(earlier).blocked,1);assert.ok(!at(earlier).noData);
    assert.equal(at(hour-3600000).noData,true);assert.equal(at(hour).noData,undefined);
    const {chartGroups,gapRanges}=require('../src/renderer/ui.js');
    const row=(noData,blocked=0)=>({time:0,total:blocked,blocked,errors:0,...(noData?{noData:true}:{})});
    // A group with one recorded hour counts as data, also when its value is a real zero.
    const groups=chartGroups([row(true),row(true),row(false,2),row(true),row(true),row(true),row(false,0)],3);
    assert.deepEqual(groups.map(g=>[g.noData,g.blocked]),[[false,2],[true,0],[false,0]]);
    assert.deepEqual(gapRanges(chartGroups([row(true),row(false),row(true),row(true),row(false)])),[[0,0],[2,3]]);
    assert.deepEqual(gapRanges(chartGroups([row(false)])),[]);
  }finally{store.close();}
});
test('DNS: UDP/TCP, Sperren, CNAME, Pausen, TCP-Fallback und SERVFAIL',async()=>{
  const upstream=await mockUpstream();const store=new Store(':memory:');store.addRule('black','ads.example.com');
  const proxy=new DnsProxy({store,port:0,hosts:['127.0.0.1'],upstreamPort:upstream.port,timeout:100});proxy.upstream=()=> '127.0.0.1';
  // Port zero assigns separate local UDP/TCP ports; production binds both to 53.
  await proxy.start();const udpPort=proxy.servers[0].server.address().port,tcpPort=proxy.servers[1].server.address().port;
  const query=async(name,tcp=false)=>packet.decode(await forward(packet.encode({type:'query',id:345,flags:packet.RECURSION_DESIRED,questions:[{name,type:'A'}]}),'127.0.0.1',tcp,tcp?tcpPort:udpPort,1000));
  try{
    let answer=await query('ads.example.com');assert.equal(answer.rcode,'NXDOMAIN');assert.equal(answer.id,345);assert.equal(upstream.calls,0);
    answer=await query('allowed.example.com');assert.equal(answer.answers[0].data,'203.0.113.10');
    answer=await query('allowed.example.com',true);assert.equal(answer.rcode,'NOERROR');
    assert.equal((await query('alias.example.com')).rcode,'NXDOMAIN');
    store.addRule('white','alias.example.com');assert.equal((await query('alias.example.com')).answers[0].type,'CNAME');
    assert.equal((await query('truncated.example.com')).answers[0].data,'203.0.113.10');
    assert.equal((await query('timeout.example.com')).rcode,'SERVFAIL');
    proxy.active=()=>false;assert.equal((await query('ads.example.com')).rcode,'NOERROR');
    assert.equal(await proxy.handle(Buffer.from([1,2,3])),null);
    assert.equal(packet.decode(await proxy.handle(packet.encode({type:'query',id:2,questions:[{name:'one.example.com',type:'A'},{name:'two.example.com',type:'A'}]}))).rcode,'NOTIMP');
    assert.equal(store.stats().blocked,2);assert.equal(store.stats().errors,1);assert.equal(store.stats().total,8);
  }finally{await proxy.stop();await upstream.close();store.close();}
});
test('Dienst: Aktivierung, Pause und Wiederaufnahme sichern den DNS-Lebenszyklus',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leise-service-'));const calls=[];
  const dns={last:{configured:false,adapters:[]},async inspect(){return this.last;},async command(action){calls.push(action);this.last.configured=action==='activate';},async close(){calls.push('stop');}};
  const service=new Service(dir,{port:0,dns});service.proxy.probe=async()=>{};
  try {await service.start({download:false});await service.setMode('active');assert.equal(service.status().active,true);await service.setMode('5');assert.equal(service.status().active,false);assert.equal(service.mode.kind,'timed');assert.ok(service.mode.until>Date.now()+290000);await service.setMode('active');await service.setMode('off');assert.deepEqual(calls,['activate','deactivate','activate','deactivate']);assert.equal(service.store.get('mode').kind,'off');}
  finally{await service.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('Abgelaufene Pause startet erneut; fehlgeschlagene Rücksetzung schaltet nicht still aus',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leise-timer-'));let fail=false;
  const dns={last:{configured:false,adapters:[]},async inspect(){return this.last;},async command(action){if(fail && action==='deactivate')throw new Error('Rücksetzung fehlgeschlagen');this.last.configured=action==='activate';},async close(){}};
  const service=new Service(dir,{port:0,dns});service.proxy.probe=async()=>{};
  try{
    await service.start({download:false});await service.setMode('active');fail=true;
    await assert.rejects(service.setMode('off'),/Rücksetzung/);assert.equal(service.mode.kind,'active');assert.ok(service.status().error);
    fail=false;await service.setMode('5');service.mode.until=Date.now()-1;
    await new Promise(r=>setTimeout(r,1200));assert.equal(service.mode.kind,'active');assert.equal(service.status().active,true);
    await service.setMode('restart');
  }finally{await service.close();}
  const reopened=new Service(dir,{port:0,dns});assert.equal(reopened.mode.kind,'active');assert.equal(reopened.store.get('configuredOnce'),true);await reopened.close();fs.rmSync(dir,{recursive:true,force:true});
});

test('Firefox-Kanarie: automatisches DoH wird bei aktivem Schutz abgeschaltet, Erlauben und Pause wirken',async()=>{
  const upstream=await mockUpstream();const store=new Store(':memory:');
  const proxy=new DnsProxy({store,port:0,hosts:['127.0.0.1'],upstreamPort:upstream.port,timeout:100});proxy.upstream=()=>'127.0.0.1';
  const entries=[];proxy.on('query',e=>entries.push(e));
  const ask=async name=>packet.decode(await proxy.handle(packet.encode({type:'query',id:5,flags:packet.RECURSION_DESIRED,questions:[{name,type:'A'}]})));
  try {
    assert.equal((await ask('use-application-dns.net')).rcode,'NXDOMAIN');
    assert.equal(upstream.calls,0);
    assert.equal(entries.at(-1).status,'blocked');assert.match(entries.at(-1).reason,/Firefox/);
    proxy.active=()=>false;
    assert.notEqual((await ask('use-application-dns.net')).rcode,'NXDOMAIN');assert.equal(upstream.calls,1);
    proxy.active=()=>true;store.addRule('white','use-application-dns.net');
    assert.notEqual((await ask('use-application-dns.net')).rcode,'NXDOMAIN');assert.equal(upstream.calls,2);
  }finally{await upstream.close();store.close();}
});

test('Protokoll: Antworten warten nicht auf die Datenbank; erlaubte Anfragen kürzer, Sperren und Fehler länger',()=>{
  const store=new Store(':memory:');const keep=[Store.KEEP_ALL,Store.KEEP_MAX];Store.KEEP_ALL=5;Store.KEEP_MAX=12;
  try {
    const e=store.enqueue({domain:'a.example',type:'A',status:'allowed',reason:'',ms:1});
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM queries').get().n,0);
    assert.equal(store.queries({}).length,1);assert.ok(e.id>0);
    for(let i=0;i<10;i++)store.log({domain:`ok${i}.example`,type:'A',status:'allowed',ms:1});
    for(let i=0;i<4;i++)store.log({domain:`ad${i}.example`,type:'A',status:'blocked',reason:'Filterliste',ms:0});
    store.log({domain:'fail.example',type:'A',status:'error',reason:'x',ms:0});
    store.prune();
    const left=store.queries({}).map(r=>r.domain);
    assert.ok(left.includes('ad0.example') && left.includes('fail.example'));
    assert.ok(!left.includes('a.example') && !left.includes('ok0.example'));
    for(let i=0;i<20;i++)store.log({domain:`ad-late${i}.example`,type:'A',status:'blocked',ms:0});
    store.prune();assert.ok(store.queries({}).length<=13);
    store.log({domain:'old.example',type:'A',status:'blocked',ms:0,time:Date.now()-8*86400000});store.prune();
    assert.ok(!store.queries({}).some(r=>r.domain==='old.example'));
  } finally {[Store.KEEP_ALL,Store.KEEP_MAX]=keep;store.close();}
});

test('Listen-Update in einer Datenbankdatei läuft im Hintergrund-Thread und hält DNS nicht auf',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leise-list-'));const store=new Store(path.join(dir,'t.sqlite'));
  try {
    const big=Array.from({length:120000},(_,i)=>`d${i}.example.com`).join('\n');
    let max=0,last=performance.now();const iv=setInterval(()=>{const n=performance.now();max=Math.max(max,n-last);last=n;},1);
    const logging=setInterval(()=>store.enqueue({domain:'x.example',type:'A',status:'allowed',ms:0}),5);
    assert.equal(await store.importList('stevenblack',Buffer.from(big)),true);
    clearInterval(iv);clearInterval(logging);
    assert.ok(max<150,`Hauptthread stand ${Math.round(max)} ms`);
    assert.equal(await store.importList('stevenblack',Buffer.from(big)),false);
    await store.reloadLists();assert.equal(store.reason('sub.d5.example.com'),'Filterliste');
    await assert.rejects(store.importList('stevenblack',Buffer.from('# leer\n'),{}),/Keine nutzbaren/);
    await assert.rejects(store.importList('stevenblack',Buffer.from('a.example.com\n'),{guarded:true,count:120000}),/ungewöhnlich klein/);
    assert.ok(store.queries({}).length>0);
  } finally {store.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('Fehlerprotokoll: neueste zuerst, liest auch das Format von 0.7.3 und bleibt klein',()=>{
  const {errorLog}=require('../src/core/error-log');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leise-log-'));
  try {
    fs.writeFileSync(path.join(dir,'error.log'),'2026-12-01T10:00:00.000Z uncaughtException: TypeError: Invalid URL\n    at new URL (node:internal/url:1)\n');
    const log=errorLog(dir);
    log.write('dienst',new Error('Zweiter Fehler'));log.write('app','Dritter');
    const {total,entries}=log.read(10);
    assert.equal(total,3);
    assert.equal(entries[0].message,'Dritter');assert.equal(entries[1].source,'dienst');
    assert.match(entries[2].message,/Invalid URL \| at new URL/);assert.equal(entries[2].time,Date.parse('2026-12-01T10:00:00.000Z'));
    fs.appendFileSync(log.file,'x'.repeat(600*1024)+'\n');log.write('app','Nach dem Umbenennen');
    assert.ok(fs.existsSync(log.file+'.old'));assert.equal(log.read(1).entries[0].message,'Nach dem Umbenennen');
    assert.match(log.text(),/Dritter[\s\S]*Nach dem Umbenennen/);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

async function mockDoh({fail=false}={}) {
  const http2=require('node:http2');const {LocalCA}=require('../src/core/local-ca');
  const ca=LocalCA.create();const {cert,key}=ca.issue('doh.test');const seen=[];
  const server=http2.createSecureServer({cert,key},(req,res)=>{
    const chunks=[];req.on('data',c=>chunks.push(c));req.on('end',()=>{
      if(fail){res.writeHead(503);res.end();return;}
      const q=packet.decode(Buffer.concat(chunks));seen.push({id:q.id,name:q.questions[0].name,path:req.url,type:req.headers['content-type']});
      res.writeHead(200,{'content-type':'application/dns-message'});
      res.end(packet.encode({type:'response',id:q.id,flags:packet.RECURSION_AVAILABLE,questions:q.questions,answers:[{type:'A',name:q.questions[0].name,ttl:120,data:'198.51.100.7'}]}));
    });
  });
  const sessions=new Set();server.on('session',s=>{sessions.add(s);s.on('close',()=>sessions.delete(s));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  return {seen,ca:ca.pem,port:server.address().port,provider:{address:'127.0.0.1',host:'doh.test',path:'/dns-query',port:server.address().port,ca:ca.pem,timeout:800},close:()=>new Promise(r=>{server.close(()=>r());for(const s of sessions)s.destroy();})};
}
test('DNS über HTTPS: Antwort mit ursprünglicher ID, Zertifikat wird geprüft',async()=>{
  const {DohClient}=require('../src/core/doh');const doh=await mockDoh();
  const client=new DohClient(doh.provider);
  try {
    const answer=packet.decode(await client.query(packet.encode({type:'query',id:4321,flags:packet.RECURSION_DESIRED,questions:[{name:'example.org',type:'A'}]})));
    assert.equal(answer.id,4321);assert.equal(answer.answers[0].data,'198.51.100.7');
    assert.deepEqual(doh.seen[0],{id:0,name:'example.org',path:'/dns-query',type:'application/dns-message'});
    const untrusted=new DohClient({...doh.provider,ca:undefined});
    await assert.rejects(untrusted.query(packet.encode({type:'query',id:1,questions:[{name:'example.org',type:'A'}]})));
    untrusted.close();
    const wrongName=new DohClient({...doh.provider,host:'other.test'});
    await assert.rejects(wrongName.query(packet.encode({type:'query',id:1,questions:[{name:'example.org',type:'A'}]})));
    wrongName.close();
  } finally {client.close();await doh.close();}
});
test('Weiterleitung: verschlüsselt zum Anbieter, VPN-Namen direkt, bei Ausfall unverschlüsselt statt ohne Internet',async()=>{
  const doh=await mockDoh();const plain=await mockUpstream();const store=new Store(':memory:');
  const proxy=new DnsProxy({store,port:0,hosts:['127.0.0.1'],upstreamPort:plain.port,timeout:300,cache:{maxEntries:0}});
  proxy.upstream=()=>'127.0.0.1';proxy.encrypted=()=>true;let provider=doh.provider;proxy.dohProvider=()=>provider;
  const states=[];proxy.on('doh',s=>states.push(s.state));
  const ask=async name=>packet.decode(await proxy.handle(packet.encode({type:'query',id:8,flags:packet.RECURSION_DESIRED,questions:[{name,type:'A'}]})));
  try {
    assert.equal((await ask('www.example.org')).answers[0].data,'198.51.100.7');
    assert.equal(doh.seen.length,1);assert.equal(plain.calls,0);assert.equal(proxy.doh.state,'ok');
    proxy.splitDns=()=>[{suffix:'corp.example',servers:['127.0.0.1']}];
    assert.equal((await ask('intranet.corp.example')).answers[0].data,'203.0.113.10');
    assert.equal(doh.seen.length,1);assert.equal(plain.calls,1);proxy.splitDns=()=>[];
    // Provider unreachable over HTTPS: answered unencrypted, and HTTPS is not tried again right away.
    provider={...doh.provider,port:1};proxy.closeDoh();
    assert.equal((await ask('fallback.example.org')).answers[0].data,'203.0.113.10');
    assert.equal(proxy.doh.state,'fallback');assert.equal(plain.calls,2);
    const started=Date.now();await ask('next.example.org');assert.ok(Date.now()-started<200);assert.equal(plain.calls,3);
    // After the pause it tries HTTPS again and recovers.
    provider=doh.provider;proxy.doh.pausedUntil=0;
    assert.equal((await ask('back.example.org')).answers[0].data,'198.51.100.7');assert.equal(proxy.doh.state,'ok');
    assert.deepEqual(states,['ok','fallback','ok']);
    proxy.encrypted=()=>false;await ask('plain.example.org');assert.equal(plain.calls,4);assert.equal(proxy.doh.state,'off');
  } finally {proxy.closeDoh();await doh.close();await plain.close();store.close();}
});

test('Programme: nachträgliche Zuordnung, Suche und Export', () => {
  const store = new Store(':memory:'); store.tracksPrograms = true;
  try {
    const now = Date.now();
    const early = store.enqueue({ domain: 'telemetry.example.net', type: 'A', status: 'blocked', reason: 'Filterliste', ms: 0, time: now });
    store.flush();
    // Windows reports the caller after the entry was written.
    assert.equal(store.assignProgram('telemetry.example.net', 'helper.exe', now + 400), 1);
    assert.equal(early.program, 'helper.exe');
    assert.equal(store.queries({})[0].program, 'helper.exe');
    // ... or before it was written.
    const late = store.enqueue({ domain: 'cdn.example.org', type: 'A', status: 'allowed', ms: 1 });
    store.assignProgram('cdn.example.org', 'chrome.exe', Date.now());
    assert.equal(late.program, 'chrome.exe');
    store.enqueue({ domain: 'known.example.org', type: 'A', status: 'allowed', ms: 1, program: 'outlook.exe' });
    // Too far apart in time: not the same call.
    store.enqueue({ domain: 'old.example.org', type: 'A', status: 'allowed', ms: 1, time: now - 60000 });
    assert.equal(store.assignProgram('old.example.org', 'x.exe', now), 0);
    assert.deepEqual(store.queries({ search: 'chrome' }).map(r => r.domain), ['cdn.example.org']);
    assert.equal(store.exportQueries({ search: 'outlook' })[0].program, 'outlook.exe');
    const { queriesToCsv } = require('../src/core/query-export');
    assert.match(queriesToCsv(store.exportQueries({ search: 'helper' })), /,helper\.exe\r\n/);
  } finally { store.close(); }
});

test('Programm-Erkennung: liest Zeilen, ordnet zu und startet nach Abbruch neu', async () => {
  const { ProgramWatcher } = require('../src/platform/dns-programs');
  const { EventEmitter } = require('node:events'); const { PassThrough } = require('node:stream');
  const children = [];
  const spawnProcess = () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.kill = () => c.emit('exit', null); children.push(c); return c; };
  const watcher = new ProgramWatcher({ spawnProcess, runProcess: async () => ({ stdout: 'enabled\r\n' }) });
  const calls = [], states = [];
  watcher.on('call', c => calls.push(c)); watcher.on('state', s => states.push(s.state));
  try {
    await watcher.refresh();
    assert.equal(children.length, 1); assert.equal(watcher.state, 'starting');
    const now = Date.now();
    children[0].stdout.write(`#ready\r\n${now}\t4242\tsteam.exe\tAPI.Steampowered.com.\r\n${now}\t17\t\tnoname.example\r\n${now}\t9\tchr`);
    children[0].stdout.write(`ome.exe\twww.example.org\r\n`);
    await new Promise(r => setImmediate(r));
    assert.equal(watcher.state, 'enabled');
    assert.deepEqual(calls.map(c => [c.program, c.name]), [['steam.exe', 'api.steampowered.com'], ['chrome.exe', 'www.example.org']]);
    assert.equal(watcher.lookup('api.steampowered.com'), 'steam.exe');
    assert.equal(watcher.lookup('api.steampowered.com', now + 60000), null);
    assert.equal(watcher.lookup('unknown.example'), null);
    // Unexpected end: reported, then started again.
    children[0].emit('exit', 1);
    assert.equal(watcher.state, 'error');
    await new Promise(r => setTimeout(r, 2200));
    assert.equal(children.length, 2);
    // Log switched off meanwhile: the script ends with code 2 and nothing restarts.
    children[1].emit('exit', 2);
    assert.equal(watcher.state, 'disabled');
  } finally { watcher.stop(); }
});

test('Gefährliche Seiten: Ereignis vom DNS-Dienst, Benachrichtigungen gebremst', async () => {
  const store = new Store(':memory:'); store.replaceList('phishingarmy', ['phish.example.com'], 0);
  const proxy = new DnsProxy({ store, port: 0, hosts: ['127.0.0.1'] }); proxy.programFor = () => 'updater.exe';
  const threats = []; proxy.on('threat', t => threats.push(t));
  const ask = name => proxy.handle(packet.encode({ type: 'query', id: 1, flags: packet.RECURSION_DESIRED, questions: [{ name, type: 'A' }] }));
  try {
    await ask('login.phish.example.com'); await ask('use-application-dns.net');
    assert.equal(threats.length, 1);
    assert.equal(threats[0].domain, 'login.phish.example.com'); assert.equal(threats[0].category, 'phishing'); assert.equal(threats[0].entry.program, 'updater.exe');
  } finally { store.close(); }

  const { ThreatNotices } = require('../src/main/threat-notices');
  let now = 0; const shown = []; let timer = null;
  const notices = new ThreatNotices({ show: n => shown.push(n), now: () => now, setTimer: fn => (timer = fn, {}) });
  const t = domain => ({ domain, category: 'malware', list: 'URLhaus' });
  notices.add(t('a.example')); notices.add(t('a.example'));
  assert.equal(shown.length, 1);
  now = 600001; notices.add(t('a.example')); assert.equal(shown.length, 2);
  notices.add(t('b.example')); notices.add(t('c.example')); notices.add(t('d.example'));
  assert.deepEqual(shown.map(s => s.kind), ['single', 'single', 'single', 'single']);
  notices.add(t('e.example')); notices.add(t('f.example'));
  assert.equal(shown.length, 4);
  now += 60000; timer();
  assert.equal(shown.at(-1).kind, 'summary'); assert.equal(shown.at(-1).count, 3);
});

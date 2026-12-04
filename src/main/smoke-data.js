// Synthetic review data for the UI smoke test. Runs inside the DNS service process and
// writes only to the isolated test database.
const ALLOWED=['www.wikipedia.org','api.github.com','fonts.gstatic.com','outlook.office365.com','www.heise.de','login.microsoftonline.com','cdn.jsdelivr.net','www.tagesschau.de','weather.example.org','updates.example.com'];
const BLOCKED=['pagead2.googlesyndication.com','googleads.g.doubleclick.net','www.google-analytics.com','connect.facebook.net','bat.bing.com','sb.scorecardresearch.com','app-measurement.com','ads.linkedin.com','telemetry.example.net','tracker.example.com'];
const FAILED=['printer.fritz.box','intranet.corp.example'];

// Synthetic traffic for the review screenshots, written only to the test database.
function seed(service) {
  const {store,filters}=service;
  const now=Date.now();let n=0;
  const start=new Date();start.setHours(0,0,0,0);start.setDate(start.getDate()-6);
  for(let t=start.getTime();t<now;t+=3600000) {
    // PC off: one whole day and every night, so the screenshots show gaps in the chart.
    const age=Math.floor((now-t)/86400000);
    if(age===3 || new Date(t).getHours()<7)continue;
    const hour=new Date(t).getHours();const today=t>=now-(new Date().getHours()+1)*3600000;
    const load=Math.round((hour>=8 && hour<=23?1:0.25)*(today?34:12)*(0.6+((hour*7919+t/3600000)%10)/12));
    for(let i=0;i<load;i++) {
      const r=(n++*2654435761>>>0)%100;
      const status=r<27?'blocked':r<29?'error':'allowed';
      const list=status==='blocked'?BLOCKED:status==='error'?FAILED:ALLOWED;
      const domain=list[(n*31+(status==='blocked'?Math.floor(r/3):r))%list.length];
      store.log({time:Math.min(now-1000,t+Math.floor(i*3600000/Math.max(load,1))),domain,type:i%4?'A':'AAAA',status,reason:status==='blocked'?(i%9?'Filterliste':'Eigene Sperrliste'):status==='error'?'Zeitüberschreitung':'',ms:12+i%40,program:['chrome.exe','Teams.exe','svchost.exe','OneDrive.exe',null][n%5]});
    }
  }
  store.replaceList('stevenblack',Array.from({length:1840},(_,i)=>`ads${i}.review.invalid`),37);
  store.replaceList('easyprivacy',Array.from({length:620},(_,i)=>`track${i}.review.invalid`),4211);
  store.db.prepare('UPDATE lists SET error=? WHERE id=?').run('Download fehlgeschlagen (HTTP 503). Die bisherige Liste bleibt erhalten.','easylist');
  filters.add('Eigene Testliste','https://example.com/review-domains.txt');
  // Isolated sample threats (reserved .example names) for the block page review.
  store.replaceList('phishingarmy',['konto-sicherheit-login.example','paket-zustellung-info.example'],0);
  store.replaceList('urlhaus',['gratis-update-download.example'],0);
  ['konto-sicherheit-login.example','gratis-update-download.example','paket-zustellung-info.example'].forEach((domain,i)=>
    store.log({time:now-(i+1)*240000,domain,type:'A',status:'blocked',reason:store.reason(domain),ms:2}));
  for(const d of ['wikipedia.org','heise.de','login.microsoftonline.com'])store.addRule('white',d);
  for(const d of ['telemetry.example.net','tracker.example.com'])store.addRule('black',d);
}
module.exports={seed,ALLOWED,BLOCKED,FAILED};

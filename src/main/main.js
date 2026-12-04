const {app,BrowserWindow,Tray,Menu,nativeImage,ipcMain,dialog,screen,safeStorage,shell,net,Notification}=require('electron');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {downloadInstaller,INSTALL_ARGS}=require('./updater');
const {ThreatNotices}=require('./threat-notices');
let downloadedInstaller=null,installAfterQuit=null;
const {ServiceClient}=require('./service-client');
const {errorLog}=require('../core/error-log');
const {helpUrl}=require('../core/help-links');
const {queriesToCsv,queriesToJson}=require('../core/query-export');
const {version:APP_VERSION}=require('../../package.json');
let main,popup,tray,service,log,quitting=false,exitReady=false,pendingRules=null;
const POPUP={width:360,height:492};
const smoke=process.argv.includes('--smoke-test');
// Started by Windows after sign-in: stay in the tray, no window.
const startedAtLogin=process.argv.includes('--autostart');
const smokeRoot=app.isPackaged?path.join(app.getPath('temp'),'leise-dns-smoke'):path.join(__dirname,'../..');
if(smoke)app.disableHardwareAcceleration();
// Test captures must not depend on whether other windows cover this one.
if(smoke){app.commandLine.appendSwitch('disable-features','CalculateNativeWinOcclusion');app.commandLine.appendSwitch('disable-renderer-backgrounding');app.commandLine.appendSwitch('disable-background-timer-throttling');}
if(smoke)app.setPath('userData',path.join(smokeRoot,'.test-data/electron'));
// Electron's default for an uncaught error is a modal dialog that blocks this process until
// someone clicks OK. DNS runs in its own process now, but the tray and the windows would still
// freeze; so errors go to error.log instead (Settings → Diagnostics shows them).
log=errorLog(app.getPath('userData'));
process.on('uncaughtException',e=>{log.write('app',e);if(smoke)console.error(e);});
process.on('unhandledRejection',e=>{log.write('app',e);if(smoke)console.error(e);});
// Windows shows notifications under this ID; it matches the installer's shortcut (build.appId).
if(process.platform==='win32')app.setAppUserModelId('de.local.leisedns');
const gotLock=app.requestSingleInstanceLock();
if(!gotLock){app.quit();}else{
  app.on('second-instance',()=>openDashboard());
  app.whenReady().then(start).catch(e=>{log.write('app',e);if(smoke)console.error(e);else dialog.showErrorBox(text('startFailed'),e.message);app.exit(1);});
}
function windowOptions(extra={}) {return {backgroundColor:'#0e121a',icon:path.join(__dirname,'../../assets/icon.ico'),autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true},...extra};}
function protect(win) {win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());}
// Keeps the popup's bottom edge in place while its height follows the content.
function fitPopup(height) {
  const h=Math.round(Math.max(320,Math.min(720,Number(height)||POPUP.height)));if(!popup || h===POPUP.height)return;
  const [x,y]=popup.getPosition();const bottom=y+POPUP.height;POPUP.height=h;
  popup.setBounds({x,y:popup.isVisible()?bottom-h:y,width:POPUP.width,height:h});
}
// Autostart after Windows sign-in (HKCU Run entry managed by Electron).
// The test mode only keeps an in-memory value and never touches the registry.
let smokeAutostart=false;
function loginItem() {return {path:process.execPath,args:app.isPackaged?['--autostart']:[app.getAppPath(),'--autostart']};}
function autostartEnabled() {return smoke?smokeAutostart:app.getLoginItemSettings(loginItem()).openAtLogin;}
function setAutostart(enabled) {if(smoke)smokeAutostart=enabled;else app.setLoginItemSettings({openAtLogin:enabled,...loginItem()});}
function openDashboard() {if(!main)return;popup?.hide();main.show();if(main.isMinimized())main.restore();main.focus();}
// Texts of the main process (tray menu, system dialogs). The dashboard reports the chosen language.
const TEXT={
  de:{active:'Schutz aktiv',inactive:'Schutz nicht aktiv',open:'Dashboard öffnen',pause5:'5 Minuten pausieren',on:'Schutz einschalten',quit:'Beenden und DNS zurücksetzen',
    dnsSetting:'DNS-Einstellung',startFailed:'Leise DNS konnte nicht starten',waitQuit:'Bitte die laufende DNS-Änderung abwarten und danach erneut beenden.',
    resetFailed:'DNS konnte noch nicht zurückgesetzt werden',resetFailedHint:'Die App bleibt geöffnet, damit dein DNS-Dienst weiterläuft. Bitte erneut versuchen.',
    rulesFile:'leise-dns-regeln.json',queriesFile:'leise-dns-anfragen',diagnosticsFile:'leise-dns-diagnose.txt',
    threatTitle:'Gefährliche Seite gesperrt',threatsTitle:'Weitere gefährliche Seiten gesperrt',byProgram:'Aufgerufen von {program}',unknownProgram:'Programm unbekannt',
    threatsBody:'{count} weitere Malware- oder Phishing-Adressen wurden in der letzten Minute gesperrt.',category:{malware:'Malware',phishing:'Phishing'}},
  en:{active:'Protection on',inactive:'Protection off',open:'Open dashboard',pause5:'Pause for 5 minutes',on:'Turn protection on',quit:'Quit and restore DNS',
    dnsSetting:'DNS setting',startFailed:'Leise DNS could not start',waitQuit:'Please wait for the current DNS change to finish, then quit again.',
    resetFailed:'DNS could not be restored yet',resetFailedHint:'The app stays open so your DNS service keeps running. Please try again.',
    rulesFile:'leise-dns-rules.json',queriesFile:'leise-dns-queries',diagnosticsFile:'leise-dns-diagnostics.txt',
    threatTitle:'Dangerous site blocked',threatsTitle:'More dangerous sites blocked',byProgram:'Requested by {program}',unknownProgram:'Program unknown',
    threatsBody:'{count} more malware or phishing addresses were blocked in the last minute.',category:{malware:'Malware',phishing:'Phishing'}}
};
const lang=()=>service?.status?.lang==='en'?'en':'de';
const text=key=>TEXT[lang()][key];
// Tray: the app mark in mint while protection is active, graphite otherwise.
// Electron picks the @1.5x/@2x files for higher display scaling automatically.
const trayIcons={};
function icon(active) {
  const name=active?'tray-active':'tray-inactive';
  return trayIcons[name]??=nativeImage.createFromPath(path.join(__dirname,'../../assets',name+'.png'));
}
function updateTray() {
  if(!tray)return;const s=service.status || {};tray.setImage(icon(!!s.active));tray.setToolTip(`Leise DNS · ${s.active?text('active'):text('inactive')}`);
  tray.setContextMenu(Menu.buildFromTemplate([{label:text('open'),click:openDashboard},{label:s.active?text('pause5'):text('on'),enabled:!s.busy && !!service.child,click:()=>service.invoke('mode',{kind:s.active?'5':'active'}).catch(e=>dialog.showErrorBox(text('dnsSetting'),e.message))},{type:'separator'},{label:text('quit'),click:()=>app.quit()}]));
}
// Windows notification for a blocked malware/phishing request. A click opens the query log
// filtered to that domain. Programs in the background are the interesting case: there no
// browser shows the block page.
function showThreat({kind,threat,count}) {
  if(smoke || !Notification.isSupported())return;
  const T=TEXT[lang()];
  const body=kind==='single'
    ? `${threat.domain}\n${T.category[threat.category] || ''} · ${threat.list}\n${threat.program?T.byProgram.replace('{program}',threat.program):T.unknownProgram}`
    : T.threatsBody.replace('{count}',String(count));
  const notice=new Notification({title:kind==='single'?T.threatTitle:T.threatsTitle,body,icon:path.join(__dirname,'../../assets/icon.ico'),silent:false});
  notice.on('click',()=>{openDashboard();send('leise:navigate',{page:'queries',search:kind==='single'?threat.domain:'',status:'blocked'},[main]);});
  notice.show();
}
let send=()=>{};
// A text file for support: version, system, the protection status and the error log.
function diagnosticsReport() {
  const s=service.status || {};
  const status={mode:s.mode,active:s.active,running:s.running,busy:s.busy,error:s.error,helper:s.helper,approval:s.approval,upstream:s.upstream,port:s.port,
    domainCount:s.domainCount,blockPage:s.blockPage,memory:s.memory,cache:s.cache,adapters:(s.dns?.adapters || []).map(a=>({name:a.Name,family:a.Family,servers:a.Servers}))};
  return [`Leise DNS ${APP_VERSION}`,`Windows ${os.release()} · ${process.arch} · Electron ${process.versions.electron}`,`Erstellt: ${new Date().toISOString()}`,'',
    '== Status ==',JSON.stringify(status,null,2),'','== error.log ==',log.text() || '(leer)',''].join('\n');
}
async function start() {
  if(smoke)console.log('Smoke: App bereit');
  service=new ServiceClient({userData:app.getPath('userData'),port:smoke?15353:53,smoke,safeStorage,log});
  // Hidden title bar: the page header becomes the drag region, Windows keeps its own
  // caption buttons (minimise, maximise with Snap layouts, close) via the overlay.
  main=new BrowserWindow(windowOptions({width:1280,height:900,minWidth:880,minHeight:650,title:'Leise DNS',show:false,titleBarStyle:'hidden',titleBarOverlay:{color:'#00000000',symbolColor:'#e4eaf1',height:48}}));protect(main);
  // Transparent, frameless popup: the rounded glass pane and its shadow are drawn by the page.
  popup=new BrowserWindow(windowOptions({width:POPUP.width,height:POPUP.height,resizable:false,frame:false,transparent:true,backgroundColor:'#00000000',hasShadow:false,skipTaskbar:true,alwaysOnTop:true,show:false}));protect(popup);
  popup.on('blur',()=>popup.hide());
  ipcMain.handle('leise:call',async(event,action,args)=>{
    if(![main.webContents,popup.webContents].includes(event.sender) || event.senderFrame!==event.sender.mainFrame)return {ok:false,error:'Zugriff verweigert.'};
    try {
      if(action==='window:open'){openDashboard();return {ok:true};}
      // The popup only shows the protection status: answered from the last known state.
      if(action==='status'){if(!service.status)await service.ready;return {ok:true,value:{...service.status}};}
      if(action==='lang:set'){
        const next=args?.lang==='en'?'en':'de';
        if(service.status?.lang!==next){await service.call('lang:set',next);service.status={...service.status,lang:next};updateTray();}
        return {ok:true};
      }
      if(action==='help:open'){await shell.openExternal(helpUrl(args?.id));return {ok:true};}
      if(action==='update:open'){
        const url=await service.call('update:url');
        if(!/^https:\/\/github\.com\/Paulchen1409\/leise-dns\/releases\//.test(url))throw new Error('Kein Release-Link.');
        await shell.openExternal(url);return {ok:true};
      }
      // Update in the app: download and check here, install only after DNS is restored on quit.
      if(action==='update:download'){
        if(smoke)throw new Error('Im Testmodus wird nichts installiert.');
        const info=await service.call('update:info');
        if(!info?.updateAvailable)throw new Error('Es gibt keine neuere Version.');
        downloadedInstaller=null;
        const file=await downloadInstaller(info.download,{dir:path.join(app.getPath('temp'),'leise-dns-update'),fetchImpl:(url,options)=>net.fetch(url,options),
          onProgress:(received,total)=>send('leise:update-progress',{received,total},[main])});
        downloadedInstaller={file,version:info.latest};
        return {ok:true,value:{version:info.latest}};
      }
      if(action==='update:install'){
        if(!downloadedInstaller)throw new Error('Das Update ist noch nicht geladen.');
        if(service.status?.busy)throw new Error(text('waitQuit'));
        installAfterQuit=downloadedInstaller;app.quit();return {ok:true};
      }
      if(action==='rules:export'){
        const data=await service.call('rules:export');
        const chosen=await dialog.showSaveDialog(main,{defaultPath:text('rulesFile'),filters:[{name:'JSON',extensions:['json']}]});
        if(chosen.canceled || !chosen.filePath)return {ok:true,value:{canceled:true}};
        fs.writeFileSync(chosen.filePath,JSON.stringify(data,null,2));
        return {ok:true,value:{canceled:false,count:data.white.length+data.black.length}};
      }
      if(action==='rules:pick'){
        const chosen=await dialog.showOpenDialog(main,{filters:[{name:'JSON',extensions:['json']}],properties:['openFile']});
        if(chosen.canceled || !chosen.filePaths?.[0])return {ok:true,value:{canceled:true}};
        let data;try{data=JSON.parse(fs.readFileSync(chosen.filePaths[0],'utf8'));}catch{throw new Error('Die Datei ist kein gültiges JSON.');}
        const preview=await service.call('rules:preview',data);
        pendingRules=data;
        return {ok:true,value:{canceled:false,white:preview.white,black:preview.black}};
      }
      if(action==='rules:apply'){
        if(!pendingRules)throw new Error('Keine Sicherung ausgewählt.');
        const mode=args?.mode==='replace'?'replace':'merge';
        const result=await service.call('rules:import',pendingRules,mode);
        pendingRules=null;
        return {ok:true,value:result};
      }
      if(action==='queries:export'){
        const format=args?.format==='csv'?'csv':'json';
        const rows=await service.call('queries:export',{search:args?.search||'',status:args?.status||'all'});
        const body=format==='csv'?queriesToCsv(rows):queriesToJson(rows);
        const chosen=await dialog.showSaveDialog(main,{defaultPath:`${text('queriesFile')}.${format}`,filters:[{name:format.toUpperCase(),extensions:[format]}]});
        if(chosen.canceled || !chosen.filePath)return {ok:true,value:{canceled:true}};
        fs.writeFileSync(chosen.filePath,body);
        return {ok:true,value:{canceled:false,count:rows.length,format}};
      }
      if(action==='diagnostics:get')return {ok:true,value:{...log.read(30),restarts:service.restarts.length}};
      if(action==='diagnostics:save'){
        const chosen=await dialog.showSaveDialog(main,{defaultPath:text('diagnosticsFile'),filters:[{name:'Text',extensions:['txt']}]});
        if(chosen.canceled || !chosen.filePath)return {ok:true,value:{canceled:true}};
        fs.writeFileSync(chosen.filePath,diagnosticsReport());
        return {ok:true,value:{canceled:false}};
      }
      if(action==='app:quit'){app.quit();return {ok:true};}
      if(action==='popup:fit'){if(event.sender!==popup.webContents)throw new Error('Zugriff verweigert.');fitPopup(args.height);return {ok:true};}
      if(action==='blockpage:preview'){
        const {status:page,port}=await service.call('blockpage:info');if(!page?.running)throw new Error('Die Sperrseite läuft nicht.');
        await shell.openExternal(`http://${page.address}${port===80?'':':'+port}/__leise/vorschau?kategorie=${args?.category==='malware'?'malware':'phishing'}`);return {ok:true};
      }
      if(smoke && action==='blockpage:https')throw new Error('Im Testmodus wird kein Zertifikat installiert.');
      if(action==='autostart:set'){setAutostart(args?.enabled===true);await service.call('changed');return {ok:true};}
      if(smoke && action==='mode')throw new Error('Im Testmodus bleibt System-DNS unverändert.');
      const value=await service.invoke(action,args);
      if(action==='snapshot')value.status.autostart=autostartEnabled();
      return {ok:true,value};
    }catch(e){return {ok:false,error:e.message};}
  });
  send=(event,data,windows=[main,popup])=>{for(const w of windows)if(w && !w.isDestroyed())w.webContents.send(event,data);};
  const notices=new ThreatNotices({show:showThreat});
  service.on('threat',threat=>notices.add(threat));
  service.on('changed',()=>{send('leise:changed');updateTray();});
  // Only the dashboard lists queries, and only while it is on screen.
  service.on('query',()=>{if(main.isVisible() && !main.isMinimized())send('leise:query',null,[main]);});
  service.on('restarted',()=>send('leise:changed'));
  main.on('show',()=>send('leise:changed',null,[main]));
  if(smoke && (icon(true).isEmpty() || icon(false).isEmpty()))throw new Error('Tray-Symbol fehlt.');
  tray=new Tray(icon(false));tray.on('double-click',openDashboard);
  tray.on('click',()=>{
    if(popup.isVisible()){popup.hide();return;}
    const bounds=tray.getBounds();const area=screen.getDisplayNearestPoint({x:bounds.x,y:bounds.y}).workArea;
    popup.setPosition(Math.max(area.x,Math.min(bounds.x-POPUP.width/2,area.x+area.width-POPUP.width)),Math.max(area.y,area.y+area.height-POPUP.height));popup.show();
  });
  main.on('close',e=>{if(!quitting){e.preventDefault();main.hide();}});
  if(smoke)console.log('Smoke: Dienst starten');
  await service.start();
  if(smoke)console.log('Smoke: Fenster laden');
  await main.loadFile(path.join(__dirname,'../renderer/index.html'));await popup.loadFile(path.join(__dirname,'../renderer/popup.html'));updateTray();if(!startedAtLogin || smoke)main.show();
  if(smoke) {await require('./smoke').run({main,popup,service,root:smokeRoot});app.quit();}
  else service.call('resumeSaved').catch(e=>log.write('app',e));
}
app.on('window-all-closed',()=>{});
app.on('before-quit',event=>{
  if(exitReady || !service)return;event.preventDefault();if(quitting)return;
  if(service.status?.busy){dialog.showMessageBox(main,{type:'info',message:text('waitQuit')});return;}
  quitting=true;
  service.close().then(()=>{
    exitReady=true;tray?.destroy();
    // DNS is restored and the service has ended: now the installer may replace the app.
    // It updates silently and starts Leise DNS again (see updater.js).
    if(installAfterQuit) {
      try {spawn(installAfterQuit.file,INSTALL_ARGS,{detached:true,stdio:'ignore',windowsHide:false}).unref();}
      catch(e){log.write('app',e);}
    }
    app.quit();
  }).catch(e=>{quitting=false;installAfterQuit=null;openDashboard();dialog.showErrorBox(text('resetFailed'),e.message+'\n'+text('resetFailedHint'));});
});

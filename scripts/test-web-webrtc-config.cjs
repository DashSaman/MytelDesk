/* WebRTC readiness and ICE configuration for the browser phone. The real TypeScript
   modules are bundled in memory with esbuild and evaluated in a bare vm context that has
   no window, document or console, so a module that touches the DOM fails at load.
   Later groups read the sources as text to guard the wiring between them. */
'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createRequire}=require('node:module');
const frontend=path.resolve(__dirname,'../frontend');
const esbuild=createRequire(path.join(frontend,'package.json'))('esbuild');

/** Bundle one frontend module and evaluate it in a bare context. */
function load(entry){
 const bundle=esbuild.buildSync({entryPoints:[path.join(frontend,entry)],bundle:true,write:false,format:'cjs',platform:'browser'}).outputFiles[0].text;
 const module={exports:{}};
 vm.runInNewContext(bundle,{module,exports:module.exports},{filename:entry});
 return module.exports;
}
/** Loads on first use and caches, so each test fails on its own when a module is missing. */
function later(loader){let value;return ()=>(value??=loader());}
const webrtc=later(()=>load('src/lib/webrtcConfig.ts'));
const source=entry=>fs.readFileSync(path.join(frontend,entry),'utf8');
/** Objects created inside the vm realm carry that realm's Object.prototype, which strict
    deepEqual rejects; a JSON round trip compares values only. */
const plain=value=>JSON.parse(JSON.stringify(value));
const occurrences=(text,needle)=>text.split(needle).length-1;
const norm=data=>plain(webrtc().normalizeWebRtcConfig(data));

// ── normalizeWebRtcConfig: API response -> internal config ─────────────────
test('older server, three fields only, reads as ready with no notice and no ICE servers',()=>{
 const c=norm({server:'wss://pbx.example/ws',extension:'201',extension_secret:'s'});
 assert.equal(c.webrtcReady,true);assert.equal(c.provisioning,'unknown');assert.equal(c.notice,null);
 assert.deepEqual(c.iceServers,[]);
 assert.equal(c.server,'wss://pbx.example/ws');assert.equal(c.extension,'201');assert.equal(c.extension_secret,'s');
});
test('null credentials stay null and a non-string server becomes an empty string',()=>{
 const c=norm({server:42,extension:null,extension_secret:null});
 assert.equal(c.server,'');assert.equal(c.extension,null);assert.equal(c.extension_secret,null);
});
test('a non-object input reads as an empty object',()=>{
 for(const data of [null,undefined,'x',7])assert.equal(norm(data).webrtcReady,true);
});
test('not ready with a shared-extension notice keeps the notice and its administrator text',()=>{
 const c=norm({server:'wss://pbx.example/ws',extension:'201',extension_secret:'s',webrtc_ready:false,provisioning:'blocked',
  notice:{code:'webrtc.sharedExtension',message:'Shared.',detail:null}});
 assert.equal(c.webrtcReady,false);assert.equal(c.provisioning,'blocked');
 assert.equal(c.notice.code,'webrtc.sharedExtension');assert.equal(c.notice.adminText,'Shared.');
});
test('webrtc_ready is true when absent or not a boolean (an older server sends nothing)',()=>{
 for(const data of [{},{webrtc_ready:true},{webrtc_ready:'false'},{webrtc_ready:0}])assert.equal(norm(data).webrtcReady,true);
 assert.equal(norm({webrtc_ready:false}).webrtcReady,false);
});
test('the eight documented provisioning literals pass through; anything else is unknown',()=>{
 for(const value of ['none','ready','provisioned','pending_apply','blocked','failed','disabled','unknown'])
  assert.equal(norm({provisioning:value}).provisioning,value);
 assert.equal(norm({provisioning:'nonsense'}).provisioning,'unknown');
 assert.equal(norm({}).provisioning,'unknown');
});
test('an undocumented provisioning value never overrides an explicit webrtc_ready',()=>{
 const sidecar=norm({server:'wss://pbx.example/ws',extension:'201',extension_secret:'s',webrtc_ready:true,provisioning:'sidecar'});
 assert.equal(sidecar.webrtcReady,true);assert.equal(sidecar.provisioning,'unknown');assert.equal(sidecar.notice,null);
 assert.equal(norm({extension:'201',webrtc_ready:false,provisioning:'sidecar'}).webrtcReady,false);
});
test('a notice with a detail joins message and detail for display',()=>{
 const c=norm({webrtc_ready:false,notice:{code:'webrtc.provisionFailed',message:'Write failed.',detail:'denied'}});
 assert.equal(c.notice.detail,'denied');assert.equal(c.notice.adminText,'Write failed. — denied');
 assert.equal(norm({notice:{code:'webrtc.provisionFailed',message:'Write failed.',detail:'  '}}).notice.adminText,'Write failed.');
});
test('a notice without a code is dropped',()=>{
 assert.equal(norm({webrtc_ready:false,notice:{message:'x'}}).notice,null);
 assert.equal(norm({webrtc_ready:false,notice:'webrtc.unknown'}).notice,null);
});
test('not ready without a notice and with an extension gets a synthesized unknown notice',()=>{
 const c=norm({extension:'201',webrtc_ready:false});
 assert.equal(c.notice.code,'webrtc.unknown');assert.equal(c.notice.adminText,'');
 assert.equal(norm({extension:'201',webrtc_ready:false,notice:{message:'x'}}).notice.code,'webrtc.unknown');
});
test('not ready without a notice and without an extension keeps no notice (the credentials hint explains it)',()=>{
 assert.equal(norm({extension:null,webrtc_ready:false}).notice,null);
 assert.equal(norm({webrtc_ready:false}).notice,null);
});
test('ice_servers keeps only stun/turn entries and only non-empty username and credential',()=>{
 const c=norm({ice_servers:[
  {urls:'stun:stun.example:3478',username:null,credential:null},
  {urls:'turn:turn.example:3478?transport=tcp',username:'u',credential:'p'},
  {urls:'https://bad.example'},
  {username:'u'},
  {urls:''},
 ]});
 assert.deepEqual(c.iceServers,[{urls:'stun:stun.example:3478'},{urls:'turn:turn.example:3478?transport=tcp',username:'u',credential:'p'}]);
});
test('ice_servers trims, ignores scheme case and keeps only valid URLs of an array',()=>{
 assert.deepEqual(norm({ice_servers:[{urls:'  TURN:turn.example:3478  ',username:'  ',credential:''},{urls:['https://bad.example','stun:a.example:3478','turns:b.example:5349']},{urls:['https://bad.example']},{urls:3478},null]}).iceServers,
  [{urls:'turn:turn.example:3478'},{urls:['stun:a.example:3478','turns:b.example:5349']}]);
});
test('a missing or non-array ice_servers gives an empty list',()=>{
 assert.deepEqual(norm({}).iceServers,[]);assert.deepEqual(norm({ice_servers:'stun:x'}).iceServers,[]);
});

// ── peerConnectionConfig: ICE servers -> RTCConfiguration ─────────────────
test('peerConnectionConfig copies the given ICE servers and pools one candidate',()=>{
 assert.deepEqual(plain(webrtc().peerConnectionConfig([{urls:'stun:s.example:3478'},{urls:'turn:t.example',username:'u',credential:'p'}])),
  {iceServers:[{urls:'stun:s.example:3478'},{urls:'turn:t.example',username:'u',credential:'p'}],iceCandidatePoolSize:1});
});
test('peerConnectionConfig falls back to the three public Google STUN servers only when none are given',()=>{
 const fallback=plain(webrtc().PUBLIC_STUN_FALLBACK);
 assert.deepEqual(fallback.map(s=>s.urls),['stun:stun.l.google.com:19302','stun:stun1.l.google.com:19302','stun:stun2.l.google.com:19302']);
 assert.ok(fallback.every(s=>Object.keys(s).length===1));
 for(const given of [[],undefined,[{}],[{urls:''}]])
  assert.deepEqual(plain(webrtc().peerConnectionConfig(given)),{iceServers:fallback,iceCandidatePoolSize:1});
});
test('two peerConnectionConfig calls return independent objects',()=>{
 const a=webrtc().peerConnectionConfig(),b=webrtc().peerConnectionConfig();
 a.iceServers.length=0;
 assert.equal(plain(b.iceServers).length,3);
});

// ── noticeTextKey: server code -> i18n key ────────────────────────────────
test('noticeTextKey maps the six documented codes and nothing else',()=>{
 const expected={sharedExtension:'softphone.webrtc.sharedExtension',unknown:'softphone.webrtc.unknown',autoDisabled:'softphone.webrtc.autoDisabled',
  shadow:'softphone.webrtc.shadow',provisionFailed:'softphone.webrtc.provisionFailed',pendingApply:'softphone.webrtc.pendingApply'};
 for(const [code,key] of Object.entries(expected))assert.equal(webrtc().noticeTextKey('webrtc.'+code),key);
 for(const code of ['webrtc.somethingNew','','constructor','__proto__','sharedExtension'])assert.equal(webrtc().noticeTextKey(code),null);
});

// ── display_extension: a sidecar identity is never what the user sees ─────
test('display_extension is carried through and falls back to the SIP identity',()=>{
 const sidecar=norm({server:'wss://pbx.example/ws',extension:'2w',extension_secret:'s',webrtc_ready:true,provisioning:'sidecar',display_extension:'2'});
 assert.equal(sidecar.extension,'2w');assert.equal(sidecar.displayExtension,'2');assert.equal(sidecar.webrtcReady,true);
 assert.equal(norm({server:'wss://pbx.example/ws',extension:'201',extension_secret:'s'}).displayExtension,'201');
 assert.equal(norm({extension:'201',display_extension:'  '}).displayExtension,'201');
 assert.equal(norm({extension:null,display_extension:'2'}).displayExtension,'2');
 assert.equal(norm({}).displayExtension,null);
});

// ── registrationKey: which registration a config means (the identity can move) ──
const keyOf=data=>webrtc().registrationKey(webrtc().normalizeWebRtcConfig(data));
const main={server:'wss://pbx.example/ws',extension:'2',extension_secret:'fixture-secret'};
const sidecar={...main,extension:'2w',extension_secret:'sidecar-secret',display_extension:'2'};
test('registrationKey: equal configs give equal keys, and only server, SIP identity and secret take part',()=>{
 assert.equal(typeof webrtc().registrationKey,'function');
 assert.equal(keyOf(main),keyOf({...main}));
 // The readiness wording, the ICE servers and the number shown to the user are not the registration.
 assert.equal(keyOf(main),keyOf({...main,webrtc_ready:true,provisioning:'ready',display_extension:'2',notice:null,
  ice_servers:[{urls:'stun:stun.example:3478',username:null,credential:null}]}));
 assert.equal(keyOf(sidecar),keyOf({...sidecar,display_extension:'2',provisioning:'sidecar'}));
});
test('registrationKey: the key is the server, the SIP identity and the secret, joined by newlines',()=>{
 assert.equal(keyOf(main),'wss://pbx.example/ws\n2\nfixture-secret');
 assert.equal(keyOf({...main,server:'  wss://pbx.example/ws  ',extension:' 2 ',extension_secret:' fixture-secret '}),keyOf(main),'surrounding blanks are not part of the registration');
 assert.notEqual(keyOf(main),'');
});
test('registrationKey: a companion endpoint, another server or another secret is another registration',()=>{
 const key=keyOf(main);
 assert.notEqual(key,keyOf(sidecar),'the main endpoint 2 and its companion 2w');
 assert.notEqual(key,keyOf({...main,server:'wss://pbx2.example/ws'}));
 assert.notEqual(key,keyOf({...main,extension_secret:'rotated-secret'}));
 assert.equal(keyOf(sidecar),keyOf({...sidecar}),'the companion is stable from one refresh to the next');
});
test('registrationKey: a config without a server, an extension or a secret cannot register and gives the empty string',()=>{
 for(const data of [{},null,undefined,{server:'wss://pbx.example/ws'},{extension:'2'},{extension_secret:'s'},
  {server:'wss://pbx.example/ws',extension:'2'},{server:'wss://pbx.example/ws',extension_secret:'s'},{extension:'2',extension_secret:'s'},
  {...main,server:'  '},{...main,extension:'  '},{...main,extension_secret:'  '},{...main,server:7},{...main,extension:2},null,undefined])
  assert.equal(keyOf(data),'',JSON.stringify(data));
});

// ── Source guard: the hook follows a changed registration identity ─────────
/** The source from one marker up to the next one, so a check names the function it is about. */
const between=(text,from,to)=>text.slice(text.indexOf(from),text.indexOf(to,text.indexOf(from)));
test('useWebPhone remembers the registration it connected with and forgets it when that phone goes away',()=>{
 const hook=source('src/hooks/useWebPhone.ts');
 assert.ok(hook.includes('registrationKey,'),'the hook takes registrationKey from webrtcConfig');
 const connect=between(hook,'const connect = useCallback','// Auto-connect lives in App.tsx only');
 assert.equal(occurrences(connect,'registrationKeyRef.current = registrationKey(config)'),1,'connect() records the key right before the phone registers');
 assert.ok(connect.indexOf('registrationKeyRef.current = registrationKey(config)')<connect.indexOf('await phone.connect('),'the key is recorded before the REGISTER goes out');
 const disconnect=between(hook,'const disconnect = useCallback','const makeCall = useCallback');
 assert.equal(occurrences(disconnect,"registrationKeyRef.current = ''"),1,'the manual disconnect forgets it');
 assert.equal(occurrences(hook,"registrationKeyRef.current = ''"),3,'the unmount cleanup and the identity change forget it too');
});
test('useWebPhone refreshes the config quietly, only while it can connect, and drops an idle phone whose identity moved',()=>{
 const hook=source('src/hooks/useWebPhone.ts');
 assert.ok(hook.includes("document.visibilityState !== 'visible'"),'a hidden page is left alone');
 assert.ok(hook.includes('!phoneRef.current?.hasActiveCall'),'a phone with a live call is never refreshed into a disconnect');
 assert.ok(hook.includes("'identity-changed'"),'the idle phone is dropped with the reason identity-changed');
 assert.ok(hook.includes("i18n.t('softphone.webrtc.identityChanged')"),'one line in the user language says the registration moved');
 assert.ok(hook.includes('fetchConfig({ quiet: true })'),'the timer refreshes quietly; the retry button passes nothing');
 assert.ok(hook.includes('if (quietRefreshInFlightRef.current) return;')&&hook.includes('if (quiet) quietRefreshInFlightRef.current = false;'),'one quiet refresh at a time, and the flag is released however it ends');
 assert.ok(hook.includes('controller.abort()'),'an unanswered quiet refresh is abandoned instead of holding the timer');
 assert.ok(hook.includes('__MYTELDESK_WEBRTC_REFRESH_MS__'),'the browser suite can shorten the interval');
 assert.equal(occurrences(hook,'visibilitychange'),0,'still no visibilitychange listener: a hidden tab never tears the call down');
});

// ── Source guard: WebPhone builds its peer connection configuration per instance ──
test('webPhone has no module-level ICE list or peer connection constant and binds the per-instance one at every sip.js option site',()=>{
 const text=source('src/lib/webPhone.ts');
 assert.equal(occurrences(text,'PEER_CONNECTION_CONFIG'),0,'module-level PEER_CONNECTION_CONFIG must be gone');
 assert.equal(occurrences(text,'const ICE_SERVERS'),0,'module-level ICE_SERVERS must be gone');
 assert.equal(occurrences(text,'peerConnectionConfiguration: this.peerConnectionConfig'),3);
 assert.ok(text.includes('opts: { iceServers?: RTCIceServer[] } = {}'),'connect accepts the ICE servers');
 assert.ok(text.includes("from './webrtcConfig'"),'the configuration comes from webrtcConfig');
});

// ── Source guard: the hook gates on readiness and exposes the notice ───────
test('useWebPhone normalizes the response, refuses to connect while not ready, passes the ICE servers and exposes the notice',()=>{
 const hook=source('src/hooks/useWebPhone.ts'),context=source('src/contexts/WebPhoneContext.tsx');
 assert.ok(hook.includes('normalizeWebRtcConfig('),'the response goes through normalizeWebRtcConfig');
 assert.equal(occurrences(hook,'iceServers: config.iceServers'),1,'connect passes the server ICE servers');
 assert.ok(hook.includes('config?.webrtcReady'),'canConnect requires readiness');
 assert.ok(hook.includes('!config.webrtcReady'),'connect() refuses while not ready');
 assert.ok(hook.includes("'webrtc-not-ready'"),'a refresh that answers not ready drops an idle phone');
 assert.equal(occurrences(hook,'canConnectRef'),0,'the hook no longer auto-connects on its own; App.tsx is the single owner');
 assert.ok(hook.slice(hook.indexOf('const connect = useCallback')).includes('}, [config, addLog]);'),'connect keeps its dependency list');
 for(const member of ['notice: WebRtcNotice | null','webrtcReady: boolean','provisioning: WebRtcProvisioning'])
  assert.ok(context.includes(member),`the context carries "${member}"`);
});
test('the softphone views never render the SIP identity (a sidecar id like 2w is never shown)',()=>{
 for(const entry of ['src/components/Softphone.tsx','src/components/FloatingSoftphone.tsx']){
  const text=source(entry);
  assert.equal(occurrences(text,'{config?.extension')+occurrences(text,'{config.extension'),0,`${entry} shows display_extension, never the SIP identity`);
 }
});

// ── Locales: the twelve softphone.webrtc texts in all six languages ────────
const WEBRTC_KEYS=['autoDisabled','busyLine','identityChanged','pendingApply','provisionFailed','readyNow','retry','shadow','sharedExtension','title','unknown','websocketServer'];
const locale=lang=>JSON.parse(fs.readFileSync(path.join(frontend,'src/i18n/locales',lang,'translation.json'),'utf8')).softphone?.webrtc;
test('all six locales carry the twelve softphone.webrtc texts as non-empty strings',()=>{
 for(const lang of ['ar','en','es','fa','pt','uk']){
  const webrtc=locale(lang);
  assert.ok(webrtc,`${lang} has softphone.webrtc`);
  assert.deepEqual(Object.keys(webrtc),WEBRTC_KEYS,`${lang} has exactly the twelve keys, alphabetical`);
  for(const key of WEBRTC_KEYS)assert.ok(typeof webrtc[key]==='string'&&webrtc[key].trim()!=='',`${lang}.${key} is a non-empty string`);
 }
});
test('every notice code the server documents has its text (the 1.3.0 codes included)',()=>{
 const codes=Object.keys(webrtc().WEBRTC_NOTICE_KEYS).map(code=>code.split('.')[1]).sort();
 // identityChanged, readyNow, retry and title are the phone's own texts, not server codes.
 const own=['identityChanged','readyNow','retry','title'];
 assert.deepEqual(codes,WEBRTC_KEYS.filter(key=>!own.includes(key)));
 assert.equal(webrtc().WEBRTC_NOTICE_KEYS['webrtc.busyLine'],'softphone.webrtc.busyLine');
 assert.equal(webrtc().WEBRTC_NOTICE_KEYS['webrtc.websocketServer'],'softphone.webrtc.websocketServer');
});
test('the identity-changed line is word for word the canonical English and Persian one',()=>{
 assert.equal(locale('en').identityChanged,"The browser phone's registration identity changed; registering again with the new one.");
 assert.equal(locale('fa').identityChanged,'هویت ثبت\u200Cنام تلفن مرورگری تغییر کرد؛ با هویت تازه ثبت\u200Cنام می\u200Cشود.');
 // The other four are translated, one sentence each: they end with a full stop and say "new".
 for(const [lang,word] of [['ar','الجديدة'],['es','nueva'],['pt','nova'],['uk','новою']]){
  const line=locale(lang).identityChanged;
  assert.ok(line.includes(word),`${lang}.identityChanged speaks of the new identity`);
  assert.match(line,/^[^\n]+\.$/u,`${lang}.identityChanged is one sentence ending with a full stop`);
 }
});
test('the English texts are the canonical ones',()=>{
 const en=locale('en');
 assert.equal(en.title,'Browser calls unavailable');assert.equal(en.retry,'Retry');
});
test('the Persian texts are pure Persian: no Latin letter or digit, no dash, no Arabic yeh, kaf or tatweel',()=>{
 const fa=locale('fa');
 for(const [key,value] of Object.entries(fa)){
  assert.equal(/[A-Za-z0-9]/.test(value),false,`fa.${key} contains an ASCII letter or digit`);
  assert.equal(/[\u2013\u2014\u064A\u0643\u0640]/.test(value),false,`fa.${key} contains a dash or an Arabic-form letter`);
 }
});
test('the Persian texts keep their ZWNJ',()=>{
 const fa=locale('fa');
 // One test per word, so a lost joiner names the key and the word.
 const words={autoDisabled:['راه\u200Cاندازی','وب\u200Cآر\u200Cتی\u200Cسی'],identityChanged:['ثبت\u200Cنام','می\u200Cشود'],
  provisionFailed:['راه\u200Cاندازی'],shadow:['فقط\u200Cخواندنی','وب\u200Cآر\u200Cتی\u200Cسی'],unknown:['می\u200Cکند']};
 for(const [key,list] of Object.entries(words))for(const word of list)assert.ok(fa[key].includes(word),`fa.${key} lost a ZWNJ in "${word}"`);
 assert.ok(fa.autoDisabled.includes('\u200C')&&fa.shadow.includes('\u200C'));
 assert.ok(fa.unknown.includes('می\u200Cکند'));
});

// ── Page unload: hang up when the page goes away (WEBRTC-08) ───────────────
const unload=later(()=>load('src/lib/pageUnload.ts'));
/** An EventTarget stand-in that records listeners per event type and can dispatch them. */
function fakeTarget(){
 const listeners=new Map(),removed=[];
 const target={
  addEventListener(type,listener){ if(!listeners.has(type))listeners.set(type,new Set()); listeners.get(type).add(listener); },
  removeEventListener(type,listener){ removed.push([type,listener]); listeners.get(type)?.delete(listener); },
  dispatch(type){ for(const listener of [...(listeners.get(type)??[])]) listener({type}); },
 };
 return {target,types:()=>[...listeners.keys()].sort(),removed};
}
test('bindPageUnload listens to pagehide and beforeunload only, and each tears the phone down',()=>{
 const {target,types}=fakeTarget(),calls=[];
 const uninstall=unload().bindPageUnload(target,{disconnect:r=>calls.push(r)});
 assert.deepEqual(plain(unload().PAGE_UNLOAD_EVENTS),['pagehide','beforeunload']);
 assert.equal(unload().PAGE_UNLOAD_REASON,'page-unload');
 assert.deepEqual(types(),['beforeunload','pagehide']);
 assert.equal(typeof uninstall,'function');
 target.dispatch('pagehide');target.dispatch('beforeunload');
 assert.deepEqual(calls,['page-unload','page-unload']);
});
test('a hidden, blurred or frozen page never tears the call down',()=>{
 const {target}=fakeTarget(),calls=[];
 unload().bindPageUnload(target,{disconnect:r=>calls.push(r)});
 assert.ok(!unload().PAGE_UNLOAD_EVENTS.includes('visibilitychange'));
 for(const type of ['visibilitychange','blur','freeze'])target.dispatch(type);
 assert.deepEqual(calls,[]);
});
test('the listener acts on the phone that exists when the event fires',()=>{
 const {target}=fakeTarget(),calls=[];
 let phone=null;
 unload().bindPageUnload(target,{disconnect:r=>phone?.disconnect(r)});
 target.dispatch('pagehide');
 assert.deepEqual(calls,[],'no phone, nothing to tear down');
 phone={disconnect:r=>calls.push(r)};
 target.dispatch('pagehide');
 assert.deepEqual(calls,['page-unload']);
});
test('the uninstaller removes both listeners and later events do nothing',()=>{
 const {target,removed}=fakeTarget(),calls=[];
 unload().bindPageUnload(target,{disconnect:r=>calls.push(r)})();
 assert.deepEqual(removed.map(([type])=>type).sort(),['beforeunload','pagehide']);
 for(const type of ['pagehide','beforeunload'])target.dispatch(type);
 assert.deepEqual(calls,[]);
});
test('the hook owns the unload teardown and App.tsx no longer registers its own page-hide listener',()=>{
 const hook=source('src/hooks/useWebPhone.ts'),app=source('src/App.tsx');
 assert.ok(hook.includes('bindPageUnload(window'),'the hook binds the page-unload teardown');
 assert.equal(occurrences(hook,'visibilitychange'),0,'a hidden tab never tears the call down');
 assert.equal(occurrences(app,"addEventListener('pagehide'"),0,'App.tsx has no page-hide listener of its own');
});

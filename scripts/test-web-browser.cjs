/* Native React app served by local Vite (or its build with MT_WEB_PRODUCTION=1).
   All API/socket traffic uses synthetic
   fixtures; no target PBX, credentials, microphone or telephone is contacted. */
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createRequire}=require('node:module');
const {pathToFileURL}=require('node:url');
const {chromium}=require('playwright');
const frontend=path.resolve(__dirname,'../frontend');
const requireFrontend=createRequire(path.join(frontend,'package.json'));
const out=process.env.MT_WEB_OUTPUT?path.resolve(process.env.MT_WEB_OUTPUT):fs.mkdtempSync(path.join(os.tmpdir(),'myteldesk-web-'));
fs.mkdirSync(out,{recursive:true});
const result={scope:'local actual React components with synthetic API/WS state',build:process.env.MT_WEB_PRODUCTION==='1'?'production':'development',cases:[],errors:[],blockedExternal:[]};
const user={id:1,username:'fixture-admin',name:'Fixture Admin',role:'admin',extension:null,monitor_modes:['listen']};
/** A signed-in agent: the readiness notice is decided for a user who has an extension. */
const agentUser={...user,extension:'201'};
/** The SIP WebSocket path the Desk proxies to Asterisk: a socket on it is a registration attempt. */
const sipPath='/MytellDesk/sip-ws';
/** `GET /api/webrtc/config` as the readiness backend answers it: ready, or blocked with a notice. */
function webrtcConfig(ready){return {server:origin.replace(/^http/,'ws')+sipPath,extension:'201',extension_secret:'fixture-secret',webrtc_ready:ready,provisioning:ready?'provisioned':'blocked',
 notice:ready?null:{code:'webrtc.sharedExtension',message:'Extension 201 is also registered from a desk phone.',detail:null},ice_servers:[{urls:'stun:stun.example:3478',username:null,credential:null}]};}
/** The same for an extension that also serves a desk phone: the browser registers under a sidecar
    id and is shown the real number (never the id) in `display_extension`. */
function sidecarConfig(){return {...webrtcConfig(true),extension:'2w',extension_secret:'sidecar-secret',provisioning:'sidecar',display_extension:'2'};}
const sipSockets=sockets=>sockets.filter(href=>new URL(href).pathname===sipPath);
/** Answer a REGISTER on the mock end with the 200 OK a registrar sends: the same dialog headers, and the
    Contact the request asked for, with its expiry. */
function answerRegister(route,text){
 const header=name=>{const m=text.match(new RegExp('^'+name+':[ \\t]*(.*)$','mi'));return m?m[1].trim():'';};
 let to=header('To');if(!/;tag=/i.test(to))to+=';tag=mock-'+Math.random().toString(36).slice(2,8);
 route.send(['SIP/2.0 200 OK',`Via: ${header('Via')}`,`Call-ID: ${header('Call-ID')}`,`CSeq: ${header('CSeq')}`,`From: ${header('From')}`,`To: ${to}`,`Contact: ${header('Contact')}`,'Content-Length: 0','',''].join('\r\n'));
}
const notReadyApi={'/api/auth/me':agentUser,'/api/webrtc/config':()=>webrtcConfig(false)};
const state={extensions:{},active_calls:{},queues:{},queue_members:{},queue_entries:{},agent_states:{},stats:{total_extensions:0,online_extensions:0,total_queues:0,total_waiting:0,active_calls_count:0}};
let server,previewServer,browser,origin;
function persist(){fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(result,null,2)+'\n');}
async function check(name,body){try{await body();result.cases.push({name,pass:true});console.log('PASS '+name);}catch(e){result.cases.push({name,pass:false,error:e.message});console.log('FAIL '+name+': '+e.message);}persist();}
function responseFor(pathname,api){
 const apiPath=pathname.replace(/^\/MytellDesk/,'');
 // A per-page override: the value itself, or the result of calling it when it is a function.
 if(api&&Object.prototype.hasOwnProperty.call(api,apiPath)){const value=api[apiPath];return typeof value==='function'?value():value;}
 if(apiPath==='/api/auth/me')return user;
 if(apiPath==='/api/webrtc/config')return{server:'',extension:null,extension_secret:null};
 if(apiPath==='/api/settings/extensions/webrtc')return{extensions:[]};
 if(apiPath==='/api/call-notifications')return{notifications:[],total:0};
 if(apiPath==='/api/call-log')return{calls:[],total:0};
 if(apiPath==='/api/analytics/overview')return{};
 return{};
}
async function withPage(run,{width=390,theme='light',api,lang='en',refreshMs,sipAnswer,noStoredUser,refuseMicrophone}={}){
 // noStoredUser: a page opened before its user is known (the panel bridge), so /api/auth/me names it.
 // refuseMicrophone: getUserMedia rejects with NotAllowedError, as it does when the user (or a policy) said no.
 const context=await browser.newContext({viewport:{width,height:900},serviceWorkers:'block'});
 const requests=[],errors=[],sockets=[];
 /** What the page sent on the SIP sockets: `opens` lists them in order, by their 1-based position in `sockets`;
    `frames` holds `{socket, text}` for every message; `routes` holds the mock end of each SIP socket, to close it;
    `answer`, when a case sets it, is called with every message and may answer on the mock end. */
 const sip={opens:[],frames:[],routes:[],answer:sipAnswer||null};
 await context.addInitScript(({user,theme,lang,refreshMs,noStoredUser,refuseMicrophone})=>{
  localStorage.setItem('opdesk_token','fixture-token');if(!noStoredUser)localStorage.setItem('opdesk_user',JSON.stringify(user));
  localStorage.setItem('opdesk:theme',theme);localStorage.setItem('opdesk-lang',lang);
  window.__workerRegistrations=[];
  // The interval of the quiet WebRTC config refresh (30 s in the product), for the case that needs several.
  if(refreshMs)window.__MYTELDESK_WEBRTC_REFRESH_MS__=refreshMs;
  if(refuseMicrophone)Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:()=>Promise.reject(new DOMException('Permission denied','NotAllowedError'))});
  if('serviceWorker' in navigator)Object.defineProperty(navigator.serviceWorker,'register',{value:async(url,options)=>{
   window.__workerRegistrations.push({url:String(url),scope:options?.scope||null});return{scope:new URL('./',new URL(url,location.href)).href};
  }});
 },{user,theme,lang,refreshMs,noStoredUser,refuseMicrophone});
 await context.routeWebSocket('**/*',socket=>{
  const u=new URL(socket.url());sockets.push(u.href);
  // The SIP socket is held open and never answered: sip.js opens it and its REGISTER simply
  // stays pending (no error, no reconnect), which is all these cases need to observe.
  if(u.pathname===sipPath&&u.origin.replace(/^ws/,'http')===origin){
   sip.opens.push(sockets.length);sip.routes.push(socket);socket.onMessage(message=>{const text=String(message);sip.frames.push({socket:sockets.length,text});if(sip.answer)sip.answer(socket,text);});
   return;
  }
  if(u.origin.replace(/^ws/,'http')!==origin||u.pathname!=='/MytellDesk/ws'){return socket.close();}
  socket.onMessage(message=>{let data;try{data=JSON.parse(String(message));}catch{}
   if(data&&Object.keys(data).length===1&&data.token==='fixture-token')socket.send(JSON.stringify({type:'initial_state',data:state}));
   else throw new Error('Unexpected call/control action in fixture');
  });
 });
 await context.route('**/*',route=>{
  const request=route.request(),u=new URL(request.url());requests.push({path:u.pathname,type:request.resourceType(),method:request.method()});
  if(u.origin!==origin){result.blockedExternal.push(u.origin);return route.abort('blockedbyclient');}
  if(/^\/(?:MytellDesk\/)?api\//.test(u.pathname)){
   // A per-page override may answer null: the request then fails, as it does when the server is unreachable.
   const answer=responseFor(u.pathname,api);
   if(answer===null)return route.abort('failed');
   return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(answer)});
  }
  if(!['GET','HEAD','OPTIONS'].includes(request.method()))throw new Error('Unexpected non-API fixture mutation');
  return route.continue();
 });
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
 try{
  await page.goto(origin+'/MytellDesk/extensions',{waitUntil:'networkidle',timeout:45000});
  await page.locator('.sidebar-nav').waitFor();await page.waitForTimeout(200);
  await run(page,requests,sockets,sip);assert.deepEqual(errors,[],'React runtime errors');
 }finally{result.errors.push(...errors);await context.close();}
}
async function hiddenTabStops(page,kind){
 await page.evaluate(()=>document.activeElement?.blur());const found=[];
 for(let i=0;i<45;i++){
  await page.keyboard.press('Tab');
  const hit=await page.evaluate(kind=>{const e=document.activeElement;return kind==='phone'?!!e.closest('.softphone-popover[aria-hidden="true"]'):!!e.closest('.sidebar:not(.open)');},kind);
  if(hit)found.push(i+1);
 }
 return found;
}
(async()=>{
 const vite=await import(pathToFileURL(requireFrontend.resolve('vite')).href);
 const react=(await import(pathToFileURL(requireFrontend.resolve('@vitejs/plugin-react')).href)).default;
 await check('default build base is the standalone desk path',async()=>{
  const config=await vite.resolveConfig({root:frontend,configFile:path.join(frontend,'vite.config.ts')},'build');assert.equal(config.base,'/MytellDesk/');
 });
 if(process.env.MT_WEB_PRODUCTION==='1'){
  previewServer=await vite.preview({root:frontend,configFile:false,base:'/MytellDesk/',logLevel:'error',preview:{host:'127.0.0.1',port:0}});
  origin='http://127.0.0.1:'+previewServer.httpServer.address().port;
 }else{
  server=await vite.createServer({root:frontend,configFile:false,base:'/MytellDesk/',plugins:[react()],logLevel:'error',server:{host:'127.0.0.1',port:0,hmr:false}});
  await server.listen();origin='http://127.0.0.1:'+server.httpServer.address().port;
 }
 browser=await chromium.launch({headless:true,...(process.env.MT_TEST_BROWSER==='chromium'?{}:{channel:process.env.MT_TEST_BROWSER||'chrome'})});
 await check('closed dialer controls are skipped by Tab',()=>withPage(async page=>{assert.deepEqual(await hiddenTabStops(page,'phone'),[]);}));
 await check('closed mobile drawer controls are skipped by Tab',()=>withPage(async page=>{assert.deepEqual(await hiddenTabStops(page,'sidebar'),[]);}));
 await check('opening mobile navigation moves keyboard focus into it',()=>withPage(async page=>{
  await page.locator('.header-hamburger').click();await page.waitForTimeout(100);
  assert.equal(await page.locator('.sidebar').evaluate(e=>e.contains(document.activeElement)),true);
 }));
 await check('Escape closes mobile navigation and restores its trigger',()=>withPage(async page=>{
  await page.locator('.header-hamburger').click();await page.keyboard.press('Escape');
  assert.equal(await page.locator('.sidebar').evaluate(e=>e.classList.contains('open')),false);
  assert.equal(await page.locator('.header-hamburger').evaluate(e=>e===document.activeElement),true);
 }));
 await check('drawer keeps Tab inside while open',()=>withPage(async page=>{
  await page.locator('.header-hamburger').click();await page.waitForTimeout(100);
  for(let i=0;i<18;i++){await page.keyboard.press('Tab');assert.equal(await page.locator('.sidebar').evaluate(e=>e.contains(document.activeElement)),true);}
 }));
 await check('desktop navigation remains focusable after mobile resize',()=>withPage(async page=>{
  await page.locator('.header-hamburger').click();await page.setViewportSize({width:1440,height:900});await page.waitForTimeout(100);
  await page.locator('.sidebar-item').first().focus();assert.equal(await page.locator('.sidebar-item').first().evaluate(e=>e===document.activeElement),true);
  await page.setViewportSize({width:390,height:900});await page.waitForTimeout(100);
  assert.equal(await page.locator('.sidebar').evaluate(e=>e.classList.contains('open')),false);
 }));
 await check('dialer opens with focus and a named number input',()=>withPage(async page=>{
  await page.locator('.softphone-fab').click();await page.waitForTimeout(200);
  assert.equal(await page.locator('.softphone-popover').evaluate(e=>e.contains(document.activeElement)),true);
  assert.equal(await page.locator('.softphone-search-input').evaluate(e=>!!(e.labels?.length||e.getAttribute('aria-label')||e.getAttribute('aria-labelledby'))),true);
 }));
 await check('dialer Escape returns focus without replacing the audio node',()=>withPage(async page=>{
  await page.evaluate(()=>window.__audioBefore=document.querySelector('.softphone-popover audio'));
  await page.locator('.softphone-fab').click();await page.waitForTimeout(200);await page.keyboard.press('Escape');await page.waitForTimeout(200);
  assert.equal(await page.locator('.softphone-popover').getAttribute('aria-hidden'),'true');
  assert.equal(await page.locator('.softphone-fab').evaluate(e=>e===document.activeElement),true);
  assert.equal(await page.evaluate(()=>!!window.__audioBefore&&window.__audioBefore===document.querySelector('.softphone-popover audio')),true);
 }));
 await check('all native requests stay under the desk base without root aliases',()=>withPage(async(page,requests)=>{
  assert.deepEqual(requests.filter(r=>r.path.startsWith('/api/')),[]);
  assert.deepEqual(requests.filter(r=>r.type==='font'&&!r.path.startsWith('/MytellDesk/')),[]);
 }));
 await check('service worker is registered only under the desk base',()=>withPage(async page=>{
  const entries=await page.evaluate(()=>window.__workerRegistrations);assert.equal(entries.length,1);
  assert.equal(new URL(entries[0].url,origin).pathname,'/MytellDesk/sw.js');
 }));
 await check('both themes preserve mobile layout after focus repairs',async()=>{
  for(const theme of ['light','dark'])await withPage(async page=>{
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
   await page.locator('.header-hamburger').click();await page.waitForTimeout(200);
   await page.locator('.sidebar').screenshot({path:path.join(out,'drawer-'+theme+'.png')});
  },{theme});
 });
 // ── WebRTC readiness (WEBRTC-07): the dialer never looks usable while not ready ──────
 await check('not-ready extension shows the notice chip with retry and never registers',async()=>{
  for(const lang of ['en','fa'])await withPage(async(page,requests,sockets)=>{
   const chip=page.locator('.softphone-webrtc-chip');await chip.waitFor();
   assert.equal(await chip.getAttribute('role'),'status');assert.equal(await chip.getAttribute('aria-live'),'polite');
   const text=await chip.innerText();
   if(lang==='en'){assert.match(text,/Browser calls unavailable/);assert.match(text,/also used by a desk phone or an app/);}
   else{assert.equal(await page.evaluate(()=>document.documentElement.dir),'rtl');assert.match(text,/تماس از مرورگر ممکن نیست/);}
   const retry=chip.locator('button');assert.equal(await retry.count(),1);assert.equal(await retry.isEnabled(),true);
   if(lang==='en')assert.equal((await retry.innerText()).trim(),'Retry');
   assert.deepEqual(sipSockets(sockets),[],'no registration is attempted while not ready');
   await page.screenshot({path:path.join(out,'webrtc-chip-'+lang+'.png')});
   await page.locator('.softphone-fab').click();await page.waitForTimeout(200);
   assert.equal(await chip.count(),0,'the chip yields to the open popover');
   const alert=page.locator('.softphone-popover .ui-alert--warning');
   assert.equal(await alert.isVisible(),true);assert.match(await alert.innerText(),/Extension 201 is also registered from a desk phone\./);
   assert.equal(await page.locator('.softphone-popover button[title="Reconnect"]').count(),0);
   // Language-neutral and for both header variants: no reconnect (rotate) control while not ready.
   assert.equal(await page.locator('.softphone-popover .agent-header-refresh .lucide-rotate-cw, .softphone-popover .softphone-header-btn .lucide-rotate-cw').count(),0);
   assert.equal(await page.locator('.softphone-dialpad-key:not(:disabled)').count(),0);
   await page.locator('.softphone-search-input').fill('201');
   assert.equal(await page.locator('.softphone-call-btn').isDisabled(),true,'an entered number does not enable the call button');
   await page.locator('.softphone-search-input').press('Enter');await page.waitForTimeout(200);
   assert.equal(await page.locator('.softphone-incall').count(),0);assert.equal(await page.locator('.softphone-call-status').count(),0);
   await page.screenshot({path:path.join(out,'webrtc-alert-'+lang+'.png')});
   assert.deepEqual(sipSockets(sockets),[]);
  },{api:notReadyApi,lang});
 });
 await check('notice chip sits beside the floating button towards the screen centre at desktop width',async()=>{
  for(const lang of ['en','fa'])await withPage(async(page,requests,sockets)=>{
   const chip=page.locator('.softphone-webrtc-chip');await chip.waitFor();
   const [c,f]=await Promise.all([chip.boundingBox(),page.locator('.softphone-fab').boundingBox()]);
   const rtl=await page.evaluate(()=>document.documentElement.dir==='rtl');
   assert.equal(rtl,lang==='fa','the page direction follows the language');
   assert.ok(Math.abs((c.y+c.height)-(f.y+f.height))<=1,'the chip and the button share their bottom edge');
   // The chip lies on the button's inline-start side (left of it in LTR, right of it in RTL).
   const gap=rtl?c.x-(f.x+f.width):f.x-(c.x+c.width);
   assert.ok(gap>=10&&gap<=14,`a 12px gap between chip and button, got ${gap}`);
   assert.ok(c.x>=0&&c.x+c.width<=1280,'the chip stays inside the viewport');
   // The toast stack is anchored in the same corner: a transient toast is never hidden by the chip.
   const [chipZ,toastZ]=await page.evaluate(()=>[document.querySelector('.softphone-webrtc-chip'),document.querySelector('.notifications')].map(e=>Number(getComputedStyle(e).zIndex)));
   assert.ok(chipZ<toastZ,`the chip (${chipZ}) must layer under the toast stack (${toastZ})`);
   await page.screenshot({path:path.join(out,'webrtc-chip-'+lang+'-desktop.png')});
   assert.deepEqual(sipSockets(sockets),[]);
  },{width:1280,api:notReadyApi,lang});
 });
 await check('retry that returns a ready config removes the notice and registers once',async()=>{
  // The override answers not ready on its first call and ready afterwards.
  let ready=false;
  await withPage(async(page,requests,sockets)=>{
   const chip=page.locator('.softphone-webrtc-chip');await chip.waitFor();
   await chip.locator('button').click();await chip.waitFor({state:'detached'});await page.waitForTimeout(300);
   assert.equal(await page.locator('.softphone-popover .ui-alert--warning').count(),0);
   assert.equal(sipSockets(sockets).length,1,'exactly one registration after the retry');
   assert.equal(requests.filter(r=>r.path==='/MytellDesk/api/webrtc/config').length,2);
  },{api:{...notReadyApi,'/api/webrtc/config':()=>{const config=webrtcConfig(ready);ready=true;return config;}}});
 });
 await check('a ready extension opens exactly one SIP WebSocket at start-up',()=>withPage(async(page,requests,sockets)=>{
  await page.waitForTimeout(400);
  assert.equal(sipSockets(sockets).length,1,'the start-up double connect is gone');
  assert.equal(await page.locator('.softphone-webrtc-chip').count(),0);
 },{api:{...notReadyApi,'/api/webrtc/config':()=>webrtcConfig(true)}}));
 await check('while the registrar has not answered, one REGISTER is pending and the log reports no connection error',()=>withPage(async(page,requests,sockets,sip)=>{
  // sip.js refuses a second REGISTER before the first has its final response. At start-up two callers ask
  // for the same registration (the transport's onConnect and the registration that follows start()).
  await page.waitForTimeout(600);
  assert.equal(sip.frames.filter(f=>/^REGISTER /m.test(f.text)).length,1,'one REGISTER is pending');
  await page.locator('.softphone-fab').click();await page.waitForTimeout(200);
  await page.locator('.softphone-log-toggle').click();
  const entries=page.locator('.softphone-log-content > div');
  const refused=await entries.filter({hasText:'already in progress'}).count();
  assert.equal(refused,0,'no refused second registration; the log says: '+(await entries.allInnerTexts()).join(' | '));
  assert.equal(await entries.filter({hasText:'Connection error'}).count(),0,'no connection error while the registration is pending');
  assert.equal(await page.locator('.softphone-hint a').count(),0,'no certificate hint');
 },{api:{...notReadyApi,'/api/webrtc/config':()=>webrtcConfig(true)}}));
 await check('after the SIP connection drops, the phone opens a new one and registers again on it',()=>withPage(async(page,requests,sockets,sip)=>{
  const registers=socket=>sip.frames.filter(f=>f.socket===socket&&/^REGISTER /m.test(f.text)).length;
  for(let i=0;i<40&&(sip.opens.length<1||registers(sip.opens[0])<1);i++)await page.waitForTimeout(100);
  await page.waitForTimeout(400);
  const first=sip.opens[0];
  sip.routes[0].close();
  for(let i=0;i<100&&sip.opens.length<2;i++)await page.waitForTimeout(100);
  assert.equal(sip.opens.length,2,'a new SIP connection was opened');
  for(let i=0;i<40&&registers(sip.opens[1])<1;i++)await page.waitForTimeout(100);
  await page.waitForTimeout(300);
  const second=sip.opens[1];
  await page.locator('.softphone-fab').click();await page.waitForTimeout(200);
  await page.locator('.softphone-log-toggle').click();
  const entries=page.locator('.softphone-log-content > div');
  const seen=' (REGISTERs on the first connection: '+registers(first)+', on the second: '+registers(second)+'; the log says: '+(await entries.allInnerTexts()).join(' | ')+')';
  assert.equal(registers(second),1,'the new connection registers once'+seen);
  assert.equal(await entries.filter({hasText:'Transport connected, re-registering...'}).count(),1,'one line for the re-registration'+seen);
  assert.equal(await entries.filter({hasText:'Re-registration failed'}).count(),0,'the re-registration is not refused'+seen);
  assert.equal(await entries.filter({hasText:'Connection error'}).count(),0);
  assert.ok((await entries.filter({hasText:'Registered successfully'}).count())>=1,'the registration succeeded'+seen);
 },{api:{...notReadyApi,'/api/webrtc/config':()=>webrtcConfig(true)},
   // The mock registrar answers each REGISTER, as a real one does, so nothing is pending when the connection drops.
   sipAnswer:(route,text)=>{if(/^REGISTER /m.test(text))answerRegister(route,text);}}));
 await check('a page opened before its user is known asks for no supervisor figures once it learns the user is an operator',()=>withPage(async(page,requests)=>{
  // The dashboard is where the figures are asked for; the role is unknown until /api/auth/me answers.
  await page.goto(origin+'/MytellDesk/dashboard',{waitUntil:'networkidle'});
  await page.waitForTimeout(600);
  const paths=requests.map(r=>r.path).filter(p=>p.includes('/api/'));
  const seen='; the page asked for: '+paths.join(', ')+'; it shows: '+(await page.locator('body').innerText()).replace(/\s+/g,' ').slice(0,160);
  assert.equal(paths.filter(p=>p.startsWith('/MytellDesk/api/analytics/')).length,0,'no analytics request was made'+seen);
  assert.ok(paths.some(p=>p==='/MytellDesk/api/call-log'),'the operator\'s own call log is asked for'+seen);
 },{api:{...notReadyApi,'/api/auth/me':{...agentUser,role:'agent',name:'Fixture Operator'},'/api/webrtc/config':()=>webrtcConfig(true)},noStoredUser:true}));
 await check('a sidecar identity registers once and its companion id is never shown',()=>withPage(async(page,requests,sockets)=>{
  await page.waitForTimeout(400);
  assert.equal(sipSockets(sockets).length,1);
  assert.equal(await page.locator('.softphone-webrtc-chip').count(),0);
  assert.equal(/(^|[^A-Za-z0-9])2w([^A-Za-z0-9]|$)/.test(await page.locator('body').innerText()),false,'the SIP identity 2w must not reach the screen');
 },{api:{...notReadyApi,'/api/auth/me':{...agentUser,extension:'2'},'/api/webrtc/config':()=>sidecarConfig()}}));
 // ── The registration identity moves (08-02): the server hands the browser its companion endpoint ──
 await check('a browser registered on 2 registers again under 2w when the server moves it, without a reload',()=>{
  // The server answers the main endpoint once and its companion from the second call on.
  let calls=0;const config=()=>++calls===1?{...webrtcConfig(true),extension:'2',display_extension:'2'}:sidecarConfig();
  return withPage(async(page,requests,sockets,sip)=>{
   await page.evaluate(()=>{window.__identityCase='alive';});
   const configCalls=()=>requests.filter(r=>r.path==='/MytellDesk/api/webrtc/config').length;
   // The start-up fetch, then four quiet refreshes 0.7 s apart: the first moves the identity, the other three answer the same.
   // (The interval must stay well above 0.5 s: the page is opened on network idle, which a faster refresh never allows.)
   for(let i=0;i<80&&configCalls()<5;i++)await page.waitForTimeout(100);
   assert.ok(configCalls()>=5,`the page refreshed the config quietly (${configCalls()} calls)`);
   await page.waitForTimeout(300);
   const registersFor=(socket,user)=>sip.frames.filter(f=>f.socket===socket&&/^REGISTER /m.test(f.text)&&f.text.includes(`<sip:${user}@`));
   assert.equal(sip.opens.length,2,'one registration on the main endpoint, one on its companion, and no more');
   assert.equal(registersFor(sip.opens[0],'2').length,1,'the first socket registers 2');
   assert.equal(registersFor(sip.opens[0],'2w').length,0);
   assert.equal(registersFor(sip.opens[1],'2w').length,1,'the second socket registers 2w');
   assert.equal(registersFor(sip.opens[1],'2').length,0);
   assert.equal(await page.evaluate(()=>window.__identityCase),'alive','the page was not reloaded');
   assert.equal(await page.locator('.softphone-webrtc-chip').count(),0,'both answers are ready, so no notice chip');
   // One info line in the log says the registration moved.
   await page.locator('.softphone-fab').click();await page.waitForTimeout(200);
   await page.locator('.softphone-log-toggle').click();
   const entries=page.locator('.softphone-log-content > div');
   assert.equal(await entries.filter({hasText:'The browser phone\'s registration identity changed; registering again with the new one.'}).count(),1,'one info line');
   assert.equal(await entries.filter({hasText:'Disconnecting (identity-changed)'}).count(),1,'the old phone was dropped for that reason, once');
  },{api:{...notReadyApi,'/api/auth/me':{...agentUser,extension:'2'},'/api/webrtc/config':config},refreshMs:700});
 });
 await check('a quiet refresh that fails changes nothing: the phone stays registered and nothing registers again',()=>{
  // Ready on the start-up fetch; the first quiet refresh gets no answer, the later ones answer the same config.
  let calls=0;const config=()=>{calls++;return calls===2?null:{...webrtcConfig(true),extension:'2',display_extension:'2'};};
  return withPage(async(page,requests,sockets,sip)=>{
   const configCalls=()=>requests.filter(r=>r.path==='/MytellDesk/api/webrtc/config').length;
   for(let i=0;i<80&&configCalls()<5;i++)await page.waitForTimeout(100);
   assert.ok(configCalls()>=5,`the page went on refreshing after the failure (${configCalls()} calls)`);
   await page.waitForTimeout(300);
   assert.equal(sip.opens.length,1,'the registered phone was neither dropped nor replaced');
   assert.equal(await page.locator('.softphone-webrtc-chip').count(),0,'a failed quiet refresh raises no error state');
   await page.locator('.softphone-fab').click();await page.waitForTimeout(200);
   await page.locator('.softphone-log-toggle').click();
   const entries=page.locator('.softphone-log-content > div');
   assert.equal(await entries.filter({hasText:'WebRTC config refresh failed'}).count(),1,'one warn line for the failed refresh');
   assert.equal(await entries.filter({hasText:'identity-changed'}).count(),0,'nothing moved');
  },{api:{...notReadyApi,'/api/auth/me':{...agentUser,extension:'2'},'/api/webrtc/config':config},refreshMs:700});
 });
 // ── A refused microphone: no call starts, and the dialer says why ─────────────
 await check('a refused microphone keeps the call button a call button and names the reason',async()=>{
  for(const lang of ['en','fa'])await withPage(async(page,requests,sockets,sip)=>{
   // A call can only be asked for from a registered phone.
   await page.locator('.softphone-fab.softphone-fab--registered').waitFor();
   const fab=page.locator('.softphone-fab'),call=page.locator('.softphone-call-btn');
   await fab.click();await page.waitForTimeout(200);
   const callName=await call.getAttribute('aria-label');
   await page.locator('.softphone-search-input').fill('201');
   await call.click();
   const alert=page.locator('.softphone-popover .softphone-alert[role="alert"]');await alert.waitFor();
   assert.equal(await alert.isVisible(),true,'the warning is shown');
   const text=await alert.innerText();
   if(lang==='en'){assert.match(text,/did not give the desk a microphone, so the call was not started/);assert.match(text,/Allow the microphone for this site/);}
   else{assert.equal(await page.evaluate(()=>document.documentElement.dir),'rtl');assert.match(text,/مرورگر میکروفون را به میز کار نداد/);}
   assert.equal(await call.getAttribute('aria-label'),callName,'the button still offers a call, not its end');
   assert.equal(await fab.evaluate(e=>e.classList.contains('softphone-fab--in-call')),false,'the floating button is not in a call');
   assert.equal(await page.locator('.softphone-popover .agent-header-on_call').count(),0,'the header does not report a call');
   assert.equal(await page.locator('.softphone-incall').count(),0,'no in-call view is shown');
   assert.deepEqual(sip.frames.filter(f=>/^INVITE /m.test(f.text)),[],'no INVITE leaves the browser');
   await page.locator('.softphone-log-toggle').click();
   const entries=page.locator('.softphone-log-content > div');
   assert.equal(await entries.filter({hasText:'Microphone access denied (NotAllowedError)'}).count(),1,'the log names the error; it says: '+(await entries.allInnerTexts()).join(' | '));
   await page.screenshot({path:path.join(out,'microphone-refused-'+lang+'.png')});
  },{api:{...notReadyApi,'/api/webrtc/config':()=>webrtcConfig(true)},lang,refuseMicrophone:true,
   // The mock registrar answers, so the phone is registered and its call button can be pressed.
   sipAnswer:(route,text)=>{if(/^REGISTER /m.test(text))answerRegister(route,text);}});
 });
 if(result.blockedExternal.length)throw new Error('Fixture attempted an external request');
 console.log(JSON.stringify({pass:result.cases.filter(x=>x.pass).length,total:result.cases.length,output:out}));
 process.exitCode=result.cases.some(x=>!x.pass)?1:0;
})().catch(e=>{result.setupError=e.message;process.exitCode=2;console.error(e);}).finally(async()=>{
 persist();await browser?.close();await server?.close();
 if(previewServer)await new Promise(resolve=>previewServer.httpServer.close(resolve));
});

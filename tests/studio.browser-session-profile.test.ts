import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { access, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserController } from '../dist/src/browser/controller.js';
import { chromium } from 'playwright';
import { Store } from '../src/memory/store.js';
import { serve, type ServeProject } from '../src/mcp/server.js';
import type { Config } from '../src/config/config.js';
import { assertPrivateProfilePath, securePrivateProfileTestRoot } from './studio-browser-profile-privacy.js';

const listen=async(server:Server)=>{server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as {port:number}).port;};
const close=async(server:Server)=>{if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));};

test('Studio remembers a synthetic project session only in its dedicated per-project browser profile', {timeout:90000,skip:process.env.UMB_REQUIRE_STUDIO_BROWSER!=='1'&&!existsSync(process.env.UMB_CHROMIUM_PATH??chromium.executablePath())}, async()=>{
  const temp=await mkdtempSafe();await securePrivateProfileTestRoot(temp);
  const app=createServer((request,response)=>{
    if(request.url==='/login'&&request.method==='POST'){
      response.writeHead(303,{location:'/home','set-cookie':['fixture_persistent_session=synthetic-operator; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax','fixture_session_only=synthetic-temporary; Path=/; HttpOnly; SameSite=Lax']}).end();return;
    }
    const requestCookies=request.headers.cookie??'',signedIn=/fixture_persistent_session=synthetic-operator/.test(requestCookies),sessionCookiePresent=/fixture_session_only=synthetic-temporary/.test(requestCookies);
    response.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(signedIn
      ? `<!doctype html><title>Signed in fixture</title><main><h1>Signed in as synthetic operator</h1><p id="session-cookie">${sessionCookiePresent?'present':'absent'}</p></main>`
      : '<!doctype html><title>Signed out fixture</title><main><h1>Sign in</h1><form method="post" action="/login"><button type="submit">Sign in normally</button></form></main>');
  });
  const appPort=await listen(app),origin=`http://127.0.0.1:${appPort}`,studioProbe=createServer(),studioPort=await listen(studioProbe);await close(studioProbe);
  const dataDirectory=path.join(temp,'app-data'),operatorCode='synthetic-profile-owner';
  const projects:ServeProject[]=[],stores:Store[]=[],browsers:BrowserController[]=[];
  let failNextPersistentStart=false,stopServer:(()=>Promise<void>)|undefined;
  const makeProject=async(id:string,name:string)=>{
    const projectRoot=path.join(temp,id),knowledgeRoot=path.join(projectRoot,'knowledge'),database=path.join(projectRoot,'.umb','memory.sqlite');
    await mkdir(knowledgeRoot,{recursive:true});await mkdir(path.dirname(database),{recursive:true});
    const config={version:1,project:{id,name,base_url:`${origin}/home`},server:{host:'127.0.0.1',port:studioPort,auth:{mode:'none'}},browser:{engine:'chromium',headless:true,viewport:{width:900,height:700},allowed_origins:[]},memory:{database},knowledge:{path:knowledgeRoot}} as Config;
    const store=new Store(database,id);stores.push(store);
    const project:ServeProject={config,store,projectRoot,knowledgeRoot,createBrowser:()=>{
      const controller=new BrowserController(config,projectRoot);browsers.push(controller);
      if(id==='profile-one'&&failNextPersistentStart){
        const start=controller.start.bind(controller);
        controller.start=async options=>{if(options?.userDataDir){failNextPersistentStart=false;throw new Error('synthetic persistent profile startup failure');}return start(options);};
      }
      return controller;
    }};
    projects.push(project);return project;
  };
  const first=await makeProject('profile-one','Profile one'),second=await makeProject('profile-two','Profile two');
  const startServer=async()=>{stopServer=await serve(first.config,first.store,new BrowserController(first.config,first.projectRoot),{projects,studioRoot:path.resolve('studio/src'),studioBrowserDataDir:dataDirectory,studioOperatorCode:operatorCode,studioAllowHeadlessRecordingTests:true,maxBrowserContexts:6,idleTimeoutMs:30000});};
  const studioOrigin=`http://127.0.0.1:${studioPort}`,api=`${studioOrigin}/studio/api`;
  const logIn=async()=>{
    const response=await fetch(`${api}/session`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})});
    assert.equal(response.status,200);const cookie=(response.headers.get('set-cookie')??'').split(';',1)[0]!;assert.ok(cookie);
    assert.equal((await fetch(`${api}/project`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:first.config.project.id})})).status,200);
    return cookie;
  };
  const readView=async(cookie:string)=>await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;
  const browserAction=(cookie:string,action:'start'|'close'|'remember'|'forget',projectId=first.config.project.id)=>fetch(`${api}/flow-recording/browser-session/${action}`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:projectId})});
  const switchProject=(cookie:string,projectId:string|null)=>fetch(`${api}/project`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:projectId})});
  const pageText=(controller:BrowserController)=>controller.page.locator('body').innerText();
  const signInNormally=async(controller:BrowserController)=>{await controller.page.getByRole('button',{name:'Sign in normally'}).click();await controller.page.getByRole('heading',{name:'Signed in as synthetic operator'}).waitFor();};
  try{
    await startServer();
    let owner=await logIn();
    assert.equal((await readView(owner)).browser_remembered,false,'session remembering is off by default');
    await assert.rejects(access(path.join(dataDirectory,'studio-browser-sessions')),{code:'ENOENT'},'default use creates no browser profile directory');
    {const started=await browserAction(owner,'start');assert.equal(started.status,200,await started.text());}
    const temporary=browsers.at(-1)!;assert.match(await pageText(temporary),/Sign in/);
    await signInNormally(temporary);
    await browserAction(owner,'close');
    assert.equal((await browserAction(owner,'start')).status,200);
    const freshTemporary=browsers.at(-1)!;assert.match(await pageText(freshTemporary),/Sign in/,'the default isolated context does not remember a site session after close');
    await browserAction(owner,'close');

    const remembered=await browserAction(owner,'remember');assert.equal(remembered.status,200);
    const view=await remembered.json() as any;assert.equal(view.browser_remembered,true);assert.equal(view.browser_persistence_fallback,false);
    const profilesRoot=path.join(await realpath(dataDirectory),'studio-browser-sessions'),profileEntries=await readdir(profilesRoot);assert.equal(profileEntries.length,1,'only the selected project gets a local profile');
    const profileDirectory=path.join(profilesRoot,profileEntries[0]!);await assertPrivateProfilePath(profileDirectory,0o700);
    await access(path.join(profileDirectory,'.umb-studio-profile-enabled'));
    const persistent=browsers.at(-1)!;await signInNormally(persistent);
    assert.equal(await persistent.page.locator('#session-cookie').innerText(),'present','fixture starts with one persistent and one session-only cookie');
    assert.equal(await persistent.context.browser()?.isConnected(),true);
    await browserAction(owner,'close');

    await stopServer?.();stopServer=undefined;
    await startServer();owner=await logIn();
    assert.equal((await readView(owner)).browser_remembered,true,'the project opt-in survives a Studio restart');
    assert.equal((await browserAction(owner,'start')).status,200);
    const restored=browsers.at(-1)!;assert.match(await pageText(restored),/Signed in as synthetic operator/,'site-persistent fixture cookie survives a new Chromium process');
    assert.equal(await restored.page.locator('#session-cookie').innerText(),'absent','session-only fixture cookie is not promoted to persistent state');

    const agent=new BrowserController(first.config,first.projectRoot);browsers.push(agent);await agent.start();await agent.navigate(first.config.project.base_url,'domcontentloaded');
    assert.match(await pageText(agent),/Sign in/,'a normal agent browser still starts with an isolated empty context');await agent.close();
    assert(!JSON.stringify(await readView(owner)).includes(profileDirectory),'the profile path is not exposed to Studio clients');

    const otherLogin=await fetch(`${api}/session`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})});
    const otherCookie=(otherLogin.headers.get('set-cookie')??'').split(';',1)[0]!;
    assert.equal((await switchProject(otherCookie,first.config.project.id)).status,200);
    const otherStart=await browserAction(otherCookie,'start');assert.equal(otherStart.status,200);
    const otherView=await otherStart.json() as any;assert.equal(otherView.browser_persistence_fallback,true,'a competing Studio owner cannot open the active profile');
    assert.match(await pageText(browsers.at(-1)!),/Sign in/,'a competing Studio owner gets a temporary isolated context');
    await browserAction(otherCookie,'close');

    await browserAction(owner,'close');failNextPersistentStart=true;
    const fallback=await browserAction(owner,'start');assert.equal(fallback.status,200);
    const fallbackView=await fallback.json() as any;assert.equal(fallbackView.browser_remembered,true);assert.equal(fallbackView.browser_persistence_fallback,true);
    assert.match(await pageText(browsers.at(-1)!),/Sign in/,'profile startup failure uses an empty temporary context');await browserAction(owner,'close');
    assert.equal((await browserAction(owner,'start')).status,200);
    assert.match(await pageText(browsers.at(-1)!),/Signed in as synthetic operator/,'saved profile remains intact after fallback');await browserAction(owner,'close');

    assert.equal((await switchProject(owner,second.config.project.id)).status,200);
    assert.equal((await readView(owner)).browser_remembered,false,'a different project has an independent opt-in');
    assert.equal((await browserAction(owner,'start',second.config.project.id)).status,200);
    assert.match(await pageText(browsers.at(-1)!),/Sign in/,'a second project cannot reuse the first project profile');await browserAction(owner,'close',second.config.project.id);
    assert.equal((await switchProject(owner,first.config.project.id)).status,200);
    const forgotten=await browserAction(owner,'forget');assert.equal(forgotten.status,200);
    assert.equal((await forgotten.json() as any).browser_remembered,false);
    await assert.rejects(access(profileDirectory),{code:'ENOENT'},'forget removes the saved profile after closing its browser');
    assert.equal((await browserAction(owner,'start')).status,200);assert.match(await pageText(browsers.at(-1)!),/Sign in/,'a forgotten session is no longer available');
  }finally{
    await stopServer?.().catch(()=>{});for(const browser of browsers)await browser.close().catch(()=>{});for(const store of stores)store.close();
    await close(app);await rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});

async function mkdtempSafe():Promise<string>{const root=path.join(process.platform==='win32'?os.homedir():os.tmpdir(),`umb-studio-browser-profile-${process.pid}-${Date.now()}`);await mkdir(root,{recursive:true,mode:0o700});return root;}

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserController } from '../dist/src/browser/controller.js';
import { Store } from '../src/memory/store.js';
import { serve, type ServeProject } from '../src/mcp/server.js';
import type { Config } from '../src/config/config.js';
import { securePrivateProfileTestRoot } from './studio-browser-profile-privacy.js';

const listen=async(server:Server)=>{server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as {port:number}).port;};
const close=async(server:Server)=>{if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));};
const privateTestRoot=process.platform==='win32'?os.homedir():os.tmpdir();
const persistentProfileApiTestTimeout=process.platform==='win32'?120000:30000;
const persistentProfileCloseRetryTestTimeout=process.platform==='win32'?60000:15000;

test('Studio API remembers and forgets synthetic operator sessions across restarts with project, agent, and fallback isolation', {timeout:persistentProfileApiTestTimeout}, async()=>{
  const temporary=await mkdtemp(path.join(privateTestRoot,'umb-studio-session-api-')),probe=createServer(),port=await listen(probe);await close(probe);
  await securePrivateProfileTestRoot(temporary);
  const dataDirectory=path.join(temporary,'app-data'),operatorCode='api-profile-fixture',projects:ServeProject[]=[],stores:Store[]=[],controllers:SyntheticBrowserController[]=[],persistedSessions=new Map<string,boolean>();
  const failPersistent={next:false,afterLaunch:false},failClose={next:false,remaining:0},failNavigate={next:false};let stopServer:(()=>Promise<void>)|undefined;
  const makeProject=async(id:string,name:string)=>{
    const projectRoot=path.join(temporary,id),knowledgeRoot=path.join(projectRoot,'knowledge'),database=path.join(projectRoot,'.umb','memory.sqlite');
    await mkdir(knowledgeRoot,{recursive:true});await mkdir(path.dirname(database),{recursive:true});
    const config={version:1,project:{id,name,base_url:'http://fixture.local/home'},server:{host:'127.0.0.1',port,auth:{mode:'none'}},browser:{engine:'chromium',headless:true,viewport:{width:800,height:600},allowed_origins:[]},memory:{database},knowledge:{path:knowledgeRoot}} as Config;
    const store=new Store(database,id);stores.push(store);
    const project:ServeProject={config,store,projectRoot,knowledgeRoot,createBrowser:()=>{const controller=new SyntheticBrowserController(persistedSessions,failPersistent,failClose,failNavigate);controllers.push(controller);return controller as unknown as BrowserController;}};
    projects.push(project);return project;
  };
  const first=await makeProject('synthetic-one','Synthetic one'),second=await makeProject('synthetic-two','Synthetic two');
  const startServer=async()=>{stopServer=await serve(first.config,first.store,new SyntheticBrowserController(persistedSessions,failPersistent,failClose,failNavigate) as unknown as BrowserController,{projects,studioRoot:path.resolve('studio/src'),studioBrowserDataDir:dataDirectory,studioOperatorCode:operatorCode,studioAllowHeadlessRecordingTests:true,maxBrowserContexts:8,idleTimeoutMs:30000});};
  const studioOrigin=`http://127.0.0.1:${port}`,api=`${studioOrigin}/studio/api`;
  const login=async(projectId:string)=>{
    const response=await fetch(`${api}/session`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})});assert.equal(response.status,200);
    const cookie=(response.headers.get('set-cookie')??'').split(';',1)[0]!;assert.ok(cookie);
    assert.equal((await fetch(`${api}/project`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:projectId})})).status,200);return cookie;
  };
  const post=(cookie:string,action:'start'|'close'|'remember'|'forget',projectId:string)=>fetch(`${api}/flow-recording/browser-session/${action}`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:projectId})});
  const view=async(cookie:string)=>await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;
  const select=(cookie:string,projectId:string)=>fetch(`${api}/project`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:projectId})});
  try{
    await startServer();let owner=await login(first.config.project.id);
    assert.equal((await view(owner)).browser_remembered,false);
    assert.equal((await post(owner,'start',first.config.project.id)).status,200);
    const defaultBrowser=controllers.at(-1)!;assert.equal(defaultBrowser.isSignedIn(),false);
    defaultBrowser.signIn();await post(owner,'close',first.config.project.id);
    assert.equal((await post(owner,'start',first.config.project.id)).status,200);
    assert.equal(controllers.at(-1)!.isSignedIn(),false,'the default Studio browser has no persistent context');
    await post(owner,'close',first.config.project.id);

    const enabled=await post(owner,'remember',first.config.project.id);assert.equal(enabled.status,200);
    assert.equal((await enabled.json() as any).browser_remembered,true);
    const profileBrowser=controllers.at(-1)!;assert.equal(profileBrowser.isSignedIn(),false,'enabling does not copy a previous temporary session');
    profileBrowser.signIn();await post(owner,'close',first.config.project.id);
    await stopServer?.();stopServer=undefined;

    await startServer();owner=await login(first.config.project.id);
    assert.equal((await view(owner)).browser_remembered,true);
    assert.equal((await post(owner,'start',first.config.project.id)).status,200);
    const restored=controllers.at(-1)!;assert.equal(restored.isPersistent(),true);assert.equal(restored.isSignedIn(),true,'the selected project session is restored after a server restart');

    const agent=first.createBrowser() as unknown as SyntheticBrowserController;assert.equal(await agent.start(),undefined);assert.equal(agent.isPersistent(),false);assert.equal(agent.isSignedIn(),false,'agent-created browser contexts never receive the Studio profile');await agent.close();
    assert(!JSON.stringify(await view(owner)).includes(restored.userDataDir??'never-visible-path'),'the profile path is not exposed to Studio clients');

    const other=await login(first.config.project.id),otherStart=await post(other,'start',first.config.project.id);assert.equal(otherStart.status,200);
    const otherView=await otherStart.json() as any;assert.equal(otherView.browser_persistence_fallback,true,'another Studio operator cannot open an already active profile');assert.equal(controllers.at(-1)!.isPersistent(),false);assert.equal(controllers.at(-1)!.isSignedIn(),false);
    const blockedForget=await post(other,'forget',first.config.project.id),blockedForgetBody=await blockedForget.json() as {error?:string;message?:string};
    assert.equal(blockedForget.status,409);assert.equal(blockedForgetBody.error,'browser_profile_busy');assert.match(blockedForgetBody.message??'',/window that is using the saved session/);
    assert.equal((await view(owner)).browser_remembered,true,'another Studio operator cannot remove the active project profile');assert.equal(restored.page.isClosed(),false,'the owning window remains open after a blocked forget');
    await post(other,'close',first.config.project.id);

    await post(owner,'close',first.config.project.id);failPersistent.next=true;
    const fallback=await post(owner,'start',first.config.project.id);assert.equal(fallback.status,200);assert.equal((await fallback.json() as any).browser_persistence_fallback,true);
    assert.equal(controllers.at(-1)!.isPersistent(),false);assert.equal(controllers.at(-1)!.isSignedIn(),false,'failed profile launch opens an empty temporary context');
    await post(owner,'close',first.config.project.id);
    assert.equal((await post(owner,'start',first.config.project.id)).status,200);assert.equal(controllers.at(-1)!.isSignedIn(),true,'the saved profile remains intact after fallback');await post(owner,'close',first.config.project.id);

    assert.equal((await select(owner,second.config.project.id)).status,200);assert.equal((await view(owner)).browser_remembered,false);
    assert.equal((await post(owner,'remember',second.config.project.id)).status,200,'the second project can enable its own profile');
    const secondProjectBrowser=controllers.at(-1)!;assert.equal(secondProjectBrowser.isSignedIn(),false,'a second project receives an independent empty profile');await post(owner,'close',second.config.project.id);
    assert.equal((await select(owner,first.config.project.id)).status,200);
    const secondOwner=await login(second.config.project.id);
    assert.equal((await post(owner,'start',first.config.project.id)).status,200);const ownerBrowser=controllers.at(-1)!;assert.equal(ownerBrowser.isPersistent(),true);
    failClose.next=true;
    const failedForget=await post(owner,'forget',first.config.project.id),failedForgetBody=await failedForget.json() as {error?:string;message?:string};
    assert.equal(failedForget.status,409);assert.equal(failedForgetBody.error,'browser_close_failed');assert.match(failedForgetBody.message??'',/close its Chromium window and retry/i);
    assert.equal(ownerBrowser.browser.isConnected(),true,'a failed close keeps Chromium alive and its lease owned');
    assert.equal((await view(owner)).browser_remembered,true,'a failed close leaves the saved profile in place');
    assert.equal((await view(secondOwner)).browser_remembered,true,'the second project profile remains independent');
    assert.equal((await post(secondOwner,'start',second.config.project.id)).status,200);assert.equal(controllers.at(-1)!.isPersistent(),true,'the second project can still use its own profile');await post(secondOwner,'close',second.config.project.id);
    assert.equal((await post(owner,'forget',first.config.project.id)).status,200,'retrying Forget after the browser closes succeeds');
    assert.equal((await post(secondOwner,'start',second.config.project.id)).status,200);assert.equal(controllers.at(-1)!.isPersistent(),true,'forgetting the first project leaves the second profile available');await post(secondOwner,'close',second.config.project.id);
    assert.equal(ownerBrowser.page.isClosed(),true,'the owning window closes its dedicated browser before forgetting the profile');
    assert.deepEqual((await readdir(path.join(dataDirectory,'studio-browser-sessions'))).length,1,'forget deletes only the selected project profile');
    assert.equal((await view(owner)).browser_remembered,false);
  }finally{
    await stopServer?.().catch(()=>{});for(const controller of controllers)await controller.close().catch(()=>{});for(const store of stores)store.close();await rm(temporary,{recursive:true,force:true});
  }
});

test('Studio retains a failed persistent browser lease and browser capacity until closure is confirmed', {timeout:persistentProfileCloseRetryTestTimeout}, async()=>{
  const temporary=await mkdtemp(path.join(privateTestRoot,'umb-studio-session-close-retry-')),probe=createServer(),port=await listen(probe);await close(probe);
  await securePrivateProfileTestRoot(temporary);
  const projectRoot=path.join(temporary,'project'),knowledgeRoot=path.join(projectRoot,'knowledge'),database=path.join(projectRoot,'.umb','memory.sqlite'),dataDirectory=path.join(temporary,'app-data');
  await mkdir(knowledgeRoot,{recursive:true});await mkdir(path.dirname(database),{recursive:true});
  const config={version:1,project:{id:'close-retry',name:'Close retry',base_url:'http://fixture.local/home'},server:{host:'127.0.0.1',port,auth:{mode:'none'}},browser:{engine:'chromium',headless:true,viewport:{width:800,height:600},allowed_origins:[]},memory:{database},knowledge:{path:knowledgeRoot}} as Config;
  const store=new Store(database,config.project.id),failPersistent={next:false,afterLaunch:false},failClose={next:false,remaining:0},failNavigate={next:false},controllers:SyntheticBrowserController[]=[],persistedSessions=new Map<string,boolean>();
  const project:ServeProject={config,store,projectRoot,knowledgeRoot,createBrowser:()=>{const controller=new SyntheticBrowserController(persistedSessions,failPersistent,failClose,failNavigate);controllers.push(controller);return controller as unknown as BrowserController;}};
  const projects=[project];let stopServer:(()=>Promise<void>)|undefined;
  const startServer=async()=>{stopServer=await serve(config,store,new SyntheticBrowserController(persistedSessions,failPersistent,failClose,failNavigate) as unknown as BrowserController,{projects,studioRoot:path.resolve('studio/src'),studioBrowserDataDir:dataDirectory,studioOperatorCode:'close-retry-fixture',studioAllowHeadlessRecordingTests:true,maxBrowserContexts:1,idleTimeoutMs:30000});};
  const origin=`http://127.0.0.1:${port}`,api=`${origin}/studio/api`;
  const login=async()=>{const response=await fetch(`${api}/session`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({operator_code:'close-retry-fixture'})});assert.equal(response.status,200);const cookie=(response.headers.get('set-cookie')??'').split(';',1)[0]!;assert.equal((await fetch(`${api}/project`,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:config.project.id})})).status,200);return cookie;};
  const post=(cookie:string,action:'start'|'close'|'remember'|'forget')=>fetch(`${api}/flow-recording/browser-session/${action}`,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:config.project.id})});
  const view=async(cookie:string)=>await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;
  try{
    await startServer();const owner=await login(),other=await login();
    assert.equal((await post(owner,'remember')).status,200);await post(owner,'close');
    failPersistent.next=true;failPersistent.afterLaunch=true;failClose.remaining=2;
    const failedStart=await post(owner,'start'),failedStartBody=await failedStart.json() as {error?:string;message?:string};
    assert.equal(failedStart.status,409);assert.equal(failedStartBody.error,'browser_close_failed');assert.match(failedStartBody.message??'',/close its Chromium window and retry/i);
    const leaked=controllers.at(-1)!;assert.equal(leaked.isPersistent(),true);assert.equal(leaked.isConnected(),true,'persistent startup threw after Chromium had launched');
    assert.equal((await post(other,'start')).status,429,'a failed close continues to reserve the only browser context');
    assert.equal((await view(owner)).browser_remembered,true,'the profile marker remains enabled while Chromium is still live');
    assert.match((await view(owner)).browser_session_notice,/close its Chromium window and retry/i,'Studio view retains an actionable close warning');
    const blockedForget=await post(owner,'forget'),blockedForgetBody=await blockedForget.json() as {error?:string};
    assert.equal(blockedForget.status,409);assert.equal(blockedForgetBody.error,'browser_close_failed');assert.equal(leaked.isConnected(),true);
    assert.equal((await view(owner)).browser_remembered,true,'Forget does not remove the live profile');
    assert.equal((await post(owner,'close')).status,200,'retrying Close confirms shutdown and releases the lease');
    assert.equal(leaked.isConnected(),false);assert.equal((await post(owner,'forget')).status,200);
    assert.equal((await view(owner)).browser_remembered,false);
    assert.equal((await post(other,'start')).status,200,'confirmed closure returns reserved capacity');await post(other,'close');

    assert.equal((await post(owner,'remember')).status,200);await post(owner,'close');
    failNavigate.next=true;failClose.remaining=2;
    const failedNavigation=await post(owner,'start'),failedNavigationBody=await failedNavigation.json() as {error?:string};
    assert.equal(failedNavigation.status,409);assert.equal(failedNavigationBody.error,'browser_close_failed');
    const staleStart=controllers.at(-1)!;assert.equal(staleStart.isPersistent(),true);assert.equal(staleStart.isConnected(),true,'a post-start navigation failure also preserves the live profile');
    assert.equal((await post(other,'start')).status,429,'stale startup cleanup keeps its browser slot reserved');
    assert.equal((await post(owner,'forget')).status,409,'Forget cannot delete the profile while stale-start Chromium remains live');
    assert.equal((await view(owner)).browser_remembered,true);
    assert.equal((await post(owner,'close')).status,200);assert.equal((await post(owner,'forget')).status,200);
    assert.equal((await post(other,'start')).status,200);await post(other,'close');
  }finally{
    await stopServer?.().catch(()=>{});for(const controller of controllers)await controller.close().catch(()=>{});store.close();await rm(temporary,{recursive:true,force:true});
  }
});

test('BrowserController tracks persistent context shutdown when Playwright exposes no Browser object', {timeout:5000}, async()=>{
  const config={project:{base_url:'http://127.0.0.1'},browser:{engine:'chromium',allowed_origins:[]}} as Config;
  const controller=new BrowserController(config);
  Object.defineProperty(controller,'context',{value:{close:async()=>{}},configurable:true,writable:true});
  Object.defineProperty(controller,'browser',{value:undefined,configurable:true,writable:true});
  Object.defineProperty(controller,'closeConfirmed',{value:false,configurable:true,writable:true});
  assert.equal(controller.isConnected(),true,'an open persistent context counts as live without an exposed Browser');
  await controller.close();assert.equal(controller.isConnected(),false,'resolved context close confirms shutdown');
  const failed=new BrowserController(config);
  Object.defineProperty(failed,'context',{value:{close:async()=>{throw new Error('synthetic context close failure');}},configurable:true,writable:true});
  Object.defineProperty(failed,'browser',{value:undefined,configurable:true,writable:true});
  Object.defineProperty(failed,'closeConfirmed',{value:false,configurable:true,writable:true});
  await assert.rejects(failed.close(),/synthetic context close failure/);assert.equal(failed.isConnected(),true,'failed context close stays live and fail-closed');
});

class SyntheticBrowserController {
  readonly browser:{isConnected:()=>boolean;once:(event:'disconnected',listener:()=>void)=>void};
  readonly page:{url:()=>string;isClosed:()=>boolean;bringToFront:()=>Promise<void>};
  readonly activeId='synthetic-tab';
  private connected=false;
  private closed=false;
  private signedIn=false;
  private disconnected?:()=>void;
  private profile?:string;
  userDataDir?:string;
  constructor(private readonly persistedSessions:Map<string,boolean>,private readonly failPersistent:{next:boolean;afterLaunch:boolean},private readonly failClose:{next:boolean;remaining:number},private readonly failNavigate:{next:boolean}){
    this.browser={isConnected:()=>this.connected,once:(_event,listener)=>{this.disconnected=listener;}};
    this.page={url:()=>this.currentUrl,isClosed:()=>this.closed,bringToFront:async()=>{}};
  }
  private currentUrl='about:blank';
  async start(options:{headless?:boolean;userDataDir?:string}={}){
    if(options.userDataDir&&this.failPersistent.next){
      this.failPersistent.next=false;
      if(this.failPersistent.afterLaunch){this.failPersistent.afterLaunch=false;this.profile=options.userDataDir;this.userDataDir=options.userDataDir;this.connected=true;this.closed=false;this.signedIn=Boolean(this.persistedSessions.get(this.profile));}
      throw new Error('Synthetic persistent profile startup failure.');
    }
    this.profile=options.userDataDir;this.userDataDir=options.userDataDir;this.connected=true;this.closed=false;this.signedIn=Boolean(this.profile&&this.persistedSessions.get(this.profile));return undefined;
  }
  async navigate(url:string){if(this.failNavigate.next){this.failNavigate.next=false;throw new Error('Synthetic post-start navigation failure.');}this.currentUrl=url;return undefined;}
  isConnected(){return this.connected;}
  async close(){if(this.connected&&this.profile&&this.failClose.next){this.failClose.next=false;throw new Error('Synthetic persistent browser close failure.');}if(this.connected&&this.profile&&this.failClose.remaining>0){this.failClose.remaining--;throw new Error('Synthetic persistent browser close failure.');}if(this.profile)this.persistedSessions.set(this.profile,this.signedIn);this.closed=true;this.connected=false;this.disconnected?.();}
  signIn(){this.signedIn=true;}
  isSignedIn(){return this.signedIn;}
  isPersistent(){return Boolean(this.profile);}
}

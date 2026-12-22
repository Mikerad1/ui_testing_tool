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

const listen=async(server:Server)=>{server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as {port:number}).port;};
const close=async(server:Server)=>{if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));};
const privateTestRoot=process.platform==='win32'?os.homedir():os.tmpdir();

test('Studio API remembers and forgets synthetic operator sessions across restarts with project, agent, and fallback isolation', {timeout:30000}, async()=>{
  const temporary=await mkdtemp(path.join(privateTestRoot,'umb-studio-session-api-')),probe=createServer(),port=await listen(probe);await close(probe);
  const dataDirectory=path.join(temporary,'app-data'),operatorCode='api-profile-fixture',projects:ServeProject[]=[],stores:Store[]=[],controllers:SyntheticBrowserController[]=[],persistedSessions=new Map<string,boolean>();
  const failPersistent={next:false},failClose={next:false};let stopServer:(()=>Promise<void>)|undefined;
  const makeProject=async(id:string,name:string)=>{
    const projectRoot=path.join(temporary,id),knowledgeRoot=path.join(projectRoot,'knowledge'),database=path.join(projectRoot,'.umb','memory.sqlite');
    await mkdir(knowledgeRoot,{recursive:true});await mkdir(path.dirname(database),{recursive:true});
    const config={version:1,project:{id,name,base_url:'http://fixture.local/home'},server:{host:'127.0.0.1',port,auth:{mode:'none'}},browser:{engine:'chromium',headless:true,viewport:{width:800,height:600},allowed_origins:[]},memory:{database},knowledge:{path:knowledgeRoot}} as Config;
    const store=new Store(database,id);stores.push(store);
    const project:ServeProject={config,store,projectRoot,knowledgeRoot,createBrowser:()=>{const controller=new SyntheticBrowserController(persistedSessions,failPersistent,failClose);controllers.push(controller);return controller as unknown as BrowserController;}};
    projects.push(project);return project;
  };
  const first=await makeProject('synthetic-one','Synthetic one'),second=await makeProject('synthetic-two','Synthetic two');
  const startServer=async()=>{stopServer=await serve(first.config,first.store,new SyntheticBrowserController(persistedSessions,failPersistent,failClose) as unknown as BrowserController,{projects,studioRoot:path.resolve('studio/src'),studioBrowserDataDir:dataDirectory,studioOperatorCode:operatorCode,studioAllowHeadlessRecordingTests:true,maxBrowserContexts:8,idleTimeoutMs:30000});};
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

class SyntheticBrowserController {
  readonly browser:{isConnected:()=>boolean;once:(event:'disconnected',listener:()=>void)=>void};
  readonly page:{url:()=>string;isClosed:()=>boolean;bringToFront:()=>Promise<void>};
  readonly activeId='synthetic-tab';
  private connected=true;
  private closed=false;
  private signedIn=false;
  private disconnected?:()=>void;
  private profile?:string;
  userDataDir?:string;
  constructor(private readonly persistedSessions:Map<string,boolean>,private readonly failPersistent:{next:boolean},private readonly failClose:{next:boolean}){
    this.browser={isConnected:()=>this.connected,once:(_event,listener)=>{this.disconnected=listener;}};
    this.page={url:()=>this.currentUrl,isClosed:()=>this.closed,bringToFront:async()=>{}};
  }
  private currentUrl='about:blank';
  async start(options:{headless?:boolean;userDataDir?:string}={}){
    if(options.userDataDir&&this.failPersistent.next){this.failPersistent.next=false;throw new Error('Synthetic persistent profile startup failure.');}
    this.profile=options.userDataDir;this.userDataDir=options.userDataDir;this.signedIn=Boolean(this.profile&&this.persistedSessions.get(this.profile));return undefined;
  }
  async navigate(url:string){this.currentUrl=url;return undefined;}
  async close(){if(this.profile&&this.failClose.next){this.failClose.next=false;throw new Error('Synthetic persistent browser close failure.');}if(this.profile)this.persistedSessions.set(this.profile,this.signedIn);this.closed=true;this.connected=false;this.disconnected?.();}
  signIn(){this.signedIn=true;}
  isSignedIn(){return this.signedIn;}
  isPersistent(){return Boolean(this.profile);}
}

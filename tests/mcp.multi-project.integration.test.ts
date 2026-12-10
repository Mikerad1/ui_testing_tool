import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type Server} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {Store} from '../src/memory/store.js';
import {BrowserController} from '../src/browser/controller.js';
import {serve,type ServeProject} from '../src/mcp/server.js';
import type {Config} from '../src/config/config.js';
import {reconcile} from '../src/knowledge/reconcile.js';
import {testWriter} from './helpers/learning.js';

async function listen(server:Server){server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as any).port as number;}
async function close(server:Server){if(server.listening)await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
function fixtureConfig(id:string,root:string,port:number,mcpPort:number,tokenEnv:string):Config{return{version:1,project:{id,name:id,base_url:`http://127.0.0.1:${port}`},server:{host:'127.0.0.1',port:mcpPort,auth:{mode:'token',token_env:tokenEnv}},browser:{headless:true,viewport:{width:800,height:600},allowed_origins:[`http://127.0.0.1:${port}`]},memory:{database:path.join(root,'.umb','memory.sqlite')},knowledge:{path:path.join(root,'knowledge')}};}

test('multi-project MCP sessions select projects, isolate browser state, enforce capacity, and release contexts',{timeout:90000},async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'umb-multi-session-')),projectA=path.join(root,'project-a'),projectB=path.join(root,'project-b');await Promise.all([mkdir(path.join(projectA,'knowledge'),{recursive:true}),mkdir(path.join(projectB,'knowledge'),{recursive:true})]);
 const appA=createServer((req,res)=>{const marker=new URL(req.url??'/', 'http://fixture').pathname==='/details'?'project-a-agent-two':'project-a-agent-one';res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Project A</title><label for="value">Value</label><input id="value"><script>console.error("'+marker+'")</script>');}),appB=createServer((_req,res)=>res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Project B</title><h1>Project B</h1>'));
 let stop:(()=>Promise<void>)|undefined;const clients:Array<{client:Client;transport:StreamableHTTPClientTransport;sessionId?:string}>=[];let storeA:Store|undefined,storeB:Store|undefined;let tokenEnv=`UMB_MULTI_TEST_TOKEN_${process.pid}_${Date.now()}`;const priorToken=process.env[tokenEnv];const mcpProbe=createServer();let appAPort=0,appBPort=0,mcpPort=0;
 try{
  appAPort=await listen(appA);appBPort=await listen(appB);mcpPort=await listen(mcpProbe);await close(mcpProbe);process.env[tokenEnv]=`multi-${Date.now()}`;
  const configA=fixtureConfig('project-a',projectA,appAPort,mcpPort,tokenEnv),configB=fixtureConfig('project-b',projectB,appBPort,mcpPort,tokenEnv);configA.coordination={path:'coordination.yaml'};
  await mkdir(path.dirname(configA.memory.database),{recursive:true});await mkdir(path.dirname(configB.memory.database),{recursive:true});storeA=new Store(configA.memory.database,'project-a');storeB=new Store(configB.memory.database,'project-b');
  await writeFile(path.join(projectA,'coordination.yaml'),`version: 1\nresources: [home-data, details-data]\nscreens:\n  home: {uses: [{resource: home-data, mode: exclusive}]}\n  details: {uses: [{resource: details-data, mode: exclusive}]}\nworkflows:\n  home-check: {uses: [{resource: home-data, mode: shared}]}\nscopes:\n  home-work: {screens: [home]}\n  details-work: {screens: [details]}\n`);
  await writeFile(path.join(projectA,'knowledge','application.yaml'),`schema_version: 1\nkind: application\nid: app\nname: Project A\nbase_url: http://127.0.0.1:${appAPort}\nroute_patterns: [{screen: home, path: /}, {screen: details, path: /details}]\n`);
  await writeFile(path.join(projectA,'knowledge','home.yaml'),`schema_version: 1\nkind: screen\nid: home\nname: Home\nroute: /\nelements: [{id: value, locator: {by: css, value: '#value'}}]\n`);
  await writeFile(path.join(projectA,'knowledge','details.yaml'),`schema_version: 1\nkind: screen\nid: details\nname: Details\nroute: /details\nelements: [{id: value, locator: {by: css, value: '#value'}}]\n`);
  await writeFile(path.join(projectA,'knowledge','home-check.yaml'),`schema_version: 1\nkind: workflow\nid: home-check\nname: Home check\nstart_screen: home\nsteps: [{id: read-home, action: wait, condition: url, target: /}]\n`);
  await reconcile(configA.knowledge.path,storeA,testWriter(storeA));
  const projects:ServeProject[]=[{config:configA,store:storeA,projectRoot:projectA,knowledgeRoot:path.join(projectA,'knowledge'),createBrowser:()=>new BrowserController(configA,projectA)},{config:configB,store:storeB,projectRoot:projectB,knowledgeRoot:path.join(projectB,'knowledge'),createBrowser:()=>new BrowserController(configB,projectB)}];
  stop=await serve(configA,storeA,new BrowserController(configA,projectA),{projects,maxBrowserContexts:2,idleTimeoutMs:30000});
  const base=`http://127.0.0.1:${mcpPort}/mcp`,connect=async(name:string)=>{let sessionId:string|undefined;const transport=new StreamableHTTPClientTransport(new URL(base),{requestInit:{headers:{authorization:`Bearer ${process.env[tokenEnv]}`}},fetch:async(input,init)=>{const response=await fetch(input,{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'}});sessionId=response.headers.get('mcp-session-id')??sessionId;return response;}});const client=new Client({name,version:'1'});await client.connect(transport);const entry:{client:Client;transport:StreamableHTTPClientTransport;sessionId?:string}={client,transport,sessionId};clients.push(entry);return entry;};
  const first=await connect('agent-one'),second=await connect('agent-two'),third=await connect('agent-three');
  const listed=await first.client.callTool({name:'project_list',arguments:{}}) as any;assert.deepEqual(listed.structuredContent.data.map((item:any)=>item.project_id),['project-a','project-b']);
  const unselected=await first.client.callTool({name:'memory_stats',arguments:{}}) as any;assert.equal(unselected.structuredContent.error.code,'project_selection_required');assert.equal(unselected.structuredContent.project_id,null);
  const devArgs={run_id:'da46c8a5-84aa-467a-b779-7d26dfa1e9b8',work_item:'DEV-1',title:'Verify invoice UI',
    criteria:[{id:'AC-1',text:'Invoice total is visible',status:'unverified'}]};
  const devWithoutProject=await first.client.callTool({name:'dev_run_record',arguments:devArgs}) as any;
  assert.equal(devWithoutProject.structuredContent.error.code,'project_selection_required');
  const firstSelected=await first.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(firstSelected.structuredContent.data.project_id,'project-a');
  const devSaved=await first.client.callTool({name:'dev_run_record',arguments:devArgs}) as any;
  assert.equal(devSaved.structuredContent.ok,true,JSON.stringify(devSaved.structuredContent));
  assert.equal(devSaved.structuredContent.data.run_id,devArgs.run_id);
  assert.equal(storeA.devHistory.list(0).runs[0]?.work_item,'DEV-1');
  assert.deepEqual(storeB.devHistory.list(0).runs,[]);
  const secondSelected=await second.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(firstSelected.structuredContent.data.browser_ready,false);assert.equal(secondSelected.structuredContent.data.browser_ready,false,'project selection creates a fresh, not-yet-navigated context');
  const denied=await third.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(denied.structuredContent.error.code,'capacity_exceeded');
  const coordination=await first.client.callTool({name:'coordination_list',arguments:{}}) as any;assert.equal(coordination.structuredContent.data.parallel_scopes,true);assert.deepEqual(coordination.structuredContent.data.scopes.map((scope:any)=>scope.scope),['details-work','home-work']);
  const homeLease=await first.client.callTool({name:'coordination_acquire',arguments:{scope:'home-work'}}) as any;assert.equal(homeLease.structuredContent.ok,true);assert.equal(homeLease.structuredContent.data.project_wide,false);
  const detailsLease=await second.client.callTool({name:'coordination_acquire',arguments:{scope:'details-work'}}) as any;assert.equal(detailsLease.structuredContent.ok,true);assert.equal(detailsLease.structuredContent.data.project_wide,false,'disjoint scopes can hold leases concurrently');
  const firstNav=await first.client.callTool({name:'browser_navigate',arguments:{url:configA.project.base_url,wait_until:'domcontentloaded'}}) as any;assert.equal(firstNav.structuredContent.ok,true);
  const secondNav=await second.client.callTool({name:'browser_navigate',arguments:{url:`${configA.project.base_url}/details`,wait_until:'domcontentloaded'}}) as any;assert.equal(secondNav.structuredContent.ok,true);await new Promise(resolve=>setTimeout(resolve,50));
  const firstDiagnostics=await first.client.callTool({name:'browser_diagnostics',arguments:{}}) as any,secondDiagnostics=await second.client.callTool({name:'browser_diagnostics',arguments:{}}) as any;assert(firstDiagnostics.structuredContent.data.events.some((event:any)=>event.reason==='project-a-agent-one'));assert(!JSON.stringify(firstDiagnostics).includes('project-a-agent-two'));assert(secondDiagnostics.structuredContent.data.events.some((event:any)=>event.reason==='project-a-agent-two'));assert(!JSON.stringify(secondDiagnostics).includes('project-a-agent-one'));
  const fill=await first.client.callTool({name:'browser_fill',arguments:{target:{by:'css',value:'#value'},value:'agent-one-value'}}) as any;assert.equal(fill.structuredContent.ok,true);
  const isolated=await second.client.callTool({name:'test_assert',arguments:{condition:'value',target:{by:'css',value:'#value'},expected:''}}) as any;assert.equal(isolated.structuredContent.data.status,'PASS');assert.equal(isolated.structuredContent.project_id,'project-a');assert.equal(isolated.structuredContent.session_id,second.sessionId);
  const screenshot=await second.client.callTool({name:'browser_screenshot',arguments:{ticket_ref:'QA-42',file_name:'evidence.png'}}) as any;
  assert.equal(screenshot.structuredContent.ok,true,JSON.stringify(screenshot.structuredContent));
  assert.match(screenshot.structuredContent.data.artifactPath,/\/project-project-a--[a-f0-9]{12}\/QA-42\/evidence\.png$/);
  const failed=await second.client.callTool({name:'test_assert',arguments:{condition:'value',target:{by:'css',value:'#value'},expected:'not the input value',timeout_ms:100,ticket_ref:'QA-42'}}) as any;
  assert.equal(failed.structuredContent.data.status,'FAIL');
  assert.match(failed.structuredContent.data.artifact_ref,/\/QA-42\/[^/]+\.png$/);
  const recorded=storeA.db.prepare('SELECT session_id FROM runs WHERE id=?').get(isolated.structuredContent.data.run_id) as {session_id:string};assert.equal(recorded.session_id,second.sessionId);
  await second.transport.terminateSession();await second.client.close();const reselected=await third.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(reselected.structuredContent.ok,true,JSON.stringify(reselected.structuredContent));assert.equal(reselected.structuredContent.data.browser_ready,false);
  const thirdLease=await third.client.callTool({name:'coordination_acquire',arguments:{scope:'details-work'}}) as any;assert.equal(thirdLease.structuredContent.ok,true,'session close releases its lease for another agent');await third.client.callTool({name:'browser_navigate',arguments:{url:`${configA.project.base_url}/details`,wait_until:'domcontentloaded'}});
  const switched=await first.client.callTool({name:'project_select',arguments:{project_id:'project-b'}}) as any;assert.equal(switched.structuredContent.project_id,'project-b');const refreshB=await first.client.callTool({name:'browser_refresh',arguments:{}}) as any;assert.equal(refreshB.structuredContent.ok,true);const status=await first.client.callTool({name:'browser_status',arguments:{}}) as any;assert.equal(status.structuredContent.project_id,'project-b');assert.equal(status.structuredContent.data.title,'Project B');
  const remaining=await third.client.callTool({name:'coordination_list',arguments:{}}) as any;assert(!remaining.structuredContent.data.active_leases.some((lease:any)=>lease.session_id===first.sessionId),'switching projects releases the previous project lease');
  const switchedBack=await first.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(switchedBack.structuredContent.project_id,'project-a');const freshLease=await first.client.callTool({name:'coordination_acquire',arguments:{scope:'home-work'}}) as any;assert.equal(freshLease.structuredContent.ok,true);await first.client.callTool({name:'browser_navigate',arguments:{url:configA.project.base_url,wait_until:'domcontentloaded'}});await first.client.callTool({name:'coordination_release',arguments:{lease_id:freshLease.structuredContent.data.lease_id}});const workflowLease=await first.client.callTool({name:'coordination_acquire',arguments:{workflow_id:'home-check'}}) as any;assert.equal(workflowLease.structuredContent.ok,true);const clearedDiagnostics=await first.client.callTool({name:'browser_diagnostics',arguments:{}}) as any;assert.equal(clearedDiagnostics.structuredContent.ok,true,JSON.stringify(clearedDiagnostics.structuredContent));assert.equal(clearedDiagnostics.structuredContent.data.events.filter((event:any)=>event.kind==='console_error').length,1,'switching away and back clears diagnostics from the previous context');assert(clearedDiagnostics.structuredContent.data.events.some((event:any)=>event.reason==='project-a-agent-one'));const freshContext=await first.client.callTool({name:'test_assert',arguments:{condition:'value',target:{by:'css',value:'#value'},expected:''}}) as any;assert.equal(freshContext.structuredContent.data.status,'PASS','read-only diagnostics and assertions work under the workflow lease');
 }finally{
  for(const {client,transport} of clients){await client.close().catch(()=>{});await transport.close().catch(()=>{});}if(stop)await stop();storeA?.close();storeB?.close();await close(appA);await close(appB);if(priorToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=priorToken;await rm(root,{recursive:true,force:true});
 }
});

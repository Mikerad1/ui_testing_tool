import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,type Server} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {Store} from '../src/memory/store.js';
import {BrowserController} from '../src/browser/controller.js';
import {serve,type ServeProject} from '../src/mcp/server.js';
import type {Config} from '../src/config/config.js';

async function listen(server:Server){server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as any).port as number;}
async function close(server:Server){if(server.listening)await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
function fixtureConfig(id:string,root:string,port:number,mcpPort:number,tokenEnv:string):Config{return{version:1,project:{id,name:id,base_url:`http://127.0.0.1:${port}`},server:{host:'127.0.0.1',port:mcpPort,auth:{mode:'token',token_env:tokenEnv}},browser:{headless:true,viewport:{width:800,height:600},allowed_origins:[`http://127.0.0.1:${port}`]},memory:{database:path.join(root,'.umb','memory.sqlite')},knowledge:{path:path.join(root,'knowledge')}};}

test('multi-project MCP sessions select projects, isolate browser state, enforce capacity, and release contexts',{timeout:90000},async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'umb-multi-session-')),projectA=path.join(root,'project-a'),projectB=path.join(root,'project-b');await Promise.all([mkdir(path.join(projectA,'knowledge'),{recursive:true}),mkdir(path.join(projectB,'knowledge'),{recursive:true})]);
 const appA=createServer((_req,res)=>res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Project A</title><label for="value">Value</label><input id="value">')),appB=createServer((_req,res)=>res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Project B</title><h1>Project B</h1>'));
 let stop:(()=>Promise<void>)|undefined;const clients:Array<{client:Client;transport:StreamableHTTPClientTransport;sessionId?:string}>=[];let storeA:Store|undefined,storeB:Store|undefined;let tokenEnv=`UMB_MULTI_TEST_TOKEN_${process.pid}_${Date.now()}`;const priorToken=process.env[tokenEnv];const mcpProbe=createServer();let appAPort=0,appBPort=0,mcpPort=0;
 try{
  appAPort=await listen(appA);appBPort=await listen(appB);mcpPort=await listen(mcpProbe);await close(mcpProbe);process.env[tokenEnv]=`multi-${Date.now()}`;
  const configA=fixtureConfig('project-a',projectA,appAPort,mcpPort,tokenEnv),configB=fixtureConfig('project-b',projectB,appBPort,mcpPort,tokenEnv);
  await mkdir(path.dirname(configA.memory.database),{recursive:true});await mkdir(path.dirname(configB.memory.database),{recursive:true});storeA=new Store(configA.memory.database,'project-a');storeB=new Store(configB.memory.database,'project-b');
  const projects:ServeProject[]=[{config:configA,store:storeA,projectRoot:projectA,knowledgeRoot:path.join(projectA,'knowledge'),createBrowser:()=>new BrowserController(configA,projectA)},{config:configB,store:storeB,projectRoot:projectB,knowledgeRoot:path.join(projectB,'knowledge'),createBrowser:()=>new BrowserController(configB,projectB)}];
  stop=await serve(configA,storeA,new BrowserController(configA,projectA),{projects,maxBrowserContexts:2,idleTimeoutMs:30000});
  const base=`http://127.0.0.1:${mcpPort}/mcp`,connect=async(name:string)=>{let sessionId:string|undefined;const transport=new StreamableHTTPClientTransport(new URL(base),{requestInit:{headers:{authorization:`Bearer ${process.env[tokenEnv]}`}},fetch:async(input,init)=>{const response=await fetch(input,{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'}});sessionId=response.headers.get('mcp-session-id')??sessionId;return response;}});const client=new Client({name,version:'1'});await client.connect(transport);const entry:{client:Client;transport:StreamableHTTPClientTransport;sessionId?:string}={client,transport,sessionId};clients.push(entry);return entry;};
  const first=await connect('agent-one'),second=await connect('agent-two'),third=await connect('agent-three');
  const listed=await first.client.callTool({name:'project_list',arguments:{}}) as any;assert.deepEqual(listed.structuredContent.data.map((item:any)=>item.project_id),['project-a','project-b']);
  const unselected=await first.client.callTool({name:'memory_stats',arguments:{}}) as any;assert.equal(unselected.structuredContent.error.code,'project_selection_required');assert.equal(unselected.structuredContent.project_id,null);
  const firstSelected=await first.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(firstSelected.structuredContent.data.project_id,'project-a');
  const secondSelected=await second.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(secondSelected.structuredContent.data.browser_ready,true);
  const denied=await third.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(denied.structuredContent.error.code,'capacity_exceeded');
  const fill=await first.client.callTool({name:'browser_fill',arguments:{target:{by:'css',value:'#value'},value:'agent-one-value'}}) as any;assert.equal(fill.structuredContent.ok,true);
  const isolated=await second.client.callTool({name:'test_assert',arguments:{condition:'value',target:{by:'css',value:'#value'},expected:''}}) as any;assert.equal(isolated.structuredContent.data.status,'PASS');assert.equal(isolated.structuredContent.project_id,'project-a');assert.equal(isolated.structuredContent.session_id,second.sessionId);
  const recorded=storeA.db.prepare('SELECT session_id FROM runs WHERE id=?').get(isolated.structuredContent.data.run_id) as {session_id:string};assert.equal(recorded.session_id,second.sessionId);
  await second.transport.terminateSession();await second.client.close();const reselected=await third.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(reselected.structuredContent.ok,true,JSON.stringify(reselected.structuredContent));
  const switched=await first.client.callTool({name:'project_select',arguments:{project_id:'project-b'}}) as any;assert.equal(switched.structuredContent.project_id,'project-b');const status=await first.client.callTool({name:'browser_status',arguments:{}}) as any;assert.equal(status.structuredContent.project_id,'project-b');assert.equal(status.structuredContent.data.title,'Project B');
  const switchedBack=await first.client.callTool({name:'project_select',arguments:{project_id:'project-a'}}) as any;assert.equal(switchedBack.structuredContent.project_id,'project-a');const freshContext=await first.client.callTool({name:'test_assert',arguments:{condition:'value',target:{by:'css',value:'#value'},expected:''}}) as any;assert.equal(freshContext.structuredContent.data.status,'PASS','switching away and back creates a fresh project browser context');
 }finally{
  for(const {client,transport} of clients){await client.close().catch(()=>{});await transport.close().catch(()=>{});}if(stop)await stop();storeA?.close();storeB?.close();await close(appA);await close(appB);if(priorToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=priorToken;await rm(root,{recursive:true,force:true});
 }
});

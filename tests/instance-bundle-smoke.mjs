import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { stringify } from 'yaml';

const bundleRoot=path.resolve(process.argv[2]??'');
const payload=path.join(bundleRoot,'payload');
const node=path.join(payload,'runtime',process.platform==='win32'?'node.exe':path.join('bin','node'));
const cli=path.join(payload,'dist','src','cli','index.js');
await access(node);await access(cli);

const app=createServer((_req,res)=>res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Instance bundle smoke</title><h1>Ready</h1>'));
const probe=createServer();
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port;}
async function close(server){if(server.listening)await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
async function waitForEndpoint(child,url,token,output){const deadline=Date.now()+60000;while(Date.now()<deadline){if(child.exitCode!==null)throw new Error(`Bundled UMB exited during startup (${child.exitCode}): ${output()}`);try{const response=await fetch(url,{headers:{authorization:`Bearer ${token}`}});if(response.status===400)return;if(response.status!==401)throw new Error(`Unexpected startup probe status ${response.status}`);}catch(error){if(error instanceof Error&&error.message.startsWith('Unexpected startup'))throw error;}await new Promise(resolve=>setTimeout(resolve,200));}throw new Error(`Bundled UMB did not start in time: ${output()}`);}

const root=await mkdtemp(path.join(os.tmpdir(),'umb-instance-bundle-smoke-'));
const project=path.join(root,'project'),configPath=path.join(project,'umb.config.yaml'),manifestPath=path.join(root,'umb.instance.yaml');
const appPort=await listen(app),mcpPort=await listen(probe);await close(probe);const appUrl=`http://127.0.0.1:${appPort}`,tokenEnv=`UMB_INSTANCE_BUNDLE_TOKEN_${process.pid}_${Date.now()}`,token=`instance-smoke-${Date.now()}-${Math.random().toString(36).slice(2)}`;
let child,client,transport,stderr='';
try{
  await mkdir(path.join(project,'knowledge'),{recursive:true});
  await writeFile(configPath,stringify({version:1,project:{id:'bundle-smoke',name:'Bundle smoke',base_url:appUrl},server:{host:'127.0.0.1',port:1,auth:{mode:'token',token_env:'UMB_PROJECT_TOKEN_IGNORED'}},browser:{headless:true,allowed_origins:[appUrl]},memory:{database:'./.umb/memory.sqlite'},knowledge:{path:'./knowledge'}}));
  await writeFile(manifestPath,stringify({version:1,server:{host:'127.0.0.1',port:mcpPort,auth:{mode:'token',token_env:tokenEnv}},max_browser_contexts:1,projects:['./project/umb.config.yaml']}));
  await writeFile(path.join(root,'.env'),`${tokenEnv}=${token}\n`);
  const env={...process.env};delete env[tokenEnv];
  child=spawn(node,[cli,'serve','--instance',manifestPath,'--no-update-check'],{cwd:root,env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-10000);});
  const base=`http://127.0.0.1:${mcpPort}/mcp`;
  await waitForEndpoint(child,base,token,()=>stderr);
  const denied=await fetch(base,{headers:{authorization:'Bearer wrong-token'}});assert.equal(denied.status,401,'instance token from shared .env is required');
  transport=new StreamableHTTPClientTransport(new URL(base),{requestInit:{headers:{authorization:`Bearer ${token}`}},fetch:async(input,init)=>fetch(input,{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'}})});
  client=new Client({name:'instance-bundle-smoke',version:'1'});await client.connect(transport);
  const listed=await client.callTool({name:'project_list',arguments:{}});assert.equal(listed.structuredContent.data[0].project_id,'bundle-smoke');
  const selected=await client.callTool({name:'project_select',arguments:{project_id:'bundle-smoke'}});assert.equal(selected.structuredContent.ok,true);assert.equal(selected.structuredContent.data.browser_ready,false);
  const refreshed=await client.callTool({name:'browser_refresh',arguments:{}});assert.equal(refreshed.structuredContent.ok,true,'selected browser context refreshes after acquiring the project fallback lease');
  const status=await client.callTool({name:'browser_status',arguments:{}});assert.equal(status.structuredContent.data.title,'Instance bundle smoke');
  assert.equal(stderr.includes(token),false,'shared .env token never appears in bundle logs');
  console.log('Packaged multi-project instance smoke passed (manifest .env token, token enforcement, project selection, isolated browser startup).');
}finally{
  await client?.close().catch(()=>{});await transport?.close().catch(()=>{});
  if(child&&child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),new Promise(resolve=>setTimeout(resolve,10000))]);if(child.exitCode===null)child.kill();}
  await close(app);await rm(root,{recursive:true,force:true});
}

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile, access } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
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
await access(path.join(payload,'dist','studio','browser','index.html'));

const app=createServer((_req,res)=>res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Instance bundle smoke</title><h1>Ready</h1>'));
const probe=createServer();
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port;}
async function close(server){if(server.listening)await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
async function waitForEndpoint(child,url,token,output,spawnError){
  const deadline=Date.now()+60000;
  while(Date.now()<deadline){
    const error=spawnError();
    if(error)throw error;
    if(child.exitCode!==null||child.signalCode!==null)throw new Error(`Bundled UMB exited during startup (${child.exitCode??child.signalCode}): ${output()}`);
    try{
      const response=await fetch(url,{headers:{authorization:`Bearer ${token}`}});
      if(response.status===400)return;
      if(response.status!==401)throw new Error(`Unexpected startup probe status ${response.status}`);
    }catch(error){
      if(error instanceof Error&&error.message.startsWith('Unexpected startup'))throw error;
    }
    await delay(200);
  }
  throw new Error(`Bundled UMB did not start in time: ${output()}`);
}
async function stopChild(child,closed){
  if(!child)return;
  const alive=()=>child.pid&&child.exitCode===null&&child.signalCode===null;
  if(alive())child.kill('SIGTERM');
  // Wait for the process and its inherited stdio to close. Windows Node signals terminate the
  // child directly, so session-owned Chromium is shut down through MCP before reaching here.
  const wait=(ms)=>Promise.race([closed,delay(ms,false,{ref:false})]);
  if(await wait(10000))return;
  if(alive())child.kill('SIGKILL');
  if(!await wait(5000))throw new Error('Bundled UMB did not close after termination');
}

const root=await mkdtemp(path.join(os.tmpdir(),'umb-instance-bundle-smoke-'));
const project=path.join(root,'project'),configPath=path.join(project,'umb.config.yaml'),manifestPath=path.join(root,'umb.instance.yaml');
const appPort=await listen(app),mcpPort=await listen(probe);await close(probe);const appUrl=`http://127.0.0.1:${appPort}`,tokenEnv=`UMB_INSTANCE_BUNDLE_TOKEN_${process.pid}_${Date.now()}`,token=`instance-smoke-${Date.now()}-${Math.random().toString(36).slice(2)}`;
let child,childClosed,childError,client,transport,stderr='';
const failures=[];
try{
  await mkdir(path.join(project,'knowledge'),{recursive:true});
  await writeFile(configPath,stringify({version:1,project:{id:'bundle-smoke',name:'Bundle smoke',base_url:appUrl},server:{host:'127.0.0.1',port:1,auth:{mode:'token',token_env:'UMB_PROJECT_TOKEN_IGNORED'}},browser:{headless:true,allowed_origins:[appUrl]},memory:{database:'./.umb/memory.sqlite'},knowledge:{path:'./knowledge'}}));
  await writeFile(path.join(project,'knowledge','check-ready.yaml'),stringify({
    schema_version:1,kind:'workflow',id:'check-ready',name:'Check readiness',control_flow:{start:'open-app'},steps:[
      {id:'open-app',label:'Open test app',action:'navigate',path:'/',next:'verify-ready'},
      {id:'verify-ready',label:'Check the page',action:'assert',condition:'visible',target:{by:'role',role:'heading',name:'Ready'}},
    ],
  }));
  await writeFile(manifestPath,stringify({version:1,server:{host:'127.0.0.1',port:mcpPort,auth:{mode:'token',token_env:tokenEnv}},max_browser_contexts:1,projects:['./project/umb.config.yaml']}));
  await writeFile(path.join(root,'.env'),`${tokenEnv}=${token}\n`);
  const env={...process.env};delete env[tokenEnv];
  // The absolute manifest loads its adjacent .env without relying on cwd. Keep the working
  // directory outside the fixture so a Windows child or Chromium descendant cannot lock its root.
  child=spawn(node,[cli,'serve','--instance',manifestPath,'--no-update-check'],{cwd:bundleRoot,env,stdio:['ignore','ignore','pipe'],windowsHide:true});
  childClosed=new Promise(resolve=>child.once('close',()=>resolve(true)));
  child.on('error',error=>{childError=error;});
  child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-10000);});
  const base=`http://127.0.0.1:${mcpPort}/mcp`;
  await waitForEndpoint(child,base,token,()=>stderr,()=>childError);
  const studioBase=`http://127.0.0.1:${mcpPort}/studio/`,studioOrigin=`http://127.0.0.1:${mcpPort}`;
  const operatorCode=stderr.match(/UMB Studio operator code \(shown once; enter in Studio, never share\): ([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(operatorCode,'Studio operator code is printed for the local operator');
  const studioIndex=await fetch(studioBase);assert.equal(studioIndex.status,200,'packaged Studio index is served');
  const html=await studioIndex.text();assert.match(html,/<umb-root>/);assert.doesNotMatch(html,new RegExp(operatorCode));
  const refs=[...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match=>match[1]).filter(ref=>!ref.startsWith('data:'));
  assert.ok(refs.length>0,'Studio ships hashed local assets');
  for(const ref of refs){const asset=new URL(ref,studioBase);assert.equal(asset.origin,studioOrigin,'Studio asset references are same-origin');assert.equal((await fetch(asset)).status,200,`packaged Studio asset loads: ${ref}`);}
  assert.equal((await fetch(`${studioBase}api/session`)).status,401,'Studio APIs require an operator session');
  assert.equal((await fetch(`${studioBase}api/session`,{method:'POST',headers:{origin:'http://evil.example', 'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})})).status,403,'cross-origin session writes are rejected');
  const signedIn=await fetch(`${studioBase}api/session`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})});
  assert.equal(signedIn.status,200,'operator code creates a Studio-only session');
  const sessionCookie=signedIn.headers.getSetCookie().find(value=>value.startsWith('umb_studio_session='));
  assert.ok(sessionCookie?.includes('HttpOnly')&&sessionCookie.includes('SameSite=Strict'),'session secret stays in an HttpOnly same-site cookie');
  const cookie=sessionCookie.split(';',1)[0];
  assert.equal((await fetch(`${studioBase}api/session`,{headers:{cookie}})).status,200,'Studio session can be resumed without putting its secret in browser storage');
  assert.equal((await fetch(`${studioBase}api/project`,{method:'POST',headers:{origin:'http://evil.example','content-type':'application/json',cookie},body:JSON.stringify({project_id:'bundle-smoke'})})).status,403,'cross-origin project changes are rejected');
  const initialStudioState=await (await fetch(`${studioBase}api/session`,{headers:{cookie}})).json();
  assert.equal(initialStudioState.selected_project_id,null,'instance-mode project must be explicitly selected');
  assert.equal(initialStudioState.projects[0].project_id,'bundle-smoke');
  const studioSelection=await fetch(`${studioBase}api/project`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json',cookie},body:JSON.stringify({project_id:'bundle-smoke'})});
  assert.equal(studioSelection.status,200);assert.equal((await studioSelection.json()).selected_project_id,'bundle-smoke');
  const unauthorizedWrite=await fetch(`${studioBase}api/project`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json'},body:JSON.stringify({project_id:'bundle-smoke'})});
  assert.equal(unauthorizedWrite.status,401,'Studio writes require authenticated operator session');
  const {chromium}=await import('playwright');
  const studioBrowser=await chromium.launch({headless:true});
  try{
    const page=await studioBrowser.newPage(),requestOrigins=new Set(),pageErrors=[];
    page.on('request',request=>requestOrigins.add(new URL(request.url()).origin));
    page.on('pageerror',error=>pageErrors.push(error.message));
    await page.goto(studioBase);await page.locator('#operator-code').fill(operatorCode);await page.getByRole('button',{name:/Open Studio/}).click();
    await page.getByRole('heading',{name:/Choose a project/}).waitFor();await page.locator('.project-row').click();await page.getByRole('button',{name:'Open project',exact:true}).click();
    const studio=page.getByRole('region',{name:'Workflow studio',exact:true});
    await studio.getByRole('heading',{name:'Flows',exact:true}).waitFor();
    await studio.getByRole('button',{name:'Check readiness check-ready',exact:true}).waitFor();
    await studio.getByRole('button',{name:'Check the page: verify-ready',exact:true}).waitFor();
    await studio.getByRole('link',{name:'Recording',exact:true}).click();
    await studio.getByRole('heading',{name:'Recording',level:1}).waitFor();
    assert.equal(await studio.getByRole('button',{name:'Check the page: verify-ready',exact:true}).isVisible(),false,'other pages do not show the flow editor');
    await studio.getByRole('link',{name:'Flows',exact:true}).click();
    await studio.getByRole('button',{name:'Check the page: verify-ready',exact:true}).waitFor();
    assert.deepEqual([...requestOrigins],[studioOrigin],'browser loads Studio without third-party requests');
    const browserSecrets=await page.evaluate(()=>({cookie:document.cookie,localStorage:localStorage.length,sessionStorage:sessionStorage.length}));
    assert.deepEqual(browserSecrets,{cookie:'',localStorage:0,sessionStorage:0},'session credentials are inaccessible to page scripts and browser storage');
    await page.getByRole('button',{name:/Choose another project/}).click();await page.getByRole('heading',{name:/Choose a project/}).waitFor();
    assert.deepEqual(pageErrors,[],'the bundled editor opens without browser exceptions');
    console.log('Packaged Studio browser smoke passed (offline assets, operator session, origin guards, and project workflow rendering).');
  }finally{await studioBrowser.close();}
  const denied=await fetch(base,{headers:{authorization:'Bearer wrong-token'}});assert.equal(denied.status,401,'instance token from shared .env is required');
  transport=new StreamableHTTPClientTransport(new URL(base),{
    requestInit:{headers:{authorization:`Bearer ${token}`}},
    fetch:async(input,init)=>{
      const deleting=init?.method==='DELETE';
      const response=await fetch(input,{
        ...init,
        headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'},
        signal:deleting?AbortSignal.any([AbortSignal.timeout(10000),...(init.signal?[init.signal]:[])]):init?.signal,
      });
      if(deleting)assert.equal(response.status,200,'MCP browser session must close before the child is terminated');
      return response;
    },
  });
  client=new Client({name:'instance-bundle-smoke',version:'1'});await client.connect(transport);
  const listed=await client.callTool({name:'project_list',arguments:{}});assert.equal(listed.structuredContent.data[0].project_id,'bundle-smoke');
  const selected=await client.callTool({name:'project_select',arguments:{project_id:'bundle-smoke'}});assert.equal(selected.structuredContent.ok,true);assert.equal(selected.structuredContent.data.browser_ready,false);
  const refreshed=await client.callTool({name:'browser_refresh',arguments:{}});assert.equal(refreshed.structuredContent.ok,true,'selected browser context refreshes after acquiring the project fallback lease');
  const status=await client.callTool({name:'browser_status',arguments:{}});assert.equal(status.structuredContent.data.title,'Instance bundle smoke');
  assert.equal(stderr.includes(token),false,'shared .env token never appears in bundle logs');
  console.log('Packaged multi-project instance smoke passed (manifest .env token, token enforcement, project selection, isolated browser startup).');
}catch(error){
  failures.push(error);
}
// Send MCP DELETE before killing the child: the route awaits teardown of the session browser.
// Complete later cleanup even if an earlier step fails, without hiding either failure.
for(const cleanUp of [
  ()=>transport?.terminateSession(),
  ()=>client?.close(),
  ()=>stopChild(child,childClosed),
  ()=>close(app),
  ()=>rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:100}),
]){
  try{await cleanUp();}catch(error){failures.push(error);}
}
if(failures.length===1)throw failures[0];
if(failures.length>1)throw new AggregateError(failures,'Packaged instance smoke or its cleanup failed');

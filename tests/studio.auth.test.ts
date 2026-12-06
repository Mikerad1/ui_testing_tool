import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../src/mcp/server.js';
import type { Config } from '../src/config/config.js';
import { chromium } from 'playwright';

const freePort=async()=>{const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=(server.address() as {port:number}).port;await new Promise<void>(resolve=>server.close(()=>resolve()));return port;};

test('Studio uses a separate operator session, strict same-origin writes, and explicit instance project selection',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-studio-auth-'));
  let studioRoot=path.resolve('dist/studio/browser');
  try{await access(path.join(studioRoot,'index.html'));}catch{studioRoot=path.join(root,'studio');await mkdir(studioRoot);await writeFile(path.join(studioRoot,'index.html'),'<html><base href="/studio/"><main>local studio shell</main></html>');}
  const port=await freePort(),operatorCode='known-test-only-secret',origin=`http://127.0.0.1:${port}`;
  const project=(id:string)=>({config:{project:{id,name:`Project ${id}`,base_url:'http://127.0.0.1:3000'},server:{host:'127.0.0.1',port,auth:{mode:'none'}},browser:{allowed_origins:[]},memory:{database:'./memory.sqlite'},knowledge:{path:'./knowledge'}} as unknown as Config,store:{} as any,projectRoot:root,knowledgeRoot:path.join(root,'knowledge'),createBrowser:()=>({} as any)});
  let stop:(()=>Promise<void>)|undefined;
  try{
    const nonLoopback={...project('public').config,server:{host:'0.0.0.0',port,auth:{mode:'none'}}} as unknown as Config;
    await assert.rejects(()=>serve(nonLoopback,{} as any,{} as any,{studioRoot,studioOperatorCode:operatorCode}),/Only loopback server binding is permitted/);
    stop=await serve(project('one').config,{} as any,{} as any,{projects:[project('one'),project('two')],studioRoot,studioOperatorCode:operatorCode});
    const studio=`${origin}/studio/`,index=await fetch(studio);assert.equal(index.status,200);assert.match(index.headers.get('content-security-policy')??'',/base-uri 'self'/);
    assert.equal(await index.clone().text().then(body=>body.includes(operatorCode)),false,'operator code is never included in client HTML');
    assert.equal((await fetch(`${studio}api/session`)).status,401,'UI APIs are not public when MCP has no token');
    assert.equal((await fetch(`${studio}api/session`,{method:'POST',headers:{origin:'http://evil.invalid','content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})})).status,403,'cross-origin login is rejected');
    assert.equal((await fetch(`${studio}api/session`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})})).status,403,'a write with missing Origin is rejected');
    assert.equal((await fetch(`${studio}api/session`,{method:'POST',headers:{origin, 'content-type':'application/json'},body:JSON.stringify({operator_code:'wrong'})})).status,401);
    const login=await fetch(`${studio}api/session`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})});assert.equal(login.status,200);
    const cookieHeader=login.headers.get('set-cookie')??'';assert.match(cookieHeader,/HttpOnly/);assert.match(cookieHeader,/SameSite=Strict/);assert.match(cookieHeader,/Path=\/studio/);assert.equal(cookieHeader.includes(operatorCode),false);
    const cookie=cookieHeader.split(';',1)[0];
    let state=await(await fetch(`${studio}api/session`,{headers:{cookie}})).json() as any;assert.equal(state.authenticated,true);assert.equal(state.selected_project_id,null);assert.deepEqual(state.projects.map((p:any)=>p.project_id),['one','two']);
    assert.equal((await fetch(`${studio}api/project`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({project_id:'one'})})).status,401,'a correct same-origin mutation without a session is rejected');
    assert.equal((await fetch(`${studio}api/project`,{method:'POST',headers:{origin:'http://evil.invalid','content-type':'application/json',cookie},body:JSON.stringify({project_id:'one'})})).status,403,'cross-origin project switching is rejected');
    const selected=await fetch(`${studio}api/project`,{method:'POST',headers:{origin,'content-type':'application/json',cookie},body:JSON.stringify({project_id:'two'})});assert.equal(selected.status,200);state=await selected.json() as any;assert.equal(state.selected_project_id,'two');
    const deselected=await fetch(`${studio}api/project`,{method:'POST',headers:{origin,'content-type':'application/json',cookie},body:JSON.stringify({project_id:null})});assert.equal(deselected.status,200);assert.equal((await deselected.json() as any).selected_project_id,null);
    let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
    try{browser=await chromium.launch({headless:true,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{})});}
    catch(error){if(process.env.UMB_REQUIRE_STUDIO_BROWSER==='1')throw error;console.warn('Skipping Studio browser interaction locally; set up the pinned Playwright Chromium for the full check.');}
    if(browser)try{
      const page=await browser.newPage(),requests=new Set<string>(),errors:string[]=[];page.on('request',item=>requests.add(new URL(item.url()).origin));page.on('pageerror',error=>errors.push(error.message));
      await page.goto(studio);const loginInput=page.locator('#operator-code');
      if(await loginInput.count()){
        await loginInput.fill(operatorCode);await page.getByRole('button',{name:/Open Studio/}).click();
        await page.getByRole('heading',{name:/Choose a workspace/}).waitFor();await page.locator('.project-row').first().click();
        await page.getByRole('heading',{name:/Good work starts/}).waitFor();
        await page.getByRole('button',{name:/Choose another project/}).click();await page.getByRole('heading',{name:/Choose a workspace/}).waitFor();
        const browserCredentials=await page.evaluate(()=>({cookie:document.cookie,localStorage:localStorage.length,sessionStorage:sessionStorage.length,url:location.href}));
        assert.deepEqual({cookie:browserCredentials.cookie,localStorage:browserCredentials.localStorage,sessionStorage:browserCredentials.sessionStorage},{cookie:'',localStorage:0,sessionStorage:0},'web page scripts cannot access session credentials or browser storage');
        assert.equal(browserCredentials.url,studio);assert.equal(browserCredentials.url.includes(operatorCode),false,'operator code is not placed in the URL');
        assert.deepEqual([...requests],[origin],'Studio loads no third-party requests');assert.deepEqual(errors,[],'Studio UI runs without browser exceptions');
      }
    }finally{await browser.close();}
    const spoofedStatus=await new Promise<number>((resolve,reject)=>{const spoof=request({hostname:'127.0.0.1',port,path:'/studio/',headers:{host:`evil.invalid:${port}`}},response=>{response.resume();resolve(response.statusCode??0);});spoof.on('error',reject);spoof.end();});assert.equal(spoofedStatus,403,'untrusted Host header is rejected');
  }finally{await stop?.();await rm(root,{recursive:true,force:true});}
});

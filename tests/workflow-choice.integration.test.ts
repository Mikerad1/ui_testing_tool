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
import {serve} from '../src/mcp/server.js';
import {reconcile} from '../src/knowledge/reconcile.js';
import {testWriter} from './helpers/learning.js';
import type {Config} from '../src/config/config.js';

async function listen(server:Server){server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as {port:number}).port;}
async function close(server:Server){if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));}

test('choice branches read only the active authorized fixture; retain one shared prefix/continuation and fail closed', {timeout:90000}, async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-choice-live-')),knowledge=path.join(root,'knowledge');await mkdir(knowledge,{recursive:true});
  const app=createServer((_request,response)=>response.writeHead(200,{'content-type':'text/html'}).end(`<!doctype html><title>Choice fixture</title><main>
    <button data-testid="shared-prefix" onclick="window.prefixCount++">Prepare once</button>
    <label for="invoice-type">Invoice type</label><select id="invoice-type" data-testid="invoice-type" onchange="window.selectCount++;document.querySelector('[data-testid=invoice-current]').textContent=this.value">
      <option value="credit" selected>Credit invoice</option><option value="debit">Debit invoice</option><option value="third">Adjustment invoice</option><option value="disabled" disabled>Disabled invoice</option>
    </select><span data-testid="invoice-current">credit</span>
    <button data-testid="shared-continuation" onclick="window.continuationCount++">Save once</button>
    <fieldset data-testid="payment-kind"><legend>Payment type</legend>
      <label><input type="radio" name="payment" value="card" checked onchange="window.radioChanges++;document.querySelector('[data-testid=payment-current]').textContent=this.value">Card</label>
      <label><input type="radio" name="payment" value="bank" onchange="window.radioChanges++;document.querySelector('[data-testid=payment-current]').textContent=this.value">Bank</label>
      <label><input type="radio" name="payment" value="wallet" onchange="window.radioChanges++;document.querySelector('[data-testid=payment-current]').textContent=this.value">Wallet</label>
    </fieldset><span data-testid="payment-current">card</span>
    <div role="radiogroup" aria-label="Notification method" data-testid="notification-method">
      <div role="radio" aria-checked="true" data-testid="notify-email" onclick="document.querySelectorAll('[data-testid^=notify-]').forEach(x=>x.setAttribute('aria-checked','false'));this.setAttribute('aria-checked','true');document.querySelector('[data-testid=notify-current]').textContent='email'">Email</div>
      <div role="radio" aria-checked="false" data-testid="notify-sms" onclick="document.querySelectorAll('[data-testid^=notify-]').forEach(x=>x.setAttribute('aria-checked','false'));this.setAttribute('aria-checked','true');document.querySelector('[data-testid=notify-current]').textContent='sms'">SMS</div>
    </div><span data-testid="notify-current">email</span>
    <script>window.prefixCount=0;window.continuationCount=0;window.selectCount=0;window.radioChanges=0;</script>
  </main>`));
  const appPort=await listen(app),probe=createServer(),mcpPort=await listen(probe);await close(probe);
  const tokenEnv=`UMB_CHOICE_TOKEN_${process.pid}_${Date.now()}`,previousToken=process.env[tokenEnv],token=`choice-test-${Date.now()}`;process.env[tokenEnv]=token;
  const config:Config={version:1,project:{id:`choice-${process.pid}`,name:'Choice fixture',base_url:`http://127.0.0.1:${appPort}`},server:{host:'127.0.0.1',port:mcpPort,auth:{mode:'token',token_env:tokenEnv}},browser:{engine:'chromium',headless:true,viewport:{width:900,height:700},allowed_origins:[]},artifacts:{directory:'./.umb/artifacts',max_file_bytes:1024*1024,max_total_bytes:5*1024*1024,max_count:10,max_age_days:1},security:{high_risk:[{action:'click',target:{by:'test_id',value:'shared-prefix'},description:'Prepare shared fixture'},{action:'click',target:{by:'test_id',value:'shared-continuation'},description:'Save shared continuation'}]},memory:{database:path.join(root,'memory.sqlite')},knowledge:{path:knowledge}};
  const store=new Store(config.memory.database,config.project.id),browser=new BrowserController(config,root);let stop:(()=>Promise<void>)|undefined,client:Client|undefined,transport:StreamableHTTPClientTransport|undefined,mcpSessionId:string|undefined,approvals=0;
  const createFlow=(id:string,steps:any[],start:string)=>({schema_version:1,kind:'workflow',id,name:id,control_flow:{start},steps});
  const assertion=(id:string,expected:string,next?:string)=>({id,action:'assert',condition:'text',target:{by:'test_id',value:'invoice-current'},expected,...(next?{next}:{})});
  const main=createFlow('invoice-choice',[
    {id:'shared-prefix',action:'click',target:{by:'test_id',value:'shared-prefix'},next:'invoice-choice'},
    {id:'invoice-choice',action:'choice',target:{by:'test_id',value:'invoice-type'},branches:[
      {id:'credit-case',label:'Credit invoice',match:{value:'credit'},next:'verify-credit'},
      {id:'debit-case',label:'Debit invoice',match:{value:'debit'},next:'verify-debit'},
      {id:'adjustment-case',label:'Adjustment invoice',match:{value:'third'},next:'verify-third'},
    ]},
    assertion('verify-credit','credit','shared-continuation'),assertion('verify-debit','debit','shared-continuation'),assertion('verify-third','third','shared-continuation'),
    {id:'shared-continuation',action:'click',target:{by:'test_id',value:'shared-continuation'}},
  ],'shared-prefix');
  const radio=createFlow('payment-radio',[{id:'payment-choice',action:'choice',target:{by:'test_id',value:'payment-kind'},branches:[
    {id:'card-case',label:'Card payment',match:{value:'card'},next:'verify-card'},
    {id:'bank-case',label:'Bank payment',match:{value:'bank'},next:'verify-bank'},
    {id:'wallet-case',label:'Wallet payment',match:{value:'wallet'},next:'verify-wallet'},
  ]},{id:'verify-card',action:'assert',condition:'text',target:{by:'test_id',value:'payment-current'},expected:'card'},{id:'verify-bank',action:'assert',condition:'text',target:{by:'test_id',value:'payment-current'},expected:'bank'},{id:'verify-wallet',action:'assert',condition:'text',target:{by:'test_id',value:'payment-current'},expected:'wallet'}],'payment-choice');
  const customRadio=createFlow('custom-radio',[{id:'notification-choice',action:'choice',target:{by:'test_id',value:'notification-method'},branches:[
    {id:'email-case',label:'Email notification',match:{target:{by:'test_id',value:'notify-email'}},next:'verify-email'},
    {id:'sms-case',label:'SMS notification',match:{target:{by:'test_id',value:'notify-sms'}},next:'verify-sms'},
  ]},{id:'verify-email',action:'assert',condition:'text',target:{by:'test_id',value:'notify-current'},expected:'email'},{id:'verify-sms',action:'assert',condition:'text',target:{by:'test_id',value:'notify-current'},expected:'sms'}],'notification-choice');
  const unmatched=createFlow('unmatched-choice',[{id:'unmatched-choice',action:'choice',target:{by:'test_id',value:'invoice-type'},branches:[
    {id:'known-credit',label:'Credit',match:{value:'credit'},next:'known-result'},
    {id:'known-debit',label:'Debit',match:{value:'debit'},next:'known-result'},
  ]},{id:'known-result',action:'assert',condition:'visible',target:{by:'test_id',value:'invoice-current'}}],'unmatched-choice');
  const disabled=createFlow('disabled-choice',[{id:'disabled-choice',action:'choice',target:{by:'test_id',value:'invoice-type'},branches:[
    {id:'disabled-known-credit',label:'Credit',match:{value:'credit'},next:'disabled-result'},
    {id:'disabled-known-debit',label:'Debit',match:{value:'debit'},next:'disabled-result'},
    {id:'disabled-known-third',label:'Third',match:{value:'third'},next:'disabled-result'},
    {id:'disabled-case',label:'Disabled',match:{value:'disabled'},next:'disabled-result'},
  ]},{id:'disabled-result',action:'assert',condition:'visible',target:{by:'test_id',value:'invoice-current'}}],'disabled-choice');
  const stale=createFlow('stale-choice',[{id:'stale-choice',action:'choice',target:{by:'test_id',value:'invoice-type'},branches:[
    {id:'stale-credit',label:'Credit',match:{value:'credit'},next:'stale-result'},
    {id:'stale-debit',label:'Debit',match:{value:'debit'},next:'stale-result'},
    {id:'stale-third',label:'Third',match:{value:'third'},next:'stale-result'},
  ]},{id:'stale-result',action:'assert',condition:'visible',target:{by:'test_id',value:'invoice-current'}}],'stale-choice');
  const duplicate=createFlow('duplicate-choice',[{id:'duplicate-choice',action:'choice',target:{by:'test_id',value:'invoice-type'},branches:[
    {id:'duplicate-credit',label:'Credit',match:{value:'credit'},next:'duplicate-result'},
    {id:'duplicate-debit',label:'Debit',match:{value:'debit'},next:'duplicate-result'},
    {id:'duplicate-third',label:'Third',match:{value:'third'},next:'duplicate-result'},
  ]},{id:'duplicate-result',action:'assert',condition:'visible',target:{by:'test_id',value:'invoice-current'}}],'duplicate-choice');
  try{
    for(const flow of [main,radio,customRadio,unmatched,disabled,stale,duplicate])await writeFile(path.join(knowledge,`${flow.id}.yaml`),JSON.stringify(flow));
    await reconcile(knowledge,store,testWriter(store));await browser.start();await browser.navigate('/','domcontentloaded');
    stop=await serve(config,store,browser,{knowledgeRoot:knowledge,idleTimeoutMs:30000,learningWriter:testWriter(store),approver:async()=>{approvals++;return true;}});
    const base=`http://127.0.0.1:${mcpPort}/mcp`;transport=new StreamableHTTPClientTransport(new URL(base),{requestInit:{headers:{authorization:`Bearer ${token}`}},fetch:async(input,init)=>{const response=await fetch(input,{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'}});mcpSessionId=response.headers.get('mcp-session-id')??mcpSessionId;return response;}});client=new Client({name:'workflow-choice-integration',version:'1'});await client.connect(transport);
    const call=async(name:string,args:Record<string,unknown>)=>client!.callTool({name,arguments:args}) as Promise<any>;
    const navigate=await call('browser_navigate',{url:`http://127.0.0.1:${appPort}/`,wait_until:'domcontentloaded'});assert.equal(navigate.structuredContent.ok,true);
    const attempt=async(id:string)=>call('test_run_workflow',{workflow_id:id,expected_revision:browser.revision});
    const metrics=()=>browser.page.evaluate(()=>({prefix:(window as any).prefixCount,continuation:(window as any).continuationCount,selectChanges:(window as any).selectCount,radioChanges:(window as any).radioChanges}));
    const beforeCredit=await metrics(),credit=await attempt('invoice-choice'),creditData=credit.structuredContent.data;
    assert.equal(creditData.status,'passed',JSON.stringify(creditData));assert.deepEqual(creditData.step_attempts.map((step:any)=>step.stepId),['__preflight__','shared-prefix','invoice-choice','verify-credit','shared-continuation']);
    assert.equal((await metrics()).prefix,beforeCredit.prefix+1);assert.equal((await metrics()).continuation,beforeCredit.continuation+1);assert.equal((await metrics()).selectChanges,beforeCredit.selectChanges,'choice evaluation never selects or replays the recorded value');assert.equal(approvals,2,'both shared effectful clicks use the existing approval path');
    for(const [value,assertStep] of [['debit','verify-debit'],['third','verify-third']] as const){await browser.page.getByTestId('invoice-type').selectOption(value);const before=await metrics(),beforeApprovals=approvals,run=await attempt('invoice-choice'),data=run.structuredContent.data;assert.equal(data.status,'passed',JSON.stringify(data));assert(data.step_attempts.some((step:any)=>step.stepId===assertStep),'the currently selected option chooses the matching branch');const after=await metrics();assert.equal(after.prefix,before.prefix+1);assert.equal(after.continuation,before.continuation+1);assert.equal(after.selectChanges,before.selectChanges,'running the workflow performs no hidden selection');assert.equal(approvals,beforeApprovals+2,'each run approves the shared prefix and continuation exactly once');}
    await browser.page.getByTestId('payment-kind').locator('input[value="wallet"]').check();const radioResult=await attempt('payment-radio');assert.equal(radioResult.structuredContent.data.status,'passed',JSON.stringify(radioResult));assert(radioResult.structuredContent.data.step_attempts.some((step:any)=>step.stepId==='verify-wallet'));
    await browser.page.getByTestId('notify-sms').click();const customResult=await attempt('custom-radio');assert.equal(customResult.structuredContent.data.status,'passed',JSON.stringify(customResult));assert(customResult.structuredContent.data.step_attempts.some((step:any)=>step.stepId==='verify-sms'),'stable option locator matches a custom radio without relying on its label');
    const unmatchedResult=await attempt('unmatched-choice');assert.equal(unmatchedResult.structuredContent.data.status,'failed',JSON.stringify(unmatchedResult.structuredContent.data));assert.equal(unmatchedResult.structuredContent.data.errorCode,'choice_unmatched',JSON.stringify(unmatchedResult.structuredContent.data));
    const disabledResult=await attempt('disabled-choice');assert.equal(disabledResult.structuredContent.data.status,'failed');assert.equal(disabledResult.structuredContent.data.errorCode,'choice_disabled');
    await browser.page.locator('#invoice-type').evaluate(select=>{const duplicate=document.createElement('option');duplicate.value='credit';duplicate.textContent='Duplicate credit';(select as HTMLSelectElement).append(duplicate);});const duplicateResult=await attempt('duplicate-choice');assert.equal(duplicateResult.structuredContent.data.status,'failed');assert.equal(duplicateResult.structuredContent.data.errorCode,'choice_duplicate');await browser.page.locator('#invoice-type option').filter({hasText:'Duplicate credit'}).evaluate(option=>option.remove());
    await browser.page.locator('option[value="third"]').evaluate(option=>option.remove());const staleResult=await attempt('stale-choice');assert.equal(staleResult.structuredContent.data.status,'failed');assert.equal(staleResult.structuredContent.data.errorCode,'choice_stale');
    const final=await metrics();assert.equal(final.prefix,3,'failed choice cases do not re-run the shared prefix');assert.equal(final.continuation,3,'failed choice cases do not run the shared continuation');
    assert.equal(JSON.stringify([credit,radioResult,customResult,unmatchedResult,disabledResult,duplicateResult,staleResult]).includes('private-selection-sentinel'),false);
  }finally{
    if(mcpSessionId)await fetch(`http://127.0.0.1:${mcpPort}/mcp`,{method:'DELETE',headers:{'mcp-session-id':mcpSessionId,authorization:`Bearer ${token}`}}).catch(()=>{});await client?.close().catch(()=>{});await transport?.close().catch(()=>{});await stop?.();await browser.close().catch(()=>{});store.close();await close(app);for(let attempt=0;;attempt++){try{await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});break;}catch(error){if(attempt>=4||!['EBUSY','EPERM','ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code??''))throw error;await new Promise(resolve=>setTimeout(resolve,100*(attempt+1)));}}
    if(previousToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=previousToken;
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig } from '../src/config/config.js';
import type { Config } from '../src/config/config.js';
import { BrowserController } from '../dist/src/browser/controller.js';
import { Store } from '../src/memory/store.js';
import { reconcile } from '../src/knowledge/reconcile.js';
import { serve } from '../src/mcp/server.js';
import { testWriter } from './helpers/learning.js';

const listen=async(server:Server)=>{server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as {port:number}).port;};
const close=async(server:Server)=>{if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));};
const tick=()=>new Promise(resolve=>setTimeout(resolve,50));
async function until<T>(read:()=>Promise<T|undefined>,message:string,timeout=12000):Promise<T>{const deadline=Date.now()+timeout;while(Date.now()<deadline){const value=await read();if(value!==undefined)return value;await tick();}assert.fail(message);}

test('Studio previews and runs a pinned draft only in its dedicated browser, confirms actions, fails closed on duplicate scope, and cancels safely', {timeout:150000}, async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-studio-flow-test-'));
  const tokenEnv=`UMB_STUDIO_FLOW_TEST_${process.pid}_${Date.now()}`,priorToken=process.env[tokenEnv],token=`test-token-${Date.now()}`,operatorCode='synthetic-flow-test';
  let store:Store|undefined,stopServer:(()=>Promise<void>)|undefined,uiBrowser:Awaited<ReturnType<typeof chromium.launch>>|undefined,client:Client|undefined,transport:StreamableHTTPClientTransport|undefined;
  const browsers:BrowserController[]=[];
  let entries=0,sentinels=0,lastAmount='';
  const app=createServer((request,response)=>{
    if(request.method==='POST'&&request.url==='/save-entry'){
      let body='';request.setEncoding('utf8');request.on('data',chunk=>body+=chunk);request.on('end',()=>{try{lastAmount=(JSON.parse(body) as{amount:string}).amount;entries++;response.writeHead(200,{'content-type':'application/json'}).end('{"saved":true}');}catch{response.writeHead(400).end();}});return;
    }
    if(request.method==='POST'&&request.url==='/sentinel'){sentinels++;response.writeHead(200,{'content-type':'application/json'}).end('{"received":true}');return;}
    if(request.url==='/home'){
      const page=`<!doctype html><html><head><title>Accounting fixture</title></head><body><main>
        <button type="button" id="reorder" onclick="reorder()">Reorder sections</button>
        <button type="button" id="duplicate" onclick="duplicateAccounting()">Duplicate Accounting section</button>
        <section id="accounting" role="region" aria-label="Accounting"><h1>Accounting</h1><label for="acct-amount">Amount</label><input id="acct-amount" data-testid="acct-amount" type="text"><button type="button" id="save-entry" onclick="saveEntry()">Save entry</button></section>
        <section id="operations" role="region" aria-label="Operations"><h2>Operations</h2><label for="ops-amount">Amount</label><input id="ops-amount" data-testid="ops-amount" type="text"></section>
        <section role="region" aria-label="Synthetic actions"><button type="button" data-testid="sentinel" onclick="fetch('/sentinel',{method:'POST'})">Fire sentinel</button></section>
        <nav aria-label="Accounting breadcrumb"><ol><li>Accounting / Journal / New entry</li></ol></nav>
        <p id="save-status" aria-live="polite"></p>
        </main><script>
          function reorder(){const ops=document.getElementById('operations'),acct=document.getElementById('accounting');acct.before(ops);}
          function duplicateAccounting(){const original=document.getElementById('accounting'),copy=original.cloneNode(true);copy.id='accounting-copy';copy.querySelector('input').id='acct-amount-copy';copy.querySelector('input').dataset.testid='acct-amount-copy';copy.querySelector('label').htmlFor='acct-amount-copy';copy.querySelector('button').id='save-entry-copy';original.after(copy);}
          async function saveEntry(){const amount=document.getElementById('acct-amount').value;await fetch('/save-entry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({amount})});document.getElementById('save-status').textContent='Synthetic entry saved';}
        </script></body></html>`;
      response.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(page);return;
    }
    response.writeHead(404).end('not found');
  });
  const foreign=createServer((_request,response)=>response.writeHead(200,{'content-type':'text/html'}).end('<h1>Foreign synthetic fixture</h1>'));
  try{
  const appPort=await listen(app),foreignPort=await listen(foreign),mcpProbe=createServer(),mcpPort=await listen(mcpProbe);await close(mcpProbe);
  const origin=`http://127.0.0.1:${appPort}`,foreignOrigin=`http://127.0.0.1:${foreignPort}`;
  process.env[tokenEnv]=token;
  const projectRoot=path.join(root,'project'),knowledgeRoot=path.join(projectRoot,'knowledge'),database=path.join(projectRoot,'.umb','memory.sqlite'),configPath=path.join(projectRoot,'umb.config.yaml');
  await mkdir(path.join(knowledgeRoot,'workflows'),{recursive:true});await mkdir(path.dirname(database),{recursive:true});
  await writeFile(path.join(knowledgeRoot,'application.yaml'),`schema_version: 1\nkind: application\nid: accounting-fixture\nname: Synthetic accounting fixture\nbase_url: ${origin}/home\n`);
  await writeFile(path.join(knowledgeRoot,'home.yaml'),`schema_version: 1\nkind: screen\nid: accounting\nname: Accounting\nroute: /home\n`);
  const workflow=`schema_version: 1
kind: workflow
id: accounting-entry
name: Record one accounting entry
inputs:
  amount: {type: string, required: true}
variables:
  amount: {source: flow, type: string}
steps:
  - id: fill-amount
    label: Enter the fixture amount
    action: fill
    target:
      by: role
      role: textbox
      name: Amount
      scope: [{by: role, role: region, name: Accounting}]
    value: "\${{ variables.amount }}"
  - id: save-entry
    label: Save the accounting entry
    action: click
    target:
      by: role
      role: button
      name: Save entry
      scope: [{by: role, role: region, name: Accounting}]
  - id: verify-breadcrumb
    label: Verify accounting breadcrumb
    action: assert
    condition: text
    target: {by: role, role: navigation, name: Accounting breadcrumb}
    expected: "Accounting / Journal / New entry"
    match: exact
  - id: sentinel
    label: Synthetic sentinel action
    action: click
    target: {by: role, role: button, name: Fire sentinel, scope: [{by: role, role: region, name: Synthetic actions}]}
on_failure:
  capture: [screenshot, snapshot]
`;
  await writeFile(configPath,`version: 1
project:
  id: accounting-flow-test
  name: Accounting flow fixture
  base_url: ${origin}/home
server:
  host: 127.0.0.1
  port: ${mcpPort}
  auth:
    mode: token
    token_env: ${tokenEnv}
browser:
  engine: chromium
  headless: true
  viewport: {width: 1000, height: 760}
  allowed_origins: []
memory:
  database: ./.umb/memory.sqlite
knowledge:
  path: ./knowledge
qa:
  enabled: true
  sources:
    allowed_providers: [jira, github]
    providers: [{id: jira, endpoint: https://jira.example.test}, {id: github, endpoint: https://github.example.test}]
    project_repository_mappings:
      - project_id: FIXTURE
        repositories: [{provider: github, project_id: example, repository: inert-fixture}]
  execution:
    environments:
      - {id: local-fixture, base_url: ${origin}/home, classification: test, safe_test_data: true}
      - {id: foreign-fixture, base_url: ${foreignOrigin}/, classification: test, safe_test_data: true}
      - {id: staging-fixture, base_url: https://staging.example.test, classification: staging, safe_test_data: true}
`);
  const loaded=await loadConfig(configPath,{loadEnv:false}),config=loaded.config as Config;config.server.port=mcpPort;
  store=new Store(database,config.project.id);const writer=testWriter(store);
  const project={config,store,learningWriter:writer,projectRoot,configPath,knowledgeRoot,createBrowser:()=>{const created=new BrowserController(config,projectRoot);browsers.push(created);return created;}};
    await reconcile(knowledgeRoot,store,writer);
    const publishedBefore=await readFile(path.join(knowledgeRoot,'home.yaml'),'utf8');
    stopServer=await serve(config,store,new BrowserController(config,projectRoot),{projects:[project],studioRoot:path.resolve('dist/studio/browser'),studioOperatorCode:operatorCode,studioAllowHeadlessRecordingTests:true,maxBrowserContexts:5,idleTimeoutMs:30000});
    const studioOrigin=`http://127.0.0.1:${mcpPort}`,api=`${studioOrigin}/studio/api`;
    uiBrowser=await chromium.launch({headless:true,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{}),args:['--no-sandbox']});
    const studioPage=await uiBrowser.newPage();studioPage.setDefaultTimeout(10000);await studioPage.goto(`${studioOrigin}/studio/`);
    await studioPage.getByLabel('Operator code').fill(operatorCode);await studioPage.getByRole('button',{name:'Open Studio'}).click();await studioPage.getByRole('heading',{name:'Available projects'}).waitFor();await studioPage.getByRole('button',{name:'Open project',exact:true}).click();await studioPage.getByRole('heading',{name:'Flows',exact:true}).waitFor();
    const cookieValue=(await studioPage.context().cookies()).find(item=>item.name==='umb_studio_session');assert(cookieValue);const cookie=`${cookieValue.name}=${cookieValue.value}`,writeHeaders={origin:studioOrigin,cookie,'content-type':'application/json'};
    const initial=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;
    const saved=await fetch(`${api}/draft`,{method:'POST',headers:writeHeaders,body:JSON.stringify({project_id:config.project.id,base_revision:initial.source_revision,draft_revision:initial.draft_revision,changes:[{path:'knowledge/workflows/accounting-entry.yaml',content:workflow}]})});assert.equal(saved.status,200,await saved.text());
    const draft=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;assert.equal(draft.draft_revision!==null,true);assert.equal(draft.validation.valid,true,JSON.stringify(draft.validation));assert.equal(draft.source_paths.includes('knowledge/workflows/accounting-entry.yaml'),false,'the new workflow exists only in the saved Studio draft');
    await studioPage.reload();await studioPage.getByRole('heading',{name:'Flows',exact:true}).waitFor();

    // An independent MCP browser is deliberately open first; Studio test readiness must ignore it.
    transport=new StreamableHTTPClientTransport(new URL(`${studioOrigin}/mcp`),{requestInit:{headers:{authorization:`Bearer ${token}`}},fetch:async(input,init)=>fetch(input,{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'}})});
    client=new Client({name:'studio-flow-agent-browser-fixture',version:'1'});await client.connect(transport);await client.callTool({name:'project_select',arguments:{project_id:config.project.id}});
    const nav=await client.callTool({name:'browser_navigate',arguments:{url:`${origin}/home`,wait_until:'domcontentloaded'}}) as any;assert.equal(nav.structuredContent.ok,true,JSON.stringify(nav.structuredContent));
    const agentBrowser=browsers[0];assert(agentBrowser);assert.equal(new URL(agentBrowser.page.url()).origin,origin);
    let environmentView=await(await fetch(`${api}/flow-test/environments?project_id=${config.project.id}`,{headers:{cookie}})).json() as any;
    assert.equal(environmentView.browser_open,false);assert.equal(environmentView.environments.length,1,'staging and an unapproved origin are excluded');assert.equal(environmentView.environments[0].browser_ready,false,'an agent MCP browser cannot make Studio testing ready');
    const secondLogin=await fetch(`${api}/session`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})}),secondCookie=(secondLogin.headers.get('set-cookie')??'').split(';',1)[0]!;await fetch(`${api}/project`,{method:'POST',headers:{origin:studioOrigin,cookie:secondCookie,'content-type':'application/json'},body:JSON.stringify({project_id:config.project.id})});
    const otherSessionEnvironments=await(await fetch(`${api}/flow-test/environments?project_id=${config.project.id}`,{headers:{cookie:secondCookie}})).json() as any;
    assert.equal(otherSessionEnvironments.browser_open,false,'a different authorized Studio session cannot reuse this operator browser');

    await studioPage.getByRole('button',{name:'Open project browser',exact:true}).click();await studioPage.getByText(/Project browser is open/).waitFor();
    const dedicatedBrowser=browsers[1];assert(dedicatedBrowser);assert.notEqual(dedicatedBrowser,agentBrowser);assert.equal(dedicatedBrowser.page.url(),`${origin}/home`);const dedicatedHistoryBefore=JSON.stringify(dedicatedBrowser.actionSequence(100));
    await studioPage.getByRole('link',{name:'Test flow',exact:true}).waitFor();await studioPage.getByRole('button',{name:'Test flow',exact:true}).click();
    const panel=studioPage.locator('umb-flow-test');await panel.getByRole('button',{name:'Refresh status'}).click();
    environmentView=await until(async()=>{const response=await fetch(`${api}/flow-test/environments?project_id=${config.project.id}`,{headers:{cookie}}),value=await response.json() as any;return value.environments?.[0]?.browser_ready?value:undefined;},'Studio test browser did not become ready on the approved fixture origin');
    assert.equal(environmentView.browser_open,true);assert.equal(environmentView.environments[0].origin,origin);
    await panel.locator('#test-env-choice').selectOption('local-fixture');

    const headers={...writeHeaders};
    const deniedOrigin=await fetch(`${api}/flow-test/preview`,{method:'POST',headers:{...headers,origin:'http://evil.invalid'},body:JSON.stringify({project_id:config.project.id,workflow_id:'accounting-entry',source_revision:draft.source_revision,draft_revision:draft.draft_revision,environment_id:'local-fixture'})});assert.equal(deniedOrigin.status,403,'preview writes require Studio same-origin authorization');
    const unapproved=await fetch(`${api}/flow-test/preview`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,workflow_id:'accounting-entry',source_revision:draft.source_revision,draft_revision:draft.draft_revision,environment_id:'foreign-fixture'})});assert.equal(unapproved.status,409,'the environment origin must be allowlisted for the selected project');

    const flowYaml=await readFile(path.join(knowledgeRoot,'workflows','accounting-entry.yaml')).catch(()=>Buffer.from(''));
    assert.equal(flowYaml.length,0,'the flow remains unpublished in project knowledge');
    await dedicatedBrowser.page.getByRole('button',{name:'Reorder sections'}).click();
    const order=await dedicatedBrowser.page.locator('main > section').evaluateAll(els=>els.map(element=>element.getAttribute('aria-label')));assert.deepEqual(order.slice(0,2),['Operations','Accounting'],'the synthetic fixture sections were reordered before the run');

    const flowChoice=panel.locator('#test-flow-choice');assert.equal(await flowChoice.inputValue(),'accounting-entry',`the Flows toolbar button opens testing for the current flow; options=${await flowChoice.evaluate(element=>element.outerHTML)}; title=${await studioPage.locator('.flow-title').innerText()}`);await panel.locator('#test-env-choice').selectOption('local-fixture');const previewButton=panel.getByRole('button',{name:'Preview flow'});assert.equal(await previewButton.isEnabled(),true,await panel.innerText());const previewResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/preview`&&response.request().method()==='POST');
    await previewButton.click();const previewResponse=await previewResponsePromise,preview=await previewResponse.json() as any;assert.equal(previewResponse.status(),200);assert.equal(preview.project_id,config.project.id);assert.equal(preview.workflow_id,'accounting-entry');assert.equal(preview.draft_revision,draft.draft_revision);assert.equal(preview.environment.origin,origin);assert.equal(preview.run_performs_actions,true);assert.equal(preview.steps.length,4);assert.equal(preview.inputs[0].name,'amount');assert.equal(JSON.stringify(preview).includes('ACCOUNTING_FIXTURE_VALUE_42'),false);
    await panel.getByText(draft.draft_revision,{exact:true}).waitFor();await panel.getByRole('button',{name:'Run test'}).waitFor();
    const missingMutationConfirmation=await fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:preview.preview_id,confirmed:true,inputs:{amount:'ACCOUNTING_FIXTURE_VALUE_42'}})});assert.equal(missingMutationConfirmation.status,409,'mutation-capable runs require explicit confirmation before any action');
    assert.equal(preview.steps[0].usesInput,true,'the entered fixture value is tied to a declared flow input');await panel.locator('#flow-input-amount').fill('ACCOUNTING_FIXTURE_VALUE_42');await panel.getByLabel(/I reviewed this plan/).check();
    const runResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/run`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Run test',exact:true}).click();const runResponse=await runResponsePromise;assert.equal(runResponse.status(),202);const launched=await runResponse.json() as any;
    const allowStep=async(stepId:string,previousConfirmation?:string)=>{
      const pending=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${launched.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.pending_confirmation?.step_id===stepId&&value.pending_confirmation.confirmation_id!==previousConfirmation?value.pending_confirmation:undefined;},`Studio did not pause for explicit confirmation at ${stepId}`);
      await panel.getByText(new RegExp(`step ${stepId}$`)).waitFor();await panel.getByRole('button',{name:'Allow this step',exact:true}).click();return pending.confirmation_id as string;
    };
    let confirmation=await allowStep('fill-amount');confirmation=await allowStep('save-entry',confirmation);
    const sentinelConfirmation=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${launched.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.pending_confirmation?.step_id==='sentinel'?value.pending_confirmation:undefined;},'The flow did not reach its sentinel step after verifying the breadcrumb');
    await panel.getByText(new RegExp(`step ${sentinelConfirmation.step_id}$`)).waitFor();await panel.getByRole('button',{name:'Allow this step',exact:true}).click();
    const firstFinished=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${launched.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.status==='passed'?value:undefined;},'The approved draft did not finish successfully');
    assert.equal(firstFinished.failed_step_id,undefined);assert.equal(entries,1);assert.equal(sentinels,1);assert.equal(lastAmount,'ACCOUNTING_FIXTURE_VALUE_42');
    const firstStatusJson=JSON.stringify(firstFinished);assert.equal(firstStatusJson.includes('ACCOUNTING_FIXTURE_VALUE_42'),false,'run status never returns manually entered fixture input');assert.equal(firstStatusJson.includes('capture'),false,'the test run returns no screenshot, snapshot, or captured page data');
    assert.equal(JSON.stringify(agentBrowser.actionSequence(100)).includes('ACCOUNTING_FIXTURE_VALUE_42'),false,'the agent MCP browser was not used for the flow test');assert.equal(JSON.stringify(dedicatedBrowser.actionSequence(100)),dedicatedHistoryBefore,'test-run inputs and actions are not added to the dedicated browser history');assert.equal(new URL(agentBrowser.page.url()).pathname,'/home');
    assert.equal((await fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:preview.preview_id,confirmed:true,confirm_mutations:true,inputs:{amount:'ACCOUNTING_FIXTURE_VALUE_42'}})})).status,409,'a completed preview cannot be repeated');
    assert.equal((store.currentYamlWorkflow('accounting-entry') as any)?.id,undefined,'the unpublished flow is absent from the active knowledge graph');
    assert.equal(await readFile(path.join(knowledgeRoot,'home.yaml'),'utf8'),publishedBefore,'running the draft left published knowledge unchanged');
    const previewAgain=async()=>{const responsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/preview`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Preview again',exact:true}).click();const response=await responsePromise;assert.equal(response.status(),200,await response.text());await panel.locator('#flow-input-amount').waitFor();};

    await dedicatedBrowser.page.getByRole('button',{name:'Duplicate Accounting section'}).click();
    await previewAgain();
    await panel.locator('#flow-input-amount').fill('ACCOUNTING_FIXTURE_VALUE_42');await panel.getByLabel(/I reviewed this plan/).check();
    const secondRunResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/run`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Run test',exact:true}).click();const secondRunResponse=await secondRunResponsePromise;assert.equal(secondRunResponse.status(),202);const secondRun=await secondRunResponse.json() as any;
    await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${secondRun.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.pending_confirmation?.step_id==='fill-amount'?value.pending_confirmation:undefined;},'The ambiguous target did not pause for explicit step confirmation');await panel.getByRole('button',{name:'Allow this step',exact:true}).click();
    const failed=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${secondRun.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.status==='failed'?value:undefined;},'The duplicated Accounting scope did not stop on its first ambiguous target');
    assert.equal(failed.failed_step_id,'fill-amount');assert.equal(failed.error_code,'target_invalid');assert.equal(failed.step_attempts.some((attempt:any)=>attempt.stepId==='sentinel'),false);assert.equal(entries,1);assert.equal(sentinels,1,'the later synthetic sentinel action did not run');assert.deepEqual(failed.locator_suggestions,[],'the unscoped ambiguous target offers no guessed locator');
    assert.equal(JSON.stringify(failed).includes('ACCOUNTING_FIXTURE_VALUE_42'),false);assert.equal(JSON.stringify(failed).includes('snapshot'),false);
    await dedicatedBrowser.page.goto(`${foreignOrigin}/`);
    const wrongOrigin=await fetch(`${api}/flow-test/preview`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,workflow_id:'accounting-entry',source_revision:draft.source_revision,draft_revision:draft.draft_revision,environment_id:'local-fixture'})});assert.equal(wrongOrigin.status,409,'preview refuses an unapproved current browser origin');
    await dedicatedBrowser.page.goto(`${origin}/home`);
    await previewAgain();
    await panel.locator('#flow-input-amount').fill('ACCOUNTING_FIXTURE_VALUE_42');await panel.getByLabel(/I reviewed this plan/).check();
    const stopResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/run`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Run test',exact:true}).click();const stopResponse=await stopResponsePromise,stopRun=await stopResponse.json() as any;
    await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${stopRun.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.pending_confirmation?.step_id==='fill-amount'?value.pending_confirmation:undefined;},'The cancellable test did not pause before its first action');
    await panel.getByRole('button',{name:'Stop test',exact:true}).click();
    const stopped=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${stopRun.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.status==='interrupted'?value:undefined;},'Stop did not interrupt the flow before its first action');
    assert.equal(stopped.step_attempts.some((attempt:any)=>attempt.stepId==='fill-amount'&&attempt.status==='passed'),false);assert.equal(entries,1);assert.equal(sentinels,1,'cancelling before confirmation did not resume or repeat the sentinel');
    await panel.getByRole('heading',{name:'Test stopped',exact:true}).waitFor();

    const publishStatus=await(await fetch(`${api}/draft/status`,{headers:{cookie}})).json() as any;assert.equal(publishStatus.draft_revision,draft.draft_revision,'testing did not alter the saved draft revision');assert.equal(publishStatus.knowledge_apply,'pending_publish');
    assert.equal(await readFile(path.join(knowledgeRoot,'home.yaml'),'utf8'),publishedBefore);assert.equal(await readdir(path.join(projectRoot,'artifacts')).then(files=>files.length).catch(()=>0),0,'failure handling created no screenshot or snapshot artifact');
    const screenshots=process.env.UMB_STUDIO_FLOW_TEST_SCREENSHOT_DIR;if(screenshots){await mkdir(screenshots,{recursive:true});await studioPage.setViewportSize({width:1440,height:1000});await studioPage.screenshot({path:path.join(screenshots,'test-flow-desktop.png'),fullPage:true});await studioPage.setViewportSize({width:390,height:844});assert.equal(await studioPage.evaluate(()=>document.documentElement.scrollWidth),390);await studioPage.screenshot({path:path.join(screenshots,'test-flow-mobile.png'),fullPage:true});}
  }finally{
    if(client)await client.close().catch(()=>{});if(transport)await transport.close().catch(()=>{});await uiBrowser?.close().catch(()=>{});await stopServer?.().catch(()=>{});store?.close();for(const browser of browsers)await browser.close().catch(()=>{});await close(app);await close(foreign);if(priorToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=priorToken;await rm(root,{recursive:true,force:true});
  }
});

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
function deferred<T=void>(){let resolve!:(value:T|PromiseLike<T>)=>void;const promise=new Promise<T>(done=>{resolve=done;});return{promise,resolve};}
function preparationGate(){const started=deferred<void>(),released=deferred<void>();return{started:started.promise,start:()=>started.resolve(),wait:released.promise,release:()=>released.resolve()};}

test('Studio tests pinned published and draft workflows in its dedicated browser with strict review, reservation and origin guards', {timeout:180000}, async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-studio-flow-test-'));
  const tokenEnv=`UMB_STUDIO_FLOW_TEST_${process.pid}_${Date.now()}`,priorToken=process.env[tokenEnv],token=`test-token-${Date.now()}`,operatorCode='synthetic-flow-test';
  let store:Store|undefined,stopServer:(()=>Promise<void>)|undefined,uiBrowser:Awaited<ReturnType<typeof chromium.launch>>|undefined,client:Client|undefined,transport:StreamableHTTPClientTransport|undefined;
  const browsers:BrowserController[]=[];
  let entries=0,sentinels=0,foreignHits=0,lastAmount='',foreignOrigin='';
  let pendingPreparationGate:ReturnType<typeof preparationGate>|undefined;
  const flowTestPreparationGate=async()=>{const gate=pendingPreparationGate;if(!gate)return;pendingPreparationGate=undefined;gate.start();await gate.wait;};
  const app=createServer((request,response)=>{
    if(request.method==='POST'&&request.url==='/save-entry'){
      let body='';request.setEncoding('utf8');request.on('data',chunk=>body+=chunk);request.on('end',()=>{try{lastAmount=(JSON.parse(body) as{amount:string}).amount;entries++;response.writeHead(200,{'content-type':'application/json'}).end('{"saved":true}');}catch{response.writeHead(400).end();}});return;
    }
    if(request.method==='POST'&&request.url==='/sentinel'){sentinels++;response.writeHead(200,{'content-type':'application/json'}).end('{"received":true}');return;}
    if(request.url==='/redirect-foreign'){response.writeHead(302,{location:`${foreignOrigin}/`}).end();return;}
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
  const foreign=createServer((_request,response)=>{foreignHits++;response.writeHead(200,{'content-type':'text/html'}).end('<h1>Foreign synthetic fixture</h1>');});
  try{
  const appPort=await listen(app),foreignPort=await listen(foreign),mcpProbe=createServer(),mcpPort=await listen(mcpProbe);await close(mcpProbe);
  const origin=`http://127.0.0.1:${appPort}`;foreignOrigin=`http://127.0.0.1:${foreignPort}`;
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
  const navigationWorkflow=`schema_version: 1
kind: workflow
id: unsafe-navigation
name: Follow a blocked external redirect
steps:
  - id: external-redirect
    label: Visit a same-origin route with an unapproved redirect
    action: navigate
    path: /redirect-foreign
  - id: sentinel-after-navigation
    label: Synthetic sentinel after the redirect
    action: click
    target: {by: role, role: button, name: Fire sentinel, scope: [{by: role, role: region, name: Synthetic actions}]}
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
  allowed_origins: [${foreignOrigin}]
memory:
  database: ./.umb/memory.sqlite
knowledge:
  path: ./knowledge
qa:
  enabled: false
  execution:
    environments:
      - {id: local-fixture, base_url: ${origin}/home, classification: test, safe_test_data: true}
      - {id: foreign-fixture, base_url: ${foreignOrigin}/, classification: staging, safe_test_data: true}
      - {id: unapproved-fixture, base_url: https://unapproved.example.test/, classification: test, safe_test_data: true}
      - {id: staging-fixture, base_url: https://staging.example.test, classification: staging, safe_test_data: true}
`);
  const publishedWorkflow=`schema_version: 1
kind: workflow
id: published-fixture
name: Read the published synthetic page
steps:
  - id: verify-breadcrumb
    label: Verify the synthetic breadcrumb
    action: assert
    condition: text
    target: {by: role, role: navigation, name: Accounting breadcrumb}
    expected: "Accounting / Journal / New entry"
    match: exact
`;
  await writeFile(path.join(knowledgeRoot,'workflows','published-fixture.yaml'),publishedWorkflow);
  const loaded=await loadConfig(configPath,{loadEnv:false}),config=loaded.config as Config;config.server.port=mcpPort;
  store=new Store(database,config.project.id);const writer=testWriter(store);
  const project={config,store,learningWriter:writer,projectRoot,configPath,knowledgeRoot,createBrowser:()=>{const created=new BrowserController(config,projectRoot);browsers.push(created);return created;}};
    await reconcile(knowledgeRoot,store,writer);
    const publishedBefore=await readFile(path.join(knowledgeRoot,'home.yaml'),'utf8');
    stopServer=await serve(config,store,new BrowserController(config,projectRoot),{projects:[project],studioRoot:path.resolve('dist/studio/browser'),studioOperatorCode:operatorCode,studioAllowHeadlessRecordingTests:true,studioFlowTestPreparationGate:flowTestPreparationGate,maxBrowserContexts:5,idleTimeoutMs:30000});
    const studioOrigin=`http://127.0.0.1:${mcpPort}`,api=`${studioOrigin}/studio/api`;
    uiBrowser=await chromium.launch({headless:true,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{}),args:['--no-sandbox']});
    const studioPage=await uiBrowser.newPage();studioPage.setDefaultTimeout(10000);await studioPage.goto(`${studioOrigin}/studio/`);
    await studioPage.getByLabel('Operator code').fill(operatorCode);await studioPage.getByRole('button',{name:'Open Studio'}).click();await studioPage.getByRole('heading',{name:'Available projects'}).waitFor();await studioPage.getByRole('button',{name:'Open project',exact:true}).click();await studioPage.getByRole('heading',{name:'Flows',exact:true}).waitFor();
    const cookieValue=(await studioPage.context().cookies()).find(item=>item.name==='umb_studio_session');assert(cookieValue);const cookie=`${cookieValue.name}=${cookieValue.value}`,writeHeaders={origin:studioOrigin,cookie,'content-type':'application/json'};
    const initial=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;
    const saved=await fetch(`${api}/draft`,{method:'POST',headers:writeHeaders,body:JSON.stringify({project_id:config.project.id,base_revision:initial.source_revision,draft_revision:initial.draft_revision,changes:[{path:'knowledge/workflows/accounting-entry.yaml',content:workflow},{path:'knowledge/workflows/unsafe-navigation.yaml',content:navigationWorkflow}]})});assert.equal(saved.status,200,await saved.text());
    const draft=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;assert.equal(draft.draft_revision!==null,true);assert.equal(draft.validation.valid,true,JSON.stringify(draft.validation));assert.equal(draft.source_paths.includes('knowledge/workflows/accounting-entry.yaml'),false,'the new workflow exists only in the saved Studio draft');
    await studioPage.reload();await studioPage.getByRole('heading',{name:'Flows',exact:true}).waitFor();
    await studioPage.locator('.flow-link').filter({hasText:'accounting-entry'}).click();
    await studioPage.getByRole('link',{name:'Recording',exact:true}).click();
    const recorder=studioPage.locator('umb-flow-recording');await recorder.getByRole('button',{name:'Test saved draft',exact:true}).waitFor();
    await recorder.getByRole('button',{name:'Test saved draft',exact:true}).click();
    const directTestPanel=studioPage.locator('umb-flow-test');await directTestPanel.getByRole('button',{name:'Review test plan'}).waitFor();
    assert.equal(await directTestPanel.locator('#test-flow-choice').inputValue(),'accounting-entry');
    assert.equal(await directTestPanel.getByRole('button',{name:'Review test plan'}).isDisabled(),true,'the Recording shortcut only opens Test flow; a test preview still needs an approved dedicated browser');
    await studioPage.getByRole('link',{name:'Flows',exact:true}).click();await studioPage.getByRole('heading',{name:'Flows',exact:true}).waitFor();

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
    // The environment editor works with disabled QA and a saved unpublished draft.
    await panel.getByRole('button',{name:'Add environment',exact:true}).click();
    await panel.getByLabel('Environment ID',{exact:true}).fill('standalone-fixture');
    await panel.getByLabel('Base URL',{exact:true}).fill(`${origin}/home`);
    const saveSettings=panel.getByRole('button',{name:'Save environment',exact:true});
    const invalidSave=studioPage.waitForResponse(r=>r.url()===`${api}/flow-test/environments`&&r.request().method()==='POST');
    await saveSettings.click();assert.equal((await invalidSave).status(),400);
    await panel.getByLabel('I confirm this environment uses safe test data.').check();
    const validSave=studioPage.waitForResponse(r=>r.url()===`${api}/flow-test/environments`&&r.request().method()==='POST');
    await saveSettings.click();assert.equal((await validSave).status(),200);
    await panel.locator('#test-env-choice option[value="standalone-fixture"]').waitFor({state:'attached'});
    await panel.getByRole('dialog').waitFor({state:'hidden'});
    assert.equal(await panel.getByText('Safe test data confirmed',{exact:true}).isVisible(),true);
    assert.notEqual(await panel.locator('#test-env-choice').inputValue(),'','the selected environment is reflected in the actual native picker');
    const screenshotDir=process.env.UMB_STUDIO_FLOW_TEST_SCREENSHOT_DIR;
    await studioPage.setViewportSize({width:1440,height:1000});
    if(screenshotDir){await mkdir(screenshotDir,{recursive:true});await studioPage.screenshot({path:path.join(screenshotDir,'environments-desktop.png'),fullPage:true});}
    await studioPage.setViewportSize({width:390,height:844});assert.equal(await studioPage.evaluate(()=>document.documentElement.scrollWidth),390,'environment list fits narrow viewport');
    if(screenshotDir)await studioPage.screenshot({path:path.join(screenshotDir,'environments-mobile.png'),fullPage:true});
    await studioPage.setViewportSize({width:1440,height:1000});
    await panel.getByRole('button',{name:'Edit standalone-fixture',exact:true}).click();
    if(screenshotDir)await studioPage.screenshot({path:path.join(screenshotDir,'environment-edit-desktop.png'),fullPage:true});
    const dialog=panel.getByRole('dialog');
    await studioPage.setViewportSize({width:390,height:844});assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true,'environment editor inputs fit its narrow dialog');
    if(screenshotDir)await studioPage.screenshot({path:path.join(screenshotDir,'environment-edit-mobile.png'),fullPage:true});
    await studioPage.setViewportSize({width:1440,height:1000});
    await panel.getByLabel('Base URL',{exact:true}).fill(`${origin}/home?fixture=2`);
    assert.equal(await panel.getByLabel('I confirm this environment uses safe test data.').isChecked(),false,'an edited target requires fresh confirmation');
    await panel.getByRole('button',{name:'Cancel',exact:true}).click();
    await panel.getByRole('button',{name:'Edit standalone-fixture',exact:true}).waitFor();
    const configured=await(await fetch(`${api}/flow-test/environments?project_id=${config.project.id}`,{headers:{cookie}})).json() as any;
    assert.equal(configured.configured_environments[0].id,'standalone-fixture');
    assert.equal((await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any).draft_revision,draft.draft_revision,'environment configuration never changes the saved draft');
    const headers={...writeHeaders};
    const settings={project_id:config.project.id,configuration_revision:configured.configuration_revision,environments:[{id:'invalid-target',base_url:'https://unapproved.example.test',classification:'test',safe_test_data:true}]};
    assert.equal((await fetch(`${api}/flow-test/environments`,{method:'POST',headers,body:JSON.stringify(settings)})).status,422);
    assert.equal((await fetch(`${api}/flow-test/environments`,{method:'POST',headers:{...headers,origin:'http://evil.invalid'},body:JSON.stringify(settings)})).status,403);
    const standalonePreview=await fetch(`${api}/flow-test/preview`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,workflow_id:'accounting-entry',source_revision:draft.source_revision,draft_revision:draft.draft_revision,environment_id:'standalone-fixture'})});assert.equal(standalonePreview.status,200);const removedPreview=await standalonePreview.json() as any;
    // Delete the last environment through Studio, then prove the old preview cannot run.
    studioPage.once('dialog',dialog=>void dialog.accept());
    const removedSave=studioPage.waitForResponse(r=>r.url()===`${api}/flow-test/environments`&&r.request().method()==='POST');
    await panel.getByRole('button',{name:'Delete standalone-fixture',exact:true}).click();assert.equal((await removedSave).status(),200);
    await panel.locator('#test-env-choice option[value="standalone-fixture"]').waitFor({state:'detached'});
    assert.equal((await fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:removedPreview.preview_id,confirmed:true,confirm_mutations:true,inputs:{amount:'FIXTURE'}})})).status,409);
    assert.equal(entries,0);assert.equal(sentinels,0);
    await panel.locator('#test-env-choice').selectOption('local-fixture');

    const deniedOrigin=await fetch(`${api}/flow-test/preview`,{method:'POST',headers:{...headers,origin:'http://evil.invalid'},body:JSON.stringify({project_id:config.project.id,workflow_id:'accounting-entry',source_revision:draft.source_revision,draft_revision:draft.draft_revision,environment_id:'local-fixture'})});assert.equal(deniedOrigin.status,403,'preview writes require Studio same-origin authorization');
    const unapproved=await fetch(`${api}/flow-test/preview`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,workflow_id:'accounting-entry',source_revision:draft.source_revision,draft_revision:draft.draft_revision,environment_id:'unapproved-fixture'})});assert.equal(unapproved.status,409,'the environment origin must be allowlisted for the selected project');

    const flowYaml=await readFile(path.join(knowledgeRoot,'workflows','accounting-entry.yaml')).catch(()=>Buffer.from(''));
    assert.equal(flowYaml.length,0,'the flow remains unpublished in project knowledge');
    await dedicatedBrowser.page.getByRole('button',{name:'Reorder sections'}).click();
    const order=await dedicatedBrowser.page.locator('main > section').evaluateAll(els=>els.map(element=>element.getAttribute('aria-label')));assert.deepEqual(order.slice(0,2),['Operations','Accounting'],'the synthetic fixture sections were reordered before the run');

    const flowChoice=panel.locator('#test-flow-choice');assert.equal(await flowChoice.inputValue(),'accounting-entry',`the Flows toolbar button opens testing for the current flow; options=${await flowChoice.evaluate(element=>element.outerHTML)}; title=${await studioPage.locator('.flow-title').innerText()}`);await panel.locator('#test-env-choice').selectOption('local-fixture');const previewButton=panel.getByRole('button',{name:'Review test plan'});assert.equal(await previewButton.isEnabled(),true,await panel.innerText());const previewResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/preview`&&response.request().method()==='POST');
    await previewButton.click();const previewResponse=await previewResponsePromise,preview=await previewResponse.json() as any;assert.equal(previewResponse.status(),200);assert.equal(preview.project_id,config.project.id);assert.equal(preview.workflow_id,'accounting-entry');assert.equal(preview.draft_revision,draft.draft_revision);assert.equal(preview.environment.origin,origin);assert.equal(preview.run_performs_actions,true);assert.equal(preview.steps.length,4);assert.equal(preview.inputs[0].name,'amount');assert.equal(JSON.stringify(preview).includes('ACCOUNTING_FIXTURE_VALUE_42'),false);
    await panel.getByText(draft.draft_revision,{exact:true}).waitFor();assert.equal(preview.whole_run_available,true,'the exact linear fixture is eligible for one reviewed whole-flow confirmation');await panel.getByRole('button',{name:'Run whole flow'}).waitFor();
    const missingMutationConfirmation=await fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:preview.preview_id,confirmed:true,inputs:{amount:'ACCOUNTING_FIXTURE_VALUE_42'}})});assert.equal(missingMutationConfirmation.status,409,'mutation-capable runs require explicit confirmation before any action');
    assert.equal(preview.steps[0].usesInput,true,'the entered fixture value is tied to a declared flow input');await panel.locator('#flow-input-amount').fill('ACCOUNTING_FIXTURE_VALUE_42');await panel.getByLabel(/I reviewed this plan/).check();
    const runResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/run`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Run whole flow',exact:true}).click();const runResponse=await runResponsePromise;assert.equal(runResponse.status(),202);const launched=await runResponse.json() as any;
    const firstFinished=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${launched.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.status==='passed'?value:undefined;},'The approved draft did not finish successfully');
    assert.equal(firstFinished.failed_step_id,undefined);assert.equal(entries,1);assert.equal(sentinels,1);assert.equal(lastAmount,'ACCOUNTING_FIXTURE_VALUE_42');
    const firstStatusJson=JSON.stringify(firstFinished);assert.equal(firstStatusJson.includes('ACCOUNTING_FIXTURE_VALUE_42'),false,'run status never returns manually entered fixture input');assert.equal(firstStatusJson.includes('capture'),false,'the test run returns no screenshot, snapshot, or captured page data');
    assert.equal(JSON.stringify(agentBrowser.actionSequence(100)).includes('ACCOUNTING_FIXTURE_VALUE_42'),false,'the agent MCP browser was not used for the flow test');assert.equal(JSON.stringify(dedicatedBrowser.actionSequence(100)),dedicatedHistoryBefore,'test-run inputs and actions are not added to the dedicated browser history');assert.equal(new URL(agentBrowser.page.url()).pathname,'/home');
    assert.equal((await fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:preview.preview_id,confirmed:true,confirm_mutations:true,inputs:{amount:'ACCOUNTING_FIXTURE_VALUE_42'}})})).status,409,'a completed preview cannot be repeated');
    assert.equal((store.currentYamlWorkflow('accounting-entry') as any)?.id,undefined,'the unpublished flow is absent from the active knowledge graph');
    assert.equal(await readFile(path.join(knowledgeRoot,'home.yaml'),'utf8'),publishedBefore,'running the draft left published knowledge unchanged');
    const previewAgain=async()=>{const responsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/preview`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Preview again',exact:true}).click();const response=await responsePromise;assert.equal(response.status(),200,await response.text());await panel.locator('#flow-input-amount').waitFor();return await response.json() as any;};

    // Hold the first run after its synchronous reservation, then replace its preview.
    // A second preview cannot run, recording cannot start, and the stale first plan cannot execute.
    const gatedPreview=await previewAgain(),gate=preparationGate();pendingPreparationGate=gate;
    const gatedRunRequest=fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:gatedPreview.preview_id,confirmed:true,mode:'whole',confirm_mutations:true,inputs:{amount:'ACCOUNTING_FIXTURE_VALUE_42'}})});
    await gate.started;
    const replacementPreview=await previewAgain();assert.notEqual(replacementPreview.preview_id,gatedPreview.preview_id);
    const concurrentRun=await fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:replacementPreview.preview_id,confirmed:true,mode:'whole',confirm_mutations:true,inputs:{amount:'ACCOUNTING_FIXTURE_VALUE_42'}})});assert.equal(concurrentRun.status,409,'a distinct preview cannot reserve a second run while preparation is pending');
    const recordingView=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any,operatorTab=recordingView.browser_sessions.find((item:any)=>item.operator_owned);assert(operatorTab);
    const concurrentRecording=await fetch(`${api}/flow-recording/start`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,browser_session_id:operatorTab.browser_session_id,flow_name:'Concurrent synthetic recording'})});assert.equal(concurrentRecording.status,409,'recording cannot take ownership during flow-test preparation');
    gate.release();const staleGatedRun=await gatedRunRequest;assert.equal(staleGatedRun.status,409,'replacing the preview invalidates the reserved run before execution');assert.equal(entries,1);assert.equal(sentinels,1);
    const afterGate=await staleGatedRun.json() as any;assert.equal(afterGate.error,'test_context_changed');

    await dedicatedBrowser.page.getByRole('button',{name:'Duplicate Accounting section'}).click();
    await previewAgain();
    await panel.locator('#flow-input-amount').fill('ACCOUNTING_FIXTURE_VALUE_42');await panel.getByLabel(/I reviewed this plan/).check();
    const runButton=panel.getByRole('button',{name:'Run whole flow'});await until(async()=>await runButton.isEnabled()?true:undefined,'The reviewed whole-flow action did not become available after the required input and explicit confirmation.');
    const secondRunResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/run`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Run whole flow',exact:true}).click();const secondRunResponse=await secondRunResponsePromise;assert.equal(secondRunResponse.status(),202);const secondRun=await secondRunResponse.json() as any;
    const failed=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${secondRun.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.status==='failed'?value:undefined;},'The duplicated Accounting scope did not stop on its first ambiguous target');
    assert.equal(failed.failed_step_id,'fill-amount');assert.equal(failed.error_code,'target_invalid');assert.equal(failed.step_attempts.some((attempt:any)=>attempt.stepId==='sentinel'),false);assert.equal(entries,1);assert.equal(sentinels,1,'the later synthetic sentinel action did not run');assert.deepEqual(failed.locator_suggestions,[],'the unscoped ambiguous target offers no guessed locator');
    assert.equal(JSON.stringify(failed).includes('ACCOUNTING_FIXTURE_VALUE_42'),false);assert.equal(JSON.stringify(failed).includes('snapshot'),false);
    await dedicatedBrowser.page.goto(`${foreignOrigin}/`);
    const wrongOrigin=await fetch(`${api}/flow-test/preview`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,workflow_id:'accounting-entry',source_revision:draft.source_revision,draft_revision:draft.draft_revision,environment_id:'local-fixture'})});assert.equal(wrongOrigin.status,409,'preview refuses an unapproved current browser origin');
    await dedicatedBrowser.page.goto(`${origin}/home`);
    await panel.locator('#test-flow-choice').selectOption('unsafe-navigation');const navPreviewPromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/preview`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Review test plan',exact:true}).click();const navPreviewResponse=await navPreviewPromise,navPreview=await navPreviewResponse.json() as any;assert.equal(navPreviewResponse.status(),200);assert.equal(navPreview.whole_run_available,true);assert.equal(navPreview.steps[0].stepId,'external-redirect');await panel.getByRole('button',{name:'Run whole flow'}).waitFor();
    await panel.getByLabel(/I reviewed this plan/).check();const foreignBaseline=foreignHits;
    const navRunResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/run`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Run whole flow',exact:true}).click();const navRunResponse=await navRunResponsePromise;assert.equal(navRunResponse.status(),202);const navRun=await navRunResponse.json() as any;
    const navTerminal=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${navRun.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.status==='running'?undefined:value;},`The navigation run did not finish (foreign requests=${foreignHits-foreignBaseline}, sentinel actions=${sentinels-1}).`,5000);assert.equal(navTerminal.status,'failed',JSON.stringify({status:navTerminal.status,code:navTerminal.error_code,failedStep:navTerminal.failed_step_id,foreignRequests:foreignHits-foreignBaseline,sentinels:sentinels-1,attempts:navTerminal.step_attempts}));assert.equal(navTerminal.failed_step_id,'external-redirect');assert.equal(navTerminal.error_code,'navigation_denied');assert.equal(navTerminal.step_attempts.some((attempt:any)=>attempt.stepId==='sentinel-after-navigation'),false);assert.equal(foreignHits,foreignBaseline,'the rejected redirect sent no request to the foreign synthetic origin');assert.equal(sentinels,1,'the step after the rejected navigation did not run');assert.equal(new URL(dedicatedBrowser.page.url()).origin,origin);
    await panel.locator('#test-flow-choice').selectOption('accounting-entry');await panel.getByRole('button',{name:'Review test plan'}).waitFor();const cancelPreviewPromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/preview`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Review test plan'}).click();const cancelPreviewResponse=await cancelPreviewPromise;assert.equal(cancelPreviewResponse.status(),200);await panel.locator('#flow-input-amount').waitFor();
    await panel.getByLabel(/Pause before each action/).check();await panel.locator('#flow-input-amount').fill('ACCOUNTING_FIXTURE_VALUE_42');await panel.getByLabel(/I reviewed this plan/).check();
    const stopResponsePromise=studioPage.waitForResponse(response=>response.url()===`${api}/flow-test/run`&&response.request().method()==='POST');await panel.getByRole('button',{name:'Run with step confirmations',exact:true}).click();const stopResponse=await stopResponsePromise,stopRun=await stopResponse.json() as any;
    await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${stopRun.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.pending_confirmation?.step_id==='fill-amount'?value.pending_confirmation:undefined;},'The cancellable test did not pause before its first action');
    await panel.getByRole('button',{name:'Stop test',exact:true}).click();
    const stopped=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${stopRun.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.status==='interrupted'?value:undefined;},'Stop did not interrupt the flow before its first action');
    assert.equal(stopped.step_attempts.some((attempt:any)=>attempt.stepId==='fill-amount'&&attempt.status==='passed'),false);assert.equal(entries,1);assert.equal(sentinels,1,'cancelling before confirmation did not resume or repeat the sentinel');
    await panel.getByRole('heading',{name:'Test stopped',exact:true}).waitFor();

    const publishStatus=await(await fetch(`${api}/draft/status`,{headers:{cookie}})).json() as any;assert.equal(publishStatus.draft_revision,draft.draft_revision,'testing did not alter the saved draft revision');assert.equal(publishStatus.knowledge_apply,'pending_publish');
    assert.equal(await readFile(path.join(knowledgeRoot,'home.yaml'),'utf8'),publishedBefore);assert.equal(await readdir(path.join(projectRoot,'artifacts')).then(files=>files.length).catch(()=>0),0,'failure handling created no screenshot or snapshot artifact');
    // Closing the dedicated browser while a run is preparing invalidates its reservation.
    const beforeClose=await previewAgain(),closeGate=preparationGate();pendingPreparationGate=closeGate;
    const closeGateRun=fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:beforeClose.preview_id,confirmed:true,mode:'whole',confirm_mutations:true,inputs:{amount:'ACCOUNTING_FIXTURE_VALUE_42'}})});await closeGate.started;
    const browserClose=await fetch(`${api}/flow-recording/browser-session/close`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id})});assert.equal(browserClose.status,200);
    closeGate.release();const closedBrowserRun=await closeGateRun;assert.equal(closedBrowserRun.status,409);assert.equal((await closedBrowserRun.json() as any).error,'test_context_changed');assert.equal(entries,1);assert.equal(sentinels,1,'closing the dedicated browser during preparation did not start a test action');
    // Discard only the synthetic draft and test the published flow through the real Studio entry point.
    const discard=await fetch(`${api}/draft/discard`,{method:'POST',headers,body:'{}'});assert.equal(discard.status,200,await discard.text());
    const published=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;assert.equal(published.draft_revision,null);assert.equal(published.validation.valid,true);
    await studioPage.reload();await studioPage.getByRole('link',{name:'Test flow',exact:true}).waitFor();
    await studioPage.getByRole('button',{name:'Open project browser',exact:true}).click();await studioPage.getByText(/Project browser is open/).waitFor();
    await studioPage.getByRole('link',{name:'Test flow',exact:true}).click();
    await panel.getByRole('button',{name:'Review test plan',exact:true}).waitFor();
    await until(async()=>{const response=await fetch(`${api}/flow-test/environments?project_id=${config.project.id}`,{headers:{cookie}}),value=await response.json() as any;return value.environments?.find((env:any)=>env.id==='local-fixture'&&env.browser_ready)?value:undefined;},'Published test browser did not become ready');
    await panel.locator('#test-flow-choice').selectOption('published-fixture');await panel.locator('#test-env-choice').selectOption('local-fixture');
    await until(async()=>await panel.getByRole('button',{name:'Review test plan',exact:true}).isEnabled()?true:undefined,`Published workflow without a draft must be testable: ${await panel.innerText()}`);
    const publishedPreviewResponse=studioPage.waitForResponse(r=>r.url()===`${api}/flow-test/preview`&&r.request().method()==='POST');
    await panel.getByRole('button',{name:'Review test plan',exact:true}).click();const publishedPreview=await publishedPreviewResponse;assert.equal(publishedPreview.status(),200);const publishedPlan=await publishedPreview.json() as any;
    assert.equal(publishedPlan.source_kind,'published');assert.equal(publishedPlan.draft_revision,null);assert.equal(publishedPlan.source_revision,published.source_revision);assert.equal(publishedPlan.has_mutations,false);
    const publishedRunResponse=studioPage.waitForResponse(r=>r.url()===`${api}/flow-test/run`&&r.request().method()==='POST');
    await panel.getByRole('button',{name:publishedPlan.whole_run_available?'Run whole flow':'Run test',exact:true}).click();const pubRun=await publishedRunResponse;assert.equal(pubRun.status(),202);const pubRunInfo=await pubRun.json() as any;
    const pubStatus=await until(async()=>{const response=await fetch(`${api}/flow-test/status?project_id=${config.project.id}&run_id=${pubRunInfo.run_id}`,{headers:{cookie}});const value=await response.json() as any;return value.status==='running'?undefined:value;},'Published workflow did not finish');
    assert.equal(pubStatus.status,'passed',JSON.stringify(pubStatus));assert.equal(pubStatus.source_kind,'published');assert.equal(pubStatus.source_revision,published.source_revision);assert.equal(entries,1);assert.equal(sentinels,1);
    assert.equal(await readFile(path.join(knowledgeRoot,'workflows','published-fixture.yaml'),'utf8'),publishedWorkflow);
    // A new draft after reviewing a published plan must invalidate it before any action.
    const stalePubResponse=await fetch(`${api}/flow-test/preview`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,workflow_id:'published-fixture',source_revision:published.source_revision,draft_revision:null,environment_id:'local-fixture'})});assert.equal(stalePubResponse.status,200);const stalePub=await stalePubResponse.json() as any;
    const newDraftResponse=await fetch(`${api}/draft`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,base_revision:published.source_revision,draft_revision:null,changes:[{path:'knowledge/workflows/published-fixture.yaml',content:publishedWorkflow.replace('Read the published synthetic page','Changed draft name')}]})});assert.equal(newDraftResponse.status,200,await newDraftResponse.text());
    const blockedPublishedRun=await fetch(`${api}/flow-test/run`,{method:'POST',headers,body:JSON.stringify({project_id:config.project.id,preview_id:stalePub.preview_id,confirmed:true})});assert.equal(blockedPublishedRun.status,409);
    assert.equal(entries,1);assert.equal(sentinels,1);
    const screenshots=process.env.UMB_STUDIO_FLOW_TEST_SCREENSHOT_DIR;if(screenshots){await mkdir(screenshots,{recursive:true});await studioPage.setViewportSize({width:1440,height:1000});await studioPage.screenshot({path:path.join(screenshots,'test-flow-desktop.png'),fullPage:true});await studioPage.setViewportSize({width:390,height:844});assert.equal(await studioPage.evaluate(()=>document.documentElement.scrollWidth),390);await studioPage.screenshot({path:path.join(screenshots,'test-flow-mobile.png'),fullPage:true});}
  }finally{
    if(client)await client.close().catch(()=>{});if(transport)await transport.close().catch(()=>{});await uiBrowser?.close().catch(()=>{});await stopServer?.().catch(()=>{});store?.close();for(const browser of browsers)await browser.close().catch(()=>{});await close(app);await close(foreign);if(priorToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=priorToken;await rm(root,{recursive:true,force:true});
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// Use the built class here so Chromium receives the same self-contained evaluator
// that users run; tsx annotates local test functions with a helper unavailable in-page.
import { BrowserController } from '../dist/src/browser/controller.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../dist/src/memory/store.js';
import { serve } from '../dist/src/mcp/server.js';
import { chromium } from 'playwright';
import { parse } from 'yaml';
import type { Config } from '../src/config/config.js';
import { buildDiscoveredScreen, type RawChoiceGroup } from '../src/studio/discovery.js';

const listen=async(server:Server)=>{server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as {port:number}).port;};
const close=async(server:Server)=>{if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));};

test('discovery normalizes routes, safe locators, choices, and page-derived text before draft handoff',()=>{
  const screen=buildDiscoveredScreen({
    url:'https://fixture.example/reset/AB12?token=query-secret#access_token=fragment-secret',revision:8,truncated:false,
    elements:[
      {umbId:'radio-grouped',selector:'',type:'radio',role:'radio',accessibleName:'Credit',state:{visible:true,enabled:true}},
      {umbId:'radio-unrelated',selector:'',type:'radio',role:'radio',accessibleName:'Credit',state:{visible:true,enabled:true}},
      {umbId:'safe',selector:'getByRole("button", { name: "Continue", exact: true })',type:'button',role:'button',accessibleName:'Continue',state:{visible:true,enabled:false}},
      {umbId:'secret',selector:'',type:'input',role:'textbox',inputType:'password',accessibleName:'Password'},
      {umbId:'unlabeled',selector:'',type:'input',role:'textbox',accessibleName:'api_token-value-sentinel'},
    ],
    choices:[{kind:'radio',label:'Invoice type',locator:{by:'role',role:'group',name:'Invoice type',exact:true},member_ids:['radio-grouped'],options:[{label:'Credit',value:'credit',selected:true,disabled:false},{label:'Debit',value:'opaque-account-sentinel',selected:false,disabled:false}],complete:true,visible:true,enabled:true,unique:true} as RawChoiceGroup],
  });
  assert.equal(screen.route,'/reset/:segment');
  const accountRoute=buildDiscoveredScreen({url:'https://fixture.example/customers/Michael?selectedAccount=private',revision:1,elements:[]});assert.equal(accountRoute.route,'/customers/:segment','record names stay out of generalized route templates');
  assert(!JSON.stringify(screen).includes('query-secret'));
  assert(!JSON.stringify(screen).includes('fragment-secret'));
  assert(!JSON.stringify(screen).includes('opaque-account-sentinel'));
  assert(!JSON.stringify(screen).includes('api_token-value-sentinel'));
  assert(!screen.controls.some(control=>control.label==='Password'));
  const grouped=screen.controls.find(control=>control.label==='Invoice type');
  assert(grouped);
  assert.deepEqual(grouped.options?.map(option=>option.value),['credit',undefined]);
  const remainingRadios=screen.controls.filter(control=>control.label==='Credit');
  assert.equal(remainingRadios.length,1,'only radios belonging to the enumerated group are suppressed');
  assert.equal(remainingRadios[0]?.locator_review_required,true,'ambiguous exact locators need operator mapping');
  const button=screen.controls.find(control=>control.label==='Continue');
  assert.equal(button?.enabled,false);
  assert.equal(screen.partial,true,'generalized routes and skipped/ambiguous controls stay visible as partial coverage');
  const again=buildDiscoveredScreen({url:'https://fixture.example/reset/ZZ99?noise=other',revision:99,elements:[{umbId:'safe',selector:'getByRole("button", { name: "Continue", exact: true })',type:'button',role:'button',accessibleName:'Continue'}]});
  assert.equal(again.id,screen.id,'same route template yields a stable screen id');
  assert.equal(again.controls[0]?.id,button?.id,'same locator yields a stable control id across rescans');
});

test('opted-in exact discovery uses only the pathname and keeps distinct business routes',()=>{
  const input={revision:1,elements:[],exactPath:true};
  const finance=buildDiscoveredScreen({...input,url:'https://fixture.example/finances/accounting?secret=query-value#fragment-value'});
  const config=buildDiscoveredScreen({...input,url:'https://fixture.example/finances/configuration/accounting'});
  assert.equal(finance.route,'/finances/accounting');
  assert.equal(config.route,'/finances/configuration/accounting');
  assert.notEqual(finance.id,config.id);
  assert.doesNotMatch(JSON.stringify(finance),/query-value|fragment-value/);
  assert.equal(buildDiscoveredScreen({...input,url:'https://fixture.example//example.net/x'}).partial,true);
});

test('passive discovery observes only safe visible controls in the current main-frame fixture', {timeout:60000}, async()=>{
  const passwordSentinel='do-not-export-password-9fa';
  const fixture=createServer((request,response)=>{
    const pathname=new URL(request.url??'/', 'http://fixture.invalid').pathname;
    if(pathname==='/billing'){
      response.writeHead(200,{'content-type':'text/html'}).end('<title>Billing</title><main><h1>Billing</h1><a href="/home">Back home</a><button type="button">Review invoice</button></main>');return;
    }
    if(pathname==='/frame'){
      response.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><title>Fixture frame</title><button>Frame-only control</button>');return;
    }
    response.writeHead(200,{'content-type':'text/html'}).end(`<!doctype html><title>Fixture</title><main><h1>Invoice</h1><label for="customer">Customer</label><input id="customer" value="${passwordSentinel}"><label for="password">Password</label><input id="password" type="password" value="${passwordSentinel}"><input type="hidden" value="hidden-${passwordSentinel}"><span id="hidden-label" hidden>hidden-label-secret-sentinel</span><input aria-labelledby="hidden-label"><label for="kind">Invoice type</label><select id="kind"><option value="credit" selected>Credit invoice</option><option value="opaque-customer-id">Debit invoice</option><optgroup hidden label="Private"><option value="hidden-value">Hidden option</option></optgroup><option disabled value="disabled">Disabled</option></select><fieldset><legend>Payment type</legend><label><input type="radio" name="payment" value="credit" checked>Credit payment</label><label><input type="radio" name="payment" value="debit">Debit payment</label></fieldset><div role="radiogroup" aria-label="Delivery method"><div role="radio" aria-label="Email delivery" aria-checked="true">Email delivery</div><div role="radio" aria-label="Postal delivery" aria-checked="false">Postal delivery</div></div><div role="combobox" aria-label="Currency" aria-controls="currency-options" style="width:120px;height:20px"></div><ul role="listbox" id="currency-options"><li role="option" aria-label="South African rand" aria-selected="true">South African rand</li><li role="option" aria-label="US dollar" aria-selected="false">US dollar</li></ul><label><input id="other-radio" type="radio" name="other">Credit payment</label><button type="button" id="count" onclick="window.clicked=(window.clicked||0)+1">Continue<span hidden>hidden-button-secret-sentinel</span></button><div role="gridcell">hidden-content-secret-sentinel</div><div id="private"><button>Redacted action</button></div><button hidden>Hidden action</button><iframe src="/frame"></iframe><nav aria-label="Finances"><button data-fixture="direct">Accounting</button><section aria-label="Configuration"><button data-fixture="nested">Accounting</button></section></nav><script>window.clicked=0;</script>`);
  });
  const port=await listen(fixture),base=`http://127.0.0.1:${port}`,config={project:{base_url:base},browser:{headless:true,viewport:{width:900,height:700},allowed_origins:[],snapshot:{redact_selectors:['#private']}}} as Config,browser=new BrowserController(config);
  try{
    await browser.start();await browser.navigate('/reset/AB12?token=query-secret#access_token=fragment-secret','load');
    const first=await browser.discoverySnapshot(),firstJson=JSON.stringify(first),screen=buildDiscoveredScreen({url:first.url,revision:first.revision,elements:first.elements,choices:first.choices as RawChoiceGroup[],truncated:first.truncated,unsupported:first.unsupported});
    assert.equal(new URL(first.url).search,'');assert.equal(new URL(first.url).hash,'');
    for(const secret of [passwordSentinel,'hidden-'+passwordSentinel,'query-secret','fragment-secret','opaque-customer-id','hidden-value','hidden-label-secret-sentinel','hidden-button-secret-sentinel','hidden-content-secret-sentinel','Redacted action','Hidden action','Frame-only control'])assert.equal(firstJson.includes(secret),false,`discovery leaked ${secret}`);
    assert.equal('snapshotId' in first,false);assert.equal('nextCursor' in first,false,'discovery does not create an MCP snapshot cursor');
    const customer=screen.controls.find(control=>control.label==='Customer');assert(customer);assert.equal(JSON.stringify(customer).includes(passwordSentinel),false);
    assert(!screen.controls.some(control=>control.label==='Password'));
    const select=screen.controls.find(control=>control.label==='Invoice type');assert(select);assert.equal(select.visible,true);assert.equal(select.enabled,true);assert.deepEqual(select.options?.map(option=>[option.label,option.value,option.disabled]),[['Credit invoice','credit',false],['Debit invoice',undefined,false],['Disabled','disabled',true]]);assert.equal(select.options?.[0]?.selected,true);
    const payment=screen.controls.find(control=>control.label==='Payment type');assert(payment);assert.equal(payment.enabled,true);assert.equal(payment.options?.length,2);assert(payment.options?.some(option=>option.selected));
    const customRadio=screen.controls.find(control=>control.label==='Delivery method');assert(customRadio);assert.equal(customRadio.options?.length,2);assert(customRadio.options?.some(option=>option.selected));
    const customSelect=screen.controls.find(control=>control.label==='Currency');assert(customSelect,JSON.stringify(screen.controls.map(control=>({label:control.label,type:control.type,role:control.role}))));assert.equal(customSelect.options?.length,2);assert(customSelect.options?.some(option=>option.selected));assert.equal(screen.unsupported,2,'unsupported and sensitive visible controls are flagged without reading their content');
    assert(screen.controls.some(control=>control.label==='Credit payment'),'an unrelated labelled radio is not discarded because a separate radio group exists');
    assert(screen.controls.some(control=>control.label==='Continue'));
    const accounting=screen.controls.filter(control=>control.label==='Accounting');
    assert.equal(accounting.length,2);
    const direct=accounting.find(control=>control.hierarchy?.join('/')==='Finances');
    const nested=accounting.find(control=>control.hierarchy?.join('/')==='Finances/Configuration');
    assert(direct&&nested);
    assert.notEqual(direct.id,nested.id);
    for(const [entry,fixtureId] of [[direct,'direct'],[nested,'nested']] as const){
      assert.equal(entry.locator.by,'css');assert.equal(entry.locator_review_required,false);
      assert.equal(await browser.page.locator(entry.locator.value!).getAttribute('data-fixture'),fixtureId);
    }
    assert.equal(await browser.page.evaluate(()=>window.clicked),0,'observation did not invoke the button');
    const repeat=buildDiscoveredScreen({url:first.url,revision:first.revision,elements:first.elements,choices:first.choices as RawChoiceGroup[],truncated:first.truncated,unsupported:first.unsupported});assert.equal(repeat.id,screen.id);assert.deepEqual(repeat.controls.map(item=>item.id),screen.controls.map(item=>item.id),'rescanning a stable screen preserves control IDs');
    await browser.navigate('/billing','domcontentloaded');
    const billing=await browser.discoverySnapshot(),billingScreen=buildDiscoveredScreen({url:billing.url,revision:billing.revision,elements:billing.elements,choices:billing.choices as RawChoiceGroup[],truncated:billing.truncated});
    assert.equal(billingScreen.route,'/billing');assert(billingScreen.controls.some(control=>control.label==='Review invoice'));
    assert.notEqual(billingScreen.id,screen.id,'operator navigation to another fixture screen produces a separate screen');
  }finally{await browser.close();await close(fixture);}
});

test('Studio discovery lifecycle pins the selected MCP tab and only retains reviewed-safe observations', {timeout:90000}, async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-studio-discovery-'));
  const app=createServer((request,response)=>response.writeHead(200,{'content-type':'text/html'}).end(`<!doctype html><title>Local test application</title><main><h1>Home</h1><label for="invoice">Invoice type</label><select id="invoice" data-testid="invoice-type"><option value="credit" data-testid="invoice-credit" selected>Credit invoice</option><option value="debit" data-testid="invoice-debit">Debit invoice</option><option value="private-customer-id">Other account</option></select><a href="/billing">Billing</a><button type="button" id="safe-action">Review</button><input type="password" value="apiSecretSentinel" autocomplete="current-password"></main>${request.url?.startsWith('/dashboard')?Array.from({length:260},(_,index)=>`<button>Menu ${String(index+1).padStart(3,'0')}</button>`).join(''):''}`));
  const appPort=await listen(app),origin=`http://127.0.0.1:${appPort}`,probe=createServer(),mcpPort=await listen(probe);await close(probe);
  const tokenEnv=`UMB_STUDIO_DISCOVERY_TOKEN_${process.pid}_${Date.now()}`,priorToken=process.env[tokenEnv],token=`local-test-${Date.now()}`,operatorCode='local-studio-operator';process.env[tokenEnv]=token;
  const projectRoot=path.join(root,'project'),knowledgeRoot=path.join(projectRoot,'knowledge'),database=path.join(projectRoot,'.umb','memory.sqlite'),configPath=path.join(projectRoot,'umb.config.yaml'),existingScreenPath=path.join(knowledgeRoot,'screens','legacy-billing.yaml'),existingScreenYaml=`schema_version: 1\nkind: screen\nid: legacy-billing\nname: Billing\nroute: /billing\nelements:\n  - id: invoice-kind\n    description: Canonical invoice type\n    locator: {by: role, role: combobox, name: Invoice type, exact: true}\nactions: []\n`,workflowPath=path.join(knowledgeRoot,'workflows','invoice-choice.yaml');await mkdir(knowledgeRoot,{recursive:true});await mkdir(path.dirname(database),{recursive:true});await mkdir(path.dirname(existingScreenPath),{recursive:true});await mkdir(path.dirname(workflowPath),{recursive:true});await writeFile(path.join(knowledgeRoot,'application.yaml'),`schema_version: 1\nkind: application\nid: fixture-app\nname: Fixture app\nbase_url: ${origin}\n`);await writeFile(existingScreenPath,existingScreenYaml);await writeFile(workflowPath,`schema_version: 1\nkind: workflow\nid: invoice-choice\nname: Invoice choice\ncontrol_flow: {start: invoice-choice}\nsteps:\n  - id: invoice-choice\n    action: select\n    label: Invoice type\n    target: {by: role, role: combobox, name: Invoice type}\n    value: credit\n    next: shared-continuation\n  - id: shared-continuation\n    action: assert\n    condition: visible\n    target: {by: role, role: combobox, name: Invoice type}\n`);
  const config={version:1,project:{id:'demo',name:'Demo fixture',base_url:origin},server:{host:'127.0.0.1',port:mcpPort,auth:{mode:'token',token_env:tokenEnv}},browser:{engine:'chromium',headless:true,viewport:{width:900,height:700},allowed_origins:[origin]},memory:{database},knowledge:{path:knowledgeRoot}} as Config;
  await writeFile(configPath,`version: 1\nproject:\n  id: demo\n  name: Demo fixture\n  base_url: ${origin}\nserver:\n  host: 127.0.0.1\n  port: ${mcpPort}\n  auth:\n    mode: token\n    token_env: ${tokenEnv}\nbrowser:\n  engine: chromium\n  headless: true\n  allowed_origins: [${origin}]\nmemory:\n  database: ./.umb/memory.sqlite\nknowledge:\n  path: ./knowledge\n`);
  const store=new Store(database,'demo'),browsers:BrowserController[]=[],project={config,store,projectRoot,configPath,knowledgeRoot,createBrowser:()=>{const browser=new BrowserController(config,projectRoot);browsers.push(browser);return browser;}};
  let stopServer:(()=>Promise<void>)|undefined,client:Client|undefined,transport:StreamableHTTPClientTransport|undefined,mcpSessionId:string|undefined,uiBrowser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  try{
    stopServer=await serve(config,store,new BrowserController(config,projectRoot),{projects:[project],studioOperatorCode:operatorCode,idleTimeoutMs:30000,studioAllowHeadlessRecordingTests:true});
    const studioOrigin=`http://127.0.0.1:${mcpPort}`,api=`${studioOrigin}/studio/api`;
    assert.equal((await fetch(`${api}/discovery`)).status,401,'observation is behind the Studio operator session');
    uiBrowser=await chromium.launch({headless:true,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{})});const studioPage=await uiBrowser.newPage();
    await studioPage.goto(`${studioOrigin}/studio/`);await studioPage.locator('#operator-code').fill(operatorCode);await studioPage.getByRole('button',{name:/Open Studio/}).click();await studioPage.getByRole('heading',{name:/Choose a project/}).waitFor();
    assert.equal(await studioPage.evaluate(async()=>await fetch('/studio/api/session').then(response=>response.status)),200,'the Studio browser must retain its authenticated operator session');
    const uiCookies=await studioPage.context().cookies(),studioSessionCookie=uiCookies.find(item=>item.httpOnly&&item.path.startsWith('/studio'));assert(studioSessionCookie,JSON.stringify(uiCookies.map(item=>({name:item.name,path:item.path,httpOnly:item.httpOnly}))));const cookie=`${studioSessionCookie.name}=${studioSessionCookie.value}`;
    assert.equal((await fetch(`${api}/discovery`,{headers:{cookie}})).status,200);
    const noProject=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;assert.equal(noProject.project_id,null);assert.equal(noProject.browser_sessions.length,0);assert(!JSON.stringify(noProject).includes(origin));
    await studioPage.locator('.project-row').first().click();await studioPage.getByRole('button',{name:'Open project',exact:true}).click();await studioPage.getByRole('heading',{name:'Flows'}).waitFor();
    const mcpUrl=`http://127.0.0.1:${mcpPort}/mcp`;
    transport=new StreamableHTTPClientTransport(new URL(mcpUrl),{requestInit:{headers:{authorization:`Bearer ${token}`}},fetch:async(input,init)=>{const response=await fetch(input,{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'}});mcpSessionId=response.headers.get('mcp-session-id')??mcpSessionId;return response;}});
    client=new Client({name:'studio-discovery-test',version:'1'});await client.connect(transport);
    const selectedMcp=await client.callTool({name:'project_select',arguments:{project_id:'demo'}}) as any;assert.equal(selectedMcp.structuredContent.ok,true);
    const navigated=await client.callTool({name:'browser_navigate',arguments:{url:`${origin}/reset/AB12?token=query-secret#fragment-secret`,wait_until:'domcontentloaded'}}) as any;assert.equal(navigated.structuredContent.ok,true);
    let view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;assert.equal(view.browser_sessions.length,1);const staleCandidate=view.browser_sessions[0].browser_session_id;
    const browser=browsers[0];assert(browser);
    await browser.createTab(`${origin}/billing`);
    const staleStart=await fetch(`${api}/discovery/start`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'demo',browser_session_id:staleCandidate})});assert.equal(staleStart.status,409,'opaque candidate is bound to the exact MCP session and tab');
    view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;const currentCandidate=view.browser_sessions[0].browser_session_id;
    await studioPage.getByRole('link',{name:'Screen discovery',exact:true}).click();const discovery=studioPage.locator('umb-screen-discovery');await discovery.getByRole('heading',{name:'Discover screens'}).waitFor();await discovery.getByRole('button',{name:'Refresh sessions'}).click();await discovery.locator('select[aria-label="Discovery browser tab"]').selectOption(currentCandidate);
    const originalDiscoverySnapshot=browser.discoverySnapshot.bind(browser);let allowDiscoveryRetry=false;browser.discoverySnapshot=async()=>{if(!allowDiscoveryRetry)throw Error('stale_discovery_observation');return originalDiscoverySnapshot();};
    await discovery.getByRole('button',{name:'Start discovery'}).click();await discovery.getByText('Recording observations',{exact:true}).waitFor();
    view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;assert.equal(view.status,'active');assert.equal(view.screens.length,0,'a stale observation is discarded');assert.match(view.notice,/page changed during the read-only scan/);
    allowDiscoveryRetry=true;view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;
    assert(view.screens.some((screen:any)=>screen.route==='/billing'));
    await browser.navigate('/reset/AB12?token=query-secret#fragment-secret','domcontentloaded');
    view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;
    assert(!JSON.stringify(view).includes('apiSecretSentinel'));assert(!JSON.stringify(view).includes('private-customer-id'));assert(!JSON.stringify(view).includes('query-secret'));assert(!JSON.stringify(view).includes('fragment-secret'));assert(view.screens.some((item:any)=>item.route==='/reset/AB12'),'Studio keeps exact paths by default');
    await discovery.getByRole('button',{name:'Pause'}).click();await discovery.getByText('Paused',{exact:true}).waitFor();
    await browser.page.goto(`${origin}/home`,{waitUntil:'domcontentloaded'});view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;
    assert.equal(view.status,'paused');assert(!view.screens.some((screen:any)=>screen.route==='/home'),'a paused session does not collect the page the operator visited');
    await discovery.getByRole('button',{name:'Resume'}).click();await discovery.getByText('Recording observations',{exact:true}).waitFor();view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;assert.equal(view.status,'active');assert(view.screens.some((screen:any)=>screen.route==='/home'),'resuming discovers the current operator-selected screen');assert.equal(view.screens.filter((screen:any)=>screen.route==='/billing').length,1,'repeated checks deduplicate by safe route ID');
    await browser.page.goto(`${origin}/dashboard`,{waitUntil:'domcontentloaded'});view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;assert.equal(view.status,'active');assert(view.screens.some((screen:any)=>screen.route==='/dashboard'));assert.equal(view.current_browser_session_id,currentCandidate,`the live option inventory is tied to the exact selected browser candidate: ${JSON.stringify(view)}`);assert.equal(view.current_tab_id,browser.activeId);assert(view.current_screen_id);assert.equal(view.screens.find((screen:any)=>screen.id===view.current_screen_id)?.revision,view.current_revision);
    const flowRecordingView=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;assert(flowRecordingView.browser_sessions.some((item:any)=>item.browser_session_id===currentCandidate),'discovery and branch recorder reuse one opaque exact-tab binding');
    await studioPage.getByRole('link',{name:'Flows',exact:true}).click();
    const flowLink=studioPage.locator('.flow-link').filter({hasText:'invoice-choice'});await flowLink.click();const selectNode=studioPage.locator('.node-card.action').first();await selectNode.waitFor();await selectNode.click();await studioPage.getByRole('button',{name:'Replace with choice branches'}).click();const choiceNode=studioPage.locator('.node-card.choice');await choiceNode.waitFor();await choiceNode.click();const inventory=studioPage.locator('.choice-inventory');await inventory.getByText(/Live options/).waitFor();
    const creditOption=inventory.locator('.observed-option').filter({hasText:'Credit invoice'});assert.equal((await creditOption.locator('code').textContent())?.trim(),'credit');await creditOption.getByRole('button',{name:'Add branch'}).click();const debitOption=inventory.locator('.observed-option').filter({hasText:'Debit invoice'});assert.equal((await debitOption.locator('code').textContent())?.trim(),'debit');await debitOption.getByRole('button',{name:'Add branch'}).click();await inventory.getByText(/2\/2 supported enabled options covered/).waitFor();assert.equal((await studioPage.locator('.branch-heading span').textContent())?.trim(),'4',await studioPage.locator('.choice-branches').innerText());
    const branchCards=studioPage.locator('.choice-branches .branch-card');assert.equal(await branchCards.nth(0).locator('input[readonly]').inputValue(),'branch_1');await branchCards.nth(0).getByRole('button',{name:'Remove branch'}).click();await studioPage.waitForFunction(()=>document.querySelector('.branch-heading span')?.textContent?.trim()==='3');assert.equal(await branchCards.nth(0).locator('input[readonly]').inputValue(),'branch_2');await branchCards.nth(0).getByRole('button',{name:'Remove branch'}).click();await studioPage.getByRole('button',{name:'Save draft'}).first().click();await studioPage.getByText('Draft saved and validated. It is not active until you publish it.').waitFor({state:'visible'});const savedBranchDraft=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;assert(await studioPage.getByText('Draft saved and validated. It is not active until you publish it.').isVisible(),`${JSON.stringify(savedBranchDraft.validation)}\n${savedBranchDraft.files.find((file:any)=>file.path==='knowledge/workflows/invoice-choice.yaml')?.content}`);
    const creditBranch=studioPage.locator('.choice-branches .branch-card').first();assert.equal(await creditBranch.locator('input').nth(0).inputValue(),'Credit invoice');assert.equal(await creditBranch.locator('input').nth(1).inputValue(),'branch_3');assert.equal(await creditBranch.locator('input').nth(2).inputValue(),'credit');const checkpoint=creditBranch.getByRole('checkbox');await checkpoint.click();await studioPage.waitForFunction(()=>{const input=document.querySelector('.choice-branches .branch-card input[type="checkbox"]') as HTMLInputElement|null;return Boolean(input?.checked&&!input.closest('.branch-card')?.querySelector('button.add-branch')?.hasAttribute('disabled'));});assert.equal(await checkpoint.isChecked(),true);assert.equal(await creditBranch.getByRole('button',{name:'Record this branch suffix on the same tab'}).isDisabled(),false);
    // Keep the recorder's eligible-tab response in flight until the new page renders.
    let releaseRecordingStatus!: () => void;
    const allowRecordingStatus = new Promise<void>(resolve => { releaseRecordingStatus = resolve; });
    await studioPage.route('**/studio/api/flow-recording', async route => { await allowRecordingStatus; await route.continue(); }, { times: 1 });
    const recordingRequest = studioPage.waitForRequest(request => request.url() === `${api}/flow-recording` && request.method() === 'GET');
    const recordingStatus = studioPage.waitForResponse(response => response.url() === `${api}/flow-recording` && response.request().method() === 'GET');
    const recorder=studioPage.locator('umb-flow-recording'),candidateSelect=recorder.getByLabel('Recording browser tab'),startRecording=recorder.getByRole('button',{name:'Start recording'});
    try {
      await creditBranch.getByRole('button',{name:'Record this branch suffix on the same tab'}).click();
      await recorder.getByText(/Branch suffix mode/).waitFor();
      assert.equal(await startRecording.isDisabled(),true,'capture waits for the exact eligible tab to arrive');
    } finally { releaseRecordingStatus(); }
    await recordingRequest;
    const recordingResponse = await recordingStatus;
    assert.equal(recordingResponse.status(), 200, `Flow recording refresh returned ${recordingResponse.status()} ${recordingResponse.statusText()}`);
    await studioPage.waitForFunction(expected => document.querySelector<HTMLSelectElement>('umb-flow-recording select[aria-label="Recording browser tab"]')?.value === expected,currentCandidate,{timeout:7000});
    assert.equal(await candidateSelect.inputValue(),currentCandidate,'suffix recording is pinned to the same discovered tab');
    assert.equal(await candidateSelect.isDisabled(),true,'the confirmed branch tab cannot be changed in the recorder');
    await startRecording.click();await recorder.getByText('Recording',{exact:true}).waitFor();
    await browser.page.getByRole('button',{name:'Review'}).click();await recorder.getByRole('button',{name:'Stop & review'}).click();await studioPage.waitForTimeout(200);const capturedSuffix=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;assert((capturedSuffix.steps??[]).some((step:any)=>step.kind==='click'),`${JSON.stringify(capturedSuffix)}\n${await recorder.innerText()}`);assert.equal(await recorder.locator('.step-list .step input').first().inputValue(),'Click Review');assert.equal((await browser.page.locator('#invoice').inputValue()),'credit','branch capture never selects the option or resets the restored page');
    await recorder.getByRole('button',{name:'Save reviewed flow as draft'}).first().click();await studioPage.getByText('The recorded suffix was saved as a separate unpublished flow and connected only to this branch.',{exact:false}).waitFor({timeout:15000});assert.equal(await studioPage.locator('.node-card.run_flow').count(),1,'a branch suffix is linked as a reusable flow');
    await studioPage.getByRole('button',{name:'Save draft'}).first().click();await studioPage.getByText('Draft saved and validated. It is not active until you publish it.').waitFor({timeout:15000});
    const branchDraft=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any,parentFlow=parse(branchDraft.files.find((file:any)=>file.path==='knowledge/workflows/invoice-choice.yaml').content) as any,branch=parentFlow.steps.find((step:any)=>step.action==='choice').branches[0],branchCall=parentFlow.steps.find((step:any)=>step.id===branch.next),suffixFlow=JSON.parse(branchDraft.files.find((file:any)=>file.path.endsWith(`${branchCall.workflow_id}.json`)).content) as any;
    assert.equal(branchCall.action,'run_flow');assert.equal(suffixFlow.steps.length,1);assert.equal(suffixFlow.steps[0].action,'click','the suffix draft contains only gestures recorded after the checkpoint, not a route reset or fixed choice');assert.equal(parentFlow.steps.filter((step:any)=>step.id==='shared-continuation').length,1,'the shared continuation stays one node');assert(!parentFlow.steps.some((step:any)=>step.action==='select'));assert(!JSON.stringify(parentFlow).includes('REPLACE_WITH_STABLE_VALUE'));
    await studioPage.getByRole('link',{name:'Screen discovery',exact:true}).click();
    // Reproduce a sign-in detour to another origin followed by a replacement project tab.
    await browser.page.goto(studioOrigin+'/studio/',{waitUntil:'domcontentloaded'});
    const detached=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;
    assert.equal(detached.status,'paused');
    assert.equal(detached.browser_sessions.length,0,'the external sign-in page is never eligible');
    assert(detached.screens.some((screen:any)=>screen.route==='/billing'),'prior observations survive the detach');
    await discovery.getByRole('button',{name:'Refresh sessions'}).click();
    await discovery.getByRole('button',{name:'Resume'}).waitFor();
    assert(await discovery.getByRole('button',{name:'Resume'}).isDisabled());
    await browser.createTab(`${origin}/dashboard`);
    const staleResume=await fetch(`${api}/discovery/resume`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'demo',browser_session_id:currentCandidate})});
    assert.equal(staleResume.status,409,'resume does not follow a stale candidate');
    await discovery.getByRole('button',{name:'Refresh sessions'}).click();
    await discovery.getByRole('button',{name:'Resume'}).click();
    await discovery.getByText('Recording observations',{exact:true}).waitFor();
    view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;
    assert.equal(view.current_tab_id,browser.activeId);
    assert.notEqual(view.current_browser_session_id,currentCandidate);
    assert(view.screens.some((screen:any)=>screen.route==='/billing'),'reattaching does not discard observed screens');
    await discovery.getByRole('button',{name:'End session'}).click();await discovery.getByText('Review only',{exact:true}).waitFor();view=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;assert.equal(view.status,'ended');assert(view.screens.length>=3,'end stops observation while preserving the local review draft in this Studio session');
    const observedPicker=discovery.getByRole('navigation',{name:'Observed screens'});
    await observedPicker.getByRole('button',{name:/\/billing/}).press('Enter');
    await discovery.locator('.discovery-screen').getByText('/billing',{exact:true}).waitFor();
    assert.equal(await discovery.locator('.discovery-screen').count(),1,'only one observation is shown for editing');
    await observedPicker.getByRole('button',{name:/\/dashboard/}).click();
    const paginator=discovery.getByRole('navigation',{name:'Observed controls pagination'});
    await paginator.getByText('1–25 of 263',{exact:true}).waitFor();
    const pageSize=paginator.getByLabel('Controls per page');
    await pageSize.selectOption('10');
    assert.equal(await discovery.locator('.control-item').count(),10);
    await paginator.getByRole('button',{name:'Next'}).click();
    await paginator.getByText('11–20 of 263',{exact:true}).waitFor();
    const controlOnPage=discovery.locator('.control-item').first();
    await controlOnPage.getByLabel('Description').fill('Reviewed on another page');
    await paginator.getByRole('button',{name:'Previous'}).click();
    await paginator.getByText('1–10 of 263',{exact:true}).waitFor();
    await paginator.getByRole('button',{name:'Next'}).click();
    await paginator.getByText('11–20 of 263',{exact:true}).waitFor();
    assert.equal(await controlOnPage.getByLabel('Description').inputValue(),'Reviewed on another page');
    await pageSize.selectOption('custom');
    await paginator.getByLabel('Custom page size').fill('1000');
    assert.equal(await discovery.locator('.control-item').count(),263);
    await pageSize.selectOption('25');
    await observedPicker.getByRole('button',{name:/\/billing/}).click();
    const captureDir=process.env.UMB_STUDIO_SCREENSHOT_DIR;
    if(captureDir){
      await mkdir(captureDir,{recursive:true});
      await studioPage.screenshot({path:path.join(captureDir,'discovery-desktop.png'),fullPage:true});
    }
    await studioPage.setViewportSize({width:390,height:844});
    assert.equal(await studioPage.evaluate(()=>document.documentElement.scrollWidth),390,'discovery wraps within the viewport');
    await discovery.getByText('Safe observation',{exact:true}).waitFor();
    await discovery.getByRole('button',{name:'Save reviewed screens to draft'}).waitFor();
    if(captureDir)await studioPage.screenshot({path:path.join(captureDir,'discovery-narrow.png'),fullPage:true});
    await studioPage.setViewportSize({width:1280,height:900});
    const billingCard=discovery.locator('.discovery-screen').filter({hasText:'/billing'}).first();await billingCard.locator('.screen-fields select').selectOption('legacy-billing');const invoiceControl=billingCard.locator('.control-item').nth(1);await invoiceControl.locator('.map-control select').selectOption('invoice-kind');
    await discovery.getByRole('button',{name:'Save reviewed screens to draft'}).click();await discovery.getByText('Reviewed screens were saved as a validated draft. Publish when ready.').waitFor({timeout:15000});
    const draft=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;assert.equal(draft.validation.valid,true);assert(draft.files.filter((file:any)=>file.path.startsWith('knowledge/screens/')).length>=3);assert(draft.files.filter((file:any)=>file.path.startsWith('knowledge/screens/')).every((file:any)=>file.is_draft===true));assert(!JSON.stringify(draft).includes('apiSecretSentinel'));assert(!JSON.stringify(draft).includes('private-customer-id'));
    const linkedFile=draft.files.find((file:any)=>file.path==='knowledge/screens/legacy-billing.yaml');assert(linkedFile);const linked=parse(linkedFile.content) as any,linkedElement=linked.elements.find((element:any)=>element.id==='invoice-kind');assert.equal(linked.name,'Billing');assert.equal(linkedElement.description,'Canonical invoice type');assert.equal(linkedElement.locator.name,'Invoice type');assert(linkedElement.state);assert(linkedElement.options?.length>=2,'the accepted dropdown choices enrich the mapped existing control without replacing its description or locator');
    assert.deepEqual((await readdir(knowledgeRoot)).sort(),['application.yaml','screens','workflows'],'the Studio handoff creates drafts only, leaving published project YAML untouched');assert.equal(await readFile(existingScreenPath,'utf8'),existingScreenYaml);assert.match(await readFile(workflowPath,'utf8'),/action: select\n[\s\S]*value: credit/,'canonical recorded select YAML remains unchanged while its Studio choice draft is unpublished');
    const largeScreen=draft.files.filter((file:any)=>file.path.startsWith('knowledge/screens/')).map((file:any)=>parse(file.content)).find((doc:any)=>doc.route==='/dashboard');
    assert.equal(largeScreen.elements.length,263,'saving is not limited to the displayed page');
    assert(largeScreen.elements.some((item:any)=>item.description==='Reviewed on another page'));
    await studioPage.getByRole('link',{name:'Flows',exact:true}).click();
    await flowLink.click();
    await studioPage.locator('.node-card.choice').click();
    await studioPage.getByLabel('Target kind').selectOption('screen');
    await studioPage.getByLabel('Knowledge screen').selectOption(largeScreen.id);
    const target=studioPage.getByLabel('Screen control');
    await target.selectOption(largeScreen.elements.find((item:any)=>item.description==='Invoice type').id);
    await studioPage.getByRole('button',{name:'Save draft'}).first().click();
    await studioPage.getByText('Draft saved and validated. It is not active until you publish it.').waitFor();
    const finalDraft=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;
    const flowDraft=parse(finalDraft.files.find((file:any)=>file.path==='knowledge/workflows/invoice-choice.yaml').content) as any;
    const flowTarget=flowDraft.steps.find((item:any)=>item.action==='choice').target;
    assert.equal(flowTarget.screen,largeScreen.id);
    assert.equal(flowTarget.element,await target.inputValue());
    const crossOrigin=await fetch(`${api}/discovery/start`,{method:'POST',headers:{origin:'http://evil.invalid',cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'demo',browser_session_id:currentCandidate})});assert.equal(crossOrigin.status,403);
  }finally{
    await uiBrowser?.close().catch(()=>{});if(mcpSessionId)await fetch(`http://127.0.0.1:${mcpPort}/mcp`,{method:'DELETE',headers:{'mcp-session-id':mcpSessionId,authorization:`Bearer ${token}`}}).catch(()=>{});await client?.close().catch(()=>{});await transport?.close().catch(()=>{});
    await stopServer?.();for(const browser of browsers)await browser.close().catch(()=>{});store.close();await close(app);for(let attempt=0;;attempt++){try{await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});break;}catch(error){if(attempt>=4||!['EBUSY','EPERM','ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code??''))throw error;await new Promise(resolve=>setTimeout(resolve,100*(attempt+1)));}}if(priorToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=priorToken;
  }
});

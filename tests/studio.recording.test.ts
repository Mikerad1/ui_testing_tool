import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserController } from '../dist/src/browser/controller.js';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/memory/store.js';
import { testWriter } from './helpers/learning.js';
import { reconcile } from '../src/knowledge/reconcile.js';
import { serve } from '../src/mcp/server.js';
import type { Config } from '../src/config/config.js';

const listen=async(server:Server)=>{server.listen(0,'127.0.0.1');await once(server,'listening');return(server.address() as {port:number}).port;};
const close=async(server:Server)=>{if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));};
const tick=async()=>new Promise(resolve=>setTimeout(resolve,60));

/** Exercise the same local Studio API and CDP recorder as production, with only browser visibility relaxed for this controlled CI fixture. */
test('Studio records operator-only safe actions, preserves a full-document link click, and stops on origin changes', {timeout:90000}, async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-studio-recording-'));
  const foreign=createServer((_request,response)=>response.writeHead(200,{'content-type':'text/html'}).end('<h1>Authorized alternate fixture</h1>'));
  const foreignPort=await listen(foreign),foreignOrigin=`http://127.0.0.1:${foreignPort}`;
  let reviewCount=0,holdHome:((send:()=>void)=>void)|undefined;const app=createServer((request,response)=>{
    const servePage=()=>{
    if(request.method==='POST'&&request.url==='/review'){reviewCount++;response.writeHead(200,{'content-type':'text/plain'}).end('reviewed');return;}
    const page=request.url==='/frame'
      ? `<!doctype html><title>Frame fixture</title><main><button type="button" aria-label="Frame action">Frame action</button></main>`
      : request.url==='/locator-fixture'
      ? `<!doctype html><title>Locator fixture</title><main><nav aria-label="Finance"><nav aria-label="Configuration"><a href="#finance-config" onclick="event.preventDefault()">Accounting</a></nav></nav><nav aria-label="Configuration"><a href="#configuration" onclick="event.preventDefault()">Accounting</a></nav><section aria-label="North panel"><button type="button" onclick="window.clickedCard='north'">Open</button></section><section aria-label="South panel"><button type="button" onclick="window.clickedCard='south'">Open</button></section><div role="dialog" aria-label="Review dialog"><button type="button" onclick="window.clickedDialog='review'">Confirm</button></div><div role="dialog" aria-label="Delete dialog"><button type="button" onclick="window.clickedDialog='delete'">Confirm</button></div><button type="button" onclick="window.clickedCard='unlabeled'"> </button><iframe id="fixture-frame" title="Frame fixture" src="/frame"></iframe></main>`
      : request.url==='/invoice/new'
      ? `<!doctype html><title>Invoice</title><main><h1>New invoice</h1><label for="note">Invoice note</label><input id="note" type="text"><label for="secret">Password</label><input id="secret" type="password"><label for="kind">Invoice type</label><select id="kind" role="listbox" size="2"><option value="credit">Credit invoice</option><option value="debit">Debit invoice</option></select><div id="editor" contenteditable="true" aria-label="Rich notes"></div><button type="button" id="review" data-testid="invoice-review" onclick="fetch('/review',{method:'POST'})">Review invoice</button><button type="button">MCP action</button><a href="${foreignOrigin}/outside">External site</a></main>`
      : `<!doctype html><title>Home</title><main><h1>Home</h1><a href="/invoice/new">New invoice</a><a target="_blank" href="/invoice/new">Open invoice in new tab</a><button type="button">MCP action</button></main>`;
    response.writeHead(200,{'content-type':'text/html'}).end(page);
    };
    if(request.url==='/home'&&holdHome){const wait=holdHome;holdHome=undefined;wait(servePage);}else servePage();
  });
  const appPort=await listen(app),origin=`http://127.0.0.1:${appPort}`,probe=createServer(),mcpPort=await listen(probe);await close(probe);
  const tokenEnv=`UMB_STUDIO_RECORD_TOKEN_${process.pid}_${Date.now()}`,priorToken=process.env[tokenEnv],token=`fixture-token-${Date.now()}`,operatorCode='local-recording-operator';process.env[tokenEnv]=token;
  const projectRoot=path.join(root,'project'),knowledgeRoot=path.join(projectRoot,'knowledge'),database=path.join(projectRoot,'.umb','memory.sqlite'),configPath=path.join(projectRoot,'umb.config.yaml');
  await mkdir(knowledgeRoot,{recursive:true});await mkdir(path.dirname(database),{recursive:true});
  await writeFile(path.join(knowledgeRoot,'application.yaml'),`schema_version: 1\nkind: application\nid: fixture-app\nname: Fixture app\nbase_url: ${origin}/home\n`);
  await writeFile(configPath,`version: 1\nproject:\n  id: record-fixture\n  name: Recording fixture\n  base_url: ${origin}/home\nserver:\n  host: 127.0.0.1\n  port: ${mcpPort}\n  auth:\n    mode: token\n    token_env: ${tokenEnv}\nbrowser:\n  engine: chromium\n  headless: true\n  allowed_origins:\n    - ${foreignOrigin}\nmemory:\n  database: ./.umb/memory.sqlite\nknowledge:\n  path: ./knowledge\n`);
  const config={version:1,project:{id:'record-fixture',name:'Recording fixture',base_url:`${origin}/home`},server:{host:'127.0.0.1',port:mcpPort,auth:{mode:'token',token_env:tokenEnv}},browser:{engine:'chromium',headless:true,viewport:{width:900,height:700},allowed_origins:[foreignOrigin]},memory:{database},knowledge:{path:knowledgeRoot}} as Config;
  let failCreation=false;const pendingHome:{send?:()=>void}={};
  const store=new Store(database,'record-fixture'),learningWriter=testWriter(store),browsers:BrowserController[]=[],project={config,store,learningWriter,projectRoot,configPath,knowledgeRoot,createBrowser:()=>{if(failCreation){failCreation=false;throw Error('fixture browser construction failure');}const browser=new BrowserController(config,projectRoot);browsers.push(browser);return browser;}};
  let stopServer:(()=>Promise<void>)|undefined,client:Client|undefined,transport:StreamableHTTPClientTransport|undefined,uiBrowser:Awaited<ReturnType<typeof chromium.launch>>|undefined,mcpEndpoint:string|undefined,mcpSessionId:string|undefined;
  try{
    await reconcile(knowledgeRoot,store,learningWriter);
    stopServer=await serve(config,store,new BrowserController(config,projectRoot),{projects:[project],studioRoot:path.resolve('dist/studio/browser'),studioOperatorCode:operatorCode,studioAllowHeadlessRecordingTests:true,maxBrowserContexts:1,idleTimeoutMs:30000});
    const studioOrigin=`http://127.0.0.1:${mcpPort}`,api=`${studioOrigin}/studio/api`;
    uiBrowser=await chromium.launch({headless:true,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{}),args:['--no-sandbox']});const studioPage=await uiBrowser.newPage();studioPage.setDefaultTimeout(7000);
    await studioPage.goto(`${studioOrigin}/studio/`);await studioPage.getByLabel('Operator code').fill(operatorCode);await studioPage.getByRole('button',{name:'Open Studio'}).click();await studioPage.getByRole('heading',{name:/Choose a project/}).waitFor();await studioPage.getByRole('button',{name:/Recording fixture/}).click();await studioPage.getByRole('button',{name:'Open project',exact:true}).click();await studioPage.getByRole('heading',{name:'Flows'}).waitFor();
    await studioPage.getByRole('link',{name:'Recording',exact:true}).click();
    const cookieEntry=(await studioPage.context().cookies()).find(item=>item.name==='umb_studio_session');assert(cookieEntry);const cookie=`${cookieEntry.name}=${cookieEntry.value}`;
    const before=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;assert.equal(before.headless,false,'only the private fixture seam makes this local headless Chromium session eligible');assert.equal(before.browser_sessions.length,0);

    const recorder=studioPage.locator('umb-flow-recording'),writeHeaders={origin:studioOrigin,cookie,'content-type':'application/json'};
    const postBrowser=(action:'start'|'close')=>fetch(`${api}/flow-recording/browser-session/${action}`,{method:'POST',headers:writeHeaders,body:JSON.stringify({project_id:'record-fixture'})});
    const holdNextHome=()=>new Promise<void>(resolve=>{holdHome=send=>{pendingHome.send=send;resolve();};});
    failCreation=true;
    assert.equal((await postBrowser('start')).status,409,'construction failure releases the sole recording-browser slot');

    await studioPage.getByRole('link',{name:'Screen discovery',exact:true}).click();
    const discovery=studioPage.locator('umb-screen-discovery');
    const homeRequested=holdNextHome();
    const startClick=studioPage.getByRole('button',{name:'Open project browser',exact:true}).click();
    await Promise.race([homeRequested,startClick.then(()=>homeRequested)]);
    const concurrentStart=postBrowser('start');
    pendingHome.send?.();pendingHome.send=undefined;
    await startClick;
    await studioPage.getByText(/Project browser is open for your Studio work/).waitFor();
    assert.equal((await concurrentStart).status,200,'repeated launches reuse the dedicated browser');
    assert.equal(browsers.length,1,'concurrent launches created only one controller');
    let view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;
    assert.equal(view.browser_sessions.length,1,'no MCP client is needed');
    const studioRecorderBrowser=browsers[0];assert(studioRecorderBrowser);assert.equal(new URL(studioRecorderBrowser.page.url()).pathname,'/home');
    const discoveryView=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;
    assert.equal(discoveryView.browser_sessions[0]?.browser_session_id,view.browser_sessions[0]?.browser_session_id,'Discovery and Recording offer the same authorized tab');
    assert.equal(discoveryView.browser_sessions[0]?.operator_owned,true);
    const otherLogin=await fetch(`${api}/session`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})});
    const unrelatedCookie=(otherLogin.headers.get('set-cookie')??'').split(';')[0]!;
    assert.equal((await fetch(`${api}/project`,{method:'POST',headers:{...writeHeaders,cookie:unrelatedCookie},body:JSON.stringify({project_id:'record-fixture'})})).status,200);
    const otherView=await(await fetch(`${api}/discovery`,{headers:{cookie:unrelatedCookie}})).json() as any;
    assert.equal(otherView.browser_sessions.length,0,'a second Studio session cannot see the operator’s browser');
    await discovery.getByRole('button',{name:'Start discovery'}).click();
    await studioRecorderBrowser.page.getByRole('link',{name:'New invoice'}).click();
    await studioRecorderBrowser.page.waitForURL('**/invoice/new');
    const [scan]=await Promise.all([
      studioPage.waitForResponse(response=>response.url()===`${api}/discovery/scan`),
      discovery.getByRole('button',{name:'Scan current screen'}).click(),
    ]);
    assert.equal(scan.status(),200);
    const observed=await scan.json() as any;
    assert.ok(observed.screens.some((screen:any)=>screen.route==='/invoice/new' && screen.controls.some((control:any)=>control.label==='Review invoice')),JSON.stringify(observed));
    await studioRecorderBrowser.navigate(`${origin}/home`,'domcontentloaded',30000);
    await studioPage.getByRole('link',{name:'Recording',exact:true}).click();
    assert.equal(browsers.length,1,'navigating between Studio screens did not create another browser');

    await recorder.getByLabel('Flow name').fill('Studio-only recording');
    await recorder.getByRole('heading',{name:'Capture setup'}).waitFor();
    await recorder.getByText('Eligible tab',{exact:true}).waitFor();
    const screenshots=process.env.UMB_STUDIO_SCREENSHOT_DIR;
    if(screenshots){
      await mkdir(screenshots,{recursive:true});
      await studioPage.setViewportSize({width:1760,height:1120});
      await studioPage.screenshot({path:path.join(screenshots,'recording-desktop.png'),fullPage:true});
    }
    await studioPage.setViewportSize({width:390,height:844});
    assert.equal(await studioPage.evaluate(()=>document.documentElement.scrollWidth),390);
    assert.equal(await recorder.getByRole('button',{name:'Start recording',exact:true}).isVisible(),true);
    if(screenshots)await studioPage.screenshot({path:path.join(screenshots,'recording-narrow.png'),fullPage:true});
    await studioPage.setViewportSize({width:1280,height:900});
    await recorder.getByRole('button',{name:'Start recording',exact:true}).click();await recorder.getByText('Recording',{exact:true}).waitFor();
    await studioRecorderBrowser.page.getByRole('link',{name:'New invoice'}).click();await studioRecorderBrowser.page.waitForURL('**/invoice/new');
    await studioRecorderBrowser.page.getByLabel('Invoice note').fill('STUDIO_ONLY_SECRET_SENTINEL');
    await recorder.getByRole('button',{name:'Pause'}).click();await recorder.getByText('Paused',{exact:true}).waitFor();
    const closed=await(await postBrowser('close')).json() as any;
    assert.ok(closed.steps.some((step:any)=>step.kind==='click'&&step.label==='New invoice'));
    assert.equal(closed.status,'ended','closing while paused makes the captured steps reviewable');
    assert(!JSON.stringify(closed).includes('STUDIO_ONLY_SECRET_SENTINEL'),'typed text stays private in the independent browser too');
    assert.equal(studioRecorderBrowser.browser.isConnected(),false);
    const afterClosing=await(await fetch(`${api}/discovery`,{headers:{cookie}})).json() as any;
    assert.equal(afterClosing.status,'ended');
    assert.ok(afterClosing.screens.some((screen:any)=>screen.route==='/invoice/new'),'closing preserves Discovery observations for review');
    const beforeDiscard=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;
    const refreshView=await studioPage.evaluate(()=>fetch('/studio/api/flow-recording').then(r=>r.json()));
    // Polling is paused while reviewing; keep the UI and final browser state in sync.
    assert.equal(refreshView.status,'ended');
    {
      // Remount the selected project's Recorder to read the server's ended state.
      await studioPage.reload();
      await recorder.getByRole('button',{name:'Discard reviewed steps'}).click();
      await recorder.getByRole('button',{name:'Keep review',exact:true}).click();
      await recorder.getByRole('button',{name:'Discard reviewed steps'}).click();
      await recorder.getByRole('button',{name:'Discard review',exact:true}).click();
      await recorder.getByText('Review cleared from this view. No workflow was saved.').waitFor();
      await recorder.getByRole('button',{name:'Refresh',exact:true}).click();
      assert.equal(await recorder.locator('.step').count(),0);
    }
    const afterDiscard=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;
    assert.equal(afterDiscard.draft_revision,beforeDiscard.draft_revision,'discarding a local review does not change the YAML draft');

    const racedHomeRequested=holdNextHome(),staleLaunch=postBrowser('start');
    await racedHomeRequested;
    const selectStudioProject=(projectId:string|null)=>fetch(`${api}/project`,{method:'POST',headers:writeHeaders,body:JSON.stringify({project_id:projectId})});
    const clearProject=selectStudioProject(null);
    for(let attempt=0;attempt<30;attempt++){
      const state=await (await fetch(`${api}/session`,{headers:{cookie}})).json() as any;
      if(state.selected_project_id===null)break;
      if(attempt===29)assert.fail('Studio did not observe the project change');
      await tick();
    }
    pendingHome.send?.();pendingHome.send=undefined;
    assert.equal((await staleLaunch).status,409,'in-flight creation cannot publish a browser after project change');
    assert.equal((await clearProject).status,200);
    assert.equal(browsers[1]?.browser.isConnected(),false,'the stale launch closed and released capacity');
    assert.equal((await selectStudioProject('record-fixture')).status,200);
    await studioPage.reload();await studioPage.getByRole('heading',{name:'Recording',exact:true}).waitFor();

    mcpEndpoint=`${studioOrigin}/mcp`;
    transport=new StreamableHTTPClientTransport(new URL(mcpEndpoint),{requestInit:{headers:{authorization:`Bearer ${token}`}},fetch:async(input,init)=>{const response=await fetch(input,{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'}});mcpSessionId=response.headers.get('mcp-session-id')??mcpSessionId;return response;}});
    client=new Client({name:'studio-recording-fixture',version:'1'});await client.connect(transport);
    const projectResult=await client.callTool({name:'project_select',arguments:{project_id:'record-fixture'}}) as any;assert.equal(projectResult.structuredContent.ok,true);
    const navigation=await client.callTool({name:'browser_navigate',arguments:{url:`${origin}/home`,wait_until:'domcontentloaded'}}) as any;assert.equal(navigation.structuredContent.ok,true);
    const browser=browsers[2];assert(browser);
    view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;assert.equal(view.browser_sessions.length,1);const recordingTabId=String((browser as any).activeId),recordingSession=view.browser_sessions.find((item:any)=>item.label.endsWith(`active tab ${recordingTabId}`));assert(recordingSession,'the eligible candidate belongs to the exact synthetic browser tab');const candidate=recordingSession.browser_session_id,recordingTabIdentity={operatorOwned:Boolean(recordingSession.operator_owned),activeTabLabel:`active tab ${recordingTabId}`};
    const waitForPreviewableTab=async(button:any,identity:{operatorOwned:boolean;activeTabLabel:string})=>{
      const deadline=Date.now()+20000;let availableSessionId:string|undefined,lastStatus='',lastTabLabels:string[]=[];
      while(Date.now()<deadline){
        const response=await fetch(`${api}/flow-recording`,{headers:{cookie}});assert.equal(response.status,200,'recording status remains readable while the tab settles');
        const current=await response.json() as any;
        lastStatus=current.status;lastTabLabels=current.browser_sessions.map((item:any)=>item.label);
        if(current.status==='ended'){
          const matches=current.browser_sessions.filter((item:any)=>Boolean(item.operator_owned)===identity.operatorOwned&&item.label.endsWith(identity.activeTabLabel));
          assert(matches.length<=1,'the exact browser tab has one current preview session');
          if(matches.length===1){availableSessionId=matches[0].browser_session_id;break;}
        }
        await tick();
      }
      assert.ok(availableSessionId,`the exact selected tab returns to the ended recording view before preview (status: ${lastStatus}; eligible tabs: ${JSON.stringify(lastTabLabels)})`);
      await recorder.getByRole('button',{name:'Refresh'}).click();
      const tabPicker=recorder.locator('select[aria-label="Recording browser tab"]');await tabPicker.selectOption(availableSessionId);assert.equal(await tabPicker.inputValue(),availableSessionId,'preview is selected on the exact current session for the same active tab');
      const uiDeadline=Date.now()+20000;
      while(Date.now()<uiDeadline){if(await button.isEnabled())return;await tick();}
      assert.equal(await button.isEnabled(),true,'Studio enables preview after refreshing the same active tab');
    };
    const waitForCapturedSteps=async(predicate:(steps:any[])=>boolean,description:string)=>{
      const deadline=Date.now()+7000;let captured=false;
      while(Date.now()<deadline){
        const response=await fetch(`${api}/flow-recording`,{headers:{cookie}});assert.equal(response.status,200,'recording status remains readable while operator events settle');
        const current=await response.json() as any;
        if(current.status==='active'&&predicate(current.steps)){captured=true;break;}
        await tick();
      }
      assert.equal(captured,true,description);
    };
    await recorder.getByLabel('Flow name').fill('Create invoice');await recorder.getByRole('button',{name:'Refresh'}).click();await recorder.locator('select[aria-label="Recording browser tab"]').selectOption(candidate);await recorder.getByRole('button',{name:'Start recording'}).click();await recorder.getByText('Recording',{exact:true}).waitFor();
    const login2=await fetch(`${api}/session`,{method:'POST',headers:{origin:studioOrigin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})}),cookie2=(login2.headers.get('set-cookie')??'').split(';',1)[0]!;await fetch(`${api}/project`,{method:'POST',headers:{origin:studioOrigin,cookie:cookie2,'content-type':'application/json'},body:JSON.stringify({project_id:'record-fixture'})});const competing=await(await fetch(`${api}/flow-recording`,{headers:{cookie:cookie2}})).json() as any;
    const competingStart=await fetch(`${api}/flow-recording/start`,{method:'POST',headers:{origin:studioOrigin,cookie:cookie2,'content-type':'application/json'},body:JSON.stringify({project_id:'record-fixture',browser_session_id:competing.browser_sessions[0].browser_session_id,flow_name:'Competing recorder'})});assert.equal(competingStart.status,409,'a second Studio session cannot steal the exact browser recorder');
    view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;assert.equal(view.status,'active','the first Studio owner remains recording after a competing claim');

    // A trusted operator click navigates the whole document immediately. The isolated-world binding must preserve it after that execution context is destroyed.
    await browser.page.getByRole('link',{name:'New invoice'}).click();await browser.page.waitForURL('**/invoice/new');
    await browser.page.getByLabel('Invoice note').fill('PRIVATE_INPUT_SENTINEL');
    await browser.page.getByLabel('Password').fill('PRIVATE_PASSWORD_SENTINEL');
    await browser.page.locator('#editor').fill('PRIVATE_CONTENTEDITABLE_SENTINEL');
    // Use a visible native listbox so a real pointer selection is consistent across headed/headless engines.
    await browser.page.locator('#kind option[value="debit"]').click();
    const mcpAction=await client.callTool({name:'browser_click',arguments:{target:{by:'role',role:'button',name:'MCP action'}}}) as any;
    assert.equal(mcpAction.structuredContent.ok,true,JSON.stringify(mcpAction.structuredContent));
    await tick();view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;
    assert.equal(view.status,'active');
    assert(view.steps.some((step:any)=>step.kind==='click'&&step.label==='New invoice'),'full-page operator click survives navigation');
    assert(view.steps.some((step:any)=>step.kind==='fill_placeholder'&&step.label==='Invoice note'),'typed text becomes placeholder metadata');
    assert(view.steps.some((step:any)=>step.kind==='select'&&step.choice==='Debit invoice'),'selected option label is captured: '+JSON.stringify(view.steps));
    assert(!JSON.stringify(view).includes('PRIVATE_INPUT_SENTINEL'));assert(!JSON.stringify(view).includes('PRIVATE_PASSWORD_SENTINEL'));assert(!JSON.stringify(view).includes('PRIVATE_CONTENTEDITABLE_SENTINEL'));
    assert.equal(view.steps.filter((step:any)=>step.label==='MCP action').length,0,'synthetic actions inside MCP tools are suppressed');
    const operatorReview=browser.page.waitForResponse(response=>response.url()===`${origin}/review`&&response.request().method()==='POST');await browser.page.getByRole('button',{name:'Review invoice'}).click();await operatorReview;assert.equal(reviewCount,1,'only the explicit operator click affects the fixture during recording');await waitForCapturedSteps(steps=>steps.some(step=>step.kind==='click'&&step.label==='Review invoice'&&step.candidates?.some((candidate:any)=>candidate.verified)),'the exact operator click is captured before the recording stops');

    await recorder.getByRole('button',{name:'Stop & review'}).click();await recorder.getByText(/Review \d+ steps?/).waitFor();
    const invoiceReview=recorder.locator('.step').filter({hasText:'Unique test ID: Review invoice'}).first();assert.equal(await invoiceReview.locator('.locator-option').count(),2,'Studio shows the recommended test ID and a ranked role alternative');await invoiceReview.getByText('Alternative 2').waitFor();
    const invoicePreviewButton=invoiceReview.getByRole('button',{name:'Preview highlight'}).nth(0);await waitForPreviewableTab(invoicePreviewButton,recordingTabIdentity);await invoicePreviewButton.click();await recorder.getByText('One matching control is highlighted briefly on the selected tab.').waitFor();
    const invoicePreviewStyle=browser.page.locator('style[data-umb-locator-preview]');await invoicePreviewStyle.waitFor({state:'attached'});const invoicePreviewClass=await invoicePreviewStyle.getAttribute('data-umb-locator-preview');assert.ok(invoicePreviewClass);
    const invoiceReviewButton=browser.page.locator('[data-testid="invoice-review"]');assert.equal(await invoiceReviewButton.evaluate((element,className)=>element.classList.contains(className),invoicePreviewClass),true,'the recommended test ID highlights the exact recorded control');assert.equal(await browser.page.locator(`.${invoicePreviewClass}`).count(),1,'only the exact control receives the preview class');
    await invoicePreviewStyle.waitFor({state:'detached'});assert.equal(await invoiceReviewButton.evaluate((element,className)=>element.classList.contains(className),invoicePreviewClass),false,'the temporary preview class clears from the recorded control');
    const fillStep=recorder.locator('.step').nth(3);await fillStep.locator('textarea').fill('Operator note for the QA team');await fillStep.getByRole('checkbox',{name:/Use a fixture value/}).check();await fillStep.getByLabel('Fixture value, typed here').fill('fixture-only-value');
    await recorder.getByRole('button',{name:'Save reviewed flow as draft'}).first().click();await recorder.getByText(/saved and validated as a draft/).waitFor();
    const draft=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;const recorded=draft.files.find((file:any)=>file.path.startsWith('knowledge/workflows/recorded_create_invoice_')&&file.is_draft);assert(recorded?.path.endsWith('.json'),'the reviewed flow is an unpublished individual JSON draft');assert(recorded.content.includes('fixture-only-value'));assert(recorded.content.includes('Operator note for the QA team'));for(const secret of ['PRIVATE_INPUT_SENTINEL','PRIVATE_PASSWORD_SENTINEL','PRIVATE_CONTENTEDITABLE_SENTINEL'])assert(!recorded.content.includes(secret));const parsed=JSON.parse(recorded.content);assert(parsed.steps.some((step:any)=>step.action==='wait'&&step.condition==='url'&&step.target==='/invoice/new'),'the actual observed page transition becomes a verification wait');assert.equal(parsed.steps.find((step:any)=>step.action==='select')?.value,'debit','safe option value, not its visible label, is replayable');const reviewStep=parsed.steps.find((step:any)=>step.action==='click'&&step.locator_candidates?.some((candidate:any)=>candidate.target?.by==='role'&&candidate.target?.name==='Review invoice'));assert(reviewStep,'the trusted operator click is recorded');assert.equal(reviewStep.target?.by,'test_id','the recommended target prefers a trusted stable test ID');assert.equal(reviewStep.locator_candidates?.[0]?.target?.value,'invoice-review');assert(reviewStep.locator_candidates?.some((candidate:any)=>candidate.verified===true&&candidate.target?.by==='role'&&candidate.target?.name==='Review invoice'),'plain-language role alternative is saved with the selected target');const runs=await(await fetch(`${api}/workflow-runs`,{headers:{cookie}})).json() as any;assert.equal(runs.runs.length,0,'saving the recording does not replay or start a workflow');assert.equal(reviewCount,1,'saving the draft does not repeat the recorded side effect');
    await studioPage.getByRole('link',{name:'Flows',exact:true}).click();
    await studioPage.getByRole('button',{name:'Publish'}).click();await studioPage.getByText('Validated workflows published to the current project.').waitFor({timeout:12000});const published=await(await fetch(`${api}/draft`,{headers:{cookie}})).json() as any;assert(published.files.some((file:any)=>file.path===recorded.path&&!file.is_draft),'the operator explicitly publishes from the normal Studio workbench');const [replay,replayResponse]=await Promise.all([client.callTool({name:'test_run_workflow',arguments:{workflow_id:parsed.id,environment:'local',expected_revision:browser.revision}}),browser.page.waitForResponse(response=>response.url()===`${origin}/review`&&response.request().method()==='POST')]);assert.equal(replayResponse.status(),200);assert.equal(replay.structuredContent.data.status,'passed',JSON.stringify(replay.structuredContent.data));assert.equal(reviewCount,2,'the separately approved runner replays the controlled fixture exactly once');
    // Restart on the authorized origin; leaving the captured origin tears down CDP listeners without waiting for Studio polling.
    await client.callTool({name:'browser_navigate',arguments:{url:`${origin}/home`,wait_until:'domcontentloaded'}});
    view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;
    const restart=await fetch(`${api}/flow-recording/start`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'record-fixture',browser_session_id:view.browser_sessions[0].browser_session_id,flow_name:'External navigation guard'})});assert.equal(restart.status,200);
    await browser.page.getByRole('link',{name:'New invoice'}).click();await browser.page.waitForURL('**/invoice/new');await browser.page.getByRole('link',{name:'External site'}).click();await browser.page.waitForURL(`${foreignOrigin}/outside`);for(let i=0;i<30&&(browser as any).operatorCapture;i++)await tick();assert.equal((browser as any).operatorCapture,undefined,'cross-origin navigation immediately detaches the isolated listener without polling Studio');
    view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;assert.equal(view.status,'paused');assert.match(view.notice,/origin changed|authorized starting origin/);assert(!JSON.stringify(view).includes('PRIVATE_INPUT_SENTINEL'));
    await client.callTool({name:'browser_navigate',arguments:{url:`${origin}/home`,wait_until:'domcontentloaded'}});view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;
    const popupStart=await fetch(`${api}/flow-recording/start`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'record-fixture',browser_session_id:view.browser_sessions[0].browser_session_id,flow_name:'Active tab guard'})});assert.equal(popupStart.status,200);
    const popupPromise=browser.page.waitForEvent('popup');await browser.page.getByRole('link',{name:'Open invoice in new tab'}).click();const popup=await popupPromise;await popup.waitForLoadState('domcontentloaded');for(let i=0;i<30&&(browser as any).operatorCapture;i++)await tick();assert.equal((browser as any).operatorCapture,undefined,'a popup changing the active tab promptly releases the capture');
    view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;assert.equal(view.status,'paused');
    await studioPage.getByRole('link',{name:'Recording',exact:true}).click();await recorder.getByRole('button',{name:'Discard reviewed steps'}).click();await recorder.getByRole('button',{name:'Discard review'}).click();await recorder.getByRole('button',{name:'Refresh'}).click();await recorder.getByRole('button',{name:'Stop & review'}).waitFor({state:'visible'});await recorder.getByRole('button',{name:'Stop & review'}).click();await recorder.getByText(/Review \d+ steps?/).waitFor();await recorder.getByRole('button',{name:'Discard reviewed steps'}).click();await recorder.getByRole('button',{name:'Discard review'}).click();
    await client.callTool({name:'browser_navigate',arguments:{url:`${origin}/locator-fixture`,wait_until:'domcontentloaded'}});await browser.page.getByRole('navigation',{name:'Finance'}).waitFor();view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;assert.equal(view.browser_sessions.length,1,'the same operator tab remains eligible for the locator fixture');const locatorFixtureTabId=String((browser as any).activeId),locatorFixtureSession=view.browser_sessions.find((item:any)=>item.label.endsWith(`active tab ${locatorFixtureTabId}`));assert(locatorFixtureSession,'the locator fixture session is bound to the exact synthetic browser tab');const locatorFixtureSessionId=locatorFixtureSession.browser_session_id,locatorFixtureTabIdentity={operatorOwned:Boolean(locatorFixtureSession.operator_owned),activeTabLabel:`active tab ${locatorFixtureTabId}`};await recorder.getByRole('button',{name:'Refresh'}).click();await recorder.getByLabel('Flow name').fill('Verified locator fixture');await recorder.getByRole('button',{name:'Start recording'}).click();await recorder.getByText('Recording',{exact:true}).waitFor();
    await browser.page.getByRole('navigation',{name:'Finance'}).getByRole('link',{name:'Accounting',exact:true}).click();await browser.page.getByRole('region',{name:'North panel'}).getByRole('button',{name:'Open'}).click();await browser.page.getByRole('dialog',{name:'Review dialog'}).getByRole('button',{name:'Confirm'}).click();await browser.page.frameLocator('#fixture-frame').getByRole('button',{name:'Frame action'}).click();await browser.page.locator('main > button').click();await waitForCapturedSteps(steps=>['Accounting','Open','Confirm','Frame action'].every(label=>steps.some(step=>step.kind==='click'&&step.label===label))&&steps.some(step=>step.kind==='click'&&step.ambiguous),'all exact, duplicate, iframe, and unmatched actions are captured before review');await recorder.getByRole('button',{name:'Stop & review'}).click();await recorder.locator('.locator-empty').last().waitFor();
    view=await(await fetch(`${api}/flow-recording`,{headers:{cookie}})).json() as any;const financeAction=view.steps.find((step:any)=>step.kind==='click'&&step.label==='Accounting'),openAction=view.steps.find((step:any)=>step.kind==='click'&&step.label==='Open'),dialogAction=view.steps.find((step:any)=>step.kind==='click'&&step.label==='Confirm'),frameAction=view.steps.find((step:any)=>step.kind==='click'&&step.label==='Frame action'),unmatchedAction=view.steps.find((step:any)=>step.kind==='click'&&step.ambiguous);assert(financeAction?.candidates?.some((candidate:any)=>candidate.target?.scope?.some((scope:any)=>scope.by==='role'&&scope.role==='navigation'&&scope.name==='Finance')),'duplicate navigation labels are scoped to their named navigation');assert(financeAction?.candidates?.some((candidate:any)=>candidate.target?.scope?.some((scope:any)=>scope.name==='Finance')&&candidate.target?.scope?.some((scope:any)=>scope.name==='Configuration')),'nested duplicate navigation labels keep their full breadcrumb');assert(financeAction.candidates.some((candidate:any)=>candidate.description.includes('Finance')&&candidate.description.includes('Configuration'))&&financeAction.candidates.some((candidate:any)=>candidate.description.includes('Finance')&&!candidate.description.includes('Configuration')),'ranked alternatives explain the full and shorter verified navigation paths');assert(openAction?.candidates?.some((candidate:any)=>candidate.target?.scope?.some((scope:any)=>scope.by==='role'&&scope.role==='region'&&scope.name==='North panel')),'same-name buttons are scoped to the card containing the clicked button');assert(dialogAction?.candidates?.some((candidate:any)=>candidate.target?.scope?.some((scope:any)=>scope.by==='role'&&scope.role==='dialog'&&scope.name==='Review dialog')),'same-name dialog buttons stay inside the dialog that contains the clicked button');assert.equal(frameAction?.candidates?.[0]?.target?.frame?.route,'/frame','same-origin iframe targets keep their frame route');assert(unmatchedAction?.ambiguous&&!unmatchedAction.target&&!unmatchedAction.candidates,'a control without a verified locator remains flagged with no first-match fallback');
    const frameOptionUi=recorder.locator('.locator-option').filter({hasText:frameAction.candidates[0].description}).first(),framePreviewButton=frameOptionUi.getByRole('button',{name:'Preview highlight'});await waitForPreviewableTab(framePreviewButton,locatorFixtureTabIdentity);
    assert(!JSON.stringify(view).includes('PRIVATE_INPUT_SENTINEL')&&!JSON.stringify(view).includes('PRIVATE_PASSWORD_SENTINEL')&&!JSON.stringify(view).includes('PRIVATE_CONTENTEDITABLE_SENTINEL'),'locator review does not reintroduce sensitive values');
    await framePreviewButton.click();await recorder.getByText('One matching control is highlighted briefly on the selected tab.').waitFor();const fixtureFrame=browser.page.frameLocator('#fixture-frame'),framePreviewStyle=fixtureFrame.locator('style[data-umb-locator-preview]');await framePreviewStyle.waitFor({state:'attached'});const framePreviewClass=await framePreviewStyle.getAttribute('data-umb-locator-preview');assert.ok(framePreviewClass);
    const frameActionButton=fixtureFrame.getByRole('button',{name:'Frame action'});assert.equal(await frameActionButton.evaluate((element,className)=>element.classList.contains(className),framePreviewClass),true,'the frame candidate highlights its exact control inside the same-origin frame');assert.equal(await fixtureFrame.locator(`.${framePreviewClass}`).count(),1);assert.equal(await browser.page.locator('style[data-umb-locator-preview]').count(),0,'frame preview styles stay inside the selected frame');
    await framePreviewStyle.waitFor({state:'detached'});assert.equal(await frameActionButton.evaluate((element,className)=>element.classList.contains(className),framePreviewClass),false,'the frame highlight clears after its brief preview');
    const reviewConfirmCandidate=dialogAction.candidates.find((candidate:any)=>candidate.target?.scope?.some((scope:any)=>scope.by==='role'&&scope.role==='dialog'&&scope.name==='Review dialog'));assert(reviewConfirmCandidate,'duplicate Confirm suggestions include the dialog containing the recorded button');const confirmOptionUi=recorder.locator('.locator-option').filter({hasText:reviewConfirmCandidate.description}).first();assert.equal(await confirmOptionUi.count(),1);const confirmPreviewButton=confirmOptionUi.getByRole('button',{name:'Preview highlight'});await waitForPreviewableTab(confirmPreviewButton,locatorFixtureTabIdentity);await confirmPreviewButton.click();await recorder.getByText('One matching control is highlighted briefly on the selected tab.').waitFor();const confirmPreviewStyle=browser.page.locator('style[data-umb-locator-preview]');await confirmPreviewStyle.waitFor({state:'attached'});const confirmPreviewClass=await confirmPreviewStyle.getAttribute('data-umb-locator-preview');assert.ok(confirmPreviewClass);const reviewConfirmButton=browser.page.getByRole('dialog',{name:'Review dialog'}).getByRole('button',{name:'Confirm'}),deleteConfirmButton=browser.page.getByRole('dialog',{name:'Delete dialog'}).getByRole('button',{name:'Confirm'});assert.equal(await reviewConfirmButton.evaluate((element,className)=>element.classList.contains(className),confirmPreviewClass),true,'the scoped candidate highlights the clicked duplicate button');assert.equal(await deleteConfirmButton.evaluate((element,className)=>element.classList.contains(className),confirmPreviewClass),false,'the other identically named button is never highlighted');assert.equal(await browser.page.locator(`.${confirmPreviewClass}`).count(),1);await confirmPreviewStyle.waitFor({state:'detached'});assert.equal(await reviewConfirmButton.evaluate((element,className)=>element.classList.contains(className),confirmPreviewClass),false,'the duplicate target highlight clears after preview');
    const northTarget=openAction.candidates.find((candidate:any)=>candidate.verified)?.target;assert(northTarget);await browser.page.evaluate(()=>{const parent=document.querySelector('main')!,north=parent.querySelector('[aria-label="North panel"]')!,south=parent.querySelector('[aria-label="South panel"]')!;parent.insertBefore(south,north);});await browser.act('click',northTarget);assert.equal(await browser.page.evaluate(()=>((window as any).clickedCard)),'north','reordered duplicate buttons still resolve to the exact captured card');
    await recorder.getByRole('button',{name:'Save reviewed flow as draft'}).first().click();await recorder.getByText(/has no verified locator/).waitFor();
    const logoutStart=await fetch(`${api}/flow-recording/start`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'record-fixture',browser_session_id:view.browser_sessions[0].browser_session_id,flow_name:'Logout cleanup'})});assert.equal(logoutStart.status,200);
    const loggedOut=await fetch(`${api}/logout`,{method:'POST',headers:{origin:studioOrigin,cookie,'content-type':'application/json'},body:'{}'});assert.equal(loggedOut.status,200);for(let attempt=0;attempt<30&&(browser as any).operatorCapture;attempt++)await tick();assert.equal((browser as any).operatorCapture,undefined,'Studio sign-out asynchronously tears down capture without waiting for Studio polling');
  }finally{
    pendingHome.send?.();
    await uiBrowser?.close().catch(()=>{});
    // Close the MCP transport/session before stopping its HTTP server, then close
    // each database handle before removing the temporary project (notably on Windows).
    if(mcpEndpoint&&mcpSessionId)await fetch(mcpEndpoint,{method:'DELETE',headers:{'mcp-session-id':mcpSessionId,authorization:`Bearer ${token}`}}).catch(()=>{});
    await client?.close().catch(()=>{});await transport?.close().catch(()=>{});await stopServer?.();
    for(const browser of browsers)await browser.close().catch(()=>{});
    store.close();await close(app);await close(foreign);
    for(let attempt=0;;attempt++){
      try{await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});break;}
      catch(error){if(attempt>=4||!['EBUSY','EPERM','ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code??''))throw error;await new Promise(resolve=>setTimeout(resolve,100*(attempt+1)));}
    }
    if(priorToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=priorToken;
  }
});

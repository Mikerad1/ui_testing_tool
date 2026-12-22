import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { testLearningWriter } from './helpers/learning.js';
import { Store } from '../src/memory/store.js';
import { serve } from '../src/mcp/server.js';
import { loadConfig, type Config } from '../src/config/config.js';
import { chromium } from 'playwright';
import { parse } from 'yaml';
import { parseWorkflowDocument } from '../src/workflow/contract.js';

const freePort=async()=>{const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=(server.address() as {port:number}).port;await new Promise<void>(resolve=>server.close(()=>resolve()));return port;};

test('Studio uses a separate operator session, strict same-origin writes, and explicit instance project selection',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-studio-auth-'));
  const invoice=await readFile(path.resolve('tests/fixtures/workflows/create-invoice.yaml'),'utf8');
  const payment=await readFile(path.resolve('tests/fixtures/workflows/record-payment.yaml'),'utf8');
  let studioRoot=path.resolve('dist/studio/browser');
  try{await access(path.join(studioRoot,'index.html'));}catch{studioRoot=path.join(root,'studio');await mkdir(studioRoot);await writeFile(path.join(studioRoot,'index.html'),'<html><base href="/studio/"><main>local studio shell</main></html>');}
  const port=await freePort(),operatorCode='known-test-only-secret',origin=`http://127.0.0.1:${port}`;
  const project=async(id:string)=>{
    const projectRoot=path.join(root,id),knowledgeRoot=path.join(projectRoot,'knowledge');
    await mkdir(path.join(knowledgeRoot,'workflows'),{recursive:true});
    await writeFile(path.join(knowledgeRoot,'workflows','create-invoice.yaml'),invoice);
    await writeFile(path.join(knowledgeRoot,'workflows','record-payment.yaml'),payment);
    await writeFile(path.join(knowledgeRoot,'application.yaml'),`schema_version: 1\nkind: application\nid: demo-app\nname: Demo application\nstart_screen: home\nroute_patterns: [{screen: home, path: /home}]\n`);
    await writeFile(path.join(knowledgeRoot,'role.yaml'),`schema_version: 1\nkind: role\nid: operator\nname: Operator\npermissions: [read]\n`);
    await writeFile(path.join(knowledgeRoot,'home.yaml'),`schema_version: 1\nkind: screen\nid: home\nname: Home\nroute: /home\nelements: [{id: submit, description: Submit, locator: {by: test_id, value: submit}}]\nactions: [{id: save, element: submit, effect: {navigates_to: next}}]\n`);
    await writeFile(path.join(knowledgeRoot,'next.yaml'),`schema_version: 1\nkind: screen\nid: next\nname: Next\nroute: /next\n`);
    await writeFile(path.join(knowledgeRoot,'navigation.yaml'),`schema_version: 1\nkind: navigation_rules\nid: routes\nname: Routes\nrules: [{id: home-next, from: home, to: next, via: {action: click, target: {by: test_id, value: submit}}, preconditions: [{state: authenticated}], verify: {condition: url_matches, pattern: /next}}]\n`);
    const configPath=path.join(projectRoot,'umb.config.yaml');
    await writeFile(configPath,`version: 1\nproject:\n  id: ${id}\n  name: Project ${id}\n  base_url: http://127.0.0.1:3000\nserver:\n  host: 127.0.0.1\n  port: ${port}\n  auth:\n    mode: none\nmemory:\n  database: ./memory.sqlite\nknowledge:\n  path: ./knowledge\n`);
    const loaded=await loadConfig(configPath,{loadEnv:false});loaded.config.server.port=port;
    return {config:loaded.config as Config,store:new Store(':memory:',id),projectRoot,configPath,knowledgeRoot,createBrowser:()=>({} as any)};
  };
  let stop:(()=>Promise<void>)|undefined;
  try{
    const publicProject=await project('public');
    const nonLoopback={...publicProject.config,server:{host:'0.0.0.0',port,auth:{mode:'none'}}} as unknown as Config;
    await assert.rejects(()=>serve(nonLoopback,{} as any,{} as any,{studioRoot,studioOperatorCode:operatorCode}),/Only loopback server binding is permitted/);
    const one=await project('one'),two=await project('two');
    const learningWriter=testLearningWriter(one.store), otherWriter=testLearningWriter(two.store);
    one.config.memory.persistent_learning_writes=true;
    const learning=await learningWriter.save('Select the credit option.','Start an invoice');
    const otherLearning=await otherWriter.save('Use staging-only defaults.','Other project note');
    stop=await serve(one.config,{} as any,{} as any,{projects:[{...one,learningWriter},two],studioRoot,studioOperatorCode:operatorCode});
    const studio=`${origin}/studio/`,index=await fetch(studio);assert.equal(index.status,200);assert.match(index.headers.get('content-security-policy')??'',/base-uri 'self'/);
    assert.equal(await index.clone().text().then(body=>body.includes(operatorCode)),false,'operator code is never included in client HTML');
    assert.equal((await fetch(`${studio}api/qa/history?project_id=one`)).status,401);
    assert.equal((await fetch(`${studio}api/dev/history?project_id=one`)).status,401);
    assert.equal((await fetch(`${studio}api/learnings?project_id=one`)).status,401);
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
    assert.equal((await fetch(`${studio}api/qa/history?project_id=one`,{headers:{cookie}})).status,409);
    const jiraCheck = (target: string, writeOrigin = origin) => fetch(`${studio}api/qa/history/jira-status`, {
      method:'POST', headers:{origin:writeOrigin,'content-type':'application/json',cookie},
      body:JSON.stringify({project_id:target,run_id:'fixture-run',offset:0}),
    });
    assert.equal((await jiraCheck('two','http://evil.invalid')).status,403);
    assert.equal((await jiraCheck('one')).status,409);
    assert.equal((await jiraCheck('two')).status,409,'no configured Jira provider means no live request');

    const otherScope=await fetch(`${studio}api/learnings?project_id=two&id=${otherLearning.id}`,{headers:{cookie}});
    assert.equal(otherScope.status,200);
    assert.equal((await otherScope.json() as {can_edit:boolean}).can_edit,false);
    assert.equal((await fetch(`${studio}api/learnings?project_id=two&id=${learning.id}`,{headers:{cookie}})).status,404);
    const learnEdit=(target:string, id:string, writeOrigin=origin)=>fetch(`${studio}api/learnings`,{
      method:'POST',headers:{origin:writeOrigin,'content-type':'application/json',cookie},
      body:JSON.stringify({project_id:target,id,title:'Update',content:'Correction'}),
    });
    assert.equal((await learnEdit('two',otherLearning.id,'http://evil.invalid')).status,403);
    assert.equal((await learnEdit('one',learning.id)).status,409);
    assert.equal((await learnEdit('two',otherLearning.id)).status,409);
    const devReport={run_id:'da46c8a5-84aa-467a-b779-7d26dfa1e9b8',work_item:'DEV-1',title:'Invoice totals',criteria:[
      {id:'AC-1',text:'Calculate invoice total',status:'covered',evidence:'Invoice unit test passed'},
      {id:'AC-2',text:'Handle cash rounding',status:'unverified'},
    ]};
    two.store.devHistory.record(devReport);
    one.store.devHistory.record({...devReport,title:'Invoice totals in one'});
    assert.equal((await fetch(`${studio}api/dev/history?project_id=one`,{headers:{cookie}})).status,409);
    assert.equal((await fetch(`${studio}api/dev/history?project_id=two&offset=-1`,{headers:{cookie}})).status,400);
    const devResponse=await fetch(`${studio}api/dev/history?project_id=two`,{headers:{cookie}});
    assert.equal(devResponse.status,200);
    const devPage=await devResponse.json() as {runs:Array<typeof devReport>};
    assert.deepEqual(devPage.runs[0]?.criteria,devReport.criteria);
    const currentHistory=await fetch(`${studio}api/qa/history?project_id=two`,{headers:{cookie}});
    assert.equal(currentHistory.status,200);
    assert.deepEqual((await currentHistory.json() as {runs:unknown[]}).runs,[]);
    assert.equal((await fetch(`${studio}api/qa/history/run?project_id=two&run_id=missing`,{headers:{cookie}})).status,404);
    const deselected=await fetch(`${studio}api/project`,{method:'POST',headers:{origin,'content-type':'application/json',cookie},body:JSON.stringify({project_id:null})});assert.equal(deselected.status,200);assert.equal((await deselected.json() as any).selected_project_id,null);
    let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
    try{browser=await chromium.launch({headless:true,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{})});}
    catch(error){if(process.env.UMB_REQUIRE_STUDIO_BROWSER==='1')throw error;console.warn('Skipping Studio browser interaction locally; set up the pinned Playwright Chromium for the full check.');}
    if(browser)try{
      const page=await browser.newPage(),requests=new Set<string>(),errors:string[]=[];page.on('request',item=>requests.add(new URL(item.url()).origin));page.on('pageerror',error=>errors.push(error.message));
      await page.goto(studio);const loginInput=page.locator('#operator-code');
      if(process.env.UMB_REQUIRE_STUDIO_BROWSER==='1')assert.equal(await loginInput.count(),1,'CI must load the real Angular Studio bundle, not the placeholder fixture.');
      if(await loginInput.count()){
        const screenshots=process.env.UMB_STUDIO_SCREENSHOT_DIR;
        await page.getByRole('heading',{name:'Connect to your local session'}).waitFor();
        assert.equal(await loginInput.getAttribute('type'),'password');
        if(screenshots){
          await mkdir(screenshots,{recursive:true});
          await page.setViewportSize({width:1760,height:1120});
          await page.screenshot({path:path.join(screenshots,'sign-in-desktop.png'),fullPage:true});
        }
        await page.setViewportSize({width:390,height:844});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'sign-in fits a narrow viewport');
        if(screenshots)await page.screenshot({path:path.join(screenshots,'sign-in-narrow.png'),fullPage:true});
        await page.setViewportSize({width:1280,height:900});
        await loginInput.fill('wrong-ui-code');
        await loginInput.press('Enter');
        await page.getByRole('alert').filter({hasText:/didn’t match/}).waitFor();
        assert.equal(await loginInput.inputValue(),'','a rejected operator code is cleared');
        assert.equal(await loginInput.getAttribute('aria-invalid'),'true');
        await loginInput.fill(operatorCode);await page.getByRole('button',{name:/Open Studio/}).click();
        await page.getByRole('heading',{name:'Choose a project',exact:true}).waitFor();
        const projectSearch=page.getByLabel('Search projects');
        await projectSearch.fill('not-a-loaded-project');
        await page.getByText('No projects match that search.').waitFor();
        assert.equal(await page.getByRole('button',{name:'Open project',exact:true}).count(),0);
        await projectSearch.fill('');
        await page.locator('.project-row').first().press('Enter');
        await page.getByRole('heading',{name:'Choose a project',exact:true}).waitFor();
        assert.equal((await page.evaluate(async()=>await (await fetch('/studio/api/session')).json() as any)).selected_project_id,null,'preview does not select the project server-side');
        if(screenshots){
          await page.setViewportSize({width:1760,height:1120});
          await page.screenshot({path:path.join(screenshots,'project-selector-desktop.png'),fullPage:true});
        }
        await page.setViewportSize({width:390,height:844});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'project selection stays within the narrow viewport');
        if(screenshots)await page.screenshot({path:path.join(screenshots,'project-selector-narrow.png'),fullPage:true});
        await page.setViewportSize({width:1280,height:900});
        await page.getByRole('button',{name:'Open project',exact:true}).click();
        await page.getByRole('heading',{name:'Flows'}).waitFor();
        const nav=page.getByRole('navigation',{name:'Studio pages'});
        assert.equal(await page.locator('.desktop-nav').isVisible(),true,'desktop uses the Studio sidebar');
        for(const group of ['Build','Knowledge','Operate']) await nav.getByText(group,{exact:true}).waitFor();
        await page.getByRole('button',{name:'Create invoice create-invoice',exact:true}).click();
        const steps=page.getByRole('navigation',{name:'Accessible step list'});
        const chooseStep=steps.getByRole('button',{name:/capture-invoice-number/});
        await chooseStep.press('Enter');
        assert.equal(await chooseStep.getAttribute('aria-pressed'),'true');
        assert.equal(await page.locator('.node-card[aria-label*="capture-invoice-number"]').getAttribute('aria-pressed'),'true');
        await page.getByLabel('Capture result as').waitFor();
        const more=page.locator('.more-steps');
        await more.locator('summary').press('Enter');
        await more.getByRole('button',{name:'+ Choice',exact:true}).waitFor();
        await more.locator('summary').press('Escape');
        assert.equal(await more.evaluate(el=>el.open),false,'grouped step menu is keyboard dismissible');
        if(screenshots){
          await mkdir(screenshots,{recursive:true});
          await page.setViewportSize({width:1760,height:1120});
          await page.getByRole('button',{name:'Record payment record-payment',exact:true}).click();
          await page.locator('.node-card[aria-label*="invoice-choice"]').click();
          await page.screenshot({path:path.join(screenshots,'workflow-desktop.png'),fullPage:true});
          await page.getByRole('button',{name:'Create invoice create-invoice',exact:true}).click();
        }
        await page.setViewportSize({width:900,height:950});
        assert.equal(await steps.isVisible(),true);
        assert.equal(await page.locator('.inspector').isVisible(),true);
        await page.setViewportSize({width:390,height:844});
        assert.equal(await steps.isVisible(),true,'narrow workflow layout keeps the keyboard-accessible list');
        assert.equal(await page.locator('.canvas-scroll').isVisible(),false,'narrow graph is opt-in');
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'narrow workflow layout has no page overflow');
        await page.getByRole('button',{name:'Show diagram'}).click();
        await page.locator('.canvas-scroll').waitFor({state:'visible'});
        await page.getByRole('button',{name:'Hide diagram'}).click();
        if(screenshots)await page.screenshot({path:path.join(screenshots,'workflow-narrow.png'),fullPage:true});
        await page.setViewportSize({width:1280,height:900});
        await nav.getByRole('link',{name:'Learnings',exact:true}).click();
        await page.getByRole('heading',{name:'Learnings',exact:true}).waitFor();
        await page.getByLabel('Find a learning').fill('credit');
        await page.getByRole('button',{name:'Search',exact:true}).click();
        await page.getByText('Start an invoice',{exact:true}).click();
        await page.getByRole('button',{name:'Edit learning'}).click();
        await page.getByLabel('Title',{exact:true}).fill('Correct invoice steps');
        await page.getByLabel('Learning',{exact:true}).fill('Use the Debit menu for debit invoices.');
        await page.getByRole('button',{name:'Save correction'}).click();
        await page.getByRole('status').filter({hasText:'Correction saved'}).waitFor();
        await page.getByText('Use the Debit menu for debit invoices.',{exact:true}).waitFor();
        assert.equal(one.store.getTrustedNode(learning.id),null);
        assert.equal(one.store.listStudioLearnings('Debit menu',0).notes[0]?.title,'Correct invoice steps');
        await nav.getByRole('link',{name:'Dev History',exact:true}).click();
        await page.getByRole('heading',{name:'Dev History',exact:true}).waitFor();
        await page.getByText('1 / 2 covered',{exact:true}).waitFor();
        await page.getByText('Invoice totals in one',{exact:true}).click();
        await page.getByText('Invoice unit test passed',{exact:false}).waitFor();
        await page.getByText('Unverified',{exact:true}).waitFor();
        await nav.getByRole('link',{name:'QA history',exact:true}).click();
        await page.getByRole('heading',{name:'QA history',exact:true}).waitFor();
        await page.getByText('No matching QA runs.',{exact:false}).waitFor();
        await page.getByLabel('Issue key or run ID').fill('QA-101');
        await page.getByRole('button',{name:'Search',exact:true}).click();
        await page.getByText('No matching QA runs.',{exact:false}).waitFor();
        await page.route('**/qa/history?*',route=>{
          const next=new URL(route.request().url()).searchParams.get('offset')==='25';
          return route.fulfill({json:{project_id:'one',runs:[{
            run_id:next?'fixture-run-page-two':'fixture-run',issue_keys:next?['QA-103']:['QA-101','QA-102'],
            created_at:'2026-12-07T10:12:00Z',execution_status:'partial',
          }],has_more:!next}});
        });
        const questionId='a'.repeat(64),clarificationRequests:any[]=[];
        await page.route('**/qa/clarifications/respond',route=>{
          const body=route.request().postDataJSON() as any;clarificationRequests.push(body);
          return route.fulfill({json:{project_id:'one',run_id:'fixture-run-page-two',can_respond:true,clarifications:[{id:questionId,text:'Which status must be displayed?',answer:body.answer}]}});
        });
        await page.route('**/qa/history/run?*',route=>{
          const requested=new URL(route.request().url()).searchParams.get('run_id');
          if(requested==='fixture-run-page-two')return route.fulfill({json:{project_id:'one',run_id:requested,jira_status_available:false,stories:[{key:'QA-103'}],pull_requests:[],xray:[],attempts:[],can_respond:true,clarifications:[{id:questionId,text:'Which status must be displayed?'}]}});
          return route.fulfill({json:{
          project_id:'one',run_id:'fixture-run',jira_status_available:true,jira_publication_revision:'fixture-revision',stories:[{key:'QA-101'},{key:'QA-102'}],
          pull_requests:[{label:'web #39',url:'https://github.com/example/web/pull/39',status:'merged'}],
          xray:[{status:'created',updated_at:'2026-12-07T10:12:00Z',tests:[{key:'QA-103',scenario_id:'sc-1'}]}],
          attempts:[{attempt_id:'one',attempt_number:1,status:'partial',started_at:'2026-12-07T10:14:00Z',session_ref:'1a4a80c8f42b',
            scenarios:[{scenario_id:'sc-1',title:'Create an invoice from checkout',outcome:'passed'}],playwright:{status:'generated',verification:'discovered',files:[{path:'tests/e2e/invoice.spec.ts',change:'added',scenario_ids:['sc-1']}]}}],
        }});});
        const publicationRequests:any[]=[];
        await page.route('**/api/qa/jira-publication',async route=>{
          const body=route.request().postDataJSON() as any;publicationRequests.push(body);
          if(body.action==='destinations')return route.fulfill({json:{site:'https://fixture.atlassian.net',project:'SHOP',source_issue:'SHOP-7',issue_types:[{id:'10001',name:'Test'}],xray_enabled:false}});
          if(body.action==='preview')return route.fulfill({json:{approval_token:'1234567890123.'+'a'.repeat(64),issue_type_id:'10001',issue_type_name:'Test',site:'https://fixture.atlassian.net',project:'SHOP',source_issue:'SHOP-7',revision:'fixture-revision',issues:[{scenario_id:'scenario-1',state:'ready',fields:{project:{key:'SHOP'},issuetype:{id:'10001'},summary:'Approved synthetic test',description:{type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'Reviewed fixture'}]}]},labels:['umb-qa-fixture']}}]}});
          return route.fulfill({json:{issues:[{scenario_id:'scenario-1',state:'created',issue_key:'SHOP-101'}]}});
        });
        let jiraStatusRequests=0;
        await page.route('**/qa/history/jira-status',route=>{
          jiraStatusRequests+=1;
          return route.fulfill({json:{project_id:'one',run_id:'fixture-run',statuses:[{key:'QA-101',status:'In Review'}],has_more:false}});
        });
        await page.getByRole('button',{name:'Refresh',exact:true}).click();
        const pageControls=page.getByRole('navigation',{name:'QA history pages'});
        await pageControls.getByRole('button',{name:'Next',exact:true}).click();
        await page.getByText('QA-103',{exact:true}).waitFor();
        assert.equal(await pageControls.getByRole('button',{name:'Next',exact:true}).isDisabled(),true);
        await page.getByText('QA-103',{exact:true}).click();
        const clarificationPanel=page.getByRole('region',{name:'Questions from the QA agent'});
        await clarificationPanel.getByText('Which status must be displayed?',{exact:true}).waitFor();
        await clarificationPanel.getByLabel('Your response').fill('Show the confirmed status.');
        await clarificationPanel.getByRole('button',{name:'Save response'}).click();
        await clarificationPanel.getByText('Show the confirmed status.',{exact:false}).waitFor();
        assert.deepEqual(clarificationRequests,[{project_id:'one',run_id:'fixture-run-page-two',question_id:questionId,answer:'Show the confirmed status.'}]);
        assert.equal(await clarificationPanel.getByRole('button',{name:'Save response'}).count(),0);
        assert.equal(publicationRequests.length,0,'a pending clarification does not publish anything');
        await pageControls.getByRole('button',{name:'Previous',exact:true}).click();
        await page.getByText('QA-101, QA-102',{exact:true}).click();
        await page.getByText('Create an invoice from checkout',{exact:true}).waitFor();
        await page.getByRole('heading',{name:'Jira destination'}).waitFor();
        assert.equal(publicationRequests[0]?.action,'destinations','opening the approved panel only loads Jira metadata');
        await page.getByLabel('Jira issue type').selectOption('10001');
        await page.getByRole('button',{name:'Preview Jira fields'}).click();
        const previewSummary=page.locator('umb-qa-jira-publish .preview-list > li > details > summary');
        await previewSummary.filter({hasText:'Approved synthetic test'}).waitFor();
        assert.equal((await previewSummary.textContent())?.trim(),'Approved synthetic test');
        assert.equal(publicationRequests.filter(item=>item.action==='publish').length,0,'preview never publishes without explicit approval');
        await page.getByLabel(/I approve this exact preview/).check();
        await page.getByRole('button',{name:'Approve and publish to Jira'}).click();
        await page.getByText('SHOP-101',{exact:true}).waitFor();
        assert.equal(publicationRequests.at(-1)?.confirmed,true);
        assert.equal(publicationRequests.at(-1)?.revision,'fixture-revision');
        assert.equal(jiraStatusRequests,0,'opening a saved run does not fetch live Jira status');
        await page.getByRole('button',{name:'Check Jira statuses',exact:true}).click();
        await page.getByText('In Review',{exact:true}).waitFor();
        const runDetail=page.getByRole('region',{name:'QA-101, QA-102'});
        await runDetail.getByText('tests/e2e/invoice.spec.ts',{exact:true}).waitFor();
        await runDetail.getByText('Discovery checked, not run',{exact:true}).waitFor();
        await runDetail.getByText('Passed',{exact:true}).waitFor();
        if(screenshots){
          await page.setViewportSize({width:1760,height:1120});
          await page.screenshot({path:path.join(screenshots,'qa-history-desktop.png'),fullPage:true});
        }
        await page.setViewportSize({width:390,height:844});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'QA history stays within the narrow viewport');
        assert.equal(await runDetail.isVisible(),true);
        if(screenshots)await page.screenshot({path:path.join(screenshots,'qa-history-narrow.png'),fullPage:true});
        await page.setViewportSize({width:390,height:844});
        const menu=page.locator('.page-menu');
        await menu.locator('summary').press('Enter');
        await nav.getByRole('link',{name:'Recording',exact:true}).click();
        await page.getByRole('heading',{name:'Recording',level:1}).waitFor();
        assert.equal(await page.locator('.flows-page').isVisible(),false,'the editor does not stack under Recording');
        assert.equal(await menu.evaluate(el=>el.open),false,'navigation closes the drawer');
        await menu.locator('summary').press('Enter');
        await menu.locator('summary').press('Escape');
        assert.equal(await menu.evaluate(el=>el.open),false,'Escape closes the drawer');
        await page.setViewportSize({width:1280,height:900});
        await nav.getByRole('link',{name:'Runtime config'}).click();
        await page.getByRole('heading',{name:'Runtime config',level:1}).waitFor();
        assert.equal(new URL(page.url()).hash,'#runtime','Studio pages have deep links');
        await page.goBack();
        await page.getByRole('heading',{name:'Recording',level:1}).waitFor();
        await page.goForward();
        await page.reload();
        await page.getByRole('heading',{name:'Runtime config',level:1}).waitFor();
        const consoleErrors=page.locator('.runtime-panel').getByLabel('Console errors');
        await consoleErrors.waitFor();
        await consoleErrors.uncheck();
        await page.getByRole('button',{name:'Review diff & impact'}).click();
        const diff=page.getByRole('region',{name:'Configuration diff and apply impact'});
        await diff.getByText('browser.diagnostics.console_errors',{exact:true}).waitFor();
        await page.getByRole('button',{name:'Apply reviewed changes'}).click();
        try { await page.getByText('Reviewed settings were saved. Live and next-run values are active; restart-only values remain pending.').waitFor({ timeout: 8000 }); }
        catch { throw new Error(`Runtime config apply did not complete: ${await page.locator('.runtime-panel').innerText()}`); }
        assert.equal(await consoleErrors.isChecked(),false,'the Angular workbench displays the newly effective value after a reviewed no-restart apply');
        await nav.getByRole('link',{name:'Flows',exact:true}).click();
        await page.getByRole('button',{name:'Create invoice create-invoice',exact:true}).click();
        await page.locator('.node-card[aria-label*="capture-invoice-number"]').click();
        await page.getByLabel('Capture result as').waitFor();
        await page.getByRole('button',{name:/\+ Action/}).click();
        await page.getByRole('button',{name:/Click a control: step_1/}).waitFor();
        const timeout = page.getByLabel('Timeout (ms)');
        await timeout.fill('120000');
        assert.equal(await timeout.evaluate((input: HTMLInputElement) => input.validity.valid), true);
        await page.locator('.settings-details summary').click();
        await page.getByRole('heading',{name:'Preconditions'}).waitFor();
        await page.getByRole('button',{name:/Add precondition/}).click();
        await page.getByRole('checkbox',{name:/Compact page snapshot/}).check();
        const stopAfterFailure=page.getByRole('checkbox',{name:/Stop after failure/});
        assert.equal(await stopAfterFailure.isChecked(),true,'failure handling remains bounded to stop, with optional evidence capture');
        assert.equal(await stopAfterFailure.isDisabled(),true,'the required stop behavior cannot be changed into automatic recovery');
        await nav.getByRole('link',{name:'Project knowledge',exact:true}).click();
        const knowledge=page.locator('umb-knowledge-studio');
        await knowledge.getByText('Save the current flow to draft before editing project knowledge. This protects both sets of changes.').waitFor();
        assert.equal(await knowledge.getByLabel('Add record').isDisabled(),true,'knowledge edits are paused while the open flow has unsaved changes');
        await page.getByRole('link',{name:'Flow has unsaved changes'}).click();
        await page.getByRole('heading',{name:'Flows',level:1}).waitFor();
        assert.equal(await page.getByLabel('Timeout (ms)').inputValue(),'120000','the unsaved flow survives page navigation');
        await page.getByRole('button',{name:'Save draft'}).click();
        await page.getByText('Draft saved and validated. It is not active until you publish it.').waitFor();
        await page.getByRole('button',{name:'Record payment record-payment',exact:true}).click();
        await page.locator('.node-card[aria-label*="invoice-choice"]').click();
        await page.getByRole('button',{name:/\+ Action/}).click();
        await page.getByRole('button',{name:/Click a control: step_1/}).waitFor();
        assert.equal(await page.getByLabel('Continue to').inputValue(),'use-existing-invoice','adding from a decision inserts the action into the selected true branch');
        await page.getByRole('button',{name:'Save draft'}).click();
        await page.getByText('Draft saved and validated. It is not active until you publish it.').waitFor();
        const draft = await page.evaluate(async () => {
          const response = await fetch('/studio/api/draft');
          if (!response.ok) throw new Error(`Could not read saved workflow draft: ${response.status}`);
          return await response.json() as {files: Array<{path: string; content: string; is_draft: boolean}>};
        });
        const savedInvoice = draft.files.find(file => file.path === 'knowledge/workflows/create-invoice.yaml');
        assert.match(savedInvoice?.content ?? '', /timeout_ms["\s]*:\s*120000/);
        const savedPayment = draft.files.find(file => file.path === 'knowledge/workflows/record-payment.yaml');
        assert.equal(savedPayment?.is_draft, true, 'the branch edit is saved in the draft, not published');
        const savedSteps = parseWorkflowDocument(parse(savedPayment!.content)).steps;
        const decision = savedSteps.find(step => step.id === 'invoice-choice');
        assert.equal(decision?.action, 'decision');
        assert.equal(decision.on_true, 'step_1');
        assert.equal(decision.on_false, 'create-invoice');
        assert.equal(savedSteps.find(step => step.id === 'step_1')?.next, 'use-existing-invoice');
        await page.locator('.node-card[aria-label*="invoice-choice"]').click();
        assert.equal(await page.getByLabel('Yes, go to').inputValue(), 'step_1');
        assert.equal(await page.getByLabel('No, go to').inputValue(), 'create-invoice');
        await nav.getByRole('link',{name:'Project knowledge',exact:true}).click();
        await knowledge.getByRole('heading',{name:'Project knowledge'}).waitFor();
        const homeRecord=knowledge.getByRole('button',{name:/Home\s+home/});
        await homeRecord.press('Enter');
        await page.waitForFunction(()=>Boolean(document.querySelector('umb-knowledge-studio .record.active[aria-pressed="true"]')?.textContent?.includes('Home')));
        const recordEditor=knowledge.getByRole('region',{name:'Knowledge record form'});
        await recordEditor.getByRole('heading',{name:'Elements and locators'}).waitFor();
        await recordEditor.getByRole('heading',{name:'Actions',exact:true}).waitFor();
        if(screenshots){
          await page.setViewportSize({width:1760,height:1120});
          await page.screenshot({path:path.join(screenshots,'knowledge-desktop.png'),fullPage:true});
        }
        await page.setViewportSize({width:390,height:844});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'knowledge editing stays in the narrow viewport');
        assert.equal(await recordEditor.getByLabel('Record ID').inputValue(),'home');
        if(screenshots)await page.screenshot({path:path.join(screenshots,'knowledge-narrow.png'),fullPage:true});
        await page.setViewportSize({width:1280,height:900});
        assert.equal(await knowledge.getByLabel('Record ID').inputValue(),'home');
        await knowledge.getByLabel('Record ID').fill('dashboard');
        await knowledge.locator('details').filter({hasText:'Submit · submit'}).locator('summary').click();
        await knowledge.getByLabel('Element ID').fill('save_button');
        await knowledge.locator('.impact').waitFor();
        assert.match(await knowledge.locator('.impact').innerText(),/application\.yaml|navigation\.yaml/,'rename impact lists the source records that will be rewritten');
        await knowledge.locator('.record-editor footer').getByRole('button',{name:'Save draft'}).click();
        try{await knowledge.getByText('Draft saved and validated. Publish when ready.').waitFor({timeout:8000});}catch{const state=await page.evaluate(async()=>await(await fetch('/studio/api/draft')).json() as any);throw new Error(`Knowledge save did not validate: ${await knowledge.innerText()}\n${JSON.stringify(state.validation)}\n${JSON.stringify(state.files.filter((file:any)=>['knowledge/application.yaml','knowledge/home.yaml','knowledge/navigation.yaml'].includes(file.path)).map((file:any)=>[file.path,file.content]))}`);}
        const knowledgeDraft=await page.evaluate(async()=>{const response=await fetch('/studio/api/draft');if(!response.ok)throw new Error(`Could not read knowledge draft: ${response.status}`);return await response.json() as {files:Array<{path:string;content:string;is_draft:boolean}>};});
        const draftContent=(name:string)=>parse(knowledgeDraft.files.find(file=>file.path===`knowledge/${name}`)!.content) as any;
        assert.equal(draftContent('application.yaml').start_screen,'dashboard');
        assert.equal(draftContent('application.yaml').route_patterns[0].screen,'dashboard');
        assert.equal(draftContent('home.yaml').id,'dashboard');
        assert.equal(draftContent('home.yaml').elements[0].id,'save_button');
        assert.equal(draftContent('home.yaml').actions[0].element,'save_button');
        assert.equal(draftContent('navigation.yaml').rules[0].from,'dashboard');
        assert.equal(await readFile(path.join(one.knowledgeRoot,'home.yaml'),'utf8'),`schema_version: 1\nkind: screen\nid: home\nname: Home\nroute: /home\nelements: [{id: submit, description: Submit, locator: {by: test_id, value: submit}}]\nactions: [{id: save, element: submit, effect: {navigates_to: next}}]\n`,'the editor saves a draft without publishing active knowledge');

        await knowledge.getByRole('button',{name:'Add record'}).click();
        await knowledge.getByLabel('Record type').selectOption('role');
        await knowledge.getByLabel('Stable ID').fill('finance-operator');
        await knowledge.getByRole('button',{name:'Create draft'}).click();
        await knowledge.getByLabel('Permissions').fill('["read","manage_invoices"]');
        await knowledge.locator('.record-editor footer').getByRole('button',{name:'Save draft'}).click();
        await knowledge.getByText('Draft saved and validated. Publish when ready.').waitFor();
        const roleDraft=await page.evaluate(async()=>await(await fetch('/studio/api/draft')).json() as {files:Array<{path:string;content:string;is_draft:boolean}>});
        const roleFile=roleDraft.files.find(file=>file.path==='knowledge/studio/finance-operator.yaml');
        assert.ok(roleFile?.is_draft);assert.deepEqual(parse(roleFile!.content).permissions,['read','manage_invoices']);

        await knowledge.getByRole('button',{name:/Routes\s+routes/}).click();
        assert.equal(await knowledge.getByLabel('From screen').inputValue(),'dashboard','the dynamic screen picker selects the renamed target');
        assert.equal(await knowledge.getByLabel('Check name').inputValue(),'state');
        assert.equal(await knowledge.getByLabel('Expected value').inputValue(),'authenticated');
        assert.equal(await knowledge.getByLabel('Condition').inputValue(),'url_matches');
        assert.equal(await knowledge.getByLabel('Pattern (optional)').inputValue(),'/next');
        await knowledge.getByLabel('Expected value').fill('signed-in');
        await knowledge.getByLabel('Pattern (optional)').fill('/invoices');
        await knowledge.locator('.record-editor footer').getByRole('button',{name:'Save draft'}).click();
        await knowledge.getByText('Draft saved and validated. Publish when ready.').waitFor();
        const navDraft=await page.evaluate(async()=>await(await fetch('/studio/api/draft')).json() as {files:Array<{path:string;content:string}>});
        const savedRule=parse(navDraft.files.find(file=>file.path==='knowledge/navigation.yaml')!.content) as any;
        assert.equal(savedRule.rules[0].preconditions[0].state,'signed-in');
        assert.equal(savedRule.rules[0].verify.pattern,'/invoices');
        await knowledge.getByRole('button',{name:/Home\s+dashboard/}).click();
        await knowledge.locator('details').filter({hasText:'Submit · save_button'}).locator('summary').click();
        await knowledge.getByRole('button',{name:'Remove element'}).click();
        assert.match(await knowledge.locator('.impact.warning').innerText(),/actions\[0\]\.element/,'element deletion previews its action references');
        await knowledge.locator('.impact.warning').getByRole('button',{name:'Cancel'}).click();
        await knowledge.getByRole('button',{name:'Delete',exact:true}).click();
        const screenDeleteImpact=await knowledge.locator('.impact.warning').innerText();
        assert.match(screenDeleteImpact,/application\.yaml/);assert.match(screenDeleteImpact,/navigation\.yaml/);
        await knowledge.locator('.impact.warning').getByRole('button',{name:'Cancel'}).click();
        await page.getByRole('button',{name:/Choose another project/}).click();await page.getByRole('heading',{name:/Choose a project/}).waitFor();
        const browserCredentials=await page.evaluate(()=>({cookie:document.cookie,localStorage:Object.keys(localStorage),sessionStorage:sessionStorage.length,url:location.href}));
        assert.equal(browserCredentials.cookie,'','Studio session credentials remain HttpOnly');
        assert.deepEqual(browserCredentials.localStorage.sort(),['umb-studio-flow-layout:one:create-invoice','umb-studio-flow-layout:one:record-payment'],'only non-executable canvas positions may be stored in the browser');
        assert.equal(browserCredentials.sessionStorage,0);assert.equal(browserCredentials.url,`${studio}#knowledge`);assert.equal(browserCredentials.url.includes(operatorCode),false,'operator code is not placed in the URL');
        await page.getByRole('button',{name:'End session',exact:true}).click();
        await page.getByRole('heading',{name:'Connect to your local session'}).waitFor();
        assert.equal(await page.evaluate(async()=>await fetch('/studio/api/session').then(r=>r.status)),401,'ending the local session revokes the browser session');
        assert.deepEqual([...requests],[origin],'Studio loads no third-party requests');assert.deepEqual(errors,[],'Studio UI runs without browser exceptions');
      }
    }finally{await browser?.close();}
    const spoofedStatus=await new Promise<number>((resolve,reject)=>{const spoof=request({hostname:'127.0.0.1',port,path:'/studio/',headers:{host:`evil.invalid:${port}`}},response=>{response.resume();resolve(response.statusCode??0);});spoof.on('error',reject);spoof.end();});assert.equal(spoofedStatus,403,'untrusted Host header is rejected');
  }finally{await stop?.();await rm(root,{recursive:true,force:true});}
});

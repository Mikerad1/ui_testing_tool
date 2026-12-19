import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { chromium } from 'playwright';
import { Store } from '../src/memory/store.js';
import { testWriter } from './helpers/learning.js';
import { runWorkflow } from '../src/workflow/runner.js';
import { serve } from '../src/mcp/server.js';
import type { Config } from '../src/config/config.js';

async function freePort(){const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=(server.address() as any).port as number;await new Promise<void>(resolve=>server.close(()=>resolve()));return port;}

test('two local projects exchange flow bundles as a validated, isolated draft with explicit publish boundary',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-flow-share-')),port=await freePort(),origin='http://127.0.0.1:'+port,operatorCode='test-only-operator-code';
  const rootFlow=await readFile(path.resolve('tests/fixtures/workflows/record-payment.yaml'),'utf8'),childFlow=await readFile(path.resolve('tests/fixtures/workflows/create-invoice.yaml'),'utf8');
  const projects:any[]=[];const stores:Store[]=[];let stop:(()=>Promise<void>)|undefined;
  const createProject=async(id:string,shared:boolean,uiTarget=false)=>{
    const projectRoot=path.join(root,id),knowledgeRoot=path.join(projectRoot,'knowledge'),workflowDir=path.join(knowledgeRoot,'workflows');await mkdir(workflowDir,{recursive:true});
    if(!uiTarget){
      const payment=parse(rootFlow) as any;
      if(shared){payment.name='Local Record Payment';payment.steps.find((step:any)=>step.id==='use-existing-invoice').target={screen:'payment-home',element:'invoice-number'};}
      else payment.steps.find((step:any)=>step.id==='use-existing-invoice').target={screen:'billing-home',element:'invoice-id'};
      await writeFile(path.join(workflowDir,'record-payment.yaml'),stringify(payment));
      const child=parse(childFlow) as any;if(shared)child.name='Local Create Invoice';await writeFile(path.join(workflowDir,'create-invoice.yaml'),stringify(child));
      if(shared)await writeFile(path.join(workflowDir,'invoice-absence-negative.yaml'),stringify({schema_version:1,kind:'workflow',id:'invoice-absence-negative',name:'Invoice absence negative assertion',steps:[{id:'assert-no-invoice',action:'assert',condition:'count',target:{by:'test_id',value:'invoice-row'},expected:0}]}));
    }
    if(shared||uiTarget)await writeFile(path.join(knowledgeRoot,'payment.yaml'),'schema_version: 1\nkind: screen\nid: payment-home\nname: Payment\nelements:\n  - id: invoice-number\n    locator: {by: test_id, value: invoice-number}\n');
    if(!shared&&!uiTarget)await writeFile(path.join(knowledgeRoot,'billing.yaml'),'schema_version: 1\nkind: screen\nid: billing-home\nname: Billing\nelements:\n  - id: invoice-id\n    locator: {by: test_id, value: invoice-id}\n');
    const configPath=path.join(projectRoot,'umb.config.yaml');await writeFile(configPath,'version: 1\nproject:\n  id: '+id+'\n  name: Project '+id+'\n  base_url: http://127.0.0.1:3000\nserver:\n  host: 127.0.0.1\n  port: '+port+'\n  auth:\n    mode: none\nmemory:\n  database: ./memory.sqlite\nknowledge:\n  path: ./knowledge\n');
    const config={version:1,project:{id,name:'Project '+id,base_url:'http://127.0.0.1:3000'},server:{host:'127.0.0.1',port,auth:{mode:'none'}},browser:{allowed_origins:[]},memory:{database:'./memory.sqlite'},knowledge:{path:'./knowledge'}} as unknown as Config;
    const store=new Store(path.join(projectRoot,'memory.sqlite'),id);stores.push(store);const learningWriter=testWriter(store);projects.push({config,store,learningWriter,projectRoot,configPath,knowledgeRoot,createBrowser:()=>({} as any)});return{config,configPath,knowledgeRoot,store,learningWriter};
  };
  try{
    const source=await createProject('share-source',false),destination=await createProject('share-target',true),uiTarget=await createProject('share-ui-target',false,true),groupTarget=await createProject('share-group-target',false,true),studioRoot=path.resolve('dist/studio/browser');
    stop=await serve(source.config,source.store,{} as any,{projects,studioRoot,studioOperatorCode:operatorCode});
    const studio=origin+'/studio/',headers={origin,'content-type':'application/json'};
    const login=await fetch(studio+'api/session',{method:'POST',headers,body:JSON.stringify({operator_code:operatorCode})});assert.equal(login.status,200);
    const cookie=(login.headers.get('set-cookie')??'').split(';',1)[0]!;
    assert.equal((await fetch(studio+'api/project',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-source'})})).status,200);
    const sourceDraft=await(await fetch(studio+'api/draft',{headers:{cookie}})).json() as any;
    const exportResponse=await fetch(studio+'api/flow-bundle/export',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-source',workflow_id:'record-payment',layout:{'invoice-choice':{x:120,y:80}}})});assert.equal(exportResponse.status,200);
    const bundle=(await exportResponse.json() as any).bundle;assert.equal(bundle.root_workflow_id,'record-payment');assert.deepEqual(bundle.screens.map((screen:any)=>screen.id),['billing-home']);
    assert.equal((await fetch(studio+'api/project',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-target'})})).status,200);
    const targetDraft=await(await fetch(studio+'api/draft',{headers:{cookie}})).json() as any;
    const choices={'workflow:record-payment':{strategy:'copy',id:'record-payment-shared'},'workflow:create-invoice':{strategy:'copy',id:'create-invoice-shared'},'screen:billing-home':{strategy:'map',id:'payment-home'},'element:billing-home/invoice-id':{strategy:'map',id:'invoice-number'}};
    const previewResponse=await fetch(studio+'api/flow-bundle/preview',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-target',bundle,choices,base_revision:targetDraft.source_revision,draft_revision:targetDraft.draft_revision})});assert.equal(previewResponse.status,200);const preview=await previewResponse.json() as any;assert.equal(preview.validation?.valid,true,JSON.stringify(preview));assert.equal(preview.requires_choices,false);assert(!('evidence' in preview));
    const importResponse=await fetch(studio+'api/flow-bundle/import',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-target',bundle,choices,base_revision:targetDraft.source_revision,draft_revision:targetDraft.draft_revision})});assert.equal(importResponse.status,200);const imported=await importResponse.json() as any;assert.equal(imported.root_workflow_id,'record-payment-shared');
    const draft=await(await fetch(studio+'api/draft',{headers:{cookie}})).json() as any;const importedFile=draft.files.find((file:any)=>file.path==='knowledge/workflows/record-payment-shared.json');assert(importedFile?.is_draft,'Import is persisted in Studio draft space only');const importedWorkflow=JSON.parse(importedFile.content);assert.equal(importedWorkflow.steps.find((step:any)=>step.id==='create-invoice').workflow_id,'create-invoice-shared');assert.deepEqual(importedWorkflow.steps.find((step:any)=>step.id==='use-existing-invoice').target,{screen:'payment-home',element:'invoice-number'});
    assert.equal(await readFile(path.join(destination.knowledgeRoot,'workflows','record-payment-shared.json'),'utf8').then(()=>true).catch(()=>false),false,'import must not write active knowledge before publication');assert.equal(destination.store.getByTypeKey('workflow','record-payment-shared'),null,'draft-only flow is not agent-visible');
    const stale=await fetch(studio+'api/flow-bundle/import',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-source',bundle,choices,base_revision:sourceDraft.source_revision,draft_revision:sourceDraft.draft_revision})});assert.equal(stale.status,409,'a tab with an outdated selected project cannot import into the wrong project');
    const versionFailure=await fetch(studio+'api/flow-bundle/import',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-target',bundle:{...bundle,version:99},choices,base_revision:draft.source_revision,draft_revision:draft.draft_revision})});assert.equal(versionFailure.status,400);
    const invalidReference=structuredClone(bundle);invalidReference.workflows.find((item:any)=>item.id==='record-payment')!.document.steps.find((step:any)=>step.id==='use-existing-invoice')!.target.element='not-a-local-element';
    const invalidChoices={...choices,'workflow:record-payment':{strategy:'copy',id:'record-payment-invalid'},'workflow:create-invoice':{strategy:'copy',id:'create-invoice-invalid'}};
    const referenceFailure=await fetch(studio+'api/flow-bundle/import',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-target',bundle:invalidReference,choices:invalidChoices,base_revision:draft.source_revision,draft_revision:draft.draft_revision})});assert.equal(referenceFailure.status,422,await referenceFailure.clone().text());
    const afterInvalid=await(await fetch(studio+'api/draft',{headers:{cookie}})).json() as any;assert.equal(afterInvalid.draft_revision,draft.draft_revision,'invalid version and knowledge imports leave the existing draft untouched');

    const publishCheck=await fetch(studio+'api/draft/validate',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({draft_revision:draft.draft_revision})});assert.equal(publishCheck.status,200);assert.equal((await publishCheck.json() as any).valid,true);
    const publish=await fetch(studio+'api/draft/publish',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({base_revision:draft.source_revision,draft_revision:draft.draft_revision})});assert.equal(publish.status,200,'publication uses the existing explicit validated publish flow');assert.equal((await publish.json() as any).published,true);
    assert((await readFile(path.join(destination.knowledgeRoot,'workflows','record-payment-shared.json'),'utf8')).includes('payment-home'));
    assert(destination.store.getByTypeKey('workflow','record-payment-shared'),'published bundle is activated for the project store');
    let runnerSequence=0;const runnerAttempts:Array<Record<string,any>>=[];const runnerStore={currentYamlWorkflow:destination.store.currentYamlWorkflow.bind(destination.store),workflowSnapshotHash:destination.store.workflowSnapshotHash.bind(destination.store),getByTypeKey:destination.store.getByTypeKey.bind(destination.store),inactiveWorkflowLocator:destination.store.inactiveWorkflowLocator.bind(destination.store),createRun:()=>`bundle-run-${++runnerSequence}`,beginWorkflowRunState:()=>undefined,setWorkflowRunCheckpoint:()=>undefined,claimWorkflowRunCheckpoint:()=>null,createWorkflowStepAttempt:(value:Record<string,unknown>)=>{runnerAttempts.push({...value});},finishWorkflowStepAttempt:(value:Record<string,any>)=>{const index=runnerAttempts.findLastIndex(item=>item.stepId===value.stepId&&item.attempt===value.attempt);if(index>=0)runnerAttempts[index]={...runnerAttempts[index],...value};},getRunReport:()=>({stepAttempts:runnerAttempts}),updateRunEnvironment:()=>undefined,addEvidence:()=>undefined,finishRun:()=>undefined} as any;
    const makeFixtureBrowser=()=>{const actions:Array<{action:string;target:unknown;value?:string}>=[];const browser={revision:5,page:{url:()=>`http://127.0.0.1:3000/payments`},consoleErrorCount:()=>0,setActionTimeout:()=>undefined,navigate:async()=>undefined,scroll:async()=>undefined,waitFor:async()=>undefined,assertCondition:async(condition:string,_target?:unknown,expected?:string|number)=>condition==='text'?{passed:true,observedCount:1,observedValue:'INV-42'}:condition==='count'&&expected===0?{passed:true,observedCount:0}:{passed:true,observedCount:1},act:async(action:string,target:unknown,value?:string)=>{actions.push({action,target,...(value===undefined?{}:{value})});},type:async(target:unknown,value:string)=>{actions.push({action:'type',target,value});},actionSequence:()=>[]};return{browser:browser as any,actions};};
    const existingBrowser=makeFixtureBrowser(),existingRun=await runWorkflow({store:runnerStore,browser:existingBrowser.browser,session:{id:'bundle-existing',closed:false},workflowId:'record-payment-shared',inputs:{invoiceId:'INV-100'},expectedRevision:5,authorize:async()=>undefined});assert.equal(existingRun.status,'passed','published imported bundle runs the reuse-invoice branch');assert.equal(existingBrowser.actions[0]?.value,'INV-100');assert(!JSON.stringify(existingRun).includes('INV-100'));
    const missingBrowser=makeFixtureBrowser(),missingRun=await runWorkflow({store:runnerStore,browser:missingBrowser.browser,session:{id:'bundle-missing',closed:false},workflowId:'record-payment-shared',expectedRevision:5,authorize:async()=>undefined});assert.equal(missingRun.status,'passed',JSON.stringify(missingRun));assert(missingBrowser.actions.some(action=>action.value==='INV-42'));assert((missingRun.step_attempts as any[]).some(item=>String(item.stepId).includes('capture-invoice-number')));
    const negativeBrowser=makeFixtureBrowser(),negativeRun=await runWorkflow({store:runnerStore,browser:negativeBrowser.browser,session:{id:'bundle-negative',closed:false},workflowId:'invoice-absence-negative',expectedRevision:5,authorize:async()=>undefined});assert.equal(negativeRun.status,'passed','published expected-negative fixture confirms no invoice row when none exists');assert.deepEqual(negativeBrowser.actions,[]);
    const reexport=await fetch(studio+'api/flow-bundle/export',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-target',workflow_id:'record-payment-shared'})});assert.equal(reexport.status,200);const bundleBack=(await reexport.json() as any).bundle;assert.deepEqual(bundleBack.workflows.map((item:any)=>item.id),['create-invoice-shared','record-payment-shared']);assert.deepEqual(bundleBack.screens.map((item:any)=>item.id),['payment-home']);
    assert.equal((await fetch(studio+'api/project',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-source'})})).status,200);
    const sourceNow=await(await fetch(studio+'api/draft',{headers:{cookie}})).json() as any;
    const backPreview=await fetch(studio+'api/flow-bundle/preview',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-source',bundle:bundleBack,choices:{},base_revision:sourceNow.source_revision,draft_revision:sourceNow.draft_revision})});assert.equal(backPreview.status,200);const backReview=await backPreview.json() as any;assert.equal(backReview.validation.valid,true,JSON.stringify(backReview.validation));
    const backImport=await fetch(studio+'api/flow-bundle/import',{method:'POST',headers:{...headers,cookie},body:JSON.stringify({project_id:'share-source',bundle:bundleBack,choices:{},base_revision:sourceNow.source_revision,draft_revision:sourceNow.draft_revision})});assert.equal(backImport.status,200);const sourceAfterBack=await(await fetch(studio+'api/draft',{headers:{cookie}})).json() as any;assert(sourceAfterBack.files.some((file:any)=>file.path==='knowledge/workflows/record-payment-shared.json'&&file.is_draft),'B-to-A round trip also remains an explicit draft');

    const browser=await chromium.launch({headless:true,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{})});
    try{
      const page=await browser.newPage();await page.goto(studio);await page.locator('#operator-code').fill(operatorCode);await page.getByRole('button',{name:/Open Studio/}).click();await page.getByRole('heading',{name:/Choose a project/}).waitFor();await page.locator('.project-row').filter({hasText:'share-source'}).click();await page.getByRole('button',{name:'Open project',exact:true}).click();await page.getByRole('heading',{name:'Flows'}).waitFor();await page.getByRole('button',{name:'Record payment record-payment',exact:true}).click();
      const rail=page.locator('umb-flow-groups-rail');
      const screenshots=process.env.UMB_STUDIO_SCREENSHOT_DIR;
      if(screenshots)await mkdir(screenshots,{recursive:true});
      const assertStudioColor=async (selector: string, property: 'color' | 'backgroundColor', token: string)=>{
        const expected=await page.evaluate(token=>{
          const probe=document.createElement('span');
          probe.style.color='var('+token+')';document.body.append(probe);
          const color=getComputedStyle(probe).color;probe.remove();return color;
        },token);
        try {
          await page.waitForFunction(({selector,property,expected})=>{
            const element=document.querySelector(selector);
            return !!element && getComputedStyle(element)[property]===expected;
          },{selector,property,expected},{polling:50,timeout:10000});
        } catch (error) {
          const actual=await page.locator(selector).evaluate(element=>getComputedStyle(element)[property]).catch(()=>'<missing>');
          assert.fail(property+' of '+selector+' should use '+token+' ('+expected+'), got '+actual);
        }
      };
      await page.setViewportSize({width:1440,height:900});
      await assertStudioColor('umb-flow-groups-rail .flow-link.active','backgroundColor','--studio-course-pale');
      await assertStudioColor('umb-flow-groups-rail .flow-link.active .flow-icon','backgroundColor','--studio-course');
      await rail.getByRole('button',{name:'Create group'}).click();
      await assertStudioColor('umb-flow-groups-rail .group-form','backgroundColor','--studio-canvas');
      await assertStudioColor('umb-flow-groups-rail .group-form input','color','--studio-ink');
      if(screenshots)await page.screenshot({path:path.join(screenshots,'flow-group-form.png')});
      await page.setViewportSize({width:390,height:844});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'The group form fits a narrow screen');
      if(screenshots)await page.screenshot({path:path.join(screenshots,'flow-group-form-mobile.png')});
      await page.setViewportSize({width:1440,height:900});
      await rail.getByLabel('Group name').fill('Payment flows');
      await rail.locator('form').getByRole('button',{name:'Save',exact:true}).click();
      await rail.getByLabel('Actions for Payment flows').click();
      await assertStudioColor('umb-flow-groups-rail .action-menu','backgroundColor','--studio-surface');
      if(screenshots)await page.screenshot({path:path.join(screenshots,'flow-group-actions.png')});
      await rail.getByRole('button',{name:'Add subgroup'}).focus();
      await page.keyboard.press('Escape');
      await rail.locator('.action-menu').waitFor({state:'hidden'});
      assert.equal(await rail.getByLabel('Actions for Payment flows').evaluate(el=>el===document.activeElement),true,'Focus returns to the group action');
      await rail.getByLabel('Actions for Payment flows').click();
      await rail.getByRole('button',{name:'Add subgroup'}).click();
      await rail.getByLabel('Group name').fill('Invoices');
      await rail.locator('form').getByRole('button',{name:'Save',exact:true}).click();
      await rail.getByLabel('Actions for Invoices').waitFor();
      await rail.getByRole('button',{name:'Move Record payment (record-payment)',exact:true}).click();
      await rail.getByLabel('Destination').selectOption({label:'Payment flows / Invoices'});
      await rail.locator('form').getByRole('button',{name:'Save',exact:true}).click();
      await page.waitForFunction(()=>document.querySelector<HTMLElement>('umb-flow-groups-rail .flow-link.active')?.closest<HTMLElement>('.tree-entry')?.style.getPropertyValue('--group-indent')==='24px');
      await rail.getByRole('button',{name:'Payment flows',exact:true}).waitFor();
      if(screenshots)await page.screenshot({path:path.join(screenshots,'flow-group-tree.png')});
      await rail.getByLabel('Actions for Payment flows').click();
      await rail.getByRole('button',{name:'Export group'}).click();
      await page.getByRole('heading',{name:'Share reviewed flows'}).waitFor();
      await page.getByRole('button',{name:'Review export'}).click();
      await page.getByRole('region',{name:'Flow export preview'}).getByText(/Total flows with dependencies: 2/).waitFor();
      const groupDownload=page.waitForEvent('download');
      await page.getByRole('button',{name:'Download JSON bundle'}).click();
      const groupFile=await groupDownload,groupBundle=JSON.parse(await readFile((await groupFile.path())!,'utf8'));
      assert.equal(groupFile.suggestedFilename().endsWith('.group.json'),true);
      assert.equal(groupBundle.format,'umb-flow-group-bundle');
      assert.deepEqual(groupBundle.group.groups.map((g:any)=>g.name),['Payment flows','Invoices']);
      assert.deepEqual(groupBundle.workflows.map((f:any)=>f.id),['create-invoice','record-payment']);
      await page.locator('umb-flow-sharing .layout-option select').selectOption('');
      const access=page.getByRole('link',{name:'Import / export',exact:true});
      await page.setViewportSize({width:1760,height:1120});
      await access.click();
      await page.getByRole('heading',{name:'Share reviewed flows'}).waitFor();
      const review=page.getByRole('button',{name:'Review export'});
      const download=page.getByRole('button',{name:'Download JSON bundle'});
      const manifest=page.getByRole('region',{name:'Flow export preview'});
      assert.equal(await download.isEnabled(),false,'only the reviewed manifest can be downloaded');
      await review.click();
      await manifest.getByText(/Linked flows: create-invoice/).waitFor();
      if(screenshots)await page.screenshot({path:path.join(screenshots,'import-export-desktop.png')});
      const includeLayout=page.getByRole('checkbox',{name:/Include diagram layout/});
      await includeLayout.focus();
      await page.keyboard.press('Space');
      assert.equal(await includeLayout.isChecked(),false);
      await manifest.getByText(/Review export to see the root flow/).waitFor();
      assert.equal(await download.isEnabled(),false,'changing layout invalidates the earlier manifest');
      await review.click();
      await manifest.getByText(/Canvas layout: Not included/).waitFor();
      const downloadPromise=page.waitForEvent('download');
      await download.click();
      const saved=await downloadPromise;
      assert.equal(saved.suggestedFilename(),'umb-record-payment.flow.json');
      const exported=JSON.parse(await readFile((await saved.path())!,'utf8'));
      assert.equal(exported.root_workflow_id,'record-payment');
      assert.deepEqual(exported.workflows.map((item:any)=>item.id),['create-invoice','record-payment']);
      for(const key of ['layout','configuration','environment','history','evidence'])assert(!(key in exported));

      await page.getByRole('button',{name:/Choose another project/}).click();
      await page.getByRole('heading',{name:/Choose a project/}).waitFor();
      await page.locator('.project-row').filter({hasText:'share-ui-target'}).click();
      await page.getByRole('button',{name:'Open project',exact:true}).click();
      await page.getByRole('heading',{name:'Share reviewed flows'}).waitFor();
      const file=page.locator('input[aria-label="Choose UMB flow bundle"]');
      const validate=page.getByRole('button',{name:'Validate choices'});
      const importButton=page.getByRole('button',{name:'Import to draft'});
      await file.setInputFiles({name:'malformed.json',mimeType:'application/json',buffer:Buffer.from('{broken')});
      await page.getByRole('alert').getByText(/Choose a valid UMB JSON flow bundle/).waitFor();
      await file.setInputFiles({name:'payment.flow.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(bundle))});
      await page.getByRole('region',{name:'Flow bundle review'}).waitFor();
      const screenSelect=page.locator('[id="bundle-choice-screen:billing-home"]');
      const mappedScreen=page.locator('[id="bundle-id-screen:billing-home"]');
      assert.equal(await screenSelect.isEnabled(),true,'new screens can be mapped from the UI');
      await screenSelect.selectOption('map');
      await mappedScreen.fill('unknown-screen');
      await validate.click();
      await page.locator('.bundle-preview [role="status"], .sharing .share-errors').first().waitFor();
      assert.equal(await importButton.isEnabled(),false);
      assert.equal(await mappedScreen.inputValue(),'unknown-screen','failed validation preserves the operator’s choices');
      for(const width of [900,390]){
        await page.setViewportSize({width,height:844});
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`No page overflow at ${width}px`);
      }
      if(screenshots){await page.locator('.sharing-head').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(screenshots,'import-export-mobile.png')});}
      await mappedScreen.fill('payment-home');
      await validate.click();
      await page.getByText('billing-home/invoice-id',{exact:true}).waitFor();
      const elementSelect=page.locator('[id="bundle-choice-element:billing-home/invoice-id"]');
      await elementSelect.selectOption('map');
      await page.locator('[id="bundle-id-element:billing-home/invoice-id"]').fill('invoice-number');
      await validate.click();
      await page.getByText('Bundle checks passed. Import saves a draft only; nothing is activated.').waitFor();
      await importButton.click();
      await page.getByText(/Imported as a draft/).waitFor();
      assert.equal(uiTarget.store.getByTypeKey('workflow','record-payment'),null);
      await page.getByRole('button',{name:/Choose another project/}).click();
      await page.getByRole('heading',{name:/Choose a project/}).waitFor();
      await page.locator('.project-row').filter({hasText:'share-group-target'}).click();
      await page.getByRole('button',{name:'Open project',exact:true}).click();
      await page.getByRole('heading',{name:'Share reviewed flows'}).waitFor();
      await page.locator('input[aria-label="Choose UMB flow bundle"]').setInputFiles({name:'payments.group.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(groupBundle))});
      await page.getByText('Bundle checks passed. Import saves a draft only; nothing is activated.').waitFor();
      await page.getByRole('button',{name:'Import to draft'}).click();
      await page.getByText(/Imported as a draft/).waitFor();
      await page.setViewportSize({width:1760,height:1120});
      await page.getByRole('link',{name:'Flows',exact:true}).click();
      await rail.getByLabel('Actions for Invoices').waitFor();
      assert.equal(groupTarget.store.getByTypeKey('workflow','record-payment'),null,'group imports remain drafts until publication');
    }finally{await browser.close();}
  }finally{await stop?.();for(const store of stores)store.close();await rm(root,{recursive:true,force:true});}
});

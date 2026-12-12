import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadConfig } from '../src/config/config.js';
import { Store } from '../src/memory/store.js';
import { serve } from '../src/mcp/server.js';
import { StudioDraftManager } from '../src/studio/drafts.js';

test('Studio reveals a recorded flow validation problem and jumps to the step to repair', {timeout:60000}, async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-flow-diagnostic-'));
  const configPath=path.join(root,'umb.config.yaml'),knowledgeRoot=path.join(root,'knowledge');
  await mkdir(knowledgeRoot);
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');
  const {port}=probe.address() as {port:number};await new Promise<void>(resolve=>probe.close(()=>resolve()));
  const origin=`http://127.0.0.1:${port}`;
  const operatorCode='diagnostic-fixture-code';
  await writeFile(configPath,`version: 1
project:
  id: demo
  name: Demo
  base_url: ${origin}
server:
  host: 127.0.0.1
  port: ${port}
  auth: {mode: none}
memory:
  database: ./memory.sqlite
knowledge:
  path: ./knowledge
`);
  await writeFile(path.join(knowledgeRoot,'home.yaml'),'schema_version: 1\nkind: screen\nid: home\nname: Home\nroute: /home\n');
  const {config}=await loadConfig(configPath,{loadEnv:false});
  const store=new Store(':memory:','demo');
  let stop:(()=>Promise<void>)|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  try{
    const manager=new StudioDraftManager({projectRoot:root,configPath,knowledgeRoot});
    const draft=await manager.get();
    const recorded={schema_version:1,kind:'workflow',id:'recorded',name:'Recorded invoice',steps:[
      {id:'open',label:'Open home',action:'navigate',path:'/home'},
      {id:'review',label:'Review invoice',action:'click',target:{screen:'home',element:'missing-control'}},
    ]};
    const saved=await manager.save({base_revision:draft.source_revision,draft_revision:null,changes:[{path:'knowledge/workflows/recorded.json',content:JSON.stringify(recorded)}]});
    assert.equal(saved.validation.valid,false);
    stop=await serve(config,store,{} as any,{projects:[{config,store,projectRoot:root,configPath,knowledgeRoot,createBrowser:()=>({} as any)}],studioRoot:path.resolve('dist/studio/browser'),studioOperatorCode:operatorCode});
    browser=await chromium.launch({headless:true,...(process.env.UMB_CHROMIUM_PATH?{executablePath:process.env.UMB_CHROMIUM_PATH}:{})});
    const page=await browser.newPage({viewport:{width:1280,height:900}});
    await page.goto(origin+'/studio/#flows');
    await page.locator('#operator-code').fill(operatorCode);
    await page.getByRole('button',{name:'Open Studio'}).click();
    await page.locator('.project-row').first().click();
    await page.getByRole('button',{name:'Open project',exact:true}).click();
    const diagnostics=page.getByRole('region',{name:'Cannot publish yet'});
    await diagnostics.getByText('Recorded invoice · Step 2: Review invoice',{exact:true}).waitFor();
    await diagnostics.getByText('target · element',{exact:true}).waitFor();
    assert(await page.getByRole('button',{name:'Publish',exact:true}).isDisabled());
    if(process.env.UMB_STUDIO_SCREENSHOT_DIR){await mkdir(process.env.UMB_STUDIO_SCREENSHOT_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.UMB_STUDIO_SCREENSHOT_DIR,'flow-diagnostics.png'),fullPage:true});}
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390,'validation panel fits a narrow screen');
    await diagnostics.getByRole('button',{name:'Go to step'}).click();
    await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Workflow details');
    const inspector=page.getByRole('complementary',{name:'Workflow details'});
    const step=inspector.locator('.step-settings');
    assert.equal(await step.getByLabel('Step label').inputValue(),'Review invoice');
    await step.getByLabel('Target kind').selectOption('locator');
    await step.getByLabel('Find by').selectOption('test_id');
    await step.getByLabel('Target value').fill('review-invoice');
    await page.getByRole('button',{name:'Save draft',exact:true}).click();
    await page.getByText('Draft saved and validated. It is not active until you publish it.',{exact:true}).waitFor();
    assert.equal(await diagnostics.count(),0);
    assert.equal(await page.getByRole('button',{name:'Publish',exact:true}).isDisabled(),false);
  }finally{
    await browser?.close();await stop?.();store.close();
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});

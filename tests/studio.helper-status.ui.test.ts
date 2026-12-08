import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { parseConfigYaml } from '../src/config/config.js';
import { LearningWriter, type NlpProcessor } from '../src/memory/learning-writer.js';
import { RecoveringNlp } from '../src/memory/recovering-nlp.js';
import { Store } from '../src/memory/store.js';
import { serve } from '../src/mcp/server.js';

test('app-bar Helper status recovers knowledge without restarting Studio', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-helper-ui-'));
  const knowledgeRoot=path.join(root,'knowledge');
  const portFinder=createServer();
  portFinder.listen(0,'127.0.0.1');await once(portFinder,'listening');
  const port=(portFinder.address() as {port:number}).port;
  await new Promise<void>(resolve=>portFinder.close(()=>resolve()));
  const origin=`http://127.0.0.1:${port}`, operatorCode='fixture-helper-operator';
  const source=`version: 1\nproject: {id: helper-demo, name: Helper Demo, base_url: "http://127.0.0.1:3000"}\nserver: {host: 127.0.0.1, port: ${port}, auth: {mode: none}}\nmemory: {database: ./memory.sqlite, persistent_learning_writes: true}\nknowledge: {path: ./knowledge}\n`;
  const config=parseConfigYaml(source);
  const configPath=path.join(root,'umb.config.yaml');
  const store=new Store(path.join(root,'memory.sqlite'),'helper-demo');
  let attempts=0;
  const writer=new LearningWriter(store,new RecoveringNlp(()=>{
    const attempt=++attempts;
    return {
      async health(){
        if(attempt===1)throw Error('private fixture exception');
        return {version:3,id:'fixture-health',ok:true,op:'health',health:{protocol:3,python:'fixture',spacy:'fixture',model:'fixture',model_version:'1.0.0',rules:'fixture',patterns_schema_version:1,patterns_digest:'a'.repeat(64),pattern_count:0,patterns_ready:false,ready:true}} as Awaited<ReturnType<NlpProcessor['health']>>;
      },
      async analyze(){return {version:3,id:'fixture-analysis',ok:true,op:'analyze',normalized:'fixture',tokens:[],entities:[],relations:[]};},
      abort(){},
    };
  }),()=>config.memory.persistent_learning_writes);
  let stop:(()=>Promise<void>)|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  try{
    await mkdir(knowledgeRoot);
    await writeFile(configPath,source);
    const screen=path.join(knowledgeRoot,'home.yaml');
    await writeFile(screen,'schema_version: 1\nkind: screen\nid: home\nname: Home\nroute: /\nelements: []\n');
    await assert.rejects(writer.ensureReady(),/NLP sidecar request failed/);
    stop=await serve(config,store,{} as never,{projectRoot:root,configPath,knowledgeRoot,learningWriter:writer,studioRoot:path.resolve('dist/studio/browser'),studioOperatorCode:operatorCode});
    assert.equal((await fetch(origin+'/studio/api/helper-status')).status,401);
    browser=await chromium.launch({headless:true});
    const page=await browser.newPage({viewport:{width:390,height:844}});
    await page.goto(origin+'/studio/');
    await page.getByLabel('Operator code').fill(operatorCode);
    await page.getByRole('button',{name:'Open Studio'}).click();
    const appBar=page.locator('.workbench-head');
    await appBar.getByRole('button',{name:'Open project browser',exact:true}).waitFor();
    await appBar.getByRole('button',{name:'Helper status',exact:true}).click();
    const panel=page.getByRole('region',{name:'Project helpers'});
    await panel.getByText('Unavailable',{exact:true}).waitFor();
    assert.equal((await panel.innerText()).includes('private fixture exception'),false);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    const restart=panel.getByRole('button',{name:'Restart knowledge helper'});
    await restart.click();
    await panel.getByText('Knowledge helper is ready and project knowledge is reloaded.').waitFor();
    assert.equal(attempts,2);
    assert(store.getByTypeKey('screen','home'));
    assert.equal(await page.evaluate(async()=> (await fetch('/studio/api/session')).status),200);
    await writeFile(screen,'invalid: [yaml');
    await restart.click();
    await panel.getByRole('alert').waitFor();
    assert(store.getByTypeKey('screen','home'),'invalid YAML preserves the previous graph');
    config.memory.persistent_learning_writes=false;
    await panel.getByRole('button',{name:'Refresh status'}).click();
    await panel.getByText('Disabled',{exact:true}).waitFor();
    assert.equal(await restart.isEnabled(),false);
  }finally{
    await browser?.close();await stop?.();await writer.close();store.close();await rm(root,{recursive:true,force:true});
  }
});

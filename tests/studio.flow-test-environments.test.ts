import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type Config } from '../src/config/config.js';
import { Store } from '../src/memory/store.js';
import { serve } from '../src/mcp/server.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { FlowTestEnvironmentStore, flowTestEnvironmentSchema, flowTestEnvironmentListSchema, eligibleFlowTestEnvironments, resolveFlowTestEnvironment, validateFlowTestEnvironmentOrigins } from '../src/studio/flow-test-environments.js';

const local = { id: 'local-fixture', base_url: 'http://127.0.0.1:4000/home', classification: 'local' as const, safe_test_data: true as const };
const config = { project: { base_url: local.base_url }, browser: { allowed_origins: ['https://test.example.test'] }, qa: { enabled: false, execution: { environments: [{ ...local, id: 'existing-qa' }, { ...local, id: 'staging', classification: 'staging' }, { ...local, id: 'foreign', base_url: 'https://other.example.test' }] } } } as unknown as Config;

test('standalone flow environments are durable, scoped, revision checked and independent of QA enablement', async () => {
  const dir=await mkdtemp(path.join(os.tmpdir(),'studio-flow-env-'));
  const another=await mkdtemp(path.join(os.tmpdir(),'studio-flow-env-other-'));
  try {
    const store=new FlowTestEnvironmentStore(dir), empty=await store.read();
    assert.deepEqual(empty.environments,[]);
    assert.deepEqual(eligibleFlowTestEnvironments(config,empty).map(row=>row.id),['existing-qa']);
    validateFlowTestEnvironmentOrigins(config,[local]);
    const saved=await store.replace(empty.revision,[local],()=>true);
    assert.equal(saved.changed,true);
    assert.deepEqual((await new FlowTestEnvironmentStore(dir).read()).environments,[local]);
    assert.deepEqual((await new FlowTestEnvironmentStore(another).read()).environments,[]);
    assert.equal(resolveFlowTestEnvironment(config,saved,local.id).origin,'http://127.0.0.1:4000');
    assert.deepEqual(eligibleFlowTestEnvironments(config,saved).map(row=>row.id),['local-fixture','existing-qa']);
    await assert.rejects(store.replace(empty.revision,[],()=>true),/changed/);
    await assert.rejects(store.replace(saved.revision,[],()=>false),/selected project changed/);
    assert.throws(()=>validateFlowTestEnvironmentOrigins(config,[{...local,id:'existing-qa'}]),/already belongs/);
    assert.throws(()=>validateFlowTestEnvironmentOrigins(config,[{...local,base_url:'https://foreign.example.test'}]),/active browser allowed origin/);
    const removed=await store.replace(saved.revision,[],()=>true);
    assert.notEqual(removed.revision,saved.revision);
    assert.throws(()=>resolveFlowTestEnvironment(config,removed,local.id),/Add a Local\/Test/);
    const contents=JSON.parse(await readFile(path.join(dir,'.umb/studio-flow-test-environments.json'),'utf8'));
    assert.deepEqual(contents.environments,[]);
    const readded=await store.replace(removed.revision,[local],()=>true);
    assert.notEqual(readded.revision,saved.revision,'remove and re-add must not revive old previews');
    assert.equal(resolveFlowTestEnvironment({...config,qa:undefined},readded,local.id).origin,'http://127.0.0.1:4000');
  } finally { await rm(dir,{recursive:true,force:true});await rm(another,{recursive:true,force:true}); }
});

test('environment input rejects unsafe classifications, credentials, duplicate IDs and non-loopback HTTP',()=>{
  for(const patch of [{classification:'staging'},{safe_test_data:false},{id:'production'},{id:'staging-dev'},{base_url:'http://example.test'},{base_url:'https://a:b@example.test'},{base_url:'https://example.test/?token=secret'},{base_url:'https://example.test/#secret'},{base_url:'https://example.test/%2e%2e/home'}]){
    assert.equal(flowTestEnvironmentSchema.safeParse({...local,...patch}).success,false,JSON.stringify(patch));
  }
  assert.equal(flowTestEnvironmentListSchema.safeParse([local,local]).success,false);
  assert.equal(flowTestEnvironmentSchema.safeParse({...local,base_url:'https://test.example.test/home'}).success,true);
});

test('environment file cannot follow a project .umb symlink',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'studio-flow-env-link-'));
  try {
    const target=path.join(dir,'outside');await mkdir(target);
    const project=path.join(dir,'project');await mkdir(project);
    try { await symlink(target,path.join(project,'.umb'),process.platform==='win32'?'junction':'dir'); }
    catch(error) { if(process.platform==='win32'&&['EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code??'')){t.skip('symlink privilege unavailable');return;}throw error; }
    await assert.rejects(new FlowTestEnvironmentStore(project).read(),/symbolic links/);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('Studio environment API enforces operator auth, same origin, project scope and independent persistence', async ()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'studio-flow-env-api-'));
  const portProbe=createServer();portProbe.listen(0,'127.0.0.1');await once(portProbe,'listening');
  const port=(portProbe.address() as {port:number}).port;await new Promise<void>(resolve=>portProbe.close(()=>resolve()));
  const origin=`http://127.0.0.1:${port}`,api=`${origin}/studio/api`,operatorCode='synthetic-env-operator';
  const project=async(id:string)=>{
    const projectRoot=path.join(root,id),knowledgeRoot=path.join(projectRoot,'knowledge'),configPath=path.join(projectRoot,'umb.config.yaml');
    await mkdir(knowledgeRoot,{recursive:true});
    await writeFile(configPath,`version: 1\nproject:\n  id: ${id}\n  name: ${id}\n  base_url: http://127.0.0.1:4000\nserver:\n  host: 127.0.0.1\n  port: ${port}\n  auth: {mode: none}\nmemory:\n  database: ./memory.sqlite\nknowledge:\n  path: ./knowledge\nqa:\n  enabled: false\n`);
    const loaded=await loadConfig(configPath,{loadEnv:false});
    return {config:loaded.config as Config,store:new Store(':memory:',id),projectRoot,configPath,knowledgeRoot,createBrowser:()=>({} as any)};
  };
  const one=await project('one'),two=await project('two'),studioRoot=path.join(root,'studio');await mkdir(studioRoot);await writeFile(path.join(studioRoot,'index.html'),'<html><base href="/studio/"></html>');
  let stop: (()=>Promise<void>)|undefined;
  try{
    stop=await serve(one.config,one.store,{} as any,{projects:[one,two],studioRoot,studioOperatorCode:operatorCode,quietStudio:true});
    const endpoint=`${api}/flow-test/environments`;
    assert.equal((await fetch(`${endpoint}?project_id=one`)).status,401);
    const login=await fetch(`${api}/session`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({operator_code:operatorCode})});assert.equal(login.status,200);
    const cookie=(login.headers.get('set-cookie')??'').split(';',1)[0]!,headers={origin,cookie,'content-type':'application/json'};
    const select=async(id:string)=>{assert.equal((await fetch(`${api}/project`,{method:'POST',headers,body:JSON.stringify({project_id:id})})).status,200);};
    await select('one');
    const read=async(id:string)=>{const response=await fetch(`${endpoint}?project_id=${id}`,{headers:{cookie}});assert.equal(response.status,200);return await response.json() as any;};
    const initial=await read('one');assert.deepEqual(initial.environments,[]);
    const payload={project_id:'one',configuration_revision:initial.configuration_revision,environments:[local]};
    const save=async(body:unknown,writeOrigin=origin)=>fetch(endpoint,{method:'POST',headers:{...headers,origin:writeOrigin},body:JSON.stringify(body)});
    assert.equal((await save(payload,'http://evil.invalid')).status,403);
    assert.equal((await save({...payload,project_id:'two'})).status,400);
    assert.equal((await save({...payload,environments:[{...local,safe_test_data:false}]})).status,400);
    assert.equal((await save({...payload,environments:[{...local,base_url:'https://foreign.example.test'}]})).status,422);
    assert.equal((await save(payload)).status,200);
    const saved=await read('one');assert.equal(saved.environments[0].id,local.id);assert.equal(saved.environments[0].browser_ready,false);
    assert.equal((await save(payload)).status,409);
    await select('two');assert.deepEqual((await read('two')).environments,[]);
    assert.equal((await fetch(`${endpoint}?project_id=one`,{headers:{cookie}})).status,409);
    await select('one');assert.deepEqual((await read('one')).configured_environments,[local]);
    assert.equal((await save({project_id:'one',configuration_revision:saved.configuration_revision,environments:[]})).status,200);
    assert.deepEqual((await read('one')).environments,[]);
  }finally{await stop?.();one.store.close();two.store.close();await rm(root,{recursive:true,force:true});}
});

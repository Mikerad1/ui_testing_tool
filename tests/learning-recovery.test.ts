import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { reconcile } from '../src/knowledge/reconcile.js';
import { retryDeferredKnowledge } from '../src/knowledge/recovery.js';
import { LearningWriter, type NlpProcessor } from '../src/memory/learning-writer.js';
import { RecoveringNlp } from '../src/memory/recovering-nlp.js';
import { Store } from '../src/memory/store.js';

const health = {version:3,id:'fixture',ok:true,op:'health',health:{
  protocol:3,python:'fixture',spacy:'fixture',model:'fixture',model_version:'1.0.0',rules:'1',
  patterns_schema_version:1,patterns_digest:'a'.repeat(64),pattern_count:0,patterns_ready:false,ready:true,
}} as Awaited<ReturnType<NlpProcessor['health']>>;

test('deferred knowledge and persistent saves recover after the first helper exits, without restarting the writer', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-learning-recovery-'));
  const store=new Store(':memory:','recovery');
  let connections=0, healthChecks=0, aborts=0, enabled=true, failNextAnalysis=false;
  const nlp=new RecoveringNlp(()=>{
    const index=++connections;
    return {
      async health() { healthChecks++; if(index===1) throw Error('private fixture reason'); return health; },
      async analyze() { if(failNextAnalysis){failNextAnalysis=false;throw Error('fixture lost child');}
        return {version:3,id:'fixture-analysis',ok:true,op:'analyze',normalized:'fixture',tokens:[],entities:[],relations:[]}; },
      abort() { aborts++; },
    };
  });
  const writer=new LearningWriter(store,nlp,()=>enabled);
  let stop:(()=>Promise<void>)|undefined;
  try {
    await writeFile(path.join(root,'home.yaml'),'schema_version: 1\nkind: screen\nid: home\nname: Home\nroute: /\nelements: []\n');
    const load=()=>reconcile(root,store,writer);
    await assert.rejects(load(),/^Error: NLP sidecar request failed$/);
    assert.equal(store.getByTypeKey('screen','home'),null);
    assert.equal(aborts,1);
    let recovered=false;
    stop=retryDeferredKnowledge(load,()=>{recovered=true;},()=>assert.fail('valid knowledge was rejected'),{initialMs:2,maxMs:8});
    for(let i=0;i<40&&!recovered;i++)await delay(5);
    assert(recovered);
    assert(store.getByTypeKey('screen','home'));
    assert.equal(connections,2);
    const saved=await writer.save('Knowledge can be saved again');
    assert(saved);
    failNextAnalysis=true;
    const before=store.listCandidateObservations().length;
    await assert.rejects(writer.save('A failed operation must not write'),/NLP sidecar request failed/);
    assert.equal(store.listCandidateObservations().length,before);
    await Promise.all([writer.ensureReady(),writer.ensureReady()]);
    assert.equal(connections,3);
    assert.equal(healthChecks,3,'one shared readiness check per connection');
    assert(await writer.save('Recovered from the later exit'));
    enabled=false;
    await assert.rejects(writer.save('Disabled learning does not write'),/NLP sidecar request failed/);
    enabled=true;
    assert(await writer.save('Re-enabling the setting works without a restart'));
  } finally { await stop?.();await writer.close();store.close();await rm(root,{recursive:true,force:true}); }
});

test('retry stops on invalid knowledge and does not retry after shutdown', async ()=>{
  let attempts=0,invalid=false;
  const stop=retryDeferredKnowledge(async()=>{attempts++;throw Error('Knowledge document failed validation');},()=>assert.fail('invalid knowledge must not be loaded'),()=>{invalid=true;},{initialMs:2,maxMs:5});
  for(let i=0;i<40&&!invalid;i++)await delay(5);
  assert(invalid);
  await stop();
  await delay(10);
  assert.equal(attempts,1);
  const cancelled=retryDeferredKnowledge(async()=>{attempts++;},()=>{},()=>{},{initialMs:5});
  await cancelled();
  await delay(12);
  assert.equal(attempts,1);
});

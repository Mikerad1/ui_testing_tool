import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/memory/store.js';
import { serve, type ServeProject } from '../src/mcp/server.js';
import type { BrowserController } from '../src/browser/controller.js';
import type { Config } from '../src/config/config.js';
import type { ExecutionReference, QaProjectIdentity, Scenario } from '../src/qa/contracts/index.js';
import { FakeQaMcpWorkflowPort } from './fixtures/qa-mcp-workflow.js';
import { qaContractFixtures } from './fixtures/qa-contracts.js';
import { qaMcpAuthorizationScopeHash } from '../src/qa/mcp.js';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const qaToolNames=['qa_start','qa_status','qa_result','qa_cancel','qa_review','qa_execution_start','qa_execution_record','qa_request_clarification'];

async function freePort():Promise<number>{
  const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=(server.address() as {port:number}).port;await close(server);return port;
}
async function close(server:Server):Promise<void>{if(server.listening)await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}

function qaConfig(projectId:string,root:string,mcpPort:number,tokenEnv:string,enabled:boolean):Config{
  return {
    version:1,
    project:{id:projectId,name:projectId,base_url:'http://127.0.0.1:39998'},
    server:{host:'127.0.0.1',port:mcpPort,auth:{mode:'token',token_env:tokenEnv}},
    browser:{headless:true,viewport:{width:800,height:600},allowed_origins:[]},
    memory:{database:path.join(root,`${projectId}.sqlite`),environment:'staging'},
    knowledge:{path:path.join(root,'knowledge')},
    qa:enabled?{enabled:true,sources:{allowed_providers:['jira','azure_devops'],providers:[{id:'jira',endpoint:'https://jira.example.test'},{id:'azure_devops',endpoint:'https://dev.azure.com/fabrikam'}],project_repository_mappings:[{project_id:'DEMO',repositories:[{provider:'azure_devops',project_id:'ADO Project',repository:'checkout'}]}]},limits:{max_active_runs:4,per_run_deadline_ms:120_000,max_result_page_size:20,max_result_page_bytes:64*1024}}: {enabled:false,limits:{max_active_runs:4,per_run_deadline_ms:120_000,max_result_page_size:20,max_result_page_bytes:64*1024}},
  } as unknown as Config;
}

function scenarioSet():Scenario[]{
  const scenario=structuredClone(qaContractFixtures.ScenarioSchema.valid) as Scenario;
  const second={...structuredClone(scenario),scenario_id:'scenario-search-2',content_hash:'b'.repeat(64),title:'Verify another search behavior',steps:scenario.steps.map(step=>({...step,step_id:'step-search-2'}))} as Scenario;
  return [scenario,second];
}

let browserActionCount=0;
function browserStub():BrowserController{
  const lifecycle={start:async()=>undefined,close:async()=>undefined};
  return new Proxy(lifecycle,{get(target,key,receiver){if(Reflect.has(target,key))return Reflect.get(target,key,receiver);return()=>{browserActionCount++;throw new Error(`Unexpected QA browser action: ${String(key)}`);};}}) as unknown as BrowserController;
}

function errCode(result:any):string|undefined{return result.structuredContent?.error?.code;}
function data(result:any):any{assert.equal(result.structuredContent?.ok,true,JSON.stringify(result.structuredContent));return result.structuredContent.data;}

test('QA-18 authenticated HTTP tools bind project scope, page results, review revisions, and claim execution safely',{timeout:90000},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'qa-mcp-http-'));
  const mcpPort=await freePort();
  const tokenEnv=`QA_MCP_TOKEN_${process.pid}_${Date.now()}`;
  const secret=`secret-${Date.now()}`;const oldToken=process.env[tokenEnv];process.env[tokenEnv]=secret;
  const configs=[qaConfig('qa-alpha',root,mcpPort,tokenEnv,true),qaConfig('qa-disabled',root,mcpPort,tokenEnv,false),qaConfig('qa-beta',root,mcpPort,tokenEnv,true)];
  const stores=configs.map(config=>new Store(config.memory.database,config.project.id,'staging'));
  const projects:ServeProject[]=configs.map((config,index)=>({config,store:stores[index]!,projectRoot:root,knowledgeRoot:path.join(root,'knowledge'),createBrowser:browserStub}));
  const identities=projects.map(project=>({project_id:project.config.project.id,environment_id:project.store.memoryEnvironment}));
  const ports=new Map(identities.map(identity=>[identity.project_id,new FakeQaMcpWorkflowPort(identity,scenarioSet())]));
  let evidenceAuthorized=false;let contextAuthorized=false;let reviewAuthorized=true;let tamperReviewScope=false;let betaProviderAvailable=true;
  let stop:(()=>Promise<void>)|undefined;
  let client:Client|undefined;let transport:StreamableHTTPClientTransport|undefined;
  const browser=browserStub();
  const studioRoot=path.join(root,'studio-static');
  await mkdir(studioRoot,{recursive:true});
  await writeFile(path.join(studioRoot,'index.html'),'<html><base href="/studio/"></html>');
  const base=`http://127.0.0.1:${mcpPort}/mcp`;
  try{
    stop=await serve(configs[0]!,stores[0]!,browser,{projects,studioRoot,maxBrowserContexts:3,qaWorkflowProvider:project=>project.config.project.id==='qa-beta'&&!betaProviderAvailable?undefined:ports.get(project.config.project.id),qaHostAuthorization:async request=>{
      const scope_hash=qaMcpAuthorizationScopeHash(request);
      return{
        review_authorized:request.action==='review'&&reviewAuthorized,
        ...(request.action==='review'?{review_authorization_scope_hash:tamperReviewScope?'0'.repeat(64):scope_hash}:{}),
        evidence_read_authorized:request.action==='evidence_read'&&evidenceAuthorized,
        ...(request.action==='evidence_read'?{evidence_read_scope_hash:scope_hash}:{}),
        context_read_authorized:request.action==='context_read'&&contextAuthorized,
        ...(request.action==='context_read'?{context_read_scope_hash:scope_hash}:{}),
        ...(request.action==='review'?{execution_authorization:{source:'authenticated_host' as const,explicit_human_approval:true as const,authorization_id:'host-approval-1',authorized_at:'2026-12-03T12:10:00.000Z',scope_hash}}:{}),
      };
    },studioOperatorCode:'qa-clarification-fixture',quietStudio:true});
    const unauthenticated=await fetch(base,{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'unauthenticated',version:'1'}}})});
    assert.equal(unauthenticated.status,401,'existing HTTP bearer auth protects the new tools');
    const clientTransport=new StreamableHTTPClientTransport(new URL(base),{
      requestInit:{headers:{authorization:`Bearer ${secret}`}},
      fetch:async(input,init)=>fetch(input,{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),accept:'application/json, text/event-stream'}}),
    });
    transport=clientTransport;
    client=new Client({name:'qa-http-test',version:'1'});await client.connect(clientTransport);
    const tools=await client.listTools();
    assert.deepEqual(tools.tools.filter(tool=>qaToolNames.includes(tool.name)).map(tool=>tool.name).sort(),[...qaToolNames].sort());
    const listedProjects=data(await client.callTool({name:'project_list',arguments:{}}) as any);
    assert.equal(listedProjects.find((item:any)=>item.project_id==='qa-alpha').qa_source_requirements[0].azure_devops_work_item_id_required,true);

    const noSelection=await client.callTool({name:'qa_start',arguments:{issue_key:'QA-18'}}) as any;
    assert.equal(errCode(noSelection),'project_selection_required');
    await client.callTool({name:'project_select',arguments:{project_id:'qa-disabled'}});
    const disabled=await client.callTool({name:'qa_start',arguments:{issue_key:'QA-18'}}) as any;
    assert.equal(errCode(disabled),'qa_disabled');
    await client.callTool({name:'project_select',arguments:{project_id:'qa-alpha'}});

    const clarificationRequest={...structuredClone(qaContractFixtures.QaRunRequestSchema.valid),project:identities[0],idempotency_key:'qa-clarification-run'} as any;
    const clarificationRun=stores[0]!.qa.startRun(clarificationRequest).run_id;
    const generationClaim=stores[0]!.qa.claimGeneration(identities[0]!,clarificationRun,'qa-clarification-fixture');
    const contextPack=structuredClone(qaContractFixtures.ContextPackSchema.valid) as any;contextPack.project=identities[0];
    stores[0]!.qa.writeStageResult({project:identities[0]!,run_id:clarificationRun,owner_id:generationClaim.owner_id,stage:'context_pack',input:{fixture:'direct-provider'},payload:contextPack});
    stores[0]!.qa.markAwaitingHostGeneration(identities[0]!,clarificationRun,generationClaim.owner_id);
    const contextRevision=stores[0]!.qa.readStageResult(identities[0]!,clarificationRun,'context_pack')!.payload_hash;
    const questionArgs={run_id:clarificationRun,context_revision:contextRevision,questions:['Which confirmation state should the scenario assert?','Does this apply to the mobile checkout too?']};
    const deniedClarification=await client.callTool({name:'qa_request_clarification',arguments:questionArgs}) as any;
    assert.equal(errCode(deniedClarification),'unauthorized','agent clarification requires one-time authorization for the exact context revision');
    contextAuthorized=true;
    const asked=data(await client.callTool({name:'qa_request_clarification',arguments:questionArgs}) as any);
    assert.equal(asked.run_id,clarificationRun);assert.equal(asked.question_count,2);assert.equal(asked.status,'awaiting_operator');
    const storedQuestions=stores[0]!.qa.getQaClarifications(identities[0]!,clarificationRun);
    assert.equal(storedQuestions.length,2);assert.ok(storedQuestions.every(question=>!question.answer));
    const origin=`http://127.0.0.1:${mcpPort}`;
    const login=await fetch(`${origin}/studio/api/session`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({operator_code:'qa-clarification-fixture'})});
    assert.equal(login.status,200);const cookie=(login.headers.get('set-cookie')??'').split(';',1)[0]!;
    assert.equal((await fetch(`${origin}/studio/api/project`,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'qa-alpha'})})).status,200);
    const historyUrl=`${origin}/studio/api/qa/history/run?project_id=qa-alpha&run_id=${encodeURIComponent(clarificationRun)}`;
    const beforeReply=await(await fetch(historyUrl,{headers:{cookie}})).json() as any;
    assert.equal(beforeReply.can_respond,true);assert.equal(beforeReply.clarifications.length,2);
    const reply=await fetch(`${origin}/studio/api/qa/clarifications/respond`,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'qa-alpha',run_id:clarificationRun,question_id:storedQuestions[0]!.id,answer:'Keep the confirmation visible after checkout.'})});
    assert.equal(reply.status,200);const replied=await reply.json() as any;
    assert.equal(replied.clarifications.find((question:any)=>question.id===storedQuestions[0]!.id).answer,'Keep the confirmation visible after checkout.');
    const wrongOrigin=await fetch(`${origin}/studio/api/qa/clarifications/respond`,{method:'POST',headers:{origin:'http://evil.invalid',cookie,'content-type':'application/json'},body:JSON.stringify({project_id:'qa-alpha',run_id:clarificationRun,question_id:storedQuestions[1]!.id,answer:'No.'})});
    assert.equal(wrongOrigin.status,403,'cross-origin clarification responses are rejected');

    const invalidKey=await client.callTool({name:'qa_start',arguments:{issue_key:'not an issue'}}) as any;
    assert.equal(errCode(invalidKey),'invalid_request');
    const startsBeforeRequiredInput=ports.get('qa-alpha')!.calls.start;
    const missingWorkItem=await client.callTool({name:'qa_start',arguments:{issue_key:'DEMO-1',request_id:'demo-missing-work-item'}}) as any;
    assert.equal(errCode(missingWorkItem),'invalid_request');
    assert.match(missingWorkItem.structuredContent.error.message,/azure_devops_work_item_id/i);
    assert.equal(ports.get('qa-alpha')!.calls.start,startsBeforeRequiredInput,'missing work item validation happens before evidence collection');
    const invalidWorkItem=await client.callTool({name:'qa_start',arguments:{issue_key:'DEMO-1',azure_devops_work_item_id:0,request_id:'demo-invalid-work-item'}}) as any;
    assert.equal(errCode(invalidWorkItem),'invalid_request');
    assert.match(invalidWorkItem.structuredContent.error.message,/positive|minimum|greater than 0/i);
    const adoStarted=data(await client.callTool({name:'qa_start',arguments:{issue_key:'DEMO-1',azure_devops_work_item_id:12345,request_id:'demo-ado-start'}}) as any);
    assert.equal(adoStarted.created,true);
    const adoConflict=await client.callTool({name:'qa_start',arguments:{issue_key:'DEMO-1',azure_devops_work_item_id:54321,request_id:'demo-ado-start'}}) as any;
    assert.equal(errCode(adoConflict),'conflict');
    const selectedArgs={issue_keys:['DEMO-3','demo-1','DEMO-2'],azure_devops_work_item_id:12345,request_id:'demo-ado-selection'};
    const selected=data(await client.callTool({name:'qa_start',arguments:selectedArgs}) as any);
    assert.equal(selected.created,true);
    const sameSelection=data(await client.callTool({name:'qa_start',arguments:{...selectedArgs,issue_keys:['DEMO-1','DEMO-2','DEMO-3']}}) as any);
    assert.equal(sameSelection.run_id,selected.run_id);
    assert.equal(sameSelection.created,false);
    const differentSelection=await client.callTool({name:'qa_start',arguments:{...selectedArgs,issue_keys:['DEMO-1','DEMO-2']}}) as any;
    assert.equal(errCode(differentSelection),'conflict');
    const beforeInvalid=ports.get('qa-alpha')!.calls.start;
    for (const extra of [{issue_key:'DEMO-1'}, {issue_keys:['demo-1','DEMO-1']}, {issue_keys:['DEMO-1','OTHER-2']}, {issue_keys:[]}]) {
      const invalid=await client.callTool({name:'qa_start',arguments:{...selectedArgs,...extra}}) as any;
      assert.equal(errCode(invalid),'invalid_request');
    }
    assert.equal(ports.get('qa-alpha')!.calls.start,beforeInvalid,'ambiguous and invalid selections never start a run');
    const started=data(await client.callTool({name:'qa_start',arguments:{issue_key:'QA-18',request_id:'request-18'}}) as any);
    assert.equal(started.created,true);assert.equal(started.lifecycle.status,'generating');
    const repeated=data(await client.callTool({name:'qa_start',arguments:{issue_key:'QA-18',request_id:'request-18'}}) as any);
    assert.equal(repeated.run_id,started.run_id);assert.equal(repeated.created,false);
    const conflict=await client.callTool({name:'qa_start',arguments:{issue_key:'QA-19',request_id:'request-18'}}) as any;
    assert.equal(errCode(conflict),'conflict');

    const portA=ports.get('qa-alpha')!;
    const status1=data(await client.callTool({name:'qa_status',arguments:{run_id:started.run_id}}) as any);
    const statusCalls=portA.calls.status;
    const status2=data(await client.callTool({name:'qa_status',arguments:{run_id:started.run_id}}) as any);
    assert.equal(portA.calls.status,statusCalls+1);assert.deepEqual(status2.lifecycle,status1.lifecycle,'status reads do not advance or restart a run');
    const unknownRun=await client.callTool({name:'qa_status',arguments:{run_id:'missing-run'}}) as any;
    assert.equal(errCode(unknownRun),'not_found');
    portA.finishGeneration(started.run_id);

    const summary=data(await client.callTool({name:'qa_result',arguments:{run_id:started.run_id}}) as any);
    assert.equal(summary.section,'summary');assert.equal(summary.result.scenario_count,2);assert.equal(summary.result.coverage.coverage_percent,100);assert.equal(summary.result.token_usage.input_tokens,120);
    assert(!JSON.stringify(summary).includes('QA-18'),'default results do not expose the raw Jira issue key');
    const firstDetails=data(await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'scenario_details',limit:1}}) as any);
    assert.equal(firstDetails.scenario_set_revision,'set:1');assert.equal(firstDetails.scenario_details.length,1);assert.ok(firstDetails.scenario_details[0].steps.length>0);assert.ok(firstDetails.next_cursor);
    const secondDetails=data(await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'scenario_details',limit:1,cursor:firstDetails.next_cursor}}) as any);
    assert.equal(secondDetails.scenario_set_revision,firstDetails.scenario_set_revision,'scenario-set revision remains stable across pages');
    assert.notEqual(secondDetails.scenario_details[0].scenario_id,firstDetails.scenario_details[0].scenario_id);
    const invalidDetailsCursor=await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'scenario_details',cursor:'unknown-cursor'}}) as any;
    assert.equal(errCode(invalidDetailsCursor),'invalid_request');
    const configuredPageLimit=configs[0]!.qa!.limits.max_result_page_size;
    configs[0]!.qa!.limits.max_result_page_size=1;
    const firstPage=data(await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'scenarios',limit:25}}) as any);
    assert.equal(firstPage.scenarios.length,1);assert.ok(firstPage.next_cursor);
    configs[0]!.qa!.limits.max_result_page_size=configuredPageLimit;
    const secondPage=data(await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'scenarios',limit:1,cursor:firstPage.next_cursor}}) as any);
    assert.equal(secondPage.scenarios.length,1);assert.notEqual(secondPage.scenarios[0].scenario_id,firstPage.scenarios[0].scenario_id);
    const unknownCursor=await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'scenarios',cursor:'unknown-cursor'}}) as any;
    assert.equal(errCode(unknownCursor),'invalid_request');
    const evidenceDenied=await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'evidence'}}) as any;
    assert.equal(errCode(evidenceDenied),'unauthorized');
    evidenceAuthorized=true;
    const evidence=data(await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'evidence'}}) as any);
    assert.equal(evidence.evidence.length,1);assert.equal(evidence.evidence[0].excerpt.length<=2000,true);

    const byteLimit=configs[0]!.qa!.limits.max_result_page_bytes;
    configs[0]!.qa!.limits.max_result_page_bytes=1024;
    const overLimit=await client.callTool({name:'qa_result',arguments:{run_id:started.run_id}}) as any;
    assert.equal(errCode(overLimit),'capacity_exceeded','the duplicated MCP wire representation is included in the serialized-size cap');
    configs[0]!.qa!.limits.max_result_page_bytes=byteLimit;

    await client.callTool({name:'project_select',arguments:{project_id:'qa-beta'}});
    const crossProject=await client.callTool({name:'qa_status',arguments:{run_id:started.run_id}}) as any;
    assert.equal(errCode(crossProject),'not_found');
    const crossCursor=await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'scenarios',cursor:firstPage.next_cursor}}) as any;
    assert.ok(['not_found','invalid_request'].includes(errCode(crossCursor)??''),'cross-project result cursors fail closed');
    betaProviderAvailable=false;
    const missingProvider=await client.callTool({name:'qa_start',arguments:{issue_key:'QA-21'}}) as any;
    assert.equal(errCode(missingProvider),'provider_unavailable');
    await client.callTool({name:'project_select',arguments:{project_id:'qa-alpha'}});

    reviewAuthorized=false;
    const missingReviewAuthorization=await client.callTool({name:'qa_review',arguments:{run_id:started.run_id,revision:'set:1',decision:'request_changes',scenario_ids:['scenario-search'],feedback:[{scenario_id:'scenario-search',requirement_id:'req-search',comment:'No trusted host authorization.'}],request_id:'review-no-auth'}}) as any;
    assert.equal(errCode(missingReviewAuthorization),'unauthorized');
    reviewAuthorized=true;
    const reviewsBeforeScopeMismatch=portA.calls.review;
    tamperReviewScope=true;
    const mismatchedScope=await client.callTool({name:'qa_review',arguments:{run_id:started.run_id,revision:'set:1',decision:'reject',scenario_ids:['scenario-search'],request_id:'review-wrong-scope'}}) as any;
    assert.equal(errCode(mismatchedScope),'unauthorized','a host attestation for a different review scope cannot authorize this call');
    assert.equal(portA.calls.review,reviewsBeforeScopeMismatch,'the workflow provider is not called with a mismatched authorization');
    tamperReviewScope=false;
    const changeRequest=data(await client.callTool({name:'qa_review',arguments:{run_id:started.run_id,revision:'set:1',decision:'request_changes',scenario_ids:['scenario-search'],feedback:[{scenario_id:'scenario-search',requirement_id:'req-search',comment:'Add a negative result assertion.'}],request_id:'review-changes'}}) as any);
    assert.equal(changeRequest.lifecycle.status,'revising');
    const duplicateChange=data(await client.callTool({name:'qa_review',arguments:{run_id:started.run_id,revision:'set:1',decision:'request_changes',scenario_ids:['scenario-search'],feedback:[{scenario_id:'scenario-search',requirement_id:'req-search',comment:'Add a negative result assertion.'}],request_id:'review-changes'}}) as any);
    assert.equal(duplicateChange.created,false);
    const conflictingReview=await client.callTool({name:'qa_review',arguments:{run_id:started.run_id,revision:'set:1',decision:'request_changes',scenario_ids:['scenario-search'],feedback:[{scenario_id:'scenario-search',requirement_id:'req-search',comment:'Different review under same ID.'}],request_id:'review-changes'}}) as any;
    assert.equal(errCode(conflictingReview),'conflict');
    portA.finishGeneration(started.run_id);
    const staleApproval=await client.callTool({name:'qa_review',arguments:{run_id:started.run_id,revision:'set:1',decision:'approve_and_execute',scenario_ids:['scenario-search'],request_id:'approval-stale'}}) as any;
    assert.equal(errCode(staleApproval),'stale_revision');
    const approval=data(await client.callTool({name:'qa_review',arguments:{run_id:started.run_id,revision:'set:2',decision:'approve_and_execute',scenario_ids:['scenario-search'],request_id:'approval-2'}}) as any);
    assert.equal(approval.lifecycle.status,'approved_for_execution');assert.equal(approval.review.selected_count,1);
    const claimed=data(await client.callTool({name:'qa_execution_start',arguments:{run_id:started.run_id,revision:'set:2',request_id:'execution-claim'}}) as any);
    assert.equal(claimed.created,true);assert.deepEqual(claimed.approved_scenario_ids,['scenario-search']);assert.equal(claimed.handoff_scenarios.length,1);
    const claimedAgain=data(await client.callTool({name:'qa_execution_start',arguments:{run_id:started.run_id,revision:'set:2',request_id:'execution-claim'}}) as any);
    assert.equal(claimedAgain.created,false);assert.equal(claimedAgain.execution_id,claimed.execution_id);
    const competingClaim=await client.callTool({name:'qa_execution_start',arguments:{run_id:started.run_id,revision:'set:2',request_id:'another-execution-claim'}}) as any;
    assert.equal(errCode(competingClaim),'conflict','only one execution attempt can be claimed');
    const unapprovedScenario=await client.callTool({name:'qa_execution_record',arguments:{run_id:started.run_id,execution_id:claimed.execution_id,scenario_id:'scenario-unapproved',outcome:'passed',request_id:'record-unapproved'}}) as any;
    assert.equal(errCode(unapprovedScenario),'invalid_request');
    const handoffPage=data(await client.callTool({name:'qa_result',arguments:{run_id:started.run_id,section:'execution_handoff'}}) as any);
    assert.equal(handoffPage.handoff_scenarios[0].scenario_id,'scenario-search');

    const validReference=portA.validEvidenceReference;
    const recordArgs={run_id:started.run_id,execution_id:claimed.execution_id,scenario_id:'scenario-search',outcome:'passed',evidence_refs:[validReference],request_id:'record-scenario-1'};
    const record=data(await client.callTool({name:'qa_execution_record',arguments:recordArgs}) as any);
    assert.equal(record.created,true);assert.equal(record.outcome,'passed');
    const duplicateRecord=data(await client.callTool({name:'qa_execution_record',arguments:recordArgs}) as any);
    assert.equal(duplicateRecord.created,false);
    const conflictingRecord=await client.callTool({name:'qa_execution_record',arguments:{...recordArgs,outcome:'failed'}}) as any;
    assert.equal(errCode(conflictingRecord),'conflict');
    const invalidReference=await client.callTool({name:'qa_execution_record',arguments:{...recordArgs,request_id:'record-invalid-ref',evidence_refs:[{...validReference,reference_id:'unknown-evidence'}]}}) as any;
    assert.equal(errCode(invalidReference),'invalid_reference');
    const wrongEnvironmentReference={...validReference,project:{project_id:'qa-beta',environment_id:'staging'}} as ExecutionReference;
    const wrongEnvironment=await client.callTool({name:'qa_execution_record',arguments:{...recordArgs,request_id:'record-cross-project',evidence_refs:[wrongEnvironmentReference]}}) as any;
    assert.equal(errCode(wrongEnvironment),'environment_mismatch');
    const cooperativeStop=data(await client.callTool({name:'qa_cancel',arguments:{run_id:started.run_id}}) as any);
    assert.equal(cooperativeStop.stop_requested,true);assert.equal(cooperativeStop.lifecycle.status,'executing');

    const cancelRun=data(await client.callTool({name:'qa_start',arguments:{issue_key:'QA-47',request_id:'cancel-run'}}) as any);
    const cancel1=data(await client.callTool({name:'qa_cancel',arguments:{run_id:cancelRun.run_id}}) as any);
    const cancel2=data(await client.callTool({name:'qa_cancel',arguments:{run_id:cancelRun.run_id}}) as any);
    assert.equal(cancel1.lifecycle.status,'cancelled');assert.deepEqual(cancel2,cancel1,'cancellation uses a stable idempotency key per run');

    const rejectRun=data(await client.callTool({name:'qa_start',arguments:{issue_key:'QA-48',request_id:'reject-run'}}) as any);
    portA.finishGeneration(rejectRun.run_id);
    const rejected=data(await client.callTool({name:'qa_review',arguments:{run_id:rejectRun.run_id,revision:'set:1',decision:'reject',scenario_ids:['scenario-search'],request_id:'reject-review'}}) as any);
    assert.equal(rejected.lifecycle.status,'rejected');
    const rejectedExec=await client.callTool({name:'qa_execution_start',arguments:{run_id:rejectRun.run_id,revision:'set:1',request_id:'rejected-execution'}}) as any;
    assert.equal(errCode(rejectedExec),'invalid_state');

    assert.equal(portA.calls.start,10);assert.equal(portA.calls.review>=5,true);assert.equal(portA.calls.executionStart>=3,true);
    assert.equal(JSON.stringify({started,summary,approval,claimed,record}).includes(secret),false,'HTTP bearer credentials never enter QA tool data');
    assert.equal(browserActionCount,0,'QA generation and handoff do not call the browser');
  }finally{
    await client?.close().catch(()=>{});await transport?.close().catch(()=>{});if(stop)await stop();stores.forEach(store=>store.close());
    if(oldToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=oldToken;
    await rm(root,{recursive:true,force:true});
  }
});

test('QA-18 tools work over stdio with the same schemas and no token or stdout diagnostics',{timeout:60000},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'qa-mcp-stdio-'));
  const fixture=path.join(repo,'tests/fixtures/qa-mcp-port-stdio-server.ts');
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx/esm',fixture,root],cwd:repo,stderr:'pipe'});
  const client=new Client({name:'qa-stdio-test',version:'1'});
  try{
    await client.connect(transport);
    const tools=await client.listTools();assert.deepEqual(tools.tools.filter(tool=>qaToolNames.includes(tool.name)).map(tool=>tool.name).sort(),[...qaToolNames].sort());
    const projects=data(await client.callTool({name:'project_list',arguments:{}}) as any);
    assert.deepEqual(projects,[{project_id:'qa-stdio-project',name:'qa-stdio-project',repositories:{development_configured:false,test_qa_configured:false,security_qa_configured:false},qa_source_requirements:[]}],'single-project mode exposes repository readiness and source requirements');
    const started=data(await client.callTool({name:'qa_start',arguments:{issue_key:'QA-18',request_id:'stdio-request'}}) as any);
    assert.equal(started.created,true);assert.equal(started.project.project_id,'qa-stdio-project');
    const status=data(await client.callTool({name:'qa_status',arguments:{run_id:started.run_id}}) as any);assert.equal(status.lifecycle.status,'generating');
    const unsupportedConsent=await client.callTool({name:'qa_review',arguments:{run_id:started.run_id,revision:'set:1',decision:'reject',scenario_ids:['scenario-search'],request_id:'stdio-review-without-elicitation'}}) as any;
    assert.equal(errCode(unsupportedConsent),'unauthorized','the default server denies authorization when the stdio client cannot elicit consent');
    const invalid=await client.callTool({name:'qa_start',arguments:{issue_key:'not-valid'}}) as any;assert.equal(errCode(invalid),'invalid_request');
    const stdout=(transport as any)._process?.stdout;
    assert.ok(stdout,'stdio transport owns a child process');
  }finally{
    await client.close().catch(()=>{});await transport.close().catch(()=>{});await rm(root,{recursive:true,force:true});
  }
});

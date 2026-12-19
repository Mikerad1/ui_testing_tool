import type { ElementHandle } from 'playwright';
import { createHash } from 'node:crypto';
import type { Store } from '../memory/store.js';
import type { BrowserController } from '../browser/controller.js';
import { parseStoredWorkflowDocument, resolveWorkflowVariables, type WorkflowAssertion, type WorkflowDocument, type WorkflowStep, type WorkflowTarget } from './contract.js';
import {locatorEquals,normalizeLocator,readLocatorProposalSource} from '../knowledge/locator-proposals.js';
import { workflowStepHashes } from './revision.js';

import { DEFAULT_WORKFLOW_ACTION_TIMEOUT_MS, WORKFLOW_RUN_LIMIT_MS as RUN_LIMIT_MS } from './timeouts.js';
type SessionLike={id:string;closed:boolean};
type Approval={handle:ElementHandle<HTMLElement>;release:()=>Promise<void>};
type RunnerOptions={store:Store;locatorStore?:Store;browser:BrowserController;session:SessionLike;workflowId:string;ticketRef?:string;role?:string;environment?:string;inputs?:Record<string,string>;expectedRevision:number;authorize:(action:string,target:any,revision:number)=>Promise<Approval|undefined>;authorizeStep?:(step:{stepId:string;stepKey:string;flowId:string;action:WorkflowStep['action'];target?:unknown;workflowStep:WorkflowStep})=>Promise<boolean>;onRunCreated?:(runId:string)=>void;suppressFailureCapture?:boolean;includeActions?:boolean;knowledgeRoot?:string;env?:NodeJS.ProcessEnv};
type SafeCode='precondition_failed'|'missing_variable'|'timeout'|'approval_denied'|'revision_conflict'|'navigation_denied'|'target_invalid'|'assertion_failed'|'choice_unmatched'|'choice_stale'|'choice_disabled'|'choice_missing'|'choice_duplicate'|'action_failed'|'interrupted';
type Outcome={status:'passed'|'failed'|'interrupted';errorCode?:SafeCode;assertionPassed?:boolean;observedCount?:number;observedValue?:string;artifactRef?:string};
const screenId=(value:string)=>value.replace(/^(screen:|role:)/,'');

function substitute(value:string,variables:Record<string,string>){const match=value.match(/^\$\{\{\s*variables\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/);return match?variables[match[1]!]??'':value;}
function nestedStepReportId(callPath:string[],stepId:string){const path=[...callPath,stepId].join('/');const suffix=stepId.slice(0,56);return `sub_${createHash('sha256').update(path).digest('hex').slice(0,24)}_${suffix}`;}
export function safeWorkflowErrorCode(error:unknown):SafeCode{const message=error instanceof Error?error.message:'';if(/precondition_failed/i.test(message))return'precondition_failed';if(/missing (environment )?variable|missing flow input/i.test(message))return'missing_variable';if(/approval_denied/i.test(message))return'approval_denied';if(/revision[ _]conflict/i.test(message))return'revision_conflict';if(/navigation.*denied|origin not allowed/i.test(message))return'navigation_denied';if(/timeout|timed out/i.test(message))return'timeout';for(const code of ['choice_unmatched','choice_stale','choice_disabled','choice_missing','choice_duplicate'] as const)if(message.startsWith(`${code}:`))return code;if(/unique and visible|target|locator|expired snapshot/i.test(message))return'target_invalid';return'action_failed';}

export async function runWorkflow(options:RunnerOptions){try{return await runWorkflowInner(options);}finally{try{options.browser.setActionTimeout(DEFAULT_WORKFLOW_ACTION_TIMEOUT_MS);}catch{}}}

async function runWorkflowInner(options:RunnerOptions){
  const {store,browser,session,workflowId,expectedRevision}=options;
  const earlyFailure=(errorCode:SafeCode)=>({ok:false,status:'failed' as const,errorCode});
  if(expectedRevision!==browser.revision)return earlyFailure('revision_conflict');
  const workflowNode=(typeof store.currentYamlWorkflow==='function'?store.currentYamlWorkflow(workflowId):store.getByTypeKey('workflow',workflowId)) as any;
  if(!workflowNode||workflowNode.origin!=='yaml')return earlyFailure('precondition_failed');
  let workflow:WorkflowDocument;
  try{workflow=parseStoredWorkflowDocument(JSON.parse(workflowNode.attributes_json));}catch{return earlyFailure('precondition_failed');}
  const metadata:Record<string,unknown>={...(options.role?{role:options.role}:{}),...(options.environment?{environment:options.environment}:{})};const boundedNames:string[]=[];for(const name of Object.keys(workflow.variables??{})){const candidate=[...boundedNames,name];if(JSON.stringify({...metadata,variable_names:candidate}).length>900)break;boundedNames.push(name);}if(boundedNames.length)metadata.variable_names=boundedNames;
    const workflowSnapshotHash=store.workflowSnapshotHash(workflowId);if(!workflowSnapshotHash)return earlyFailure('precondition_failed');
    const pinnedFlows=new Map<string,WorkflowDocument>([[workflowId,workflow]]),pinnedFlowRevisions:Record<string,string>={[workflowId]:workflowNode.content_hash},expandedFlows=new Set<string>();
    const pinSubflows=(current:WorkflowDocument,stack:string[]):boolean=>{
      if(expandedFlows.has(current.id))return true;if(expandedFlows.size>=128)return false;expandedFlows.add(current.id);
      for(const step of current.steps)if(step.action==='run_flow'){
        if(stack.includes(step.workflow_id))return false;
        let child=pinnedFlows.get(step.workflow_id);
        if(!child){const node=store.currentYamlWorkflow(step.workflow_id) as any;if(!node||node.origin!=='yaml'||!store.workflowSnapshotHash(step.workflow_id))return false;try{child=parseStoredWorkflowDocument(JSON.parse(node.attributes_json));}catch{return false;}if(child.id!==step.workflow_id||typeof node.content_hash!=='string')return false;pinnedFlows.set(child.id,child);pinnedFlowRevisions[child.id]=node.content_hash;}
        if(!pinSubflows(child,[...stack,step.workflow_id]))return false;
      }
      return true;
    };
    if(!pinSubflows(workflow,[workflowId]))return earlyFailure('precondition_failed');
    const runId=store.createRun(session.id,workflowNode.id,metadata,workflowSnapshotHash),started=Date.now();options.onRunCreated?.(runId);store.beginWorkflowRunState({runId,workflowId,workflowNodeId:workflowNode.id,revisionHash:workflowSnapshotHash,workflowJson:JSON.stringify(workflow),stepHashes:workflowStepHashes(workflow),flowRevisions:pinnedFlowRevisions});const activeStack:Array<{stepId:string;attempt:number;ordinal:number;action:string;started:number}>=[];let attemptCount=0,evidenceAttempted=false,executionOrdinal=0,executedSteps=0;const proposalIds:string[]=[],completedRootSteps:string[]=[];
  const startAttempt=(stepId:string,ordinal:number,attempt:number,action:string)=>{if(attemptCount>=302)throw Error('timeout: workflow attempt limit exceeded');if(stepId.length>100||ordinal<0||ordinal>101)throw Error('timeout: workflow report limit exceeded');const at=Date.now();store.createWorkflowStepAttempt({runId,stepId,ordinal,attempt,action,startedAt:new Date(at).toISOString()});attemptCount++;activeStack.push({stepId,attempt,ordinal,action,started:at});};
  const finishAttempt=(outcome:Outcome)=>{const active=activeStack.at(-1);if(!active)return;store.finishWorkflowStepAttempt({runId,stepId:active.stepId,attempt:active.attempt,status:outcome.status,finishedAt:new Date().toISOString(),durationMs:Math.min(10_000_000,Math.max(0,Date.now()-active.started)),errorCode:outcome.errorCode,assertionPassed:outcome.assertionPassed,observedCount:outcome.observedCount,artifactRef:outcome.artifactRef??null});activeStack.pop();};
  let failure:SafeCode|undefined,failureMessage:string|undefined,capture:{snapshot?:unknown;console_errors?:number;screenshot?:string|null;screenshot_error?:string}={};const initialConsole=browser.consoleErrorCount();
  const persistTerminalEvidence=(status:'passed'|'failed'|'interrupted')=>{if(evidenceAttempted)return;evidenceAttempted=true;try{store.addEvidence({run_id:runId,subject_node_id:workflowNode.id,kind:'workflow',outcome:status,metadata:{step_count:workflow.steps.length,attempt_count:Math.max(0,Math.min(302,attemptCount)),duration_ms:Math.max(0,Math.min(10_000_000,Date.now()-started)),...(failureMessage?{failure_message:failureMessage}:{}),...(Object.keys(capture).length?{capture}:{})},...(typeof capture.screenshot==='string'?{artifact_ref:capture.screenshot}:{})});}catch{}};
   const captureFailure=async()=>{if(options.suppressFailureCapture)return;for(const mode of workflow.on_failure?.capture??[]){if(mode==='screenshot'){try{capture.screenshot=(await browser.takeScreenshot(false,undefined,options.ticketRef)).artifactPath;delete capture.screenshot_error;}catch(error){capture.screenshot=null;capture.screenshot_error=error instanceof Error?error.message:String(error);}}else if(mode==='snapshot'){try{capture.snapshot=await browser.snapshot({mode:'compact',interactive_only:true});}catch(error){capture.snapshot=error instanceof Error?error.message:String(error);}}else if(mode==='console_errors')capture.console_errors=Math.min(10000,Math.max(0,browser.consoleErrorCount()-initialConsole));}};
  const resolveTarget=(target:WorkflowTarget):any=>{if('screen'in target){const sid=screenId(target.screen),node=store.getByTypeKey('ui_element',`screen:${sid}/${target.element}`) as any;if(!node||node.origin!=='yaml')throw Error('target_invalid');const attrs=JSON.parse(node.attributes_json);const locator=normalizeLocator(attrs?.locator);return (options.locatorStore??store).inactiveWorkflowLocator({screenId:sid,elementId:target.element,currentLocator:locator})??locator;}return target;};
  const proposeFallbacks=async(step:WorkflowStep)=>{if(!('target'in step)||!step.target||typeof step.target!=='object'||!('screen'in step.target)||!options.knowledgeRoot)return;const sid=screenId(step.target.screen),eid=step.target.element,key=`screen:${sid}/${eid}`,element=store.getByTypeKey('ui_element',key) as any,screen=store.getByTypeKey('screen',sid) as any,owner=store.db.prepare("SELECT source_path,hash FROM yaml_ownership WHERE project_id=? AND environment=? AND entity_type='ui_element' AND entity_key=? AND tombstone=0 ORDER BY source_path LIMIT 1").get(store.projectId,store.memoryEnvironment,key) as any;if(!element||element.origin!=='yaml'||!screen||screen.origin!=='yaml'||!owner)return;try{const attrs=JSON.parse(element.attributes_json),primary=normalizeLocator(attrs.locator),fallbacks=attrs.fallback_locators;if(!Array.isArray(fallbacks)||fallbacks.length===0||fallbacks.length>8)return;const source=await readLocatorProposalSource(options.knowledgeRoot,owner.source_path,sid,eid);if(source.sourceHash!==owner.hash||!locatorEquals(primary,source.element.locator))return;const history=fallbacks.map(normalizeLocator);for(const fallback of history){if(locatorEquals(primary,fallback))continue;let found;try{found=await browser.find(fallback);}catch{continue;}if(found.count!==1||!found.visible)continue;const proposal=store.createWorkflowLocatorProposal({runId,workflowNodeId:workflowNode.id,workflowId:workflow.id,stepId:step.id,screenId:sid,elementId:eid,screenNodeId:screen.id,elementNodeId:element.id,sourcePath:owner.source_path,sourceHash:source.sourceHash,baselineHash:source.baselineHash,previousLocator:primary,fallbackHistory:history,candidateLocator:fallback,reasonCode:'target_invalid'}) as any;if(proposal?.id)proposalIds.push(proposal.id);}}catch{}};
  const runAssertion=async(check:WorkflowAssertion,variables:Record<string,string>,timeout:number)=>{const c=check as any;const target=c.target?resolveTarget(c.target):undefined;const expected=typeof c.expected==='string'?substitute(c.expected,variables):c.expected;return browser.assertCondition(c.condition,target,expected,timeout,c.match??'contains','workflow');};
  const currentScreenRoute=async(id:string)=>{const normalized=screenId(id),node=store.getByTypeKey('screen',normalized) as any;if(!node||node.origin!=='yaml')return undefined;try{const local=JSON.parse(node.attributes_json).route;if(typeof local==='string')return local;}catch{}const appSubject=store.applicationSubject() as any;if(!appSubject)return undefined;let app=store.get(appSubject.id) as any;if(app?.origin!=='yaml')app=store.db.prepare("SELECT * FROM nodes WHERE project_id=? AND environment=? AND type='application' AND origin='yaml' AND tombstone=0 ORDER BY id LIMIT 1").get(store.projectId,store.memoryEnvironment);if(!app||app.origin!=='yaml')return undefined;try{const routes=JSON.parse(app.attributes_json).route_patterns;if(!Array.isArray(routes))return undefined;const matched=routes.find((route:any)=>route&&screenId(String(route.screen??''))===normalized&&typeof route.path==='string');return matched?.path as string|undefined;}catch{return undefined;}};
  const routeMatches=async(id:string)=>{const route=await currentScreenRoute(id);if(!route)return undefined;try{return new URL(browser.page.url()).pathname===new URL(route,'http://workflow.invalid').pathname;}catch{return false;}};
  const prepareFlow=async(flow:WorkflowDocument,incoming:Record<string,string>)=>{
    const declared=flow.inputs??{};for(const name of Object.keys(incoming))if(!declared[name])throw Error('precondition_failed');
    for(const [name,input] of Object.entries(declared))if(input.required&&incoming[name]===undefined)throw Error(`missing flow input ${name}`);
    const vars=resolveWorkflowVariables(flow,options.env??process.env,incoming);
    if(flow.requires?.role&&screenId(flow.requires.role)!==screenId(options.role??''))throw Error('precondition_failed');
    if(flow.requires?.environment?.length&&!flow.requires.environment.includes(options.environment??''))throw Error('precondition_failed');
    if(flow.start_screen){const matches=await routeMatches(flow.start_screen);if(matches===false)throw Error('precondition_failed');if(matches===undefined&&!(flow.preconditions?.length))throw Error('precondition_failed');}
    for(const check of flow.preconditions??[]){const remaining=Math.max(1,Math.min(5_000,RUN_LIMIT_MS-(Date.now()-started)));const result=await runAssertion(check,vars,remaining);if(!result.passed)throw Error('precondition_failed');}
    return vars;
  };
  const executeFlow=async(flow:WorkflowDocument,incoming:Record<string,string>,callPath:string[],depth:number):Promise<Record<string,string>>=>{
    if(depth>8||callPath.length>9)throw Error('precondition_failed');
    let vars:Record<string,string>={};
    startAttempt(depth===0?'__preflight__':nestedStepReportId(callPath,'__preflight__'),depth===0?0:Math.min(100,++executionOrdinal),1,'assert');
    try{if(session.closed)throw Error('interrupted');vars=await prepareFlow(flow,incoming);if(depth===0){const persisted=Object.fromEntries(Object.entries(vars).filter(([name])=>{const declaration=flow.variables?.[name];return declaration!==undefined&&'from_env'in declaration;}));store.updateRunEnvironment?.(runId,{...metadata,resolved_variables:persisted});}finishAttempt({status:'passed'});}
    catch(error){const code=session.closed?'interrupted':safeWorkflowErrorCode(error);failure=code;failureMessage=error instanceof Error?error.message:String(error);await captureFailure();finishAttempt({status:code==='interrupted'?'interrupted':'failed',errorCode:code,artifactRef:capture.screenshot??undefined});return{};}
    let byId=new Map(flow.steps.map(step=>[step.id,step]));
    let cursor=flow.control_flow?.start??flow.steps[0]?.id;let linearIndex=0;
    while(cursor&&!failure){
      if(session.closed){failure='interrupted';break;}if(Date.now()-started>=RUN_LIMIT_MS){failure='timeout';break;}if(++executedSteps>300){failure='timeout';failureMessage='Nested workflow step limit exceeded';break;}
      if(depth===0){
        const checkpoint=byId.get(cursor);if(!checkpoint){failure='precondition_failed';failureMessage='Workflow graph references a missing checkpoint';break;}
        store.setWorkflowRunCheckpoint(runId,{stepId:cursor,action:checkpoint.action,completedStepIds:completedRootSteps});
        const refresh=store.claimWorkflowRunCheckpoint(runId,cursor);
        if(refresh){try{const updated=parseStoredWorkflowDocument(JSON.parse(refresh.workflow));if(updated.id!==workflow.id||!updated.steps.some(item=>item.id===cursor&&item.action===checkpoint.action))throw Error('Invalid refreshed checkpoint');flow=updated;workflow=updated;pinnedFlows.set(workflowId,updated);byId=new Map(flow.steps.map(item=>[item.id,item]));linearIndex=flow.steps.findIndex(item=>item.id===cursor);}catch{failure='revision_conflict';failureMessage='Published workflow could not be applied at this checkpoint';break;}}
      }
      const step=byId.get(cursor);if(!step){failure='precondition_failed';failureMessage='Workflow graph references a missing step';break;}
      const stepOrdinal=depth===0&&!flow.control_flow?linearIndex+1:Math.min(100,++executionOrdinal);const stepKey=depth===0?step.id:nestedStepReportId(callPath,step.id);let next=flow.control_flow?undefined:flow.steps[linearIndex+1]?.id;let decisionNext:string|undefined,choiceNext:string|undefined;
      const maxAttempts=step.action==='wait'?Math.min(3,step.max_attempts??1):1;let done=false;
      for(let attempt=1;attempt<=maxAttempts&&!done;attempt++){
        if(session.closed){failure='interrupted';break;}if(Date.now()-started>=RUN_LIMIT_MS){failure='timeout';break;}
        startAttempt(stepKey,stepOrdinal,attempt,step.action);
        try{
          const remaining=Math.max(1,Math.min(step.timeout_ms??DEFAULT_WORKFLOW_ACTION_TIMEOUT_MS,RUN_LIMIT_MS-(Date.now()-started)));browser.setActionTimeout(remaining);
          if(options.authorizeStep){
            const approved=await options.authorizeStep({stepId:step.id,stepKey,flowId:flow.id,action:step.action,...('target'in step&&step.target?{target:step.target}:{}),workflowStep:step});
            if(!approved)throw Error('approval_denied');
          }
          let outcome:Outcome={status:'passed'};
          if(step.action==='decision'){
            const value=vars[step.variable];const matched=step.operator==='present'?value!==undefined:value!==undefined&&value===step.value;
            decisionNext=matched?step.on_true:step.on_false;
          }else if(step.action==='choice'){
            choiceNext=await browser.resolveChoice(resolveTarget(step.target),step.branches,step.fallback);
          }else if(step.action==='run_flow'){
            const child=pinnedFlows.get(step.workflow_id);if(!child||child.id!==step.workflow_id)throw Error('precondition_failed');
            const inputValues:Record<string,string>={};for(const [name,mapping] of Object.entries(step.inputs)){if('value'in mapping)inputValues[name]=mapping.value;else{const value=vars[mapping.variable];if(value===undefined)throw Error(`missing variable ${mapping.variable}`);inputValues[name]=value;}}
            for(const [name,value] of Object.entries(inputValues))if(value.length>10_000)throw Error(`Flow input ${name} exceeds the workflow value limit`);
            const returned=await executeFlow(child,inputValues,[...callPath,step.id,child.id],depth+1);
            if(failure){finishAttempt({status:'failed',errorCode:failure});done=true;break;}
            for(const [output,parentVariable] of Object.entries(step.outputs)){const value=returned[output];if(value===undefined)throw Error(`missing variable flow output ${output}`);vars[parentVariable]=value;}
            finishAttempt({status:'passed'});
            if(flow.control_flow)next=step.next;
            done=true;continue;
          }else if(step.action==='navigate')await browser.navigate(step.path,'load',remaining,'workflow');
          else if(step.action==='scroll')await browser.scroll(step.direction,step.amount);
          else if(step.action==='wait'){const target=typeof step.target==='string'?substitute(step.target,vars):resolveTarget(step.target);if(typeof target==='string')await browser.waitFor(step.condition,target,remaining,'workflow');else await browser.waitForWorkflow(step.condition,target,remaining);}
          else if(step.action==='assert'){const result=await runAssertion(step,vars,remaining),captureAs='capture_as'in step?step.capture_as:undefined;if(result.passed&&captureAs){if(result.observedValue===undefined)throw Error(`missing variable captured by step ${step.id}`);vars[captureAs]=result.observedValue;}outcome={status:result.passed?'passed':'failed',assertionPassed:result.passed,observedCount:result.observedCount,...(!captureAs&&result.observedValue!==undefined?{observedValue:result.observedValue}:{}),...(!result.passed?{errorCode:'assertion_failed' as const}:{})};}
          else {const target=resolveTarget(step.target),action=step.action;const approval=await options.authorize(action,target,browser.revision);try{if(approval)await browser.performCaptured(action,approval.handle,action==='press'?step.key:action==='fill'||action==='type'||action==='select'?substitute(step.value,vars):undefined);else if(action==='click')await browser.act('click',target);else if(action==='press')await browser.act('press',target,step.key);else if(action==='fill'||action==='select')await browser.act(action,target,substitute(step.value,vars));else if(action==='type')await browser.type(target,substitute(step.value,vars));else throw Error('action_failed');}finally{await approval?.release();}}
          if(outcome.status==='failed'){failure=outcome.errorCode??'action_failed';failureMessage=`Step ${step.id} failed: ${outcome.observedValue??'Workflow assertion failed'}`;await captureFailure();finishAttempt({...outcome,artifactRef:capture.screenshot??undefined});done=true;}
          else{if(session.closed){failure='interrupted';finishAttempt({status:'interrupted',errorCode:'interrupted'});}else finishAttempt(outcome);if(step.action==='decision')next=decisionNext;else if(step.action==='choice')next=choiceNext;else if(flow.control_flow)next=step.next;done=true;}
        }catch(error){const code=session.closed?'interrupted':safeWorkflowErrorCode(error),status=code==='interrupted'?'interrupted':'failed';if(step.action==='wait'&&code==='timeout'&&attempt<maxAttempts&&Date.now()-started<RUN_LIMIT_MS){finishAttempt({status,errorCode:code});continue;}failure=code;failureMessage=`Step ${step.id} failed: ${error instanceof Error?error.message:String(error)}`;if(code==='target_invalid')await proposeFallbacks(step);await captureFailure();finishAttempt({status,errorCode:code,artifactRef:capture.screenshot??undefined});done=true;}
      }
      if(failure)break;
      if(depth===0)completedRootSteps.push(step.id);
      if(step.action==='decision')cursor=decisionNext;
      else if(step.action==='choice')cursor=choiceNext;
      else cursor=next;
      if(!flow.control_flow)linearIndex++;
    }
    if(!failure&&flow.end_screen){startAttempt(depth===0?'__postflight__':nestedStepReportId(callPath,'__postflight__'),depth===0?101:Math.min(100,++executionOrdinal),1,'assert');try{if(session.closed)throw Error('interrupted');const matches=await routeMatches(flow.end_screen);if(matches===false)throw Error('precondition_failed');finishAttempt({status:'passed'});}catch(error){const code=session.closed?'interrupted':safeWorkflowErrorCode(error);failure=code;failureMessage=error instanceof Error?error.message:String(error);await captureFailure();finishAttempt({status:code==='interrupted'?'interrupted':'failed',errorCode:code,artifactRef:capture.screenshot??undefined});}}
    if(failure)return{};
    const result:Record<string,string>={};for(const [name,output] of Object.entries(flow.outputs??{})){const value=vars[output.from_variable];if(value===undefined){failure='missing_variable';failureMessage=`Missing variable ${output.from_variable} for output ${name}`;return{};}result[name]=value;}
    return result;
  };
  try{
    await executeFlow(workflow,options.inputs??{},[workflow.id],0);
    if(failure&&!Object.keys(capture).length)await captureFailure();
     const status=session.closed||failure==='interrupted'?'interrupted':failure?'failed':'passed';while(activeStack.length)finishAttempt({status:'interrupted',errorCode:'interrupted'});persistTerminalEvidence(status);browser.setActionTimeout(DEFAULT_WORKFLOW_ACTION_TIMEOUT_MS);store.finishRun(runId,status);return{ok:!failure,run_id:runId,status,...(failure?{errorCode:failure,error_message:failureMessage}:{}),step_attempts:(store.getRunReport(runId) as any)?.stepAttempts??[],...(options.includeActions===false?{}:{actions:typeof (browser as any).actionSequence==='function'?(browser as any).actionSequence(100):[]}),...(proposalIds.length?{locator_proposals:proposalIds.slice(0,8).map(id=>({id,status:'pending'}))}:{}),...(Object.keys(capture).length?{capture}:{})};
 }catch(error){while(activeStack.length){try{finishAttempt({status:session.closed?'interrupted':'failed',errorCode:session.closed?'interrupted':'action_failed'});}catch{break;}}const status=session.closed?'interrupted':'failed';failureMessage=error instanceof Error?error.message:String(error);persistTerminalEvidence(status);try{browser.setActionTimeout(DEFAULT_WORKFLOW_ACTION_TIMEOUT_MS);}catch{}store.finishRun(runId,status);return{ok:false,run_id:runId,status,errorCode:status==='interrupted'?'interrupted':'action_failed',error_message:failureMessage,step_attempts:(store.getRunReport(runId) as any)?.stepAttempts??[],...(options.includeActions===false?{}:{actions:typeof (browser as any).actionSequence==='function'?(browser as any).actionSequence(100):[]}),...(proposalIds.length?{locator_proposals:proposalIds.slice(0,8).map(id=>({id,status:'pending'}))}:{}),...(Object.keys(capture).length?{capture}:{})};}
}

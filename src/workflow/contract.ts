import { MAX_WORKFLOW_ACTION_TIMEOUT_MS } from './timeouts.js';
import { z } from 'zod';
import { NLP_METADATA_KEY } from '../memory/learning-types.js';

const safeId = z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const variableName=safeId;
const environmentName=z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/);
const screenRef = z.union([safeId,z.string().max(127).regex(/^screen:[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/)]);
const roleRef = z.union([safeId,z.string().max(125).regex(/^role:[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/)]);
const boundedText = z.string().max(10_000);
const locatorScope = z.discriminatedUnion('by', [
  z.object({by:z.literal('branch_scope'),anchor:z.enum(['heading','disclosure','text']),value:z.string().min(1).max(60),path:z.array(z.string().regex(/^[a-z][a-z0-9-]{0,49}$/)).min(1).max(10)}).strict(),
  z.object({by:z.literal('heading_parent'),value:z.string().min(1).max(60)}).strict(),
  z.object({by:z.literal('disclosure_parent'),value:z.string().min(1).max(60)}).strict(),
  z.object({by:z.literal('role'),role:z.string().min(1).max(100),name:z.string().min(1).max(500)}).strict(),
  z.object({by:z.literal('test_id'),value:z.string().min(1).max(1000)}).strict(),
  z.object({by:z.literal('id'),value:z.string().min(1).max(80).regex(/^[A-Za-z][A-Za-z0-9_-]*$/)}).strict(),
]);
const locatorFrame = z.object({route:z.string().min(1).max(180).regex(/^\/(?!\/)[A-Za-z0-9/._~:-]*$/),name:z.string().min(1).max(80).regex(/^[A-Za-z][A-Za-z0-9_-]*$/).optional()}).strict();
const directLocatorPath = z.array(z.string().regex(/^[a-z][a-z0-9-]{0,49}$/)).min(1).max(6);
const locator = z.discriminatedUnion('by', [
  z.object({by:z.literal('role'),role:z.string().min(1).max(100),name:z.string().max(500).optional(),direct_path:directLocatorPath.optional(),scope:z.array(locatorScope).max(4).optional(),frame:locatorFrame.optional()}).strict(),
  z.object({by:z.literal('label'),value:z.string().min(1).max(1000),scope:z.array(locatorScope).max(4).optional(),frame:locatorFrame.optional()}).strict(),
  z.object({by:z.literal('placeholder'),value:z.string().min(1).max(1000),scope:z.array(locatorScope).max(4).optional(),frame:locatorFrame.optional()}).strict(),
  z.object({by:z.literal('test_id'),value:z.string().min(1).max(1000),scope:z.array(locatorScope).max(4).optional(),frame:locatorFrame.optional()}).strict(),
  z.object({by:z.literal('text'),value:z.string().min(1).max(1000),direct_path:directLocatorPath.optional(),scope:z.array(locatorScope).max(4).optional(),frame:locatorFrame.optional()}).strict(),
  z.object({by:z.literal('css'),value:z.string().min(1).max(1000),scope:z.array(locatorScope).max(4).optional(),frame:locatorFrame.optional()}).strict(),
]);
const locatorCandidate = z.object({description:z.string().min(1).max(240),target:locator,verified:z.literal(true)}).strict();
// Choice branches must not be keyed by mutable display text. A native value is
// deliberately narrower than a general workflow value; callers with no safe
// value must provide a stable test id or CSS locator for the option itself.
const choiceValue = z.string().min(1).max(80).regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/).refine(value=>!value.startsWith('REPLACE_'),'Replace the example with an observed stable option value');
const choiceOptionTarget = z.discriminatedUnion('by', [
  z.object({by:z.literal('test_id'),value:z.string().min(1).max(1000).refine(value=>!value.startsWith('REPLACE_'),'Replace the example with a stable option locator')}).strict(),
  z.object({by:z.literal('css'),value:z.string().min(1).max(1000).refine(value=>!value.startsWith('REPLACE_'),'Replace the example with a stable option locator')}).strict(),
]);
const choiceMatcher = z.union([
  z.object({value:choiceValue}).strict(),
  z.object({target:choiceOptionTarget}).strict(),
]);
const target = z.union([
  z.object({screen:screenRef,element:safeId}).strict(),
  locator,
]);
const assertionBase = {condition:z.enum(['visible','hidden','enabled','text','url_matches','count','value','present'])};
const assertion = z.discriminatedUnion('condition', [
  z.object({...assertionBase,condition:z.enum(['visible','hidden','enabled','present']),target}).strict(),
  z.object({...assertionBase,condition:z.literal('text'),target,expected:boundedText,match:z.enum(['contains','exact']).optional()}).strict(),
  z.object({...assertionBase,condition:z.literal('value'),target,expected:boundedText,match:z.enum(['contains','exact']).optional()}).strict(),
  z.object({...assertionBase,condition:z.literal('url_matches'),expected:boundedText.min(1)}).strict(),
  z.object({...assertionBase,condition:z.literal('count'),target,expected:z.number().int().min(0).max(10000)}).strict(),
]);
const timeout=z.number().int().min(1).max(MAX_WORKFLOW_ACTION_TIMEOUT_MS).optional();
const commonStep={id:safeId,label:z.string().max(120).optional(),notes:z.string().max(1000).optional(),timeout_ms:timeout,next:safeId.optional(),locator_candidates:z.array(locatorCandidate).max(5).optional()};
const stepSchemas=[
  z.object({...commonStep,action:z.literal('navigate'),path:z.string().min(1).max(2048).refine(x=>x.startsWith('/')&&!x.startsWith('//')&&!/^[a-z][a-z\d+.-]*:/i.test(x),'Expected a project-relative path')}).strict(),
  z.object({...commonStep,action:z.literal('click'),target}).strict(),
  z.object({...commonStep,action:z.literal('fill'),target,value:boundedText}).strict(),
  z.object({...commonStep,action:z.literal('type'),target,value:boundedText}).strict(),
  z.object({...commonStep,action:z.literal('press'),target,key:z.string().min(1).max(100)}).strict(),
  z.object({...commonStep,action:z.literal('select'),target,value:boundedText}).strict(),
  z.object({...commonStep,action:z.literal('scroll'),direction:z.enum(['up','down']),amount:z.number().int().min(1).max(3000).optional()}).strict(),
  z.object({...commonStep,action:z.literal('wait'),condition:z.enum(['visible','hidden','attached','detached','enabled','url']),target:z.union([target,boundedText]).optional(),max_attempts:z.number().int().min(2).max(3).optional()}).strict().superRefine((step,ctx)=>{if(step.condition==='url'&&(typeof step.target!=='string'||step.target.length===0))ctx.addIssue({code:'custom',path:['target'],message:'URL wait requires a URL substring'});if(step.condition!=='url'&&(!step.target||typeof step.target==='string'))ctx.addIssue({code:'custom',path:['target'],message:'Element wait requires a target'});}),
];
// The action-specific assertion variants are represented directly to retain discriminated parsing.
const assertSteps=[
  z.object({...commonStep,action:z.literal('assert'),condition:z.enum(['visible','hidden','enabled','present']),target}).strict(),
  z.object({...commonStep,action:z.literal('assert'),condition:z.literal('text'),target,expected:boundedText,match:z.enum(['contains','exact']).optional(),capture_as:safeId.optional()}).strict(),
  z.object({...commonStep,action:z.literal('assert'),condition:z.literal('value'),target,expected:boundedText,match:z.enum(['contains','exact']).optional(),capture_as:safeId.optional()}).strict(),
  z.object({...commonStep,action:z.literal('assert'),condition:z.literal('url_matches'),expected:boundedText.min(1)}).strict(),
  z.object({...commonStep,action:z.literal('assert'),condition:z.literal('count'),target,expected:z.number().int().min(0).max(10000)}).strict(),
];
const workflowStepSchema:z.ZodTypeAny=z.union([
  stepSchemas[0]!,stepSchemas[1]!,stepSchemas[2]!,stepSchemas[3]!,stepSchemas[4]!,stepSchemas[5]!,stepSchemas[6]!,stepSchemas[7]!,
  assertSteps[0]!,assertSteps[1]!,assertSteps[2]!,assertSteps[3]!,assertSteps[4]!,
  z.object({id:safeId,label:z.string().max(120).optional(),notes:z.string().max(1000).optional(),timeout_ms:timeout,action:z.literal('decision'),variable:safeId,operator:z.enum(['present','equals']),value:boundedText.optional(),on_true:safeId,on_false:safeId}).strict().superRefine((step,ctx)=>{
    if(step.operator==='equals'&&step.value===undefined)ctx.addIssue({code:'custom',path:['value'],message:'An equals decision requires a value'});
    if(step.operator==='present'&&step.value!==undefined)ctx.addIssue({code:'custom',path:['value'],message:'A present decision does not use a value'});
  }),
  z.object({id:safeId,label:z.string().max(120).optional(),notes:z.string().max(1000).optional(),timeout_ms:timeout,action:z.literal('choice'),target,branches:z.array(z.object({id:safeId,label:z.string().min(1).max(120),match:choiceMatcher,next:safeId}).strict()).min(2).max(50),fallback:z.object({label:z.string().min(1).max(120),next:safeId,reviewed:z.literal(true)}).strict().optional()}).strict().superRefine((step,ctx)=>{
    const branchIds=new Set<string>(),matchers=new Set<string>();
    for(const [index,branch] of step.branches.entries()){
      if(branchIds.has(branch.id))ctx.addIssue({code:'custom',path:['branches',index,'id'],message:'Choice branch IDs must be unique'});branchIds.add(branch.id);
      const signature='value'in branch.match?`value:${branch.match.value}`:`target:${JSON.stringify(branch.match.target)}`;
      if(matchers.has(signature))ctx.addIssue({code:'custom',path:['branches',index,'match'],message:'Choice matchers must be unique'});matchers.add(signature);
    }
  }),
  z.object({...commonStep,action:z.literal('run_flow'),workflow_id:safeId,inputs:z.record(safeId,z.union([z.object({variable:safeId}).strict(),z.object({value:boundedText}).strict()])),outputs:z.record(safeId,safeId),next:safeId.optional()}).strict(),
]);
export {workflowStepSchema};
export const workflowLocatorTargetSchema=locator;
const flowInputName=safeId;
const flowInput=z.object({type:z.literal('string'),required:z.boolean().default(true)}).strict();
const flowOutput=z.object({type:z.literal('string'),from_variable:safeId}).strict();
const workflowVariable=z.union([
  z.object({from_env:environmentName}).strict(),
  z.object({source:z.literal('flow'),type:z.literal('string')}).strict(),
]);
const baseWorkflow=z.object({schema_version:z.literal(1),kind:z.literal('workflow'),id:safeId,name:z.string().min(1).max(300),start_screen:screenRef.optional(),end_screen:screenRef.optional(),requires:z.object({role:roleRef.optional(),environment:z.array(z.string().min(1).max(100)).max(20).optional()}).strict().optional(),inputs:z.record(flowInputName,flowInput).optional(),outputs:z.record(flowInputName,flowOutput).optional(),variables:z.record(variableName,workflowVariable).optional(),preconditions:z.array(assertion).max(20).optional(),control_flow:z.object({start:safeId}).strict().optional(),steps:z.array(workflowStepSchema).min(1).max(100),on_failure:z.object({capture:z.array(z.enum(['snapshot','screenshot','console_errors'])).max(3).optional(),stop:z.literal(true).default(true)}).strict().optional()}).strict();
export const workflowSchema:z.ZodTypeAny=baseWorkflow.superRefine((workflow,ctx)=>{
  const input=workflow as any;const ids=new Set<string>();for(const [index,step] of input.steps.entries()){if(ids.has(step.id))ctx.addIssue({code:'custom',path:['steps',index,'id'],message:'Step IDs must be unique'});ids.add(step.id);}
  for(const name of Object.keys(input.inputs??{}))if(input.variables?.[name]&&input.variables[name].source!=='flow')ctx.addIssue({code:'custom',path:['inputs',name],message:'A flow input may share a name only with its flow-bound variable'});
  for(const [name,output] of Object.entries(input.outputs??{}) as Array<[string,any]>)if(!input.variables?.[output.from_variable])ctx.addIssue({code:'custom',path:['outputs',name,'from_variable'],message:`Output source variable ${output.from_variable} is not declared`});
  const declaredVariables=new Set([...Object.keys(input.variables??{}),...Object.keys(input.inputs??{})]);
  if(!input.control_flow&&input.steps.some((step:any)=>step.action==='decision'||step.action==='choice'||step.next!==undefined))ctx.addIssue({code:'custom',path:['control_flow'],message:'Decisions, choice branches, and explicit edges require a control_flow start'});
  for(const step of input.steps){
    if(step.action==='decision'&&!declaredVariables.has(step.variable))ctx.addIssue({code:'custom',path:['steps',step.id,'variable'],message:`Decision references undeclared variable ${step.variable}`});
    if(step.action==='run_flow')for(const [childInput,mapping] of Object.entries(step.inputs??{}) as Array<[string,any]>)if('variable'in mapping&&!declaredVariables.has(mapping.variable))ctx.addIssue({code:'custom',path:['steps',step.id,'inputs',childInput],message:`Input mapping references undeclared variable ${mapping.variable}`});
    if(step.action==='run_flow')for(const [childOutput,parentVariable] of Object.entries(step.outputs??{}) as Array<[string,string]>)if(input.variables?.[parentVariable]?.source!=='flow')ctx.addIssue({code:'custom',path:['steps',step.id,'outputs',childOutput],message:`Output mapping target ${parentVariable} must be a declared flow variable`});
    if(step.action==='assert'&&step.capture_as&&input.variables?.[step.capture_as]?.source!=='flow')ctx.addIssue({code:'custom',path:['steps',step.id,'capture_as'],message:`Captured value target ${step.capture_as} must be a declared flow variable`});
  }
  if(input.control_flow){
    if(!ids.has(input.control_flow.start))ctx.addIssue({code:'custom',path:['control_flow','start'],message:'Control-flow start references a missing step'});
    const adjacency=new Map<string,string[]>();
    for(const step of input.steps){
      const next=step.action==='decision'?[step.on_true,step.on_false]:step.action==='choice'?[...step.branches.map((branch:any)=>branch.next),...(step.fallback?[step.fallback.next]:[])]:step.next?[step.next]:[];
      adjacency.set(step.id,next);
      for(const target of next)if(!ids.has(target))ctx.addIssue({code:'custom',path:['steps',step.id],message:`Control-flow edge references missing step ${target}`});
    }
    const visiting=new Set<string>(),visited=new Set<string>();
    const walk=(id:string)=>{if(visiting.has(id)){ctx.addIssue({code:'custom',path:['control_flow'],message:'Control-flow graph must not contain cycles'});return;}if(visited.has(id)||!ids.has(id))return;visiting.add(id);for(const next of adjacency.get(id)??[])walk(next);visiting.delete(id);visited.add(id);};
    if(ids.has(input.control_flow.start))walk(input.control_flow.start);
    for(const id of ids)if(!visited.has(id))ctx.addIssue({code:'custom',path:['steps',id],message:`Step ${id} is unreachable from control-flow start`});
  }
  const refs=new Set<string>();
  const visit=(v:unknown,path:(string|number)[]=[]):void=>{
    if(typeof v==='string'&&v.includes('${{')){
      const [root,index,field]=path;const owner=root==='steps'?input.steps[index as number]:root==='preconditions'?input.preconditions?.[index as number]:undefined;
      const permitted=(root==='steps'&&field==='value'&&['fill','type','select'].includes(owner?.action))||(root==='steps'&&field==='expected'&&owner?.action==='assert'&&['text','value'].includes(owner?.condition))||(root==='preconditions'&&field==='expected'&&['text','value'].includes(owner?.condition));
      const matches=[...v.matchAll(/\$\{\{\s*variables\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)];
      if(!permitted||matches.length!==1||matches[0]![0]!==v)ctx.addIssue({code:'custom',message:'Variable references must be whole-field payload references'});else refs.add(matches[0]![1]!);
    } else if(Array.isArray(v))v.forEach((entry,i)=>visit(entry,[...path,i]));
    else if(v&&typeof v==='object')for(const [key,entry] of Object.entries(v)){if(key.includes('${{'))ctx.addIssue({code:'custom',message:'Variable references are not allowed in configuration keys'});visit(entry,[...path,key]);}
  };
  input.steps.forEach((step:any,i:number)=>visit(step,['steps',i]));input.preconditions?.forEach((check:any,i:number)=>visit(check,['preconditions',i]));
  for(const name of refs)if(!input.variables?.[name])ctx.addIssue({code:'custom',message:`Undeclared workflow variable ${name}`});
});
export type WorkflowTarget=z.infer<typeof target>;
export type WorkflowLocatorTarget=z.infer<typeof locator>;
export type WorkflowLocatorCandidate=z.infer<typeof locatorCandidate>;
export type WorkflowAssertion=z.infer<typeof assertion>;
type StepBase={id:string;label?:string;notes?:string;timeout_ms?:number;next?:string;locator_candidates?:WorkflowLocatorCandidate[]};
export type WorkflowStep=StepBase & (
  | {action:'navigate';path:string}
  | {action:'click';target:WorkflowTarget}
  | {action:'fill'|'type'|'select';target:WorkflowTarget;value:string}
  | {action:'press';target:WorkflowTarget;key:string}
  | {action:'scroll';direction:'up'|'down';amount?:number}
  | {action:'wait';condition:'visible'|'hidden'|'attached'|'detached'|'enabled'|'url';target:WorkflowTarget|string;max_attempts?:2|3}
  | {action:'assert';condition:'visible'|'hidden'|'enabled'|'present';target:WorkflowTarget}
  | {action:'assert';condition:'text'|'value';target:WorkflowTarget;expected:string;match?:'contains'|'exact';capture_as?:string}
  | {action:'assert';condition:'url_matches';expected:string}
  | {action:'assert';condition:'count';target:WorkflowTarget;expected:number}
  | {action:'decision';notes?:string;label?:string;variable:string;operator:'present'|'equals';value?:string;on_true:string;on_false:string;timeout_ms?:number}
  | {action:'choice';notes?:string;label?:string;target:WorkflowTarget;branches:Array<{id:string;label:string;match:{value:string}|{target:{by:'test_id'|'css';value:string}};next:string}>;fallback?:{label:string;next:string;reviewed:true};timeout_ms?:number}
  | {action:'run_flow';workflow_id:string;inputs:Record<string,{variable:string}|{value:string}>;outputs:Record<string,string>}
);
export type WorkflowDocument={schema_version:1;kind:'workflow';id:string;name:string;start_screen?:string;end_screen?:string;requires?:{role?:string;environment?:string[]};inputs?:Record<string,{type:'string';required:boolean}>;outputs?:Record<string,{type:'string';from_variable:string}>;variables?:Record<string,{from_env:string}|{source:'flow';type:'string'}>;preconditions?:WorkflowAssertion[];control_flow?:{start:string};steps:WorkflowStep[];on_failure?:{capture?:('snapshot'|'screenshot'|'console_errors')[];stop:true}};
export function parseWorkflowDocument(input:unknown):WorkflowDocument{return workflowSchema.parse(input) as WorkflowDocument;}
export function parseStoredWorkflowDocument(input:unknown):WorkflowDocument{
  if(!input||typeof input!=='object'||Array.isArray(input))return parseWorkflowDocument(input);
  const copy={...(input as Record<string,unknown>)};
  const metadata=copy[NLP_METADATA_KEY];
  if(metadata!==undefined){
    if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))throw Error('Invalid stored workflow metadata');
    const record=metadata as Record<string,unknown>;
    if(record['protocol']!==1||typeof record['normalized']!=='string'||record['normalized'].length>64*1024)throw Error('Invalid stored workflow metadata');
    delete copy[NLP_METADATA_KEY];
  }
  return parseWorkflowDocument(copy);
}
export function resolveWorkflowVariables(workflow:WorkflowDocument,env:NodeJS.ProcessEnv=process.env,incoming:Record<string,string>={}):Record<string,string>{
  const resolved:Record<string,string>={};for(const [name,declaration] of Object.entries(workflow.variables??{})){if('source'in declaration)continue;const value=env[declaration.from_env];if(value===undefined)throw new Error(`Missing environment variable ${declaration.from_env} for workflow variable ${name}`);if(value.length>10_000)throw new Error(`Environment variable ${declaration.from_env} exceeds the workflow value limit`);resolved[name]=value;}for(const [name,value] of Object.entries(incoming)){if(value.length>10_000)throw new Error(`Flow input ${name} exceeds the workflow value limit`);resolved[name]=value;}return resolved;
}

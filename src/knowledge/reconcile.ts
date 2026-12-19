import { isKnowledgeSource, isWorkflowJson, parseKnowledgeSource } from './source-format.js';
import { FLOW_GROUPS_SOURCE, MAX_GROUP_METADATA_BYTES, validateFlowGroups } from './flow-groups.js';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z, ZodError, type ZodIssue } from 'zod';
import type { Store } from '../memory/store.js';
import type { LearningWriter } from '../memory/learning-writer.js';
import { withNlpMetadata, type LearningAttributes, type YamlRecordFingerprint, type YamlReconciliationPlan } from '../memory/learning-types.js';
import type {ValidatedYamlDocument} from '../memory/learning-writer.js';
import { workflowSchema } from '../workflow/contract.js';

const locator = z.object({
  by: z.enum(['role', 'label', 'placeholder', 'test_id', 'text', 'css']),
  role: z.string().optional(),
  name: z.string().optional(),
  value: z.string().optional(),
  exact: z.boolean().optional(),
}).strict();
const common = { schema_version: z.literal(1), id: z.string().min(1).max(120).regex(/^[\w-]+$/), name: z.string().min(1).max(300) };
export const knowledgeDocumentSchemas: Record<string, z.ZodTypeAny> = {
  application: z.object({ ...common, kind: z.literal('application'), base_url: z.string().url().optional(), start_screen: z.string().optional(), route_patterns: z.array(z.object({ screen: z.string(), path: z.string() }).strict()).optional() }).strict(),
  role: z.object({ ...common, kind: z.literal('role'), permissions: z.array(z.string().max(150)).optional() }).strict(),
  screen: z.object({ ...common, kind: z.literal('screen'), route: z.string().optional(), landmarks: z.array(z.object({ locator }).strict()).optional(), elements: z.array(z.object({ id: z.string().min(1).max(120), description: z.string().optional(), locator, fallback_locators: z.array(locator).optional(), state:z.object({visible:z.boolean(),enabled:z.boolean()}).strict().optional(), options:z.array(z.object({id:z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),label:z.string().min(1).max(160),value:z.string().max(80).optional(),locator,selected:z.boolean(),disabled:z.boolean()}).strict()).max(80).optional() }).strict()).max(1000).optional(), actions: z.array(z.object({ id: z.string(), element: z.string(), effect: z.object({ navigates_to: z.string().optional() }).strict().optional() }).strict()).optional() }).strict(),
  workflow: workflowSchema,
  navigation_rules: z.object({ schema_version: z.literal(1), id: z.string().min(1).max(120).regex(/^[\w-]+$/), name: z.string().min(1).max(300).default('Navigation rules'), kind: z.literal('navigation_rules'), rules: z.array(z.object({ id: z.string().min(1).max(120), from: z.string(), to: z.string(), via: z.object({ action: z.enum(['click', 'navigate']), target: locator.optional() }).strict(), preconditions: z.array(z.record(z.unknown()).refine(value => Object.keys(value).length > 0)).max(20).optional(), verify: z.object({ condition: z.string().min(1).max(120), pattern: z.string().max(500).optional() }).strict().optional() }).strict()) }).strict(),
};

const toPosixRelative = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');
type Doc = { file: string; doc: any; hash: string };
type ValidatedDoc=Doc&{validated:ValidatedYamlDocument};
type PreparedDoc = Doc & { normalized: string; fingerprint:YamlRecordFingerprint; observation?:import('../memory/store.js').CandidateObservationInput };
type Entity = { type: string; key: string; name: string; attrs: LearningAttributes; hash: string; parent?: string; source: string };
type Edge = { key: string; from: string; to: string; relation: string; attrs: LearningAttributes; source: string };
const YAML_PROJECTION_VERSION='yaml-projection-v1';

function validateReferences(docs:Array<{doc:any}>):void{
  const byKey=new Map<string,{doc:any}>();
  for(const entry of docs){const key=`${entry.doc.kind}:${entry.doc.id}`;if(byKey.has(key))throw new Error('Duplicate knowledge identity');byKey.set(key,entry);}
  const ref=(value:string,kind:string)=>{
    const key=value.includes(':')?value:`${kind}:${value}`;
    if(!byKey.has(key))throw new Error('Knowledge reference is missing');
    if(key.split(':')[0]!==kind)throw new Error('Knowledge reference has the wrong kind');
    return key;
  };
  for(const entry of docs){
    const doc=entry.doc;
    if(doc.kind==='screen')for(const action of doc.actions??[]){
      if(!(doc.elements??[]).some((element:any)=>element.id===action.element))throw new Error('Knowledge action references an unknown element');
      if(action.effect?.navigates_to)ref(action.effect.navigates_to,'screen');
    }
    if(doc.kind==='application'){
      if(doc.start_screen)ref(doc.start_screen,'screen');
      for(const route of doc.route_patterns??[])ref(route.screen,'screen');
    }
    if(doc.kind==='workflow'){
      if(doc.start_screen)ref(doc.start_screen,'screen');
      if(doc.end_screen)ref(doc.end_screen,'screen');
      if(doc.requires?.role)ref(doc.requires.role,'role');
      const checkTarget=(target:any)=>{
        if(!target?.screen)return;
        const targetKey=ref(target.screen,'screen'),screen=byKey.get(targetKey)!.doc;
        if(target.element&&!(screen.elements??[]).some((element:any)=>element.id===target.element))throw new Error('Workflow target references an unknown element');
      };
      for(const check of doc.preconditions??[])checkTarget(check.target);
      for(const step of doc.steps)checkTarget(step.target);
    }
    if(doc.kind==='navigation_rules')for(const rule of doc.rules){ref(rule.from,'screen');ref(rule.to,'screen');}
  }
  validateWorkflowCalls(docs);
}

type StepLocation = Array<string | number>;
class WorkflowCallValidationError extends Error {
  constructor(readonly workflowId: string, readonly fieldPath: StepLocation, message: string) { super(message); }
}
function validateWorkflowCalls(entries:Array<{doc:any}>):void{
  const workflows=new Map(entries.filter(entry=>entry.doc.kind==='workflow').map(entry=>[entry.doc.id,entry.doc]));
  const edges=new Map<string,Array<{id:string;index:number}>>();
  for(const [id,workflow] of workflows){
    const calls:Array<{id:string;index:number}>=[];
    for(const [index,step] of (workflow.steps??[]).entries()){if(step.action!=='run_flow')continue;
      const fail=(field:string,message:string):never=>{throw new WorkflowCallValidationError(id,['steps',index,field],message);};
      const child=workflows.get(step.workflow_id);if(!child)fail('workflow_id','The selected subflow does not exist. Choose a flow in this project.');calls.push({id:child.id,index});
      const declaredInputs=child.inputs??{},provided=step.inputs??{};
      for(const input of Object.keys(provided))if(!declaredInputs[input])fail('inputs','An input mapping is not declared by the selected subflow.');
      for(const [name,declaration] of Object.entries(declaredInputs) as Array<[string,{required:boolean}]>)if(declaration.required&&!Object.hasOwn(provided,name))fail('inputs','Map every required input of the selected subflow.');
      const declaredOutputs=child.outputs??{};
      for(const output of Object.keys(step.outputs??{}))if(!declaredOutputs[output])fail('outputs','An output mapping is not declared by the selected subflow.');
      for(const parentVariable of Object.values(step.outputs??{}) as string[])if(workflow.variables?.[parentVariable]?.source!=='flow')fail('outputs','Map outputs to declared flow variables.');
      for(const [name,declaration] of Object.entries(declaredOutputs) as Array<[string,{type:string}]>)if(step.outputs?.[name]&&declaration.type!=='string')fail('outputs','The selected subflow output type is incompatible.');
      for(const mapping of Object.values(provided) as Array<{variable?:string;value?:string}>)if(mapping.variable&&!workflow.variables?.[mapping.variable]&&!workflow.inputs?.[mapping.variable])fail('inputs','An input mapping uses a variable that is not declared.');
    }
    edges.set(id,calls);
  }
  const visiting=new Set<string>(),visited=new Set<string>();
  const visit=(id:string)=>{if(visited.has(id))return;visiting.add(id);for(const child of edges.get(id)??[]){
    if(visiting.has(child.id))throw new WorkflowCallValidationError(id,['steps',child.index,'workflow_id'],'This subflow call creates a cycle. Choose a different flow or remove the call.');
    visit(child.id);
  }visiting.delete(id);visited.add(id);};
  for(const id of workflows.keys())visit(id);
}

async function walk(dir: string, root = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const filename = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Knowledge symlink not allowed: ${filename}`);
    if (entry.isDirectory()) out.push(...await walk(filename, root));
    else if (isKnowledgeSource(path.relative(root, filename))) out.push(filename);
  }
  return out.sort();
}

export async function reconcile(root: string, store: Store, writer: LearningWriter): Promise<number> {
  await writer.ensureReady();
  let all: string[] = [];
  try { all = await walk(root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

  const rawDocs: Doc[] = [];
  let groupMetadata: unknown;
  for (const file of all) {
    if (!(await lstat(file)).isFile()) continue;
    const text = await readFile(file, 'utf8');
    const isGroups = toPosixRelative(root, file) === FLOW_GROUPS_SOURCE;
    if (Buffer.byteLength(text, 'utf8') > (isGroups ? MAX_GROUP_METADATA_BYTES : 1_048_576)) throw new Error('Knowledge document is too large');
    let raw: unknown;
    try { raw = parseKnowledgeSource(file, text); } catch { throw new Error('Knowledge document could not be parsed safely'); }
    if (isGroups) { groupMetadata = validateFlowGroups(raw); continue; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (isWorkflowJson(file) && (raw as any).kind !== 'workflow') || typeof (raw as any).kind !== 'string' || !knowledgeDocumentSchemas[(raw as any).kind]) {
      throw new Error('Invalid or unsupported knowledge document');
    }
    const schema = knowledgeDocumentSchemas[(raw as any).kind]!;
    let parsed: any;
    try { parsed = schema.parse(raw); } catch { throw new Error('Knowledge document failed validation'); }
    const rawHash=createHash('sha256').update(text).digest('hex');
    rawDocs.push({file,doc:parsed,hash:rawHash});
  }

  if (groupMetadata !== undefined) validateFlowGroups(groupMetadata, new Set(rawDocs.filter(entry => entry.doc.kind === 'workflow').map(entry => String(entry.doc.id))));
  const validatedDocs:ValidatedDoc[]=[];
  for(const entry of rawDocs){
    const sourcePath=toPosixRelative(root,entry.file),schema=knowledgeDocumentSchemas[entry.doc.kind]!;
    const validated=await writer.validateYamlDocument(entry.doc,{sourcePath,documentKind:entry.doc.kind,documentId:entry.doc.id,rawHash:entry.hash,projectionVersion:YAML_PROJECTION_VERSION},value=>{
      try{return schema.parse(value);}catch{throw new Error('Knowledge document failed validation');}
    });
    validatedDocs.push({...entry,doc:validated.value,validated});
  }

  // Validate the complete source set before allowing any NLP cache hit or analysis.
  validateReferences(validatedDocs);

  const docs:PreparedDoc[]=[];
  for(const entry of validatedDocs){
    const prepared=await writer.normalizeYamlDocument(entry.validated);
    docs.push({...entry,doc:prepared.value,normalized:prepared.normalized,fingerprint:entry.validated.fingerprint,observation:prepared.observation});
  }

  const byKey = new Map<string, PreparedDoc>();
  for (const entry of docs) {
    const key = `${entry.doc.kind}:${entry.doc.id}`;
    if (byKey.has(key)) throw new Error('Duplicate knowledge identity');
    byKey.set(key, entry);
  }
  const ref = (value: string, kind: string) => {
    const key = value.includes(':') ? value : `${kind}:${value}`;
    if (!byKey.has(key)) throw new Error('Knowledge reference is missing');
    if (key.split(':')[0] !== kind) throw new Error('Knowledge reference has the wrong kind');
    return key;
  };

  const entities: Entity[] = [];
  const edges: Edge[] = [];
  for (const entry of docs) {
    const doc = entry.doc;
    const key = `${doc.kind}:${doc.id}`;
    const source = toPosixRelative(root, entry.file);
    const push = (type: string, entityKey: string, name: string, attrs: Record<string, unknown>, parent?: string) => {
      entities.push({ type, key: entityKey, name, attrs: withNlpMetadata(attrs, entry.normalized), hash: entry.hash, parent, source });
    };
    push(doc.kind, doc.id, doc.name, doc);
    if (doc.kind !== 'screen') continue;
    for (const element of doc.elements ?? []) {
      push('ui_element', `${key}/${element.id}`, element.description ?? element.id, element, key);
      edges.push({ key: `${key}:contains:${element.id}`, from: key, to: `ui_element:${key}/${element.id}`, relation: 'CONTAINS', attrs: withNlpMetadata({}, entry.normalized), source });
    }
    for (const action of doc.actions ?? []) {
      if (!(doc.elements ?? []).some((element: any) => element.id === action.element)) throw new Error('Knowledge action references an unknown element');
      const actionKey = `${key}/${action.id}`;
      push('action', actionKey, action.id, action, key);
      edges.push({ key: `${key}:trigger:${action.id}`, from: key, to: `action:${actionKey}`, relation: 'TRIGGERED_BY', attrs: withNlpMetadata({}, entry.normalized), source });
      edges.push({ key: `${key}:uses:${action.id}`, from: `action:${actionKey}`, to: `ui_element:${key}/${action.element}`, relation: 'USES_ELEMENT', attrs: withNlpMetadata({}, entry.normalized), source });
      if (action.effect?.navigates_to) edges.push({ key: `${key}:nav:${action.id}`, from: `action:${actionKey}`, to: ref(action.effect.navigates_to, 'screen'), relation: 'NAVIGATES_TO', attrs: withNlpMetadata({}, entry.normalized), source });
    }
  }

  const app = docs.find(entry => entry.doc.kind === 'application');
  for (const entry of docs) {
    const doc = entry.doc;
    const key = `${doc.kind}:${doc.id}`;
    const source = toPosixRelative(root, entry.file);
    if (doc.kind === 'application') {
      if (doc.start_screen) ref(doc.start_screen, 'screen');
      for (const route of doc.route_patterns ?? []) {
        const target = ref(route.screen, 'screen');
        edges.push({ key: `${key}:route:${route.path}:${target}`, from: key, to: target, relation: 'HAS_SCREEN', attrs: withNlpMetadata({ path: route.path }, entry.normalized), source });
      }
    }
    if (doc.kind === 'workflow') {
      if (doc.start_screen) edges.push({ key: `${key}:start`, from: key, to: ref(doc.start_screen, 'screen'), relation: 'LEADS_TO', attrs: withNlpMetadata({ kind: 'start' }, entry.normalized), source });
      if (doc.end_screen) edges.push({ key: `${key}:end`, from: key, to: ref(doc.end_screen, 'screen'), relation: 'LEADS_TO', attrs: withNlpMetadata({ kind: 'end' }, entry.normalized), source });
      if (doc.requires?.role) edges.push({ key: `${key}:role`, from: key, to: ref(doc.requires.role, 'role'), relation: 'REQUIRES_ROLE', attrs: withNlpMetadata({}, entry.normalized), source });
      const checkTarget = (target: any) => {
        if (!target?.screen) return undefined;
        const targetKey = ref(target.screen, 'screen');
        const screen = byKey.get(targetKey)!.doc;
        if (target.element && !(screen.elements ?? []).some((element: any) => element.id === target.element)) throw new Error('Workflow target references an unknown element');
        return targetKey;
      };
      for (const check of doc.preconditions ?? []) checkTarget(check.target);
      for (let index = 0; index < doc.steps.length; index += 1) {
        const step = doc.steps[index]!;
        const target = checkTarget(step.target);
        if (target) edges.push({ key: `${key}:step:${step.id}`, from: key, to: step.target.element ? `ui_element:${target}/${step.target.element}` : target, relation: step.target.element ? 'USES_ELEMENT' : 'EXECUTES', attrs: withNlpMetadata({ step_id: step.id, order: index, action: step.action }, entry.normalized), source });
      }
    }
    if (doc.kind === 'navigation_rules') {
      for (const rule of doc.rules) edges.push({ key: `${key}:rule:${rule.id}`, from: ref(rule.from, 'screen'), to: ref(rule.to, 'screen'), relation: 'NAVIGATES_TO', attrs: withNlpMetadata({ via: rule.via, preconditions: rule.preconditions, verify: rule.verify, rule_id: rule.id }, entry.normalized), source });
    }
  }
  if (app) {
    for (const entry of docs.filter(item => item.doc.kind === 'screen' && item.doc.route)) {
      edges.push({ key: `application:${app.doc.id}:route:${entry.doc.id}:${entry.doc.route}`, from: `application:${app.doc.id}`, to: `screen:${entry.doc.id}`, relation: 'HAS_SCREEN', attrs: withNlpMetadata({ path: entry.doc.route }, entry.normalized), source: toPosixRelative(root, app.file) });
    }
  }

  const plan: YamlReconciliationPlan = {
    sources: docs.map(entry => ({ path: toPosixRelative(root, entry.file), hash: entry.hash })),
    entities,
    edges,
    recordFingerprints:docs.map(entry=>entry.fingerprint),
    candidateObservations:docs.flatMap(entry=>entry.observation?[entry.observation]:[]),
  };
  return writer.commitReconciliation(plan);
}

/** Validate knowledge documents without opening a store or changing filesystem state. */
export async function validateKnowledge(root: string): Promise<number> {
  let all: string[] = [];
  try { all = await walk(root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const contents:Array<{path:string;content:string}>=[];
  for(const file of all){if(!(await lstat(file)).isFile())continue;contents.push({path:toPosixRelative(root,file),content:await readFile(file,'utf8')});}
  return validateKnowledgeContents(contents);
}

export type KnowledgeValidationDetail = { message: string; field_path?: StepLocation; line?: number; column?: number };

export class KnowledgeContentValidationError extends Error {
  constructor(readonly sourcePath: string, readonly code: string, readonly details: KnowledgeValidationDetail[] = []) { super('Knowledge document failed validation safely'); }
}

// Only schema field names and positions are returned. Never forward parser/schema
// messages or arbitrary keys/values from the project source into diagnostics.
const knowledgeFields=new Set('schema_version kind id name description base_url start_screen end_screen route route_patterns screen landmarks elements actions locator fallback_locators state options label value by role exact visible enabled disabled selected effect navigates_to element target steps action path key direction amount condition max_attempts expected match capture_as variable operator on_true on_false branches fallback next workflow_id inputs outputs variables preconditions control_flow start on_failure capture stop requires environment from_env from_variable type required source reviewed notes timeout_ms permissions rules from to via verify pattern'.split(' '));
const staticWorkflowMessages=new Set([
  'Replace the example with an observed stable option value','Replace the example with a stable option locator',
  'Expected a project-relative path','URL wait requires a URL substring','Element wait requires a target',
  'An equals decision requires a value','A present decision does not use a value','Choice branch IDs must be unique',
  'Choice matchers must be unique','Step IDs must be unique','Decisions, choice branches, and explicit edges require a control_flow start',
  'Control-flow start references a missing step','Control-flow graph must not contain cycles',
  'Variable references must be whole-field payload references','Variable references are not allowed in configuration keys',
]);

function schemaIssues(issues:ZodIssue[],depth=0):ZodIssue[] {
  if(depth>=3)return issues.slice(0,50);
  const output:ZodIssue[]=[];
  for(const issue of issues.slice(0,50)){
    // A workflow step is a union of actions. Prefer the action/condition that
    // actually matched before reporting its missing or malformed fields.
    if(issue.code==='invalid_union'&&issue.path[0]==='steps'&&issue.path.length===2){
      const candidates=issue.unionErrors.map(error=>error.issues).filter(branch=>!branch.some(failure=>
        failure.code==='invalid_literal'&&['action','condition'].includes(String(failure.path[2]))&&failure.path.length===3));
      if(candidates.length===1){output.push(...schemaIssues(candidates[0]!,depth+1));continue;}
    }
    output.push(issue);
  }
  return output.slice(0,50);
}

function schemaDetail(issue:ZodIssue,raw:unknown):KnowledgeValidationDetail {
  const source=[...issue.path];
  if(source[0]==='steps'&&typeof source[1]==='string'){
    const steps=(raw as {steps?:Array<{id?:string}>}).steps;
    const index=Array.isArray(steps)?steps.findIndex(step=>step?.id===source[1]):-1;
    if(index>=0)source[1]=index;
  }
  const field_path=source.slice(0,12).map(part=>typeof part==='number'||knowledgeFields.has(part)?part:'*');
  let message='This field does not meet the knowledge schema requirements.';
  if(issue.code==='invalid_type')message=issue.received==='undefined'?'This field is required.':`Use a value of type ${issue.expected}.`;
  else if(issue.code==='too_small')message=issue.type==='string'&&issue.minimum===1?'This field cannot be empty.':`The minimum ${issue.type==='array'?'item count':issue.type==='string'?'length':'value'} is ${issue.minimum}.`;
  else if(issue.code==='too_big')message=`The maximum ${issue.type==='array'?'item count':issue.type==='string'?'length':'value'} is ${issue.maximum}.`;
  else if(issue.code==='invalid_union'&&field_path.includes('target'))message='Choose a supported locator or a screen and control.';
  else if(issue.code==='invalid_union'||issue.code==='invalid_enum_value'||issue.code==='invalid_literal'||issue.code==='invalid_union_discriminator')message='Choose a supported value.';
  else if(issue.code==='unrecognized_keys')message='This object has fields that are not supported here.';
  else if(issue.code==='invalid_string')message=field_path.at(-1)==='id'?'Use a valid ID with letters, numbers, underscores or hyphens.':'Use the expected text format.';
  else if(issue.code==='custom'){
    if(staticWorkflowMessages.has(issue.message))message=issue.message+'.';
    else if(issue.message.startsWith('Control-flow edge references missing step '))message='Choose an existing destination step for this connection.';
    else if(/^Step .* is unreachable from control-flow start$/.test(issue.message))message='Connect this step to the flow start or remove it.';
    else if(/variable/i.test(issue.message))message='Use a declared variable that matches the required type.';
  }
  return {message,...(field_path.length?{field_path}:{})};
}

function syntaxDetail(error:unknown, json:boolean, text:string):KnowledgeValidationDetail {
  const message=json?'The workflow JSON could not be parsed.':'The knowledge YAML could not be parsed.';
  const yamlLocation=(error as {linePos?:Array<{line:number;col:number}>})?.linePos?.[0];
  if(!json&&yamlLocation&&Number.isInteger(yamlLocation.line)&&Number.isInteger(yamlLocation.col))return {message,line:yamlLocation.line,column:yamlLocation.col};
  if(json&&error instanceof SyntaxError){
    const offset=Number(error.message.match(/\bposition (\d+)\b/)?.[1]);
    if(Number.isInteger(offset)&&offset>=0&&offset<=text.length){
      const lines=text.slice(0,offset).split('\n');
      return {message,line:lines.length,column:lines.at(-1)!.length+1};
    }
  }
  return {message};
}

/** Validate a complete virtual knowledge tree without writing it to disk. */
export async function validateKnowledgeContents(contents:Array<{path:string;content:string}>):Promise<number>{
  if(contents.length>8192)throw new Error('Knowledge tree has too many documents');
  const docs: Doc[] = [];
  let groupMetadata: unknown;
  const inputPaths = new Set<string>();
  for (const entry of contents) {
    const {path:sourcePath,content:text}=entry;
    if(!sourcePath||path.isAbsolute(sourcePath)||sourcePath.includes('\\')||sourcePath.split('/').some(segment=>!segment||segment==='.'||segment==='..'))throw new KnowledgeContentValidationError('knowledge','invalid_path',[{message:'A knowledge file path is not project-relative.'}]);
    if(!isKnowledgeSource(sourcePath))throw new KnowledgeContentValidationError(sourcePath,'invalid_extension',[{message:'Use YAML for knowledge or JSON under workflows.'}]);
    if(inputPaths.has(sourcePath))throw new KnowledgeContentValidationError(sourcePath,'duplicate_path',[{message:'This file appears twice in the project draft.'}]);
    inputPaths.add(sourcePath);
    if (Buffer.byteLength(text, 'utf8') > (sourcePath === FLOW_GROUPS_SOURCE ? MAX_GROUP_METADATA_BYTES : 1_048_576)) throw new KnowledgeContentValidationError(sourcePath,'file_too_large',[{message:'This knowledge file exceeds the validation size limit.'}]);
    let raw: unknown;
    const json=isWorkflowJson(sourcePath);
    try { raw = parseKnowledgeSource(sourcePath, text); } catch (error) { throw new KnowledgeContentValidationError(sourcePath,json?'invalid_json':'invalid_yaml',[syntaxDetail(error,json,text)]); }
    if (sourcePath === FLOW_GROUPS_SOURCE) {
      try { groupMetadata = validateFlowGroups(raw); }
      catch (error) { throw new KnowledgeContentValidationError(sourcePath,'invalid_document',[{message: error instanceof Error ? error.message : 'Invalid flow groups.'}]); }
      continue;
    }
    const kind=raw&&typeof raw==='object'&&!Array.isArray(raw)?(raw as {kind?:unknown}).kind:undefined;
    if (typeof kind!=='string'||!Object.hasOwn(knowledgeDocumentSchemas,kind)||json&&kind!=='workflow')throw new KnowledgeContentValidationError(sourcePath,'unsupported_document',[{message:'Choose a supported knowledge document kind for this file.',field_path:['kind']}]);
    try { const doc=knowledgeDocumentSchemas[kind]!.parse(raw);docs.push({file:sourcePath,doc,hash:createHash('sha256').update(text).digest('hex')}); }
    catch (error) { throw new KnowledgeContentValidationError(sourcePath,'invalid_document',error instanceof ZodError?schemaIssues(error.issues).map(issue=>schemaDetail(issue,raw)):[]); }
  }
  const paths=new Set<string>(), byKey=new Map<string,Doc>();
  for (const entry of docs) {
    if(paths.has(entry.file))throw new KnowledgeContentValidationError(entry.file,'duplicate_path',[{message:'This file appears twice in the project draft.'}]);
    paths.add(entry.file);
    const key=`${entry.doc.kind}:${entry.doc.id}`;
    if(byKey.has(key))throw new KnowledgeContentValidationError(entry.file,'duplicate_id',[{message:'This ID is already used by another document of the same kind.',field_path:['id']}]);
    byKey.set(key,entry);
  }
  if (groupMetadata !== undefined) {
    try { validateFlowGroups(groupMetadata, new Set(docs.filter(entry => entry.doc.kind === 'workflow').map(entry => String(entry.doc.id)))); }
    catch (error) { throw new KnowledgeContentValidationError(FLOW_GROUPS_SOURCE,'invalid_reference',[{message: error instanceof Error ? error.message : 'Invalid group assignment.'}]); }
  }
  for(const entry of docs){
    const {doc,file}=entry;
    const invalid=(field_path:StepLocation,message:string):never=>{throw new KnowledgeContentValidationError(file,'invalid_reference',[{message,field_path}]);};
    const ref=(value:string,kind:string,field:StepLocation)=>{
      const key=value.includes(':')?value:`${kind}:${value}`;
      if(!key.startsWith(kind+':')||!byKey.has(key))invalid(field,`The referenced ${kind} does not exist in this project. Choose an existing ${kind}.`);
      return byKey.get(key)!.doc;
    };
    if(doc.kind==='screen')for(const [index,action] of (doc.actions??[]).entries()){
      if(!(doc.elements??[]).some((element:any)=>element.id===action.element))invalid(['actions',index,'element'],'This action refers to a control that is not defined on this screen.');
      if(action.effect?.navigates_to)ref(action.effect.navigates_to,'screen',['actions',index,'effect','navigates_to']);
    }
    if(doc.kind==='application'){
      if(doc.start_screen)ref(doc.start_screen,'screen',['start_screen']);
      for(const [index,route] of (doc.route_patterns??[]).entries())ref(route.screen,'screen',['route_patterns',index,'screen']);
    }
    if(doc.kind==='workflow'){
      if(doc.start_screen)ref(doc.start_screen,'screen',['start_screen']);
      if(doc.end_screen)ref(doc.end_screen,'screen',['end_screen']);
      if(doc.requires?.role)ref(doc.requires.role,'role',['requires','role']);
      const checkTarget=(target:any,field:StepLocation)=>{
        if(!target?.screen)return;
        const screen=ref(target.screen,'screen',[...field,'target','screen']);
        if(target.element&&!(screen.elements??[]).some((element:any)=>element.id===target.element))invalid([...field,'target','element'],'The selected screen does not contain this control. Choose an existing control.');
      };
      for(const [index,check] of (doc.preconditions??[]).entries())checkTarget(check.target,['preconditions',index]);
      for(const [index,step] of doc.steps.entries())checkTarget(step.target,['steps',index]);
    }
    if(doc.kind==='navigation_rules')for(const [index,rule] of doc.rules.entries()){
      ref(rule.from,'screen',['rules',index,'from']);ref(rule.to,'screen',['rules',index,'to']);
    }
  }
  try{validateWorkflowCalls(docs);}catch(error){
    if(!(error instanceof WorkflowCallValidationError))throw error;
    const caller=byKey.get('workflow:'+error.workflowId);
    throw new KnowledgeContentValidationError(caller?.file??'knowledge','invalid_reference',[{message:error.message,field_path:error.fieldPath}]);
  }
  return docs.length;
}

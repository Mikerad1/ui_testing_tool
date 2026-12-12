import { isKnowledgeSource, isWorkflowJson, parseKnowledgeSource } from './source-format.js';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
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

function validateWorkflowCalls(entries:Array<{doc:any}>):void{
  const workflows=new Map(entries.filter(entry=>entry.doc.kind==='workflow').map(entry=>[entry.doc.id,entry.doc]));
  const edges=new Map<string,string[]>();
  for(const [id,workflow] of workflows){
    const calls:string[]=[];
    for(const step of workflow.steps??[]){if(step.action!=='run_flow')continue;
      const child=workflows.get(step.workflow_id);if(!child)throw new Error('Workflow subflow reference is missing or has the wrong kind');calls.push(child.id);
      const declaredInputs=child.inputs??{},provided=step.inputs??{};
      for(const input of Object.keys(provided))if(!declaredInputs[input])throw new Error('Workflow subflow maps an undeclared input');
      for(const [name,declaration] of Object.entries(declaredInputs) as Array<[string,{required:boolean}]>)if(declaration.required&&!Object.hasOwn(provided,name))throw new Error(`Workflow subflow is missing required input ${name}`);
      const declaredOutputs=child.outputs??{};
      for(const output of Object.keys(step.outputs??{}))if(!declaredOutputs[output])throw new Error('Workflow subflow maps an undeclared output');
      for(const parentVariable of Object.values(step.outputs??{}) as string[])if(workflow.variables?.[parentVariable]?.source!=='flow')throw new Error('Workflow subflow output type or target is incompatible');
      for(const [name,declaration] of Object.entries(declaredOutputs) as Array<[string,{type:string}]>)if(step.outputs?.[name]&&declaration.type!=='string')throw new Error('Workflow subflow output type is incompatible');
      for(const [name,mapping] of Object.entries(provided) as Array<[string,{variable?:string;value?:string}]>)if(mapping.variable&& !workflow.variables?.[mapping.variable] && !workflow.inputs?.[mapping.variable])throw new Error(`Workflow subflow input ${name} references an undeclared variable`);
    }
    edges.set(id,calls);
  }
  const visiting=new Set<string>(),visited=new Set<string>();
  const visit=(id:string)=>{if(visiting.has(id))throw new Error('Recursive workflow subflow calls are not allowed');if(visited.has(id))return;visiting.add(id);for(const child of edges.get(id)??[])visit(child);visiting.delete(id);visited.add(id);};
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
  for (const file of all) {
    if (!(await lstat(file)).isFile()) continue;
    const text = await readFile(file, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > 1_048_576) throw new Error('Knowledge document is too large');
    let raw: unknown;
    try { raw = parseKnowledgeSource(file, text); } catch { throw new Error('Knowledge document could not be parsed safely'); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (isWorkflowJson(file) && (raw as any).kind !== 'workflow') || typeof (raw as any).kind !== 'string' || !knowledgeDocumentSchemas[(raw as any).kind]) {
      throw new Error('Invalid or unsupported knowledge document');
    }
    const schema = knowledgeDocumentSchemas[(raw as any).kind]!;
    let parsed: any;
    try { parsed = schema.parse(raw); } catch { throw new Error('Knowledge document failed validation'); }
    const rawHash=createHash('sha256').update(text).digest('hex');
    rawDocs.push({file,doc:parsed,hash:rawHash});
  }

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

export class KnowledgeContentValidationError extends Error {
  constructor(readonly sourcePath: string, readonly code: string) { super('Knowledge document failed validation safely'); }
}

/** Validate a complete virtual knowledge tree without writing it to disk. */
export async function validateKnowledgeContents(contents:Array<{path:string;content:string}>):Promise<number>{
  if(contents.length>4096)throw new Error('Knowledge tree has too many documents');
  const docs: Doc[] = [];
  for (const entry of contents) {
    const {path:sourcePath,content:text}=entry;
    if(!sourcePath||path.isAbsolute(sourcePath)||sourcePath.includes('\\')||sourcePath.split('/').some(segment=>!segment||segment==='.'||segment==='..'))throw new KnowledgeContentValidationError('knowledge','invalid_path');
    if(!isKnowledgeSource(sourcePath))throw new KnowledgeContentValidationError(sourcePath,'invalid_extension');
    if (Buffer.byteLength(text, 'utf8') > 1_048_576) throw new KnowledgeContentValidationError(sourcePath,'file_too_large');
    let raw: unknown;
    try { raw = parseKnowledgeSource(sourcePath, text); } catch { throw new KnowledgeContentValidationError(sourcePath,isWorkflowJson(sourcePath)?'invalid_json':'invalid_yaml'); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (isWorkflowJson(sourcePath) && (raw as any).kind !== 'workflow') || !knowledgeDocumentSchemas[(raw as any).kind]) throw new KnowledgeContentValidationError(sourcePath,'unsupported_document');
    let doc: any;
    try { doc = knowledgeDocumentSchemas[(raw as any).kind]!.parse(raw); } catch { throw new KnowledgeContentValidationError(sourcePath,'invalid_document'); }
    docs.push({ file:sourcePath, doc, hash: createHash('sha256').update(text).digest('hex') });
  }
  const duplicatePath=contents.find((entry,index)=>contents.findIndex(other=>other.path===entry.path)!==index);
  if(duplicatePath)throw new KnowledgeContentValidationError(duplicatePath.path,'duplicate_path');
  const byKey = new Map<string, Doc>();
  for (const entry of docs) {
    const key = `${entry.doc.kind}:${entry.doc.id}`;
    if (byKey.has(key)) throw new KnowledgeContentValidationError(entry.file,'duplicate_id');
    byKey.set(key, entry);
  }
  const ref = (value: string, kind: string) => {
    const key = value.includes(':') ? value : `${kind}:${value}`;
    if (!byKey.has(key)) throw new Error(`Unknown ${kind} reference ${value}`);
    if (key.split(':')[0] !== kind) throw new Error(`Wrong kind for reference ${value}; expected ${kind}`);
    return key;
  };
  for (const entry of docs) {
    const doc = entry.doc;
    const key = `${doc.kind}:${doc.id}`;
    try {
    if (doc.kind === 'screen') {
      for (const action of doc.actions ?? []) {
        if (!(doc.elements ?? []).some((element: any) => element.id === action.element)) throw new Error(`Unknown local element ${action.element} in ${key}`);
        if (action.effect?.navigates_to) ref(action.effect.navigates_to, 'screen');
      }
    }
    if (doc.kind === 'application') {
      if (doc.start_screen) ref(doc.start_screen, 'screen');
      for (const route of doc.route_patterns ?? []) ref(route.screen, 'screen');
    }
    if (doc.kind === 'workflow') {
      if (doc.start_screen) ref(doc.start_screen, 'screen');
      if (doc.end_screen) ref(doc.end_screen, 'screen');
      if (doc.requires?.role) ref(doc.requires.role, 'role');
      const checkTarget = (target: any) => {
        if (!target?.screen) return;
        const targetKey = ref(target.screen, 'screen');
        if (target.element && !((byKey.get(targetKey)!.doc.elements ?? []).some((element: any) => element.id === target.element))) throw new Error(`Unknown local element ${target.element} in ${targetKey}`);
      };
      for (const check of doc.preconditions ?? []) checkTarget(check.target);
      for (const step of doc.steps) checkTarget(step.target);
    }
    if (doc.kind === 'navigation_rules') for (const rule of doc.rules) { ref(rule.from, 'screen'); ref(rule.to, 'screen'); }
    } catch (error) { if (error instanceof KnowledgeContentValidationError) throw error; throw new KnowledgeContentValidationError(entry.file,'invalid_reference'); }
  }
  try{validateWorkflowCalls(docs);}catch{
    const caller=docs.find(entry=>entry.doc.kind==='workflow'&&entry.doc.steps?.some((step:any)=>step.action==='run_flow'));
    throw new KnowledgeContentValidationError(caller?.file??'knowledge','invalid_reference');
  }
  return docs.length;
}

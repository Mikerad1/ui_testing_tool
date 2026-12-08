import { formatWorkflowJson, isWorkflowJson, parseKnowledgeSource } from '../knowledge/source-format.js';
import { parse, stringify } from 'yaml';
type StudioDraftSnapshot = { files: Array<{ path: string; content: string; is_draft: boolean }> };

export const FLOW_BUNDLE_FORMAT = 'umb-flow-bundle';
export const FLOW_BUNDLE_VERSION = 1;
export const MAX_FLOW_BUNDLE_BYTES = 768 * 1024;
const WORKFLOW_FIELDS = new Set(['schema_version','kind','id','name','description','steps','control_flow','start_screen','end_screen','requires','preconditions','on_failure','inputs','outputs','variables']);
const SCREEN_FIELDS = new Set(['schema_version','kind','id','name','description','route','elements','actions']);
const SENSITIVE_KEY = /(?:password|passwd|secret|access[_-]?token|api[_-]?key|credential|authorization|cookie|private[_-]?key)/i;
const SECRET_VALUE = /(?:\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/-]{12,}|\bBasic\s+[A-Za-z0-9+/]{16,}={0,2}|https?:\/\/[^/\s:@]+:[^/\s@]+@|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/i;
const SENSITIVE_INPUT = /(?:password|passcode|secret|api[_ -]?key|auth(?:orization)?[_ -]?token|credential|private[_ -]?key|security[_ -]?answer|cvv|cvc)/i;
const VARIABLE_REFERENCE = /^\$\{\{\s*variables\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}$/;
export type FlowBundle = { format: typeof FLOW_BUNDLE_FORMAT; version: 1; root_workflow_id:string; workflows: Array<{ id: string; document: Record<string, unknown> }>; screens: Array<{ id: string; document: Record<string, unknown> }>; missing_screens: string[]; missing_elements: Record<string,string[]>; layout?: Record<string, { x: number; y: number }> };
export type BundleChoice = { strategy: 'replace' | 'keep' | 'copy' | 'map'; id?: string };
export type BundlePreview = { bundle_version: number; valid: boolean; errors: string[]; items: Array<{ kind: 'workflow'|'screen'|'element'; id: string; status: 'new'|'matching'|'conflict'|'missing'; existing_ids: string[]; actions: string[] }>; missing_screens: string[]; inventory: { workflows: number; screens: number; elements:number; steps: number; actions: number } };
export type BundleImportPlan = { changes: Array<{ path: string; content: string }>; imported_workflows: string[]; root_workflow_id:string; layout?: Record<string, { x: number; y: number }> };
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
function plain(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function rejectSecrets(value: unknown, pathName = 'bundle'): void {
  if (typeof value === 'string') {
    if (SECRET_VALUE.test(value)||(value.length>=32&&/^[A-Za-z0-9_+/=-]+$/.test(value)&&new Set(value).size>=12)) throw new Error(`Potential credential material in ${pathName}; remove it before exporting.`);
    return;
  }
  if (Array.isArray(value)) { value.forEach((item,index)=>rejectSecrets(item,`${pathName}[${index}]`)); return; }
  if (!plain(value)) return;
  for (const [key,item] of Object.entries(value)) {
    const safeVariableDeclaration=/\.(?:variables|inputs)$/.test(pathName)&&plain(item)&&Object.keys(item).every(field=>['type','required','from_env','source'].includes(field))&&(Object.hasOwn(item,'type')||Object.hasOwn(item,'from_env')||Object.hasOwn(item,'source'));
    if (SENSITIVE_KEY.test(key) && item !== undefined && item !== null && item !== ''&&!safeVariableDeclaration) throw new Error(`Sensitive field ${pathName}.${key} cannot be exported.`);
    rejectSecrets(item,`${pathName}.${key}`);
  }
}
function rejectLiteralCredentialInputs(document:Record<string,unknown>,kind:'workflow'|'screen',label:string):void{
  if(kind!=='workflow'||!Array.isArray(document.steps))return;
  for(const step of document.steps){
    if(!plain(step))continue;
    const context=[step.label,step.target&&plain(step.target)?step.target.screen:undefined,step.target&&plain(step.target)?step.target.element:undefined,step.target&&plain(step.target)?step.target.value:undefined].filter(value=>typeof value==='string').join(' ');
    if(['fill','type','select'].includes(String(step.action))&&typeof step.value==='string'&&SENSITIVE_INPUT.test(context)&&!VARIABLE_REFERENCE.test(step.value))throw new Error(`${label} contains a literal credential input; use a flow variable supplied from the local environment instead.`);
    if(plain(step.inputs))for(const [name,mapping] of Object.entries(step.inputs))if(SENSITIVE_INPUT.test(name)&&plain(mapping)&&typeof mapping.value==='string'&&!VARIABLE_REFERENCE.test(mapping.value))throw new Error(`${label} contains a literal credential input; use a flow variable supplied from the local environment instead.`);
  }
}
function allowlistedDocument(document: unknown, kind: 'workflow'|'screen', label: string): Record<string, unknown> {
  if (!plain(document)) throw new Error(`${label} must be an object.`);
  const allowed = kind === 'workflow' ? WORKFLOW_FIELDS : SCREEN_FIELDS;
  for (const key of Object.keys(document)) if (!allowed.has(key)) throw new Error(`${label} contains unsupported field ${key}.`);
  if (document.schema_version !== 1 || document.kind !== kind || typeof document.id !== 'string' || !idPattern.test(document.id) || typeof document.name !== 'string' || !document.name.trim()) throw new Error(`${label} has an unsupported schema or identity.`);
  rejectSecrets(document, label);
  rejectLiteralCredentialInputs(document,kind,label);
  return structuredClone(document);
}
function layoutOk(layout: unknown): layout is Record<string, {x:number;y:number}> {
  return plain(layout) && Object.keys(layout).length <= 300 && Object.entries(layout).every(([id,p])=>idPattern.test(id)&&plain(p)&&Object.keys(p).length===2&&Object.keys(p).every(key=>key==='x'||key==='y')&&Number.isFinite(p.x)&&Number.isFinite(p.y)&&Math.abs(p.x as number)<=100_000&&Math.abs(p.y as number)<=100_000);
}
function parseDocuments(snapshot: StudioDraftSnapshot) {
  const rows = new Map<string, { path: string; doc: Record<string,unknown> }[]>();
  for (const file of snapshot.files) {
    if (!file.path.startsWith('knowledge/')) continue;
    let doc: unknown; try { doc=parseKnowledgeSource(file.path,file.content); } catch { continue; }
    if (!plain(doc)||typeof doc.id!=='string'||!['workflow','screen'].includes(String(doc.kind))) continue;
    const kind=doc.kind as 'workflow'|'screen', list=rows.get(`${kind}:${doc.id}`)??[];
    list.push({path:file.path,doc});rows.set(`${kind}:${doc.id}`,list);
  }
  return rows;
}
function screenRefs(doc: Record<string,unknown>): Set<string> {
  const ids=new Set<string>();
  for(const value of [doc.start_screen,doc.end_screen])if(typeof value==='string')ids.add(value.replace(/^screen:/,''));
  const addTarget=(target:unknown)=>{if(plain(target)&&typeof target.screen==='string')ids.add(target.screen.replace(/^screen:/,''));};
  for(const pre of Array.isArray(doc.preconditions)?doc.preconditions:[])if(plain(pre))addTarget(pre.target);
  for(const step of Array.isArray(doc.steps)?doc.steps:[])if(plain(step))addTarget(step.target);
  return ids;
}
function screenElementRefs(doc:Record<string,unknown>):Record<string,Set<string>>{
  const result:Record<string,Set<string>>={};
  const add=(target:unknown)=>{if(plain(target)&&typeof target.screen==='string'&&typeof target.element==='string'){const screen=target.screen.replace(/^screen:/,'');result[screen]??=new Set<string>();result[screen]!.add(target.element);}};
  for(const pre of Array.isArray(doc.preconditions)?doc.preconditions:[])if(plain(pre))add(pre.target);
  for(const step of Array.isArray(doc.steps)?doc.steps:[])if(plain(step))add(step.target);
  return result;
}
function screenActionRefs(doc:Record<string,unknown>):string[]{
  if(!Array.isArray(doc.actions))return[];
  return doc.actions.filter(plain).flatMap(action=>plain(action.effect)&&typeof action.effect.navigates_to==='string'?[action.effect.navigates_to.replace(/^screen:/,'')]:[]);
}
function flowRefs(doc: Record<string,unknown>): string[] {
  return Array.isArray(doc.steps)?doc.steps.filter(plain).filter(step=>step.action==='run_flow'&&typeof step.workflow_id==='string').map(step=>step.workflow_id as string):[];
}
function transformTarget(target: unknown, screens: Map<string,string>, elements: Map<string,string>): unknown {
  if(!plain(target)||typeof target.screen!=='string')return target;
  const screen=target.screen.replace(/^screen:/,'');
  const mappedScreen=screens.get(screen)??screen;
  const oldElement=typeof target.element==='string'?target.element:'';
  return {...target,screen:target.screen.startsWith('screen:')?`screen:${mappedScreen}`:mappedScreen, ...(oldElement?{element:elements.get(`${screen}/${oldElement}`)??oldElement}:{})};
}
function remapDocument(doc: Record<string,unknown>, maps: {workflows:Map<string,string>;screens:Map<string,string>;elements:Map<string,string>}, sourceId = String(doc.id)): Record<string,unknown> {
  const out=structuredClone(doc);
  for(const key of ['start_screen','end_screen'])if(typeof out[key]==='string'){const old=(out[key] as string).replace(/^screen:/,'');const id=maps.screens.get(old)??old;out[key]=(out[key] as string).startsWith('screen:')?`screen:${id}`:id;}
  if(Array.isArray(out.preconditions))out.preconditions=out.preconditions.map(pre=>plain(pre)&&Object.hasOwn(pre,'target')?{...pre,target:transformTarget(pre.target,maps.screens,maps.elements)}:pre);
  if(Array.isArray(out.steps))out.steps=out.steps.map(step=>{if(!plain(step))return step;const next={...step};if(Object.hasOwn(next,'target'))next.target=transformTarget(next.target,maps.screens,maps.elements);if(typeof next.workflow_id==='string')next.workflow_id=maps.workflows.get(next.workflow_id)??next.workflow_id;return next;});
  if(Array.isArray(out.actions))out.actions=out.actions.map(action=>{if(!plain(action))return action;const next={...action};if(typeof next.element==='string')next.element=maps.elements.get(`${sourceId}/${next.element}`)??next.element;if(plain(next.effect)&&typeof next.effect.navigates_to==='string'){const old=next.effect.navigates_to.replace(/^screen:/,'');const mapped=maps.screens.get(old)??old;next.effect={...next.effect,navigates_to:next.effect.navigates_to.startsWith('screen:')?`screen:${mapped}`:mapped};}return next;});
  return out;
}
function safeYaml(doc: Record<string,unknown>): string { return stringify(doc,{lineWidth:0}); }
function findPaths(rows: Map<string,{path:string;doc:Record<string,unknown>}[]>,kind:'workflow'|'screen',id:string): string[] { return (rows.get(`${kind}:${id}`)??[]).map(row=>row.path); }

export function buildFlowBundle(snapshot: StudioDraftSnapshot, workflowId: string, layout?: unknown): FlowBundle {
  if(!idPattern.test(workflowId))throw new Error('Choose a valid workflow to export.');
  const rows=parseDocuments(snapshot), included=new Map<string,Record<string,unknown>>(), missing=new Set<string>(), queue=[workflowId];
  while(queue.length&&included.size<64){
    const id=queue.shift()!;if(included.has(id))continue;
    const matches=rows.get(`workflow:${id}`)??[];if(matches.length!==1)throw new Error(`Workflow ${id} is missing or ambiguous in project YAML.`);
    const doc=allowlistedDocument(matches[0]!.doc,'workflow',`Workflow ${id}`);included.set(id,doc);
    for(const child of flowRefs(doc))if(!included.has(child))queue.push(child);
  }
  if(queue.length)throw new Error('Bundle workflow references exceed the 64-flow safety limit.');
  const screens:FlowBundle['screens']=[],missingElements:Record<string,string[]>={},screenQueue=[...new Set([...included.values()].flatMap(doc=>[...screenRefs(doc)]))];
  while(screenQueue.length&&screens.length+missing.size<256){
    const id=screenQueue.shift()!;if(screens.some(item=>item.id===id)||missing.has(id))continue;
    const matches=rows.get(`screen:${id}`)??[];
    if(matches.length!==1){missing.add(id);missingElements[id]=[...new Set([...included.values()].flatMap(doc=>[...(screenElementRefs(doc)[id]??[])]))].sort();continue;}
    const document=allowlistedDocument(matches[0]!.doc,'screen',`Screen ${id}`);
    screens.push({id,document});screenQueue.push(...screenActionRefs(document));
  }
  if(screenQueue.length)throw new Error('Bundle screen dependencies exceed the 256-screen safety limit.');
  const steps=[...included.values()].reduce((n,doc)=>n+(Array.isArray(doc.steps)?doc.steps.length:0),0);
  const result:FlowBundle={format:FLOW_BUNDLE_FORMAT as typeof FLOW_BUNDLE_FORMAT,version:FLOW_BUNDLE_VERSION,root_workflow_id:workflowId,workflows:[...included].sort(([a],[b])=>a.localeCompare(b)).map(([id,document])=>({id,document})),screens,missing_screens:[...missing].sort(),missing_elements:missingElements};
  if(layout!==undefined){const root=included.get(workflowId)!;const stepIds=new Set(Array.isArray(root.steps)?root.steps.filter(plain).map(step=>step.id).filter((id):id is string=>typeof id==='string'):[]);if(!layoutOk(layout)||Object.keys(layout).some(id=>!stepIds.has(id)))throw new Error('Workflow layout must contain valid coordinates keyed to steps in the selected flow.');result.layout=structuredClone(layout);}
  if(bytes(result)>MAX_FLOW_BUNDLE_BYTES)throw new Error('Flow bundle exceeds the 768 KiB size limit.');
  return result;
}
function validateBundle(raw: unknown): FlowBundle {
  if(!plain(raw)||Object.keys(raw).some(key=>!['format','version','root_workflow_id','workflows','screens','missing_screens','missing_elements','layout'].includes(key)))throw new Error('Bundle must use the supported UMB flow format.');
  if(raw.format!==FLOW_BUNDLE_FORMAT||raw.version!==FLOW_BUNDLE_VERSION)throw new Error('Unsupported flow bundle version.');
  if(!Array.isArray(raw.workflows)||raw.workflows.length<1||raw.workflows.length>64||!Array.isArray(raw.screens)||raw.screens.length>256||!Array.isArray(raw.missing_screens)||raw.missing_screens.length>256)throw new Error('Flow bundle inventory is outside supported limits.');
  if(bytes(raw)>MAX_FLOW_BUNDLE_BYTES)throw new Error('Flow bundle exceeds the 768 KiB size limit.');
  const ids=new Set<string>(),workflows=raw.workflows.map((entry,i)=>{if(!plain(entry)||Object.keys(entry).some(key=>!['id','document'].includes(key))||typeof entry.id!=='string'||!idPattern.test(entry.id)||ids.has(entry.id))throw new Error(`Invalid or duplicate workflow at index ${i}.`);ids.add(entry.id);const document=allowlistedDocument(entry.document,'workflow',`Workflow ${entry.id}`);if(document.id!==entry.id)throw new Error(`Workflow id does not match its document: ${entry.id}.`);return{id:entry.id,document};});
  const screenIds=new Set<string>(),screens=raw.screens.map((entry,i)=>{if(!plain(entry)||Object.keys(entry).some(key=>!['id','document'].includes(key))||typeof entry.id!=='string'||!idPattern.test(entry.id)||screenIds.has(entry.id))throw new Error(`Invalid or duplicate screen at index ${i}.`);screenIds.add(entry.id);const document=allowlistedDocument(entry.document,'screen',`Screen ${entry.id}`);if(document.id!==entry.id)throw new Error(`Screen id does not match its document: ${entry.id}.`);return{id:entry.id,document};});
  const missing=raw.missing_screens.map((id,i)=>{if(typeof id!=='string'||!idPattern.test(id)||screenIds.has(id))throw new Error(`Invalid missing-screen reference at index ${i}.`);return id;});
  if(raw.layout!==undefined&&!layoutOk(raw.layout))throw new Error('Flow layout is invalid.');
  const missingElements=plain(raw.missing_elements)?raw.missing_elements:{};
  if(Object.keys(missingElements).some(id=>!missing.includes(id))||Object.values(missingElements).some(elements=>!Array.isArray(elements)||elements.length>300||elements.some(id=>typeof id!=='string'||!idPattern.test(id))))throw new Error('Missing screen element inventory is invalid.');
  if(typeof raw.root_workflow_id!=='string'||!workflows.some(item=>item.id===raw.root_workflow_id))throw new Error('Bundle root workflow is missing from its workflow inventory.');
  const bundle={format:FLOW_BUNDLE_FORMAT as typeof FLOW_BUNDLE_FORMAT,version:1 as const,root_workflow_id:raw.root_workflow_id,workflows,screens,missing_screens:[...new Set(missing)],missing_elements:Object.fromEntries(Object.entries(missingElements).map(([id,elements])=>[id,[...new Set(elements as string[])]])),...(raw.layout!==undefined?{layout:structuredClone(raw.layout)}:{})};
  const flowIds=new Set(workflows.map(item=>item.id));
  if(bundle.layout){const root=bundle.workflows.find(item=>item.id===bundle.root_workflow_id)!;const stepIds=new Set(Array.isArray(root.document.steps)?root.document.steps.filter(plain).map(step=>step.id).filter((id):id is string=>typeof id==='string'):[]);if(Object.keys(bundle.layout).some(id=>!stepIds.has(id)))throw new Error('Bundle layout contains a step that is not in its root workflow.');}
  for(const {id,document} of workflows){
    const local=new Set(Array.isArray(document.steps)?document.steps.filter(plain).map(step=>step.id).filter((v):v is string=>typeof v==='string'):[]);
    if(!Array.isArray(document.steps)||document.steps.length>300||local.size!==document.steps.length||document.steps.some(step=>!plain(step)||typeof step.id!=='string'||!idPattern.test(step.id)))throw new Error(`Workflow ${id} has invalid steps.`);
    for(const child of flowRefs(document))if(!flowIds.has(child))throw new Error(`Workflow ${id} references an unbundled subflow ${child}.`);
    for(const screen of screenRefs(document))if(!screenIds.has(screen)&&!bundle.missing_screens.includes(screen))throw new Error(`Workflow ${id} references unreported screen ${screen}.`);
    for(const step of document.steps as Record<string,unknown>[]){if(step.action==='decision'){if(typeof step.on_true!=='string'||typeof step.on_false!=='string'||!local.has(step.on_true)||!local.has(step.on_false))throw new Error(`Workflow ${id} has an invalid decision edge.`);}if(step.action==='choice'){if(!Array.isArray(step.branches)||step.branches.some(branch=>!plain(branch)||typeof branch.next!=='string'||!local.has(branch.next))||step.fallback!==undefined&&(!plain(step.fallback)||typeof step.fallback.next!=='string'||!local.has(step.fallback.next)))throw new Error(`Workflow ${id} has an invalid choice edge.`);}if(typeof step.next==='string'&&!local.has(step.next))throw new Error(`Workflow ${id} references a missing next step.`);}
  }
  for(const {id,document} of screens){const elems=Array.isArray(document.elements)?document.elements.filter(plain):[];if(elems.length>300||elems.some(item=>typeof item.id!=='string'||!idPattern.test(item.id)))throw new Error(`Screen ${id} has invalid elements.`);const elementIds=elems.map(item=>item.id);if(new Set(elementIds).size!==elementIds.length)throw new Error(`Screen ${id} has duplicate elements.`);}
  return bundle;
}
function canonical(value:unknown):unknown{if(Array.isArray(value))return value.map(canonical);if(plain(value))return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));return value;}
function compareDoc(existing: string | undefined, doc: Record<string,unknown>): boolean { if(existing===undefined)return false;try{return JSON.stringify(canonical(parse(existing)))===JSON.stringify(canonical(doc));}catch{return false;} }

export function previewFlowBundle(snapshot: StudioDraftSnapshot, raw: unknown, choices:Record<string,BundleChoice>={}): BundlePreview {
  try{
    const bundle=validateBundle(raw),rows=parseDocuments(snapshot),items:BundlePreview['items']=[];
    for(const item of [...bundle.workflows.map(x=>({...x,kind:'workflow' as const})),...bundle.screens.map(x=>({...x,kind:'screen' as const}))]){
      const paths=findPaths(rows,item.kind,item.id);
      const current=paths.length===1?snapshot.files.find(f=>f.path===paths[0])?.content:undefined;
      const status:BundlePreview['items'][number]['status']=paths.length===0?'new':paths.length>1?'conflict':compareDoc(current,item.document)?'matching':'conflict';
      items.push({kind:item.kind,id:item.id,status,existing_ids:paths,actions:item.kind==='screen'?(status==='new'?['copy','map']:status==='matching'?['keep','replace','map']:['replace','keep','copy','map']):status==='new'?['copy']:status==='matching'?['keep','replace']:['replace','keep','copy']});
      if(item.kind==='screen'&&choices[`screen:${item.id}`]?.strategy==='map'){
        for(const element of Array.isArray(item.document.elements)?item.document.elements.filter(plain):[])if(typeof element.id==='string')items.push({kind:'element',id:`${item.id}/${element.id}`,status:'missing',existing_ids:[],actions:['map']});
      }
    }
    for(const id of bundle.missing_screens){items.push({kind:'screen',id,status:'missing',existing_ids:[],actions:['map']});for(const element of bundle.missing_elements[id]??[])items.push({kind:'element',id:`${id}/${element}`,status:'missing',existing_ids:[],actions:['map']});}
    return{bundle_version:1,valid:true,errors:[],items,missing_screens:bundle.missing_screens,inventory:{workflows:bundle.workflows.length,screens:bundle.screens.length,elements:bundle.screens.reduce((n,x)=>n+(Array.isArray(x.document.elements)?x.document.elements.length:0),0),steps:bundle.workflows.reduce((n,x)=>n+(Array.isArray(x.document.steps)?x.document.steps.length:0),0),actions:bundle.screens.reduce((n,x)=>n+(Array.isArray(x.document.actions)?x.document.actions.length:0),0)+bundle.workflows.reduce((n,x)=>n+(Array.isArray(x.document.steps)?x.document.steps.filter(plain).filter(s=>!['assert','decision','choice','run_flow'].includes(String(s.action))).length:0),0)}};
  }catch(error){return{bundle_version:0,valid:false,errors:[error instanceof Error?error.message:'Invalid flow bundle.'],items:[],missing_screens:[],inventory:{workflows:0,screens:0,elements:0,steps:0,actions:0}};}
}
export function importFlowBundle(snapshot: StudioDraftSnapshot, raw: unknown, choices: Record<string,BundleChoice>): BundleImportPlan {
  const bundle=validateBundle(raw);
  if(!plain(choices)||Object.keys(choices).length>10_000)throw new Error('Flow import choices are invalid or exceed the supported limit.');
  const knownChoices=new Set<string>();for(const item of bundle.workflows)knownChoices.add(`workflow:${item.id}`);for(const item of bundle.screens){knownChoices.add(`screen:${item.id}`);for(const element of Array.isArray(item.document.elements)?item.document.elements.filter(plain):[])if(typeof element.id==='string')knownChoices.add(`element:${item.id}/${element.id}`);}for(const id of bundle.missing_screens){knownChoices.add(`screen:${id}`);for(const element of bundle.missing_elements[id]??[])knownChoices.add(`element:${id}/${element}`);}
  for(const [key,value] of Object.entries(choices)){
    const elementKey=/^element:([A-Za-z0-9][A-Za-z0-9_-]{0,119})\/([A-Za-z0-9][A-Za-z0-9_-]{0,119})$/.test(key);
    if(!knownChoices.has(key)||!elementKey&&!/^(?:workflow|screen):[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(key)||!plain(value)||Object.keys(value).some(field=>field!=='strategy'&&field!=='id')||!['copy','replace','keep','map'].includes(String(value.strategy))||(value.id!==undefined&&(typeof value.id!=='string'||!idPattern.test(value.id))))throw new Error('Flow import choices contain an unsupported key or value.');
  }
  const preview=previewFlowBundle(snapshot,bundle,choices);if(!preview.valid)throw new Error(preview.errors[0]??'Invalid flow bundle.');
  const rows=parseDocuments(snapshot), workflowMap=new Map<string,string>(),screenMap=new Map<string,string>(),elementMap=new Map<string,string>(),plans=new Map<string,string>(),screenTargets=new Map<string,string>(),elementTargets=new Set<string>();
  const mapScreen=(source:string,target:string)=>{const previous=screenTargets.get(target);if(previous&&previous!==source)throw new Error(`More than one bundled screen is mapped to local screen ${target}.`);screenTargets.set(target,source);screenMap.set(source,target);};
  const mapElement=(sourceScreen:string,sourceElement:string,targetScreen:string,targetElement:string)=>{const target=`${targetScreen}/${targetElement}`,previous=elementTargets.has(target);if(previous)throw new Error(`More than one bundled element is mapped to local element ${target}.`);elementTargets.add(target);elementMap.set(`${sourceScreen}/${sourceElement}`,targetElement);};
  const addPlan=(pathname:string,content:string)=>{if(plans.has(pathname))throw new Error(`Two bundle choices resolve to the same local path ${pathname}.`);plans.set(pathname,content);};
  const idUsed=(kind:'workflow'|'screen',id:string)=>findPaths(rows,kind,id).length>0;
  for(const item of [...bundle.workflows.map(x=>({...x,kind:'workflow' as const})),...bundle.screens.map(x=>({...x,kind:'screen' as const}))]){
    const entry=preview.items.find(x=>x.kind===item.kind&&x.id===item.id)!;
    const choice=choices[`${item.kind}:${item.id}`];
    if(entry.existing_ids.length>1&&choice?.strategy==='replace')throw new Error(`Multiple local ${item.kind} files use ID ${item.id}; resolve the duplicate before replacing.`);
    if(entry.status==='new'&&!(item.kind==='screen'&&choice?.strategy==='map')){if(choice&&choice.strategy!=='copy')throw new Error(`New ${item.kind} ${item.id} can only be copied.`);continue;}
    if(entry.status==='matching'&&!choice)continue;
    if(!choice)throw new Error(`Choose what to do with conflicting ${item.kind} ${item.id}.`);
    if(choice.strategy==='keep')continue;
    if(choice.strategy==='replace')continue;
    if(choice.strategy==='copy'){
      const next=choice.id;
      if(!next||!idPattern.test(next)||idUsed(item.kind,next)||[...workflowMap.values(),...screenMap.values()].includes(next))throw new Error(`Choose a unique valid id for copied ${item.kind} ${item.id}.`);
      if(item.kind==='workflow')workflowMap.set(item.id,next);else screenMap.set(item.id,next);
    } else if(choice.strategy==='map'&&item.kind==='screen'){
      if(!choice.id||!idPattern.test(choice.id)||!rows.has(`screen:${choice.id}`))throw new Error(`Map screen ${item.id} to an existing local screen ID.`);
      mapScreen(item.id,choice.id);
    } else throw new Error(`Unsupported decision for ${item.kind} ${item.id}.`);
  }
  for(const id of bundle.missing_screens){
    const choice=choices[`screen:${id}`];
    if(!choice||choice.strategy!=='map'||!choice.id||!idPattern.test(choice.id)||!rows.has(`screen:${choice.id}`))throw new Error(`Map missing screen ${id} to an existing screen ID.`);
    mapScreen(id,choice.id);
  }
  for(const [screenId,elementIds] of Object.entries(bundle.missing_elements))for(const elementId of elementIds){
    const choice=choices[`element:${screenId}/${elementId}`],targetScreen=screenMap.get(screenId),target=targetScreen?rows.get(`screen:${targetScreen}`)?.[0]?.doc:undefined;
    if(!choice||choice.strategy!=='map'||!choice.id||!idPattern.test(choice.id)||!Array.isArray(target?.elements)||(target.elements as any[]).every(item=>item?.id!==choice.id))throw new Error(`Map missing element ${screenId}/${elementId} to an element on the selected local screen.`);
    mapElement(screenId,elementId,targetScreen!,choice.id);
  }
  for(const screen of bundle.screens)if(choices[`screen:${screen.id}`]?.strategy==='map'){
    const destinationId=screenMap.get(screen.id)!,target=rows.get(`screen:${destinationId}`)?.[0]?.doc;
    for(const element of Array.isArray(screen.document.elements)?screen.document.elements.filter(plain):[]){
      if(typeof element.id!=='string')continue;
      const key=`element:${screen.id}/${element.id}`,choice=choices[key],targetId=choice?.id;
      if(!choice||choice.strategy!=='map'||!targetId||!idPattern.test(targetId)||!Array.isArray(target?.elements)||(target.elements as any[]).every(item=>item?.id!==targetId))throw new Error(`Map element ${screen.id}/${element.id} to an element on the selected local screen.`);
      mapElement(screen.id,element.id,destinationId,targetId);
    }
  }
  for(const screen of bundle.screens){
    if(choices[`screen:${screen.id}`]?.strategy==='map')continue;
    const screenId=screenMap.get(screen.id)??screen.id,doc=structuredClone(screen.document);
    doc.id=screenId;
    const elementMapLocal=new Map<string,string>();
    const sourceElements=Array.isArray(doc.elements)?doc.elements.filter(plain):[];
    const originalElements=Array.isArray(screen.document.elements)?(screen.document.elements as Record<string,unknown>[]):[];
    const destination=rows.get(`screen:${screenId}`)?.[0]?.doc;
    const existingElements=new Set(Array.isArray(destination?.elements)?(destination!.elements as any[]).map(x=>x?.id):[]);
    for(let i=0;i<sourceElements.length;i++){const original=String(originalElements[i]?.id);const desired=String(sourceElements[i]!.id);if(existingElements.has(desired)&&screenMap.has(screen.id)) {const next=`shared_${desired}`;if(!idPattern.test(next)||existingElements.has(next))throw new Error(`Cannot safely remap colliding element ${original} on screen ${screen.id}.`);sourceElements[i]!.id=next;elementMapLocal.set(original,next);}elementMap.set(`${screen.id}/${original}`,elementMapLocal.get(original)??original);}
    doc.elements=sourceElements;
    const docOut=remapDocument(doc,{workflows:workflowMap,screens:screenMap,elements:elementMap},screen.id);
    const item=preview.items.find(x=>x.kind==='screen'&&x.id===screen.id)!;const choice=choices[`screen:${screen.id}`];
    if(item.status==='matching'&&!choice||choice?.strategy==='keep')continue;
    if(choice?.strategy==='map')continue;
    if(choice?.strategy==='copy'||screenMap.has(screen.id))docOut.id=screenMap.get(screen.id)??screen.id;
    const target=rows.get(`screen:${docOut.id}`)?.[0]?.path??safeNewPath(snapshot,`knowledge/screens/${docOut.id}.yaml`);
    addPlan(target, safeYaml(docOut));
  }
  const workflows=bundle.workflows;
  for(const flow of workflows){
    const mappedId=workflowMap.get(flow.id)??flow.id,doc=remapDocument(flow.document,{workflows:workflowMap,screens:screenMap,elements:elementMap});doc.id=mappedId;
    for(const child of flowRefs(doc))if(!workflows.some(x=>(workflowMap.get(x.id)??x.id)===child))throw new Error(`Workflow references a flow that will be kept or is missing: ${child}.`);
    const item=preview.items.find(x=>x.kind==='workflow'&&x.id===flow.id)!;const choice=choices[`workflow:${flow.id}`];
    if(item.status==='matching'&&!choice||choice?.strategy==='keep')continue;
    if(choice?.strategy==='map')throw new Error('Workflow IDs cannot be mapped; choose replace, keep existing, or copy with a new ID.');
    const target=rows.get(`workflow:${doc.id}`)?.[0]?.path??safeNewPath(snapshot,`knowledge/workflows/${doc.id}.json`);
    addPlan(target,isWorkflowJson(target)?formatWorkflowJson(doc):safeYaml(doc));
  }
  if(!plans.size)throw new Error('There are no workflow changes to import.');
  const changes=[...plans].map(([path,content])=>({path,content}));
  const refreshed=previewFlowBundle({...snapshot,files:snapshot.files.map(file=>file)},bundle);
  void refreshed;
  return{changes,imported_workflows:bundle.workflows.map(x=>workflowMap.get(x.id)??x.id),root_workflow_id:workflowMap.get(bundle.root_workflow_id)??bundle.root_workflow_id,...(bundle.layout?{layout:bundle.layout}:{})};
}

function safeNewPath(snapshot:StudioDraftSnapshot,base:string):string{
  const occupied=new Set(snapshot.files.map(file=>file.path));if(!occupied.has(base))return base;
  const dot=base.lastIndexOf('.'),stem=base.slice(0,dot),ext=base.slice(dot);
  for(let index=2;index<1000;index++){const candidate=`${stem}-shared-${index}${ext}`;if(!occupied.has(candidate))return candidate;}
  throw new Error('Could not choose a safe project-relative filename for this imported flow.');
}

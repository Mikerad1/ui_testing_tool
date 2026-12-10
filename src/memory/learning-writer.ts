import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { NLP_ENTITY_LABELS, NLP_GENERIC_ERROR, NLP_MAX_TEXT_BYTES, NLP_PROTOCOL_VERSION, NLP_RELATION_TYPES, type NlpEntity, type NlpRelation, type NlpResponse } from './nlp-protocol.js';
import type { CandidateObservationInput, Store, VerificationApproval } from './store.js';
import { assertMcpGraphNodeType, assertMcpRelationType, storeLearningCommit } from './store-internal.js';
import { LearningEditConflict, hasNlpMetadata, withNlpMetadata, type YamlRecordFingerprint, type YamlReconciliationPlan } from './learning-types.js';
import { hashBackfillEdge, hashBackfillNode, hashJson, stableJson, withoutNlpMetadata } from './content-fingerprint.js';
import type {BackfillEdgeRecord,BackfillNodeRecord} from './backfill-types.js';

type HealthResponse = Extract<NlpResponse, { op: 'health' }>;
type AnalyzeResponse = Extract<NlpResponse, { op: 'analyze' }>;
export type NlpProcessor = {
  health(): Promise<HealthResponse>;
  analyze(text: string): Promise<AnalyzeResponse>;
  shutdown?(): Promise<void>;
  reset?(): boolean;
  isAvailable?(): boolean;
};

export type YamlPreparationContext={sourcePath:string;documentKind:string;documentId:string;rawHash:string;projectionVersion:string};
export type PreparedDocument = { value: unknown; normalized: string; fingerprint?:YamlRecordFingerprint; analysis?:AnalyzeResponse; observation?:CandidateObservationInput };
export type ValidatedYamlDocument={value:unknown;text:string;fingerprint:YamlRecordFingerprint};
export type EvidenceReference = { evidence_id:string; run_id:string; subject_node_id:string };
type ProposedNode = { observation_id:string; type: string; stable_key: string; display_name: string; attributes?: Record<string, unknown>; evidence_refs: EvidenceReference[] };
type ProposedEdge = { observation_id:string; from_id: string; to_id: string; relation: string; attributes?: Record<string, unknown>; evidence_refs: EvidenceReference[] };
/** Deterministic validation failure for an individual legacy record. */
export class InputPreparationError extends Error { constructor(){super(NLP_GENERIC_ERROR);this.name='InputPreparationError';} }
const NLP_ANALYZER_VERSION='umb-candidate-analyzer-v1';
const CANDIDATE_GRAPH_TYPE:Record<typeof NLP_ENTITY_LABELS[number],string>={PAGE:'screen',ACTION:'action',FIELD:'ui_element',RULE:'validation_rule',LOCATOR:'locator',TEST:'test',AC:'acceptance_criterion'};
const CANDIDATE_SIGNATURES:Record<typeof NLP_RELATION_TYPES[number],ReadonlyArray<readonly [string,string]>>={HAS_ACTION:[['screen','action']],NAVIGATES_TO:[['action','screen'],['screen','screen']],HAS_VALIDATION:[['ui_element','validation_rule']],BELONGS_TO:[['locator','screen']],COVERS:[['test','acceptance_criterion']]};

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(NLP_GENERIC_ERROR);
  return value as Record<string, unknown>;
}

/** The only application-level façade for content-bearing graph mutations. */
export class LearningWriter {
  private ready = false;
  private closed = false;
  private checking?: Promise<void>;
  private unavailable = false;
  private checkedAt: string | null = null;
  private healthResponse:HealthResponse|undefined;

  constructor(
    private readonly store: Store,
    private readonly nlp: NlpProcessor | undefined,
    private readonly writesEnabled: boolean | (() => boolean) = true,
    private readonly analysisOnly = false,
    private readonly backfillEnabled = false,
  ) {}

  async ensureReady(): Promise<void> {
    if (!this.canWrite() && !this.analysisOnly) throw new Error(NLP_GENERIC_ERROR);
    if (this.closed) throw new Error(NLP_GENERIC_ERROR);
    if (this.ready && this.nlp?.isAvailable?.() !== false) return;
    this.ready = false;
    if (!this.nlp) throw new Error(NLP_GENERIC_ERROR);
    this.checking ??= this.nlp.health().then(response => {
      this.validateHealthResponse(response);
      if (this.closed) throw new Error(NLP_GENERIC_ERROR);
      this.healthResponse=response;
      this.ready=true; this.unavailable=false; this.checkedAt=new Date().toISOString();
    }).catch(() => { this.unavailable=true; this.checkedAt=new Date().toISOString(); throw new Error(NLP_GENERIC_ERROR); }).finally(() => { this.checking=undefined; });
    await this.checking;
  }

  helperStatus() {
    const state = this.closed || !this.canWrite() ? 'disabled' : this.checking ? 'starting' : this.ready ? (this.nlp?.isAvailable?.() === false ? 'unavailable' : 'ready') : this.unavailable ? 'unavailable' : 'not_checked';
    return { state, checked_at: this.checkedAt, can_restart: !this.closed && this.canWrite() && typeof this.nlp?.reset === 'function' };
  }

  resetHelper(): boolean {
    if (!this.helperStatus().can_restart || this.checking || !this.nlp?.reset?.()) return false;
    this.ready=false;this.unavailable=false;this.healthResponse=undefined;this.checkedAt=null;
    return true;
  }

  private validateHealthResponse(response:HealthResponse):void{
    if(!response||response.ok!==true||response.version!==NLP_PROTOCOL_VERSION||response.op!=='health'||typeof response.id!=='string'||response.id.trim().length<1||Buffer.byteLength(response.id,'utf8')>100
      ||!response.health||typeof response.health!=='object')throw new Error(NLP_GENERIC_ERROR);
    const health=response.health;
    const boundedNonempty=(value:unknown,max:number)=>typeof value==='string'&&value.trim().length>0&&Buffer.byteLength(value,'utf8')<=max;
    if(health.protocol!==NLP_PROTOCOL_VERSION||!boundedNonempty(health.python,100)||!boundedNonempty(health.spacy,100)||!boundedNonempty(health.model,200)
      ||!boundedNonempty(health.model_version,100)||!boundedNonempty(health.rules,200)||health.patterns_schema_version!==1
      ||typeof health.patterns_digest!=='string'||!/^[a-f0-9]{64}$/.test(health.patterns_digest)
      ||!Number.isSafeInteger(health.pattern_count)||health.pattern_count<0||health.pattern_count>128
      ||typeof health.patterns_ready!=='boolean'||typeof health.ready!=='boolean')throw new Error(NLP_GENERIC_ERROR);
    if((health.pattern_count===0&&health.patterns_ready)||(health.pattern_count>0&&!health.patterns_ready)||health.ready!==true)throw new Error(NLP_GENERIC_ERROR);
  }

  async prepareDocument(value: unknown): Promise<PreparedDocument> {
    const prepared = await this.prepare(value);
    return { value: prepared.value, normalized: prepared.normalized };
  }

  async validateYamlDocument(value:unknown,context:YamlPreparationContext,validateDocument:(value:unknown)=>unknown):Promise<ValidatedYamlDocument>{
    const validated=validateDocument(value);
    const text=JSON.stringify(validated);
    if(typeof text!=='string'||Buffer.byteLength(text,'utf8')>NLP_MAX_TEXT_BYTES)throw new InputPreparationError();
    const contentHash=hashJson(validated),preparationKey=this.yamlPreparationKey(context.projectionVersion);
    const fingerprint:YamlRecordFingerprint={document_kind:context.documentKind,document_id:context.documentId,source_path:context.sourcePath,raw_hash:context.rawHash,content_hash:contentHash,preparation_key:preparationKey};
    return{value:validated,text,fingerprint};
  }

  async normalizeYamlDocument(prepared:ValidatedYamlDocument):Promise<PreparedDocument>{
    const health=this.healthResponse!.health,pipelineFingerprint=this.fingerprintFromHealth(health);
    const cached=this.store.getYamlRecordNormalization(prepared.fingerprint);
    // A YAML record's ledger identity follows its validated document identity, not its
    // filesystem location, so moving an unchanged record retains its observation identity.
    const sourceKey=`${prepared.fingerprint.document_kind}:${prepared.fingerprint.document_id}`;
    // Legacy YAML fingerprints predate candidate observations. Reuse normalization only
    // when the exact observation for this scoped source revision and NLP profile exists.
    if(cached!==null&&this.store.hasYamlCandidateObservation({source_key:sourceKey,source_revision_hash:prepared.fingerprint.content_hash,pipeline_fingerprint:pipelineFingerprint}))
      return{value:prepared.value,normalized:cached,fingerprint:prepared.fingerprint};
    const analysis=await this.analyze(prepared.text);
    const revisionHash=hashJson(JSON.parse(prepared.text));
    const observationKey=createHash('sha256').update(stableJson([sourceKey,revisionHash,pipelineFingerprint])).digest('hex');
    const extractionReady=health.patterns_ready&&health.pattern_count>0;
    const entities=this.candidateEntities(observationKey,prepared.text,extractionReady?analysis.entities:[]);
    const relations=this.candidateRelations(prepared.text,extractionReady?analysis.relations:[],entities);
    const observation:CandidateObservationInput={source_kind:'yaml_document',source_key:sourceKey,source_revision_hash:revisionHash,pipeline_fingerprint:pipelineFingerprint,
      nlp_protocol_version:NLP_PROTOCOL_VERSION,python_version:health.python,spacy_version:health.spacy,model_name:health.model,model_version:health.model_version,
      rules_version:health.rules,patterns_schema_version:health.patterns_schema_version,patterns_digest:health.patterns_digest,
      extraction_ready:extractionReady,source_text:prepared.text,entities,relations,links:[],status:'proposed'};
    return{value:prepared.value,normalized:analysis.normalized,fingerprint:prepared.fingerprint,analysis,observation};
  }

  async pipelineFingerprint():Promise<string>{
    await this.ensureReady();
    const health=this.healthResponse!.health;
    return this.fingerprintFromHealth(health);
  }

  private async prepareMcpNode(input: ProposedNode) {
    this.assertWritable();
    const observationId=this.observationId(input.observation_id);assertMcpGraphNodeType(input.type);
    const { evidence_refs, ...analysisInput } = input;
    const prepared = await this.prepareAnalyzed(analysisInput);
    const safe = asRecord(prepared.value);
    const attributes = safe.attributes === undefined ? {} : asRecord(safe.attributes);
    return {observation:this.observation('mcp_node',prepared,observationId),
      type:safe.type as string,stable_key:safe.stable_key as string,display_name:safe.display_name as string,
      attributes:withNlpMetadata(attributes,prepared.normalized),evidence_refs};
  }

  async propose(input: ProposedNode) {
    const prepared=await this.prepareMcpNode(input);
    try {
      this.assertWritable();
      return storeLearningCommit.mcpNode(this.store,prepared);
    } catch { throw new Error('Learning write failed safely'); }
  }

  private learningInput(content:string,title?:string):ProposedNode {
    if(typeof content!=='string'||!content.trim()||Buffer.byteLength(content,'utf8')>NLP_MAX_TEXT_BYTES)throw new Error('Learning write failed safely');
    if(title!==undefined&&(typeof title!=='string'||!title.trim()||Buffer.byteLength(title,'utf8')>500))throw new Error('Learning write failed safely');
    const observationId=randomUUID();
    return {observation_id:observationId,type:'note',stable_key:'agent-note:'+observationId,display_name:(title??content.trim()).slice(0,500),attributes:{content},evidence_refs:[]};
  }

  /** Save an agent-authored reusable note through the NLP write boundary. */
  async save(content:string,title?:string){
    const node=await this.propose(this.learningInput(content,title)) as any;
    return{saved:true,immediately_available:true,id:node.id};
  }

  /** Operator-only correction: prepare before committing either side of the replacement. */
  async correctLearning(id:string,content:string,title:string,stillAuthorized:()=>boolean):Promise<string> {
    this.assertWritable();
    const current=this.store.studioLearning(id);
    if(!current||!stillAuthorized())throw new LearningEditConflict();
    if(current.content===content&&current.title===title)return id;
    const input=await this.prepareMcpNode(this.learningInput(content,title));
    this.assertWritable();
    if(!stillAuthorized())throw new LearningEditConflict();
    return storeLearningCommit.replaceLearning(this.store,id,input);
  }

  async addEdge(input: ProposedEdge) {
    this.assertWritable();
    const observationId=this.observationId(input.observation_id);
    try{assertMcpRelationType(input.relation);}catch{throw new Error('Learning write failed safely');}
    const { evidence_refs, ...analysisInput } = input;
    const prepared = await this.prepareAnalyzed(analysisInput);
    const safe = asRecord(prepared.value);
    const attributes = safe.attributes === undefined ? {} : asRecord(safe.attributes);
    try {
      this.assertWritable();
      return storeLearningCommit.mcpEdge(this.store, {observation:this.observation('mcp_edge',prepared,observationId),
        from_id: safe.from_id as string,
        to_id: safe.to_id as string,
        relation: safe.relation as string,
        attributes: withNlpMetadata(attributes, prepared.normalized),
        evidence_refs,
      });
    } catch {
      throw new Error('Learning write failed safely');
    }
  }

  async verify(id: string, runId: string, approval:VerificationApproval): Promise<boolean> {
    this.assertWritable();
    await this.ensureReady();
    try { return this.store.verify(id, runId,approval); } catch { throw new Error('Learning write failed safely'); }
  }

  async supersede(oldId: string, newId: string): Promise<boolean> {
    this.assertWritable();
    await this.ensureReady();
    try { return this.store.supersede(oldId, newId); } catch { throw new Error('Learning write failed safely'); }
  }

  async commitReconciliation(plan: YamlReconciliationPlan): Promise<number> {
    this.assertWritable();
    await this.ensureReady();
    if (plan.entities.some(entity => !hasNlpMetadata(entity.attrs)) || plan.edges.some(edge => !hasNlpMetadata(edge.attrs))) {
      throw new Error(NLP_GENERIC_ERROR);
    }
    try { return storeLearningCommit.reconciliation(this.store, plan); } catch { throw new Error('Knowledge reconciliation failed safely'); }
  }

  async reprocessBackfillNode(jobId:string,record:BackfillNodeRecord):Promise<boolean>{
    this.assertBackfillEnabled();
    const prepared=await this.prepareAnalyzed({type:record.type,stable_key:record.stable_key,display_name:record.display_name,attributes:withoutNlpMetadata(record.attributes)}),safe=asRecord(prepared.value),attributes=asRecord(safe.attributes);
    const contentHash=hashBackfillNode({type:safe.type as string,stable_key:safe.stable_key as string,display_name:safe.display_name as string,attributes});
    const observation=this.backfillObservation('backfill_node',`node:${record.id}`,contentHash,prepared);
    try{return storeLearningCommit.backfillNode(this.store,{jobId,id:record.id,payloadHash:record.payloadHash,contentHash:contentHash,type:safe.type as string,stable_key:safe.stable_key as string,display_name:safe.display_name as string,attributes:withNlpMetadata(attributes,prepared.normalized),observation});}catch{throw new Error('Memory backfill failed safely');}
  }

  async reprocessBackfillEdge(jobId:string,record:BackfillEdgeRecord):Promise<boolean>{
    this.assertBackfillEnabled();
    const prepared=await this.prepareAnalyzed({from_id:record.from_id,to_id:record.to_id,relation:record.relation,attributes:withoutNlpMetadata(record.attributes)}),safe=asRecord(prepared.value),attributes=asRecord(safe.attributes);
    const contentHash=hashBackfillEdge({from_id:safe.from_id as string,to_id:safe.to_id as string,relation:safe.relation as string,attributes});
    const observation=this.backfillObservation('backfill_edge',`edge:${record.id}`,contentHash,prepared);
    try{return storeLearningCommit.backfillEdge(this.store,{jobId,id:record.id,payloadHash:record.payloadHash,contentHash:contentHash,from_id:safe.from_id as string,to_id:safe.to_id as string,relation:safe.relation as string,attributes:withNlpMetadata(attributes,prepared.normalized),observation});}catch{throw new Error('Memory backfill failed safely');}
  }

  async previewBackfillNode(record:BackfillNodeRecord):Promise<string>{
    const prepared=await this.prepareForAnalysis({type:record.type,stable_key:record.stable_key,display_name:record.display_name,attributes:withoutNlpMetadata(record.attributes)}),safe=asRecord(prepared.value);
    return hashBackfillNode({type:safe.type as string,stable_key:safe.stable_key as string,display_name:safe.display_name as string,attributes:asRecord(safe.attributes)});
  }

  async previewBackfillEdge(record:BackfillEdgeRecord):Promise<string>{
    const prepared=await this.prepareForAnalysis({from_id:record.from_id,to_id:record.to_id,relation:record.relation,attributes:withoutNlpMetadata(record.attributes)}),safe=asRecord(prepared.value);
    return hashBackfillEdge({from_id:safe.from_id as string,to_id:safe.to_id as string,relation:safe.relation as string,attributes:asRecord(safe.attributes)});
  }

  /** Analysis-only reprocessing facade; it returns no write-capable objects. */
  async analyzePreviewNode(record:BackfillNodeRecord):Promise<string>{
    const prepared=await this.prepareAnalyzed({type:record.type,stable_key:record.stable_key,display_name:record.display_name,attributes:withoutNlpMetadata(record.attributes)}),safe=asRecord(prepared.value),attributes=asRecord(safe.attributes);
    return hashBackfillNode({type:safe.type as string,stable_key:safe.stable_key as string,display_name:safe.display_name as string,attributes});
  }

  async analyzePreviewEdge(record:BackfillEdgeRecord):Promise<string>{
    const prepared=await this.prepareAnalyzed({from_id:record.from_id,to_id:record.to_id,relation:record.relation,attributes:withoutNlpMetadata(record.attributes)}),safe=asRecord(prepared.value),attributes=asRecord(safe.attributes);
    return hashBackfillEdge({from_id:safe.from_id as string,to_id:safe.to_id as string,relation:safe.relation as string,attributes});
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { await this.nlp?.shutdown?.(); } catch { /* sidecar teardown is best-effort */ }
    this.ready = false;
  }

  private async prepareForAnalysis(value:unknown):Promise<{value:unknown;text:string}>{
    await this.ensureReady();
    try {
      const text = stableJson(value);
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > NLP_MAX_TEXT_BYTES) throw new Error(NLP_GENERIC_ERROR);
      return{value,text};
    } catch {
      throw new InputPreparationError();
    }
  }

  private canWrite():boolean{return typeof this.writesEnabled==='function'?this.writesEnabled():this.writesEnabled;}
  private assertWritable():void{if(!this.canWrite())throw new Error(NLP_GENERIC_ERROR);}
  assertBackfillEnabled():void{if(!this.backfillEnabled)throw new Error(NLP_GENERIC_ERROR);this.assertWritable();}

  private async analyze(text:string):Promise<AnalyzeResponse>{
    try{
      const response=await this.nlp!.analyze(text);
      this.validateAnalyzeResponse(response,text);
      return response;
    }catch{this.ready=false;this.unavailable=true;this.checkedAt=new Date().toISOString();throw new Error(NLP_GENERIC_ERROR);}
  }

  private validateAnalyzeResponse(response:AnalyzeResponse,text:string):void{
    if(!response||response.ok!==true||response.version!==NLP_PROTOCOL_VERSION||response.op!=='analyze'||typeof response.id!=='string'||response.id.length<1||response.id.length>100
      ||typeof response.normalized!=='string'||Buffer.byteLength(response.normalized,'utf8')>NLP_MAX_TEXT_BYTES||!Array.isArray(response.tokens)||!Array.isArray(response.entities)||!Array.isArray(response.relations)
      ||response.tokens.length>1000||response.entities.length>1000||response.relations.length>1000)throw new Error(NLP_GENERIC_ERROR);
    const points=Array.from(text),validSpan=(item:{start:number;end:number;text:string})=>Number.isSafeInteger(item.start)&&Number.isSafeInteger(item.end)&&item.start>=0&&item.end>item.start&&item.end<=points.length&&typeof item.text==='string'&&Buffer.byteLength(item.text,'utf8')<=NLP_MAX_TEXT_BYTES&&points.slice(item.start,item.end).join('')===item.text;
    for(const token of response.tokens)if(!token||typeof token.label!=='string'||token.label.length>80||!validSpan(token))throw new Error(NLP_GENERIC_ERROR);
    for(const entity of response.entities){
      if(!entity||!NLP_ENTITY_LABELS.includes(entity.label)||!this.validRuleId(entity.rule_id)||typeof entity.normalized!=='string'||entity.normalized.length===0||Buffer.byteLength(entity.normalized,'utf8')>1000||!validSpan(entity))throw new Error(NLP_GENERIC_ERROR);
    }
    for(const relation of response.relations){
      if(!relation||!NLP_RELATION_TYPES.includes(relation.type)||!this.validRuleId(relation.rule_id)||!Number.isSafeInteger(relation.from_index)||!Number.isSafeInteger(relation.to_index)
        ||relation.from_index<0||relation.to_index<0||relation.from_index>=response.entities.length||relation.to_index>=response.entities.length||relation.from_index===relation.to_index
        ||!relation.evidence||!validSpan(relation.evidence))throw new Error(NLP_GENERIC_ERROR);
      const from=response.entities[relation.from_index]!.label,to=response.entities[relation.to_index]!.label;
      if(!CANDIDATE_SIGNATURES[relation.type].some(([expectedFrom,expectedTo])=>CANDIDATE_GRAPH_TYPE[from]===expectedFrom&&CANDIDATE_GRAPH_TYPE[to]===expectedTo))throw new Error(NLP_GENERIC_ERROR);
    }
  }
  private validRuleId(value:unknown):value is string{return typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value);}

  private async prepare(value:unknown):Promise<PreparedDocument>{
    const prepared=await this.prepareForAnalysis(value);
    const analysis=await this.analyze(prepared.text);
    return{value:prepared.value,normalized:analysis.normalized};
  }

  private async prepareAnalyzed(value:unknown){
    const prepared=await this.prepareForAnalysis(value),analysis=await this.analyze(prepared.text);
    return{...prepared,analysis,normalized:analysis.normalized};
  }

  private observationId(value:string):string{
    const id=value;
    if(typeof id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(id))throw new Error('Invalid observation_id');
    return id;
  }

  private observation(sourceKind:'mcp_node'|'mcp_edge',prepared:{text:string;analysis:AnalyzeResponse},observationId:string){
    const health=this.healthResponse!.health,extractionReady=health.patterns_ready&&health.pattern_count>0,entities=this.candidateEntities(observationId,prepared.text,extractionReady?prepared.analysis.entities:[]),relations=this.candidateRelations(prepared.text,extractionReady?prepared.analysis.relations:[],entities);
    return{source_kind:sourceKind,source_key:observationId,source_revision_hash:hashJson(JSON.parse(prepared.text)),pipeline_fingerprint:this.fingerprintFromHealth(health),nlp_protocol_version:NLP_PROTOCOL_VERSION,
      python_version:health.python,spacy_version:health.spacy,model_name:health.model,model_version:health.model_version,rules_version:health.rules,patterns_schema_version:health.patterns_schema_version,
      patterns_digest:health.patterns_digest,extraction_ready:extractionReady,
      source_text:prepared.text,entities,relations,links:[],status:'proposed' as const};
  }

  private backfillObservation(sourceKind:'backfill_node'|'backfill_edge',sourceKey:string,revisionHash:string,prepared:{text:string;analysis:AnalyzeResponse}):CandidateObservationInput{
    const health=this.healthResponse!.health,pipelineFingerprint=this.fingerprintFromHealth(health),candidateKey=createHash('sha256').update(stableJson([sourceKind,sourceKey,revisionHash,pipelineFingerprint])).digest('hex');
    const extractionReady=health.patterns_ready&&health.pattern_count>0,entities=this.candidateEntities(candidateKey,prepared.text,extractionReady?prepared.analysis.entities:[]),relations=this.candidateRelations(prepared.text,extractionReady?prepared.analysis.relations:[],entities);
    return{source_kind:sourceKind,source_key:sourceKey,source_revision_hash:revisionHash,pipeline_fingerprint:pipelineFingerprint,nlp_protocol_version:NLP_PROTOCOL_VERSION,
      python_version:health.python,spacy_version:health.spacy,model_name:health.model,model_version:health.model_version,rules_version:health.rules,patterns_schema_version:health.patterns_schema_version,
      patterns_digest:health.patterns_digest,extraction_ready:extractionReady,
      source_text:prepared.text,entities,relations,links:[],status:'proposed'};
  }

  private fingerprintFromHealth(health:HealthResponse['health']):string{
    return createHash('sha256').update(stableJson({protocol:NLP_PROTOCOL_VERSION,healthProtocol:health.protocol,python:health.python,spacy:health.spacy,model:health.model,modelVersion:health.model_version,rules:health.rules,patternsSchemaVersion:health.patterns_schema_version,patternsDigest:health.patterns_digest,analyzer:NLP_ANALYZER_VERSION})).digest('hex');
  }

  private candidateEntities(observationId:string,text:string,entities:NlpEntity[]){
    const codepoints=Array.from(text);
    return entities.map(entity=>{
      if(!Number.isSafeInteger(entity.start)||!Number.isSafeInteger(entity.end)||entity.start<0||entity.end<=entity.start||entity.end>codepoints.length||codepoints.slice(entity.start,entity.end).join('')!==entity.text)throw new Error(NLP_GENERIC_ERROR);
      const id=createHash('sha256').update(stableJson([observationId,entity.label,entity.rule_id,entity.start,entity.end,entity.text])).digest('hex');
      return{id,label:entity.label,rule_id:entity.rule_id,text:entity.text,normalized:entity.normalized,start:entity.start,end:entity.end};
    });
  }

  private candidateRelations(text:string,relations:NlpRelation[],entities:Array<{id:string}>){
    const codepoints=Array.from(text);
    return relations.map(relation=>{
      if(!Number.isSafeInteger(relation.from_index)||!Number.isSafeInteger(relation.to_index)||!entities[relation.from_index]||!entities[relation.to_index])throw new Error(NLP_GENERIC_ERROR);
      const evidence=relation.evidence;
      if(!Number.isSafeInteger(evidence.start)||!Number.isSafeInteger(evidence.end)||evidence.start<0||evidence.end<=evidence.start||evidence.end>codepoints.length||codepoints.slice(evidence.start,evidence.end).join('')!==evidence.text)throw new Error(NLP_GENERIC_ERROR);
      return{type:relation.type,rule_id:relation.rule_id,from_candidate_id:entities[relation.from_index]!.id,to_candidate_id:entities[relation.to_index]!.id,evidence:{...evidence}};
    });
  }

  private yamlPreparationKey(projectionVersion:string):string{
    if(!/^[a-z0-9._-]{1,80}$/i.test(projectionVersion)||!this.healthResponse)throw new Error(NLP_GENERIC_ERROR);
    const health=this.healthResponse.health;
    return createHash('sha256').update(JSON.stringify({projectionVersion,protocol:NLP_PROTOCOL_VERSION,healthProtocol:health.protocol,python:health.python,spacy:health.spacy,model:health.model,modelVersion:health.model_version,rules:health.rules,patternsSchemaVersion:health.patterns_schema_version,patternsDigest:health.patterns_digest,analyzer:NLP_ANALYZER_VERSION})).digest('hex');
  }
}

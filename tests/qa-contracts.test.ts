import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  ConfidenceSchema,
  ContextPackSchema,
  CoverageReportSchema,
  DecisionSchema,
  QaBehaviorImpactSignalSchema,
  QaChangedCodeAnalysisSchema,
  QaChangedCodeRequestSchema,
  QaChangedCodeResultSchema,
  QaChangedCodeSourceResultSchema,
  QaDiffEvidenceStatusSchema,
  QaDiffExclusionSchema,
  QaDiffFileStatusSchema,
  QaDiffFileInputSchema,
  QaDiffFileSchema,
  QaDiffHunkSchema,
  QaDiffHunkInputSchema,
  QaDiffImpactCategorySchema,
  QaDiffLineRangeSchema,
  QaDiffMissingEvidenceCodeSchema,
  QaDiffSignalSourceSchema,
  QaDiffTruncationReasonSchema,
  QaDiffTruncationReportSchema,
  QaChangedCodeProviderFileSchema,
  EmbeddingRequestSchema,
  EmbeddingResultSchema,
  EvidenceChunkSchema,
  ExecutionHandoffManifestSchema,
  ExecutionReferenceSchema,
  McpCancelRequestSchema,
  McpCancelResponseSchema,
  McpQaCancelRequestSchema,
  McpQaCancelResponseSchema,
  McpQaErrorSchema,
  McpQaExecutionRecordRequestSchema,
  McpQaExecutionRecordResponseSchema,
  McpQaExecutionStartRequestSchema,
  McpQaExecutionStartResponseSchema,
  McpQaResultRequestSchema,
  McpQaResultResponseSchema,
  McpQaReviewRequestSchema,
  McpQaReviewResponseSchema,
  McpQaStartRequestSchema,
  McpQaStartResponseSchema,
  McpQaStatusRequestSchema,
  McpQaStatusResponseSchema,
  McpResultRequestSchema,
  McpResultResponseSchema,
  McpStartRequestSchema,
  McpStartResponseSchema,
  McpStatusRequestSchema,
  McpStatusResponseSchema,
  ProvenanceSchema,
  GenerationOutputSchema,
  QaGenerationDiagnosticSchema,
  QaTokenUsageSchema,
  QaContractValidationError,
  QaExecutionStatusSchema,
  QaFailureSchema,
  QaGenerationStatusSchema,
  QaProjectIdentitySchema,
  QaRetrievalFallbackReasonSchema,
  QaRetrievalMetadataSchema,
  QaRetrievalStrategySchema,
  QaRunLifecycleSchema,
  QaRunRequestSchema,
  QaRunResultSchema,
  QaRunStatusSchema,
  QaScenarioRevisionSchema,
  QaSemanticCandidateSchema,
  QaSourceTypeSchema,
  RequirementSchema,
  ScenarioSchema,
  ScenarioStepKeywordSchema,
  ScenarioTestTypeSchema,
  SourceRefSchema,
  RerankingRequestSchema,
  RerankingResultSchema,
  validateExecutionHandoff,
  validateQaChangedCodeResult,
  validateReviewDecision,
  type QaEngineProviders,
  type QaPortResult,
  type Scenario,
} from '../src/qa/contracts/index.js';
import {qaContractFixtureContext, qaContractFixtureExecutionHandoff, qaContractFixtureScenarios, qaContractFixtures} from './fixtures/qa-contracts.js';

const schemaRegistry = {
  QaProjectIdentitySchema, QaSourceTypeSchema, QaRetrievalStrategySchema, QaRetrievalFallbackReasonSchema, SourceRefSchema, ConfidenceSchema, ProvenanceSchema, EvidenceChunkSchema,
  QaDiffFileStatusSchema, QaDiffLineRangeSchema, QaDiffImpactCategorySchema, QaDiffSignalSourceSchema, QaDiffEvidenceStatusSchema,
  QaDiffMissingEvidenceCodeSchema, QaDiffTruncationReasonSchema, QaDiffTruncationReportSchema, QaDiffHunkInputSchema,
  QaDiffFileInputSchema, QaDiffHunkSchema, QaDiffFileSchema, QaBehaviorImpactSignalSchema, QaDiffExclusionSchema,
  QaChangedCodeAnalysisSchema, QaChangedCodeRequestSchema, QaChangedCodeProviderFileSchema, QaChangedCodeSourceResultSchema, QaChangedCodeResultSchema,
  QaSemanticCandidateSchema, QaRetrievalMetadataSchema, EmbeddingRequestSchema, EmbeddingResultSchema, RerankingRequestSchema, RerankingResultSchema,
  RequirementSchema, ContextPackSchema, QaScenarioRevisionSchema, DecisionSchema, ScenarioSchema,
  ScenarioStepKeywordSchema, ScenarioTestTypeSchema,
  CoverageReportSchema, QaFailureSchema, QaRunStatusSchema, QaGenerationStatusSchema,
  QaGenerationDiagnosticSchema, QaTokenUsageSchema, GenerationOutputSchema,
  QaExecutionStatusSchema, QaRunLifecycleSchema, QaRunRequestSchema, QaRunResultSchema,
  ExecutionReferenceSchema, ExecutionHandoffManifestSchema, McpStartRequestSchema, McpStartResponseSchema,
  McpStatusRequestSchema, McpStatusResponseSchema, McpResultRequestSchema, McpResultResponseSchema,
  McpCancelRequestSchema, McpCancelResponseSchema,
  McpQaErrorSchema,
  McpQaStartRequestSchema, McpQaStartResponseSchema,
  McpQaStatusRequestSchema, McpQaStatusResponseSchema,
  McpQaResultRequestSchema, McpQaResultResponseSchema,
  McpQaCancelRequestSchema, McpQaCancelResponseSchema,
  McpQaReviewRequestSchema, McpQaReviewResponseSchema,
  McpQaExecutionStartRequestSchema, McpQaExecutionStartResponseSchema,
  McpQaExecutionRecordRequestSchema, McpQaExecutionRecordResponseSchema,
};

test('published QA v1 fixtures exercise every exported wire schema',()=>{
  assert.deepEqual(Object.keys(qaContractFixtures).sort(),Object.keys(schemaRegistry).sort(),'fixture coverage tracks the exported contract surface');
  for(const [name,schema] of Object.entries(schemaRegistry) as [keyof typeof schemaRegistry,(typeof schemaRegistry)[keyof typeof schemaRegistry]][]){
    const fixture=qaContractFixtures[name];
    assert.equal(schema.safeParse(fixture.valid).success,true,`${name} valid fixture must parse`);
    assert.equal(schema.safeParse(fixture.invalid).success,false,`${name} invalid fixture must be rejected`);
  }
});

test('QA start accepts an optional bounded Azure DevOps work item ID while legacy persisted requests remain valid',()=>{
  const startFixture=qaContractFixtures.McpQaStartRequestSchema.valid as Record<string,unknown>;
  const runFixture=qaContractFixtures.QaRunRequestSchema.valid as Record<string,unknown>;
  assert.equal(McpQaStartRequestSchema.safeParse({ ...startFixture, azure_devops_work_item_id: 12345 }).success,true);
  assert.equal(McpQaStartRequestSchema.safeParse({ ...startFixture, azure_devops_work_item_id: 0 }).success,false);
  assert.equal(McpQaStartRequestSchema.safeParse({ ...startFixture, azure_devops_work_item_id: 2_147_483_648 }).success,false);
  assert.equal(McpQaStartRequestSchema.safeParse({ ...startFixture, azure_devops_work_item_id: 1.5 }).success,false);
  const legacyRun=QaRunRequestSchema.parse(runFixture);
  assert.equal('azure_devops_work_item_id' in legacyRun,false);
  const newRun=QaRunRequestSchema.parse({ ...runFixture, azure_devops_work_item_id: 12345 });
  assert.equal(newRun.azure_devops_work_item_id,12345);
});

test('scenario detail pages carry a revision and full same-project scenarios while legacy result shapes remain valid',()=>{
  const base=qaContractFixtures.McpQaResultResponseSchema.valid as any;
  assert.equal(McpQaResultResponseSchema.safeParse(base).success,true,'existing compact summary response remains unchanged');
  assert.equal(McpQaResultRequestSchema.safeParse({contract_version:1,project:qaContractFixtures.QaProjectIdentitySchema.valid,run_id:'qa-run-1',section:'scenarios',limit:1}).success,true,'existing scenario-summary requests remain valid');
  assert.equal(McpQaResultRequestSchema.safeParse({contract_version:1,project:qaContractFixtures.QaProjectIdentitySchema.valid,run_id:'qa-run-1',section:'scenario_details',limit:25}).success,true);

  const scenario=qaContractFixtures.ScenarioSchema.valid as Scenario;
  const page={...base,section:'scenario_details',scenario_set_revision:'set:7',scenario_details:[scenario],next_cursor:'opaque-next'};
  assert.equal(McpQaResultResponseSchema.safeParse(page).success,true);
  assert.equal(McpQaResultResponseSchema.safeParse({...page,scenario_set_revision:undefined}).success,false,'details without the current scenario-set revision fail closed');
  assert.equal(McpQaResultResponseSchema.safeParse({...page,scenario_details:[]}).success,false,'empty detail pages are not accepted');
  assert.equal(McpQaResultResponseSchema.safeParse({...page,scenario_details:[{...scenario,project:{...scenario.project,environment_id:'production'}}]}).success,false,'cross-environment scenarios are rejected');
  assert.equal(McpQaResultResponseSchema.safeParse({...page,scenarios:[{scenario_id:scenario.scenario_id,revision:scenario.revision,title:scenario.title,summary:'duplicate representation',confidence:scenario.confidence}]}).success,false,'a detail page cannot mix summary and full scenario records');
  assert.equal(McpQaResultResponseSchema.safeParse({...page,scenario_details:Array.from({length:26},(_,index)=>({...scenario,scenario_id:`scenario-${index}`}))}).success,false,'pages stay within the 25-item maximum');
});

test('source refs preserve stable identity, immutable revision, and all four source categories',()=>{
  for(const source_type of ['requirement','implementation','documentation','observed_evidence']){
    assert.equal(SourceRefSchema.safeParse({source_id:'source-1',source_type,revision:'immutable:42'}).success,true);
  }
  for(const invalid of [
    {source_id:'../../private',source_type:'implementation',revision:'rev-1'},
    {source_id:'source-1',source_type:'implementation',revision:''},
    {source_id:'source-1',source_type:'browser',revision:'rev-1'},
  ]) assert.equal(SourceRefSchema.safeParse(invalid).success,false);
  assert.equal(EvidenceChunkSchema.safeParse({...qaContractFixtures.EvidenceChunkSchema.valid,confidence:0}).success,true);
  assert.equal(EvidenceChunkSchema.safeParse({...qaContractFixtures.EvidenceChunkSchema.valid,confidence:1}).success,true);
});

test('structured diff contracts retain rename, deletion, missing evidence and advisory signal metadata',()=>{
  const analysis=QaChangedCodeAnalysisSchema.parse(qaContractFixtures.QaChangedCodeAnalysisSchema.valid);
  assert.equal(analysis.contract_version,1);
  assert.equal(analysis.files[0]?.hunks[0]?.old_range?.start,10);
  assert.equal(analysis.signals[0]?.advisory,true);
  assert.equal(analysis.signals[0]?.hunk_id,analysis.files[0]?.hunks[0]?.hunk_id);

  const missingHunk={
    hunk_id:'hunk-binary',path:'assets/logo.png',status:'deleted',revision_id:'rev-1',old_range:{start:1,count:1},new_range:null,
    added_content:'',removed_content:'',is_binary:true,content_truncated:false,missing_evidence_code:'binary_file',missing_evidence_reason:'binary_file',
  };
  assert.equal(QaDiffHunkSchema.safeParse(missingHunk).success,true);
  const missingSignal={
    signal_id:'signal-binary',advisory:true,category:'security',summary:'Binary change may affect security behavior.',source:'path',
    hunk_id:'hunk-binary',evidence_status:'missing',missing_evidence_code:'binary_file',missing_evidence_reason:'binary_file',confidence:0.8,
  };
  assert.equal(QaBehaviorImpactSignalSchema.safeParse(missingSignal).success,true);
  assert.equal(QaDiffHunkSchema.safeParse({...missingHunk,missing_evidence_code:undefined}).success,false);
  assert.equal(QaBehaviorImpactSignalSchema.safeParse({...missingSignal,advisory:false}).success,false);

  const renamed={
    path:'src/new-auth.ts',old_path:'src/old-auth.ts',status:'renamed',revision_id:'rev-2',is_binary:false,
    hunks:[{...missingHunk,hunk_id:'hunk-rename',path:'src/new-auth.ts',old_path:'src/old-auth.ts',status:'renamed',revision_id:'rev-2',is_binary:false,evidence_id:'evidence-rename',missing_evidence_code:undefined,missing_evidence_reason:undefined}],
  };
  assert.equal(QaDiffFileSchema.safeParse(renamed).success,true);
  assert.equal(QaDiffFileInputSchema.safeParse({...renamed,hunks:[{added_content:'newToken();'}]}).success,true);
  const validInput=qaContractFixtures.QaDiffFileInputSchema.valid;
  assert.equal(QaDiffFileInputSchema.safeParse({...validInput,missing_evidence_code:'binary_file'}).success,false);
  assert.equal(QaDiffFileInputSchema.safeParse({...validInput,truncation_reasons:['provider_error','provider_error']}).success,false);
});

test('changed-code provider handoff is project-scoped, versioned, and rejects mismatched identities',()=>{
  const request=QaChangedCodeRequestSchema.parse(qaContractFixtures.QaChangedCodeRequestSchema.valid);
  const result=QaChangedCodeResultSchema.parse(qaContractFixtures.QaChangedCodeResultSchema.valid);
  assert.deepEqual(result.project,request.project);
  assert.deepEqual(validateQaChangedCodeResult(request,result),result);
  assert.equal(result.sources[0]?.source_ref.source_type,'implementation');
  assert.equal(QaChangedCodeSourceResultSchema.safeParse({
    source_ref:{source_id:'github-pr-18',source_type:'implementation',revision:'f'.repeat(40)},
    status:'missing',files:[],missing_evidence_code:'provider_unavailable',missing_evidence_reason:'Diff endpoint unavailable.',
  }).success,true);
  assert.equal(QaChangedCodeRequestSchema.safeParse({...request,project:{project_id:'storefront',environment_id:''}}).success,false);
  assert.equal(QaChangedCodeRequestSchema.safeParse({...request,source_refs:[{...request.source_refs[0],source_type:'requirement'}]}).success,false);
  assert.throws(
    ()=>validateQaChangedCodeResult(request,{...result,project:{...result.project,environment_id:'production'}}),
    (error:unknown)=>error instanceof QaContractValidationError&&error.code==='environment_mismatch',
  );
  assert.throws(
    ()=>validateQaChangedCodeResult(request,{
      ...result,
      sources:[{
        source_ref:{...result.sources[0]!.source_ref,source_id:'github-pr-other'},
        status:'missing',files:[],missing_evidence_code:'provider_unavailable',missing_evidence_reason:'Provider did not return the requested source.',
      }],
    }),
    (error:unknown)=>error instanceof QaContractValidationError&&error.code==='invalid_reference',
  );
});

test('confidence, provenance, source roles, requirement criteria and coverage math reject invalid data',()=>{
  assert.equal(ConfidenceSchema.safeParse(-0.01).success,false);
  assert.equal(ConfidenceSchema.safeParse(1.01).success,false);
  const evidence=qaContractFixtures.EvidenceChunkSchema.valid as any;
  assert.equal(EvidenceChunkSchema.safeParse({...evidence,source_ref:{...evidence.source_ref,source_type:'documentation'}}).success,false);
  const requirement=qaContractFixtures.RequirementSchema.valid as any;
  assert.equal(RequirementSchema.safeParse({...requirement,source_refs:[]}).success,false);
  assert.equal(CoverageReportSchema.safeParse({total_requirements:2,covered_requirement_ids:['r1'],uncovered_requirement_ids:['r1'],coverage_percent:50}).success,false);
  assert.equal(CoverageReportSchema.safeParse({total_requirements:2,covered_requirement_ids:['r1'],uncovered_requirement_ids:[],coverage_percent:50}).success,false);
  const legacyScenario={...(qaContractFixtures.ScenarioSchema.valid as any),steps:[{...(qaContractFixtures.ScenarioSchema.valid as any).steps[0]}]};
  delete legacyScenario.steps[0].keyword;
  delete legacyScenario.tags;
  delete legacyScenario.test_type;
  delete legacyScenario.evidence_ids;
  delete legacyScenario.assumptions;
  delete legacyScenario.setup_needs;
  delete legacyScenario.cleanup_needs;
  assert.equal(ScenarioSchema.safeParse(legacyScenario).success,true,'legacy scenarios remain valid when QA-15 metadata is absent');
});

test('run lifecycle separates generation from execution and enforces legal transitions',()=>{
  const allowed=[
    ['generating','generating','not_started'],
    ['awaiting_review','awaiting_review','not_started'],
    ['revising','revising','not_started'],
    ['rejected','rejected','not_started'],
    ['approved_for_execution','approved_for_execution','not_started'],
    ['executing','approved_for_execution','executing'],
    ['completed','approved_for_execution','completed'],
    ['partial','approved_for_execution','partial'],
    ['blocked','approved_for_execution','blocked'],
    ['cancelled','approved_for_execution','cancelled'],
    ['blocked','blocked','not_started'],
    ['cancelled','cancelled','not_started'],
  ];
  for(const [status,generation_status,execution_status] of allowed){
    assert.equal(QaRunLifecycleSchema.safeParse({status,generation_status,execution_status}).success,true,`${status} is represented`);
  }
  assert.equal(QaRunLifecycleSchema.safeParse({status:'executing',generation_status:'awaiting_review',execution_status:'executing'}).success,false);
  assert.equal(QaRunLifecycleSchema.safeParse({status:'completed',generation_status:'approved_for_execution',execution_status:'partial'}).success,false);
  for(const status of ['awaiting_review','revising','rejected','approved_for_execution','executing','completed','partial','blocked','cancelled']){
    assert.equal(QaRunStatusSchema.safeParse(status).success,true);
  }
  assert.equal(QaGenerationStatusSchema.safeParse('executing').success,false);
  assert.equal(QaExecutionStatusSchema.safeParse('awaiting_review').success,false);
});

test('review validation accepts partial approval and targeted revision, and rejects stale, unknown, or foreign targets',()=>{
  const context=qaContractFixtureContext;
  const partial=validateReviewDecision(qaContractFixtureScenarios.partialApproval,context);
  assert.equal(partial.decision,'approve_and_execute');
  assert.deepEqual(partial.selected_scenario_ids,['scenario-search'],'approval may select a subset of generated scenarios');
  const revision=validateReviewDecision(qaContractFixtureScenarios.targetedRevision,context);
  assert.equal(revision.decision,'request_changes');
  assert.deepEqual(revision.feedback.map(item=>item.scenario_id),['scenario-checkout']);
  assert.equal(revision.host_authorization,undefined);
  const rejection=validateReviewDecision(qaContractFixtureScenarios.rejection,context);
  assert.equal(rejection.decision,'reject');
  assert.equal(rejection.host_authorization,undefined);

  const stale={...qaContractFixtureScenarios.partialApproval,scenario_revisions:[{scenario_id:'scenario-search',revision:2,content_hash:'c'.repeat(64)},{scenario_id:'scenario-checkout',revision:1,content_hash:'b'.repeat(64)}]};
  assert.throws(()=>validateReviewDecision(stale,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='stale_revision');
  const staleUnselected={...qaContractFixtureScenarios.partialApproval,scenario_revisions:[{scenario_id:'scenario-search',revision:3,content_hash:'a'.repeat(64)},{scenario_id:'scenario-checkout',revision:2,content_hash:'c'.repeat(64)}]};
  assert.throws(()=>validateReviewDecision(staleUnselected,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='stale_revision','the reviewed snapshot is checked even for scenarios outside a partial approval');
  const unknown={...qaContractFixtureScenarios.partialApproval,scenario_revisions:[{scenario_id:'scenario-missing',revision:1,content_hash:'c'.repeat(64)}],selected_scenario_ids:['scenario-missing']};
  assert.throws(()=>validateReviewDecision(unknown,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='invalid_scenario');
  const foreign={...qaContractFixtureScenarios.partialApproval,project:{project_id:'storefront',environment_id:'production'}};
  assert.throws(()=>validateReviewDecision(foreign,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='environment_mismatch');
  const wrongProject={...qaContractFixtureScenarios.partialApproval,project:{project_id:'another-project',environment_id:'staging'}};
  assert.throws(()=>validateReviewDecision(wrongProject,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='environment_mismatch');
  const wrongRun={...qaContractFixtureScenarios.partialApproval,generation_run_id:'qa-run-other'};
  assert.throws(()=>validateReviewDecision(wrongRun,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='run_mismatch');
  assert.equal(DecisionSchema.safeParse({...qaContractFixtureScenarios.targetedRevision,feedback:[]}).success,false,'revision requests need targeted feedback');
  assert.equal(DecisionSchema.safeParse({...qaContractFixtureScenarios.partialApproval,host_authorization:undefined}).success,false,'approval needs authenticated host authorization');
  assert.equal(DecisionSchema.safeParse({...qaContractFixtureScenarios.partialApproval,selected_scenario_ids:[]}).success,false,'review decisions require a non-empty scenario scope');
  assert.equal(DecisionSchema.safeParse({...qaContractFixtureScenarios.partialApproval,selected_scenario_ids:['scenario-search','scenario-search']}).success,false,'review decisions reject duplicate scenario scope');
});

test('execution handoff checks approved IDs, immutable revisions, environment and validated existing references',()=>{
  const context=qaContractFixtureContext;
  const valid=validateExecutionHandoff(qaContractFixtureExecutionHandoff,context);
  assert.equal(valid.target.environment_id,'staging');
  assert.equal(valid.validated_references[0]?.kind,'evidence');

  const stale={...qaContractFixtureExecutionHandoff,selected_scenario_revisions:[{scenario_id:'scenario-search',revision:2,content_hash:'c'.repeat(64)}],decision:{...qaContractFixtureScenarios.partialApproval,scenario_revisions:[{scenario_id:'scenario-search',revision:2,content_hash:'c'.repeat(64)}, {scenario_id:'scenario-checkout',revision:1,content_hash:'b'.repeat(64)}]}};
  assert.throws(()=>validateExecutionHandoff(stale,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='stale_revision');
  const unknown={...qaContractFixtureExecutionHandoff,selected_scenario_revisions:[{scenario_id:'scenario-unknown',revision:1,content_hash:'d'.repeat(64)}],decision:{...qaContractFixtureScenarios.partialApproval,scenario_revisions:[{scenario_id:'scenario-unknown',revision:1,content_hash:'d'.repeat(64)}],selected_scenario_ids:['scenario-unknown']}};
  assert.throws(()=>validateExecutionHandoff(unknown,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='invalid_scenario');
  const foreign={...qaContractFixtureExecutionHandoff,target:{project_id:'storefront',environment_id:'production'}};
  assert.equal(ExecutionHandoffManifestSchema.safeParse(foreign).success,false);
  const foreignReference={...qaContractFixtureExecutionHandoff,validated_references:[{...(qaContractFixtureExecutionHandoff.validated_references[0] as any),project:{project_id:'storefront',environment_id:'production'}}]};
  assert.equal(ExecutionHandoffManifestSchema.safeParse(foreignReference).success,false);
  const unknownReference={...qaContractFixtureExecutionHandoff,validated_references:[{...(qaContractFixtureExecutionHandoff.validated_references[0] as any),reference_id:'evidence-not-found'}]};
  assert.throws(()=>validateExecutionHandoff(unknownReference,context),(error:unknown)=>error instanceof QaContractValidationError&&error.code==='invalid_reference');
  const mismatch={...qaContractFixtureExecutionHandoff,decision:{...qaContractFixtureScenarios.partialApproval,selected_scenario_ids:['scenario-checkout']}};
  assert.equal(ExecutionHandoffManifestSchema.safeParse(mismatch).success,false);
});

test('MCP contracts carry project identity, lifecycle, idempotency, opaque cursors and bounded pages',()=>{
  const start=McpStartRequestSchema.parse(qaContractFixtures.McpStartRequestSchema.valid);
  assert.equal(start.request.project.environment_id,'staging');
  assert.equal(McpStartResponseSchema.safeParse(qaContractFixtures.McpStartResponseSchema.valid).success,true);
  const status=McpStatusRequestSchema.parse(qaContractFixtures.McpStatusRequestSchema.valid);
  assert.equal(status.cursor,'cursor-opaque-1','cursors are opaque tokens, not parsed offsets');
  assert.equal(McpStatusResponseSchema.safeParse(qaContractFixtures.McpStatusResponseSchema.valid).success,true);
  assert.equal(McpResultRequestSchema.safeParse({contract_version:1,project:{project_id:'storefront',environment_id:'staging'},run_id:'qa-run-1'}).success,true);
  assert.equal(McpResultRequestSchema.safeParse({contract_version:1,project:{project_id:'storefront',environment_id:'staging'},run_id:'qa-run-1',page_size:1000}).success,false);
  assert.equal(McpResultResponseSchema.safeParse(qaContractFixtures.McpResultResponseSchema.valid).success,true);
  assert.equal(McpCancelRequestSchema.safeParse(qaContractFixtures.McpCancelRequestSchema.valid).success,true);
  assert.equal(McpCancelResponseSchema.safeParse(qaContractFixtures.McpCancelResponseSchema.valid).success,true);
  const largeSummary={...qaContractFixtures.McpStatusResponseSchema.valid as any,summary:'s'.repeat(501)};
  assert.equal(McpStatusResponseSchema.safeParse(largeSummary).success,false);
});

test('provider ports accept dependency-injected fake providers without network access',async()=>{
  const requirement=RequirementSchema.parse(qaContractFixtures.RequirementSchema.valid);
  const context=ContextPackSchema.parse(qaContractFixtures.ContextPackSchema.valid);
  const scenario=ScenarioSchema.parse(qaContractFixtures.ScenarioSchema.valid) as Scenario;
  const decision=DecisionSchema.parse(qaContractFixtures.DecisionSchema.valid);
  const lifecycle=QaRunLifecycleSchema.parse(qaContractFixtures.QaRunLifecycleSchema.valid);
  const request=QaRunRequestSchema.parse(qaContractFixtures.QaRunRequestSchema.valid);
  const result=QaRunResultSchema.parse(qaContractFixtures.QaRunResultSchema.valid);
  const changedCodeResult=QaChangedCodeResultSchema.parse(qaContractFixtures.QaChangedCodeResultSchema.valid);
  let calls=0;
  const ok=<T>(value:T):QaPortResult<T>=>({ok:true,value});
  const providers:QaEngineProviders={
    jira:{getRequirements:async()=>{calls++;return ok([requirement]);}},
    pull_request:{getSourceRefs:async()=>{calls++;return ok([]);}},
    changed_code:{getChangedCode:async input=>{calls++;assert.equal(input.project.project_id,'storefront');return ok(validateQaChangedCodeResult(input,changedCodeResult));}},
    retrieval:{retrieve:async()=>{calls++;return ok(context);}},
    decision:{review:async()=>{calls++;return ok(decision);}},
    generation:{generate:async()=>{calls++;return ok({scenario_set_revision:'set:7',scenarios:[scenario],coverage:context.requirements.length?CoverageReportSchema.parse({total_requirements:2,covered_requirement_ids:['req-search'],uncovered_requirement_ids:['req-checkout'],coverage_percent:50}):CoverageReportSchema.parse({total_requirements:0,covered_requirement_ids:[],uncovered_requirement_ids:[],coverage_percent:0})});}},
    execution:{execute:async()=>{calls++;return ok({status:'completed',summary:'Finished.',assertion_count:1,passed_assertion_count:1});},getStatus:async()=>{calls++;return ok(lifecycle);},cancel:async()=>{calls++;return ok(lifecycle);}},
    reporting:{report:async()=>{calls++;return ok(null);}},
  };
  assert.deepEqual((await providers.jira.getRequirements({project:request.project,requirement_ids:request.requirement_ids})).ok,true);
  assert.equal((await providers.pull_request.getSourceRefs({project:request.project,pull_request_id:'18'})).ok,true);
  assert.equal((await providers.changed_code!.getChangedCode(QaChangedCodeRequestSchema.parse(qaContractFixtures.QaChangedCodeRequestSchema.valid))).ok,true);
  assert.equal((await providers.retrieval.retrieve({project:request.project,requirements:[requirement],source_refs:[]})).ok,true);
  assert.equal((await providers.decision.review({project:request.project,generation_run_id:'qa-run-1',scenario_set_revision:'set:7',scenarios:[scenario]})).ok,true);
  assert.equal((await providers.generation.generate({request,context})).ok,true);
  assert.equal((await providers.execution.execute(qaContractFixtureExecutionHandoff as any)).ok,true);
  assert.equal((await providers.execution.getStatus({project:request.project,run_id:'qa-run-1'})).ok,true);
  assert.equal((await providers.execution.cancel({project:request.project,run_id:'qa-run-1',idempotency_key:'cancel-1'})).ok,true);
  assert.equal((await providers.reporting.report({result:result as any})).ok,true);
  assert.equal(calls,10);
});

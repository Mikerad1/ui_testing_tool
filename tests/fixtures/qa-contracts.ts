const project = { project_id: 'storefront', environment_id: 'staging' };
const requirementRef = { source_id: 'jira-REQ-1', source_type: 'requirement', revision: 'jira:42', locator: 'REQ-1' };
const implementationRef = { source_id: 'github-pr-18', source_type: 'implementation', revision: 'f'.repeat(40), locator: 'pull/18' };
const evidenceRef = { source_id: 'browser-observation-3', source_type: 'observed_evidence', revision: 'run:qa-1', locator: 'assertion:assertion-1' };
const provenance = { method: 'direct_observation', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: [evidenceRef] };
const derivedProvenance = { method: 'derived', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: [requirementRef, implementationRef, evidenceRef] };
const evidence = { evidence_id: 'evidence-1', source_ref: evidenceRef, content: 'The search results page shows one matching item.', confidence: 0.95, provenance };
const requirements = [
  { requirement_id: 'req-search', revision: 'jira:42', title: 'Search results', description: 'Search returns matching records.', acceptance_criteria: ['A matching record appears.'], source_refs: [requirementRef] },
  { requirement_id: 'req-checkout', revision: 'jira:43', title: 'Checkout', description: 'A customer can complete checkout.', acceptance_criteria: ['A confirmation is shown.'], source_refs: [requirementRef] },
];
const scenario = {
  scenario_id: 'scenario-search', revision: 3, content_hash: 'a'.repeat(64), project,
  title: 'Search for a matching record', description: 'Verify a basic successful search.', requirement_ids: ['req-search'],
  source_refs: [requirementRef, implementationRef],
  steps: [{ step_id: 'enter-query', keyword: 'when', instruction: 'Enter a known query and submit it.', requirement_ids: ['req-search'] }],
  tags: ['@positive', 'search'], test_type: 'positive', evidence_ids: [evidence.evidence_id],
  assumptions: ['A searchable record exists.'], setup_needs: ['Seed the search fixture.'], cleanup_needs: ['Remove the search fixture.'],
  confidence: 0.9, provenance: { method: 'derived', recorded_at: '2026-12-03T12:00:00.000Z', source_refs: [requirementRef, implementationRef] },
};
const otherScenarioRevision = { scenario_id: 'scenario-checkout', revision: 1, content_hash: 'b'.repeat(64) };
const scenarioRevision = { scenario_id: scenario.scenario_id, revision: scenario.revision, content_hash: scenario.content_hash };
const decision = {
  decision_id: 'decision-1', project, generation_run_id: 'qa-run-1', scenario_set_revision: 'set:7',
  scenario_revisions: [scenarioRevision, otherScenarioRevision], selected_scenario_ids: ['scenario-search'],
  decision: 'approve_and_execute', feedback: [], rationale: 'The selected scenario is ready to run.', confidence: 0.98,
  provenance: { method: 'human_authored', recorded_at: '2026-12-03T12:05:00.000Z', source_refs: [requirementRef] },
  idempotency_key: 'decision-key-1', decided_at: '2026-12-03T12:05:00.000Z',
  host_authorization: { source: 'authenticated_host', explicit_human_approval: true, authorization_id: 'host-approval-1', authorized_at: '2026-12-03T12:05:00.000Z' },
};
const coverage = { total_requirements: 2, covered_requirement_ids: ['req-search'], uncovered_requirement_ids: ['req-checkout'], coverage_percent: 50 };
const lifecycle = { status: 'awaiting_review', generation_status: 'awaiting_review', execution_status: 'not_started' };
const request = {
  contract_version: 1, project, requirement_ids: ['req-search', 'req-checkout'], source_refs: [requirementRef, implementationRef],
  requested_by: 'user-1', requested_at: '2026-12-03T12:00:00.000Z', idempotency_key: 'request-key-1',
  limits: { max_scenarios: 20, max_evidence_chunks: 30 },
};
const validatedReference = {
  kind: 'evidence', reference_id: 'evidence-1', project, revision: 'run:qa-1', validated_at: '2026-12-03T12:04:00.000Z', validated_by: 'provider-1',
};
const handoff = {
  contract_version: 1, run_id: 'qa-run-1', project, target: project, idempotency_key: 'execute-key-1',
  scenario_set_revision: 'set:7', selected_scenario_revisions: [scenarioRevision], decision,
  validated_references: [validatedReference], created_at: '2026-12-03T12:06:00.000Z',
};

/**
 * Named wire examples shared by contract tests and independent provider implementers.
 * Every exported Zod contract schema has one valid and one invalid fixture here.
 */
export const qaContractFixtures = {
  QaProjectIdentitySchema: { valid: project, invalid: { ...project, environment_id: '../prod' } },
  QaSourceTypeSchema: { valid: 'requirement', invalid: 'source_code' },
  QaRetrievalStrategySchema: { valid: 'semantic', invalid: 'vector' },
  QaRetrievalFallbackReasonSchema: { valid: 'embedding_timeout', invalid: 'timeout' },
  SourceRefSchema: { valid: requirementRef, invalid: { ...requirementRef, revision: '' } },
  ConfidenceSchema: { valid: 0.95, invalid: 1.01 },
  ProvenanceSchema: { valid: provenance, invalid: { ...provenance, recorded_at: 'yesterday' } },
  EvidenceChunkSchema: { valid: { ...evidence, mandatory: true, ranking_score: 0.8 }, invalid: { ...evidence, source_ref: requirementRef } },
  QaSemanticCandidateSchema: { valid: { candidate_id: evidence.evidence_id, content: evidence.content, mandatory: true, baseline_rank: 0 }, invalid: { candidate_id: evidence.evidence_id, content: evidence.content, baseline_rank: -1 } },
  QaRetrievalMetadataSchema: { valid: { strategy: 'semantic', model_revision: 'bge-small:v1' }, invalid: { strategy: 'semantic' } },
  EmbeddingRequestSchema: { valid: { project, model_revision: 'bge-small:v1', texts: ['search results'] }, invalid: { project, model_revision: 'bge-small:v1', texts: [] } },
  EmbeddingResultSchema: { valid: { model_revision: 'bge-small:v1', vectors: [[1, 0], [0, 1]] }, invalid: { model_revision: 'bge-small:v1', vectors: [[1], [0, 1]] } },
  RerankingRequestSchema: { valid: { project, model_revision: 'bge-reranker:v1', query: 'search results', candidates: [{ candidate_id: evidence.evidence_id, content: evidence.content, baseline_rank: 0 }] }, invalid: { project, model_revision: 'bge-reranker:v1', query: 'search results', candidates: [] } },
  RerankingResultSchema: { valid: { model_revision: 'bge-reranker:v1', scores: [{ candidate_id: evidence.evidence_id, score: 0.8 }] }, invalid: { model_revision: 'bge-reranker:v1', scores: [{ candidate_id: evidence.evidence_id, score: Number.NaN }] } },
  RequirementSchema: { valid: requirements[0], invalid: { ...requirements[0], acceptance_criteria: [] } },
  ContextPackSchema: {
    valid: { project, created_at: '2026-12-03T12:00:00.000Z', requirements, evidence: [evidence], source_refs: [requirementRef, implementationRef], confidence: 0.9, provenance: derivedProvenance },
    invalid: { project, created_at: '2026-12-03T12:00:00.000Z', requirements: [requirements[0], requirements[0]], evidence: [evidence], source_refs: [], confidence: 0.9, provenance: derivedProvenance },
  },
  QaScenarioRevisionSchema: { valid: scenarioRevision, invalid: { ...scenarioRevision, revision: 0 } },
  DecisionSchema: { valid: decision, invalid: { ...decision, selected_scenario_ids: ['missing-scenario'] } },
  ScenarioSchema: { valid: scenario, invalid: { ...scenario, steps: [{ ...scenario.steps[0], requirement_ids: ['missing-requirement'] }] } },
  ScenarioStepKeywordSchema: { valid: 'given', invalid: 'setup' },
  ScenarioTestTypeSchema: { valid: 'positive', invalid: 'happy_path' },
  CoverageReportSchema: { valid: coverage, invalid: { ...coverage, coverage_percent: 75 } },
  QaGenerationDiagnosticSchema: { valid: { diagnostic_id: 'question-1', kind: 'question', message: 'Which behavior should apply?', requirement_ids: ['req-search'], evidence_ids: ['evidence-1'], source_refs: [requirementRef] }, invalid: { diagnostic_id: 'question-1', kind: 'question', message: 'Which behavior should apply?', requirement_ids: ['req-search', 'req-search'], evidence_ids: [], source_refs: [] } },
  QaTokenUsageSchema: { valid: { input_tokens: 120, output_tokens: 80 }, invalid: { output_tokens: -1 } },
  QaFailureSchema: { valid: { code: 'generation_failed', message: 'The requirements need clarification.', retryable: false, provider: 'generation', diagnostics: [{ diagnostic_id: 'question-1', kind: 'question', message: 'Which behavior should apply?', requirement_ids: ['req-search'], evidence_ids: ['evidence-1'], source_refs: [requirementRef] }] }, invalid: { code: 'secret_error', message: 'Provider is unavailable.', retryable: true } },
  QaRunStatusSchema: { valid: 'awaiting_review', invalid: 'waiting' },
  QaGenerationStatusSchema: { valid: 'awaiting_review', invalid: 'executing' },
  QaExecutionStatusSchema: { valid: 'not_started', invalid: 'awaiting_review' },
  QaRunLifecycleSchema: { valid: lifecycle, invalid: { ...lifecycle, status: 'executing' } },
  QaRunRequestSchema: { valid: request, invalid: { ...request, requirement_ids: ['req-search', 'req-search'] } },
  GenerationOutputSchema: { valid: { scenario_set_revision: 'set:7', scenarios: [scenario], coverage }, invalid: { scenario_set_revision: '', scenarios: [scenario], coverage } },
  QaRunResultSchema: {
    valid: { contract_version: 1, run_id: 'qa-run-1', project, idempotency_key: 'request-key-1', created_at: '2026-12-03T12:00:00.000Z', updated_at: '2026-12-03T12:05:00.000Z', lifecycle, summary: 'Generation is ready for review.', scenarios: [scenario], coverage },
    invalid: { contract_version: 1, run_id: 'qa-run-1', project, idempotency_key: 'request-key-1', created_at: '2026-12-03T12:00:00.000Z', updated_at: '2026-12-03T11:59:00.000Z', lifecycle, summary: 'Generation is ready for review.', scenarios: [scenario], coverage },
  },
  ExecutionReferenceSchema: { valid: validatedReference, invalid: { ...validatedReference, kind: 'browser_session' } },
  ExecutionHandoffManifestSchema: { valid: handoff, invalid: { ...handoff, target: { ...project, environment_id: 'production' } } },
  McpStartRequestSchema: { valid: { contract_version: 1, request }, invalid: { contract_version: 2, request } },
  McpStartResponseSchema: { valid: { contract_version: 1, project, run_id: 'qa-run-1', lifecycle: { status: 'generating', generation_status: 'generating', execution_status: 'not_started' }, created: true, summary: 'QA run accepted.' }, invalid: { contract_version: 1, project, run_id: 'qa-run-1', lifecycle, created: true, summary: 'x'.repeat(501) } },
  McpStatusRequestSchema: { valid: { contract_version: 1, project, run_id: 'qa-run-1', cursor: 'cursor-opaque-1' }, invalid: { contract_version: 1, project: { ...project, environment_id: '' }, run_id: 'qa-run-1' } },
  McpStatusResponseSchema: { valid: { contract_version: 1, project, run_id: 'qa-run-1', lifecycle, updated_at: '2026-12-03T12:05:00.000Z', summary: 'Awaiting review.', next_cursor: 'cursor-opaque-2' }, invalid: { contract_version: 1, project, run_id: 'qa-run-1', lifecycle, updated_at: 'not-a-date', summary: 'Awaiting review.' } },
  McpResultRequestSchema: { valid: { contract_version: 1, project, run_id: 'qa-run-1', page_size: 1, cursor: 'opaque-cursor' }, invalid: { contract_version: 1, project, run_id: 'qa-run-1', page_size: 26 } },
  McpResultResponseSchema: {
    valid: { contract_version: 1, project, run_id: 'qa-run-1', scenarios: [{ scenario_id: 'scenario-search', revision: 3, title: scenario.title, summary: 'Search succeeds.', confidence: 0.9 }], coverage: { total_requirements: 2, covered_count: 1, uncovered_count: 1, coverage_percent: 50 }, summary: 'One scenario is ready.', next_cursor: 'opaque-next' },
    invalid: { contract_version: 1, project, run_id: 'qa-run-1', scenarios: Array.from({ length: 26 }, (_, i) => ({ scenario_id: `scenario-${i}`, revision: 1, title: 'A scenario', summary: '', confidence: 0.5 })), coverage: { total_requirements: 0, covered_count: 0, uncovered_count: 0, coverage_percent: 0 }, summary: 'Too many scenarios.' },
  },
  McpCancelRequestSchema: { valid: { contract_version: 1, project, run_id: 'qa-run-1', idempotency_key: 'cancel-key-1', reason: 'Requested by caller.' }, invalid: { contract_version: 1, project, run_id: 'qa-run-1', idempotency_key: '' } },
  McpCancelResponseSchema: { valid: { contract_version: 1, project, run_id: 'qa-run-1', lifecycle: { status: 'cancelled', generation_status: 'cancelled', execution_status: 'not_started' }, accepted: true, summary: 'Cancellation accepted.' }, invalid: { contract_version: 1, project, run_id: 'qa-run-1', lifecycle, accepted: true, summary: 'x'.repeat(501) } },
} as const;

export const qaContractFixtureScenarios = {
  partialApproval: decision,
  targetedRevision: {
    ...decision,
    decision_id: 'decision-revision-1',
    decision: 'request_changes',
    selected_scenario_ids: ['scenario-checkout'],
    feedback: [{ scenario_id: 'scenario-checkout', requirement_id: 'req-checkout', comment: 'Add a failed payment case.' }],
    host_authorization: undefined,
  },
};

export const qaContractFixtureContext = {
  project,
  generation_run_id: 'qa-run-1',
  scenario_set_revision: 'set:7',
  scenarios: [scenario, {
    ...scenario,
    scenario_id: 'scenario-checkout',
    revision: 1,
    content_hash: 'b'.repeat(64),
    title: 'Complete checkout',
    requirement_ids: ['req-checkout'],
    steps: [{ step_id: 'submit-order', instruction: 'Complete a valid order.', requirement_ids: ['req-checkout'] }],
  }],
  known_references: [validatedReference],
};

export const qaContractFixtureExecutionHandoff = handoff;

import { z } from 'zod';

/** Version used by the public QA Engine payloads in this module. */
export const QA_CONTRACT_VERSION = 1 as const;

const stableIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const revisionSchema = z.string().min(1).max(256);
const idempotencyKeySchema = z.string().min(1).max(256);
export const AzureDevOpsWorkItemIdSchema = z.number().int().positive().max(2_147_483_647);
const boundedSummarySchema = z.string().max(500);
const timestampSchema = z.string().datetime({ offset: true });

export const QaProjectIdentitySchema = z.object({
  project_id: stableIdSchema,
  environment_id: stableIdSchema,
}).strict();
export type QaProjectIdentity = z.infer<typeof QaProjectIdentitySchema>;

export const QaSourceTypeSchema = z.enum(['requirement', 'implementation', 'documentation', 'observed_evidence']);
export type QaSourceType = z.infer<typeof QaSourceTypeSchema>;

export const SourceRefSchema = z.object({
  source_id: stableIdSchema,
  source_type: QaSourceTypeSchema,
  revision: revisionSchema,
  locator: z.string().min(1).max(2048).optional(),
}).strict();
export type SourceRef = z.infer<typeof SourceRefSchema>;
const implementationSourceRefSchema = SourceRefSchema.refine(value => value.source_type === 'implementation', 'Changed-code handoffs require implementation source refs');

export const ConfidenceSchema = z.number().min(0).max(1);

export const QaRetrievalStrategySchema = z.enum(['lexical', 'semantic']);
export type QaRetrievalStrategy = z.infer<typeof QaRetrievalStrategySchema>;

export const QaRetrievalFallbackReasonSchema = z.enum([
  'semantic_disabled', 'no_candidates', 'input_too_large',
  'embedding_unavailable', 'embedding_timeout', 'embedding_invalid_response',
  'reranker_unavailable', 'reranker_timeout', 'reranker_invalid_response',
  'semantic_provider_error',
]);
export type QaRetrievalFallbackReason = z.infer<typeof QaRetrievalFallbackReasonSchema>;

export const ProvenanceSchema = z.object({
  method: z.enum(['direct_observation', 'provider_record', 'derived', 'human_authored']),
  recorded_at: timestampSchema,
  source_refs: z.array(SourceRefSchema).max(100),
}).strict();
export type QaProvenance = z.infer<typeof ProvenanceSchema>;

const RetrievalWarningSchema = z.object({
  code: z.enum(['source_missing', 'source_unreadable']),
  message: z.string().min(1).max(500),
  source_ref: SourceRefSchema.optional(),
}).strict();
export type QaRetrievalWarning = z.infer<typeof RetrievalWarningSchema>;

export const EvidenceChunkSchema = z.object({
  evidence_id: stableIdSchema,
  source_ref: SourceRefSchema,
  content: z.string().max(20_000),
  confidence: ConfidenceSchema,
  provenance: ProvenanceSchema,
  mandatory: z.boolean().optional(),
  ranking_score: z.number().finite().optional(),
  score: z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  selection_reasons: z.array(z.string().min(1).max(128)).max(10).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.source_ref.source_type !== 'observed_evidence') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['source_ref', 'source_type'], message: 'Evidence chunks must cite observed_evidence sources' });
  }
});
export type EvidenceChunk = z.infer<typeof EvidenceChunkSchema>;

/** File change categories shared by changed-code providers and QA-10. */
export const QaDiffFileStatusSchema = z.enum(['added', 'modified', 'deleted', 'renamed', 'copied', 'type_changed']);
export type QaDiffFileStatus = z.infer<typeof QaDiffFileStatusSchema>;

export const QaDiffLineRangeSchema = z.object({
  start: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();
export type QaDiffLineRange = z.infer<typeof QaDiffLineRangeSchema>;

export const QaDiffImpactCategorySchema = z.enum(['ui', 'api', 'auth', 'validation', 'persistence', 'tests', 'config', 'security', 'unknown']);
export type QaDiffImpactCategory = z.infer<typeof QaDiffImpactCategorySchema>;

export const QaDiffSignalSourceSchema = z.enum(['path', 'content', 'language_parser']);
export type QaDiffSignalSource = z.infer<typeof QaDiffSignalSourceSchema>;

export const QaDiffEvidenceStatusSchema = z.enum(['available', 'missing']);
export type QaDiffEvidenceStatus = z.infer<typeof QaDiffEvidenceStatusSchema>;

/** Stable normalized codes; provider-specific detail can be retained separately. */
export const QaDiffMissingEvidenceCodeSchema = z.enum([
  'binary_file', 'missing_at_revision', 'patch_unavailable', 'provider_unavailable',
  'diff_budget_exceeded', 'explicitly_excluded', 'not_applicable',
]);
export type QaDiffMissingEvidenceCode = z.infer<typeof QaDiffMissingEvidenceCodeSchema>;

export const QaDiffTruncationReasonSchema = z.enum([
  'max_files', 'max_hunks', 'max_chunk_chars', 'max_total_chars', 'max_signals',
  'max_warnings',
  'provider_file_limit', 'provider_content_limit', 'provider_request_limit', 'provider_error',
]);
export type QaDiffTruncationReason = z.infer<typeof QaDiffTruncationReasonSchema>;

export const QaDiffTruncationReportSchema = z.object({
  truncated: z.boolean(),
  omitted_files: z.number().int().min(0).max(100_000),
  omitted_hunks: z.number().int().min(0).max(1_000_000),
  reasons: z.array(QaDiffTruncationReasonSchema).max(20),
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.reasons, ['reasons'], 'Truncation reasons must be unique', ctx);
  if (value.truncated !== (value.reasons.length > 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['truncated'], message: 'Truncation status must match the supplied reasons' });
  }
  if (value.omitted_files > 0 && !value.reasons.includes('max_files') && !value.reasons.includes('provider_file_limit')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reasons'], message: 'Omitted files require a file-limit reason' });
  }
  if (value.omitted_hunks > 0 && !value.reasons.includes('max_hunks') && !value.reasons.includes('provider_file_limit')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reasons'], message: 'Omitted hunks require a hunk-limit reason' });
  }
});
export type QaDiffTruncationReport = z.infer<typeof QaDiffTruncationReportSchema>;

const qaDiffReasonDetailSchema = z.string().min(1).max(1_024);

/** Normalized provider hunk. Providers may supply patch text or already-separated changes. */
export const QaDiffHunkInputSchema = z.object({
  hunk_header: z.string().min(1).max(1_000_000).optional(),
  old_range: QaDiffLineRangeSchema.optional(),
  new_range: QaDiffLineRangeSchema.optional(),
  added_content: z.string().min(1).max(1_000_000).optional(),
  removed_content: z.string().min(1).max(1_000_000).optional(),
  patch: z.string().min(1).max(1_000_000).optional(),
  content_truncated: z.boolean().optional(),
  missing_evidence_code: QaDiffMissingEvidenceCodeSchema.optional(),
  missing_evidence_reason: qaDiffReasonDetailSchema.optional(),
  truncation_reasons: z.array(QaDiffTruncationReasonSchema).max(20).optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.missing_evidence_code === undefined) !== (value.missing_evidence_reason === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['missing_evidence_reason'], message: 'Missing-evidence details must accompany a missing-evidence code' });
  }
  if (value.truncation_reasons) addDuplicateIssues(value.truncation_reasons, ['truncation_reasons'], 'Hunk truncation reasons must be unique', ctx);
});
export type QaDiffHunkInput = z.infer<typeof QaDiffHunkInputSchema>;

/** Normalized provider file input. The immutable revision is the source revision, not a branch name. */
const qaDiffFileInputBaseSchema = z.object({
  path: z.string().min(1).max(1024),
  old_path: z.string().min(1).max(1024).optional(),
  status: QaDiffFileStatusSchema,
  revision_id: revisionSchema,
  source_ref: SourceRefSchema.optional(),
  is_binary: z.boolean().optional(),
  content_truncated: z.boolean().optional(),
  missing_evidence_code: QaDiffMissingEvidenceCodeSchema.optional(),
  missing_evidence_reason: qaDiffReasonDetailSchema.optional(),
  truncation_reasons: z.array(QaDiffTruncationReasonSchema).max(20).optional(),
  hunks: z.array(QaDiffHunkInputSchema).max(10_000),
}).strict();

function addDiffFileInputIssues(value: z.infer<typeof qaDiffFileInputBaseSchema>, ctx: z.RefinementCtx): void {
  if ((value.missing_evidence_code === undefined) !== (value.missing_evidence_reason === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['missing_evidence_reason'], message: 'Missing-evidence details must accompany a missing-evidence code' });
  }
  if (value.truncation_reasons) addDuplicateIssues(value.truncation_reasons, ['truncation_reasons'], 'File truncation reasons must be unique', ctx);
}

export const QaDiffFileInputSchema = qaDiffFileInputBaseSchema.superRefine(addDiffFileInputIssues);
export type QaDiffFileInput = z.infer<typeof QaDiffFileInputSchema>;

/** QA-10's normalized hunk record. Paths, ranges and revisions stay structured fields. */
export const QaDiffHunkSchema = z.object({
  hunk_id: stableIdSchema,
  path: z.string().min(1).max(1024),
  old_path: z.string().min(1).max(1024).optional(),
  status: QaDiffFileStatusSchema,
  revision_id: revisionSchema,
  old_range: QaDiffLineRangeSchema.nullable(),
  new_range: QaDiffLineRangeSchema.nullable(),
  added_content: z.string().max(1_000_000),
  removed_content: z.string().max(1_000_000),
  is_binary: z.boolean(),
  content_truncated: z.boolean(),
  evidence_id: stableIdSchema.optional(),
  missing_evidence_code: QaDiffMissingEvidenceCodeSchema.optional(),
  missing_evidence_reason: qaDiffReasonDetailSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const hasEvidence = value.evidence_id !== undefined;
  const hasMissingCode = value.missing_evidence_code !== undefined;
  if (hasEvidence === hasMissingCode) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['evidence_id'], message: 'A hunk must have evidence or an explicit missing-evidence code' });
  }
  if (hasMissingCode !== (value.missing_evidence_reason !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['missing_evidence_reason'], message: 'Missing-evidence details must accompany a missing-evidence code' });
  }
});
export type QaDiffHunk = z.infer<typeof QaDiffHunkSchema>;

export const QaDiffFileSchema = z.object({
  path: z.string().min(1).max(1024),
  old_path: z.string().min(1).max(1024).optional(),
  status: QaDiffFileStatusSchema,
  revision_id: revisionSchema,
  source_ref: implementationSourceRefSchema.optional(),
  is_binary: z.boolean(),
  excluded_reason: qaDiffReasonDetailSchema.optional(),
  hunks: z.array(QaDiffHunkSchema).max(10_000),
}).strict().superRefine((value, ctx) => {
  if (value.source_ref && value.source_ref.revision !== value.revision_id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['source_ref', 'revision'], message: 'Changed file revision must match its source ref' });
  }
  value.hunks.forEach((hunk, index) => {
    if (hunk.path !== value.path || hunk.old_path !== value.old_path || hunk.status !== value.status || hunk.revision_id !== value.revision_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['hunks', index], message: 'Hunk file metadata must match its parent file' });
    }
  });
});
export type QaDiffFile = z.infer<typeof QaDiffFileSchema>;

export const QaBehaviorImpactSignalSchema = z.object({
  signal_id: stableIdSchema,
  advisory: z.literal(true),
  category: QaDiffImpactCategorySchema,
  summary: z.string().min(1).max(500),
  source: QaDiffSignalSourceSchema,
  hunk_id: stableIdSchema,
  evidence_status: QaDiffEvidenceStatusSchema,
  evidence_id: stableIdSchema.optional(),
  missing_evidence_code: QaDiffMissingEvidenceCodeSchema.optional(),
  missing_evidence_reason: qaDiffReasonDetailSchema.optional(),
  confidence: ConfidenceSchema,
}).strict().superRefine((value, ctx) => {
  if (value.evidence_status === 'available') {
    if (!value.evidence_id || value.missing_evidence_code || value.missing_evidence_reason) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['evidence_id'], message: 'Available signals must cite evidence and cannot carry a missing reason' });
    }
  } else if (value.evidence_id || !value.missing_evidence_code || !value.missing_evidence_reason) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['missing_evidence_code'], message: 'Missing signals require a reason and cannot cite available evidence' });
  }
});
export type QaBehaviorImpactSignal = z.infer<typeof QaBehaviorImpactSignalSchema>;

export const QaDiffExclusionSchema = z.object({
  path: z.string().min(1).max(1024),
  old_path: z.string().min(1).max(1024).optional(),
  status: QaDiffFileStatusSchema,
  reason: z.string().min(1).max(500),
}).strict();
export type QaDiffExclusion = z.infer<typeof QaDiffExclusionSchema>;

/** Shared QA-10 output contract; it contains evidence and advisory analysis only. */
export const QaChangedCodeAnalysisSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  files: z.array(QaDiffFileSchema).max(500),
  evidence_chunks: z.array(EvidenceChunkSchema).max(2_000),
  signals: z.array(QaBehaviorImpactSignalSchema).max(5_000),
  exclusions: z.array(QaDiffExclusionSchema).max(500),
  warnings: z.array(z.string().min(1).max(500)).max(5_000),
  truncation: QaDiffTruncationReportSchema,
}).strict().superRefine((value, ctx) => {
  const hunks = new Map<string, QaDiffHunk>();
  const evidence = new Map(value.evidence_chunks.map(item => [item.evidence_id, item]));
  addDuplicateIssues(value.evidence_chunks.map(item => item.evidence_id), ['evidence_chunks'], 'Evidence IDs must be unique', ctx);
  value.files.forEach((file, fileIndex) => file.hunks.forEach((hunk, hunkIndex) => {
    if (hunks.has(hunk.hunk_id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['files', fileIndex, 'hunks', hunkIndex, 'hunk_id'], message: 'Hunk IDs must be unique' });
    }
    hunks.set(hunk.hunk_id, hunk);
    if (hunk.evidence_id) {
      const chunk = evidence.get(hunk.evidence_id);
      if (!chunk) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['files', fileIndex, 'hunks', hunkIndex, 'evidence_id'], message: 'Hunk evidence ID must resolve to an evidence chunk' });
      else if (chunk.source_ref.revision !== hunk.revision_id) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['files', fileIndex, 'hunks', hunkIndex, 'revision_id'], message: 'Evidence and hunk revisions must match' });
      }
    }
  }));
  addDuplicateIssues(value.signals.map(item => item.signal_id), ['signals'], 'Signal IDs must be unique', ctx);
  value.signals.forEach((signal, index) => {
    const hunk = hunks.get(signal.hunk_id);
    if (!hunk) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signals', index, 'hunk_id'], message: 'Signals must reference a hunk in the analysis' });
      return;
    }
    if (signal.evidence_status === 'available' && signal.evidence_id !== hunk.evidence_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signals', index, 'evidence_id'], message: 'Signal evidence must match its hunk evidence' });
    }
    if (signal.evidence_status === 'missing' && signal.missing_evidence_code !== hunk.missing_evidence_code) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signals', index, 'missing_evidence_code'], message: 'Signal missing-evidence code must match its hunk' });
    }
  });
});
export type QaChangedCodeAnalysis = z.infer<typeof QaChangedCodeAnalysisSchema>;

/** Project-scoped request used by a host to ask an injected provider for immutable PR diffs. */
export const QaChangedCodeRequestSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  source_refs: z.array(implementationSourceRefSchema).min(1).max(100),
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.source_refs.map(item => `${item.source_id}\u0000${item.revision}`), ['source_refs'], 'Changed-code source refs must be unique', ctx);
});
export type QaChangedCodeRequest = z.infer<typeof QaChangedCodeRequestSchema>;

/** Provider file result explicitly binds normalized hunks to their immutable source revision. */
export const QaChangedCodeProviderFileSchema = qaDiffFileInputBaseSchema.extend({ source_ref: implementationSourceRefSchema }).strict().superRefine((value, ctx) => {
  addDiffFileInputIssues(value, ctx);
  if (value.revision_id !== value.source_ref.revision) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['revision_id'], message: 'Changed file revision must match its source ref' });
  }
});
export type QaChangedCodeProviderFile = z.infer<typeof QaChangedCodeProviderFileSchema>;

export const QaChangedCodeSourceResultSchema = z.object({
  source_ref: implementationSourceRefSchema,
  status: z.enum(['available', 'missing']),
  files: z.array(QaChangedCodeProviderFileSchema).max(500),
  missing_evidence_code: QaDiffMissingEvidenceCodeSchema.optional(),
  missing_evidence_reason: qaDiffReasonDetailSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.status === 'available') {
    if (value.missing_evidence_code || value.missing_evidence_reason) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['missing_evidence_code'], message: 'Available sources cannot carry a missing-evidence reason' });
    }
    value.files.forEach((file, index) => {
      if (file.source_ref.source_id !== value.source_ref.source_id || file.source_ref.revision !== value.source_ref.revision) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['files', index, 'source_ref'], message: 'File source refs must match the containing source result' });
      }
    });
  } else if (value.files.length > 0 || !value.missing_evidence_code || !value.missing_evidence_reason) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'Missing sources require a reason and cannot contain files' });
  }
});
export type QaChangedCodeSourceResult = z.infer<typeof QaChangedCodeSourceResultSchema>;

/** Project-scoped provider handoff for QA-05/06 to supply QA-10 with structured diff data. */
export const QaChangedCodeResultSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  sources: z.array(QaChangedCodeSourceResultSchema).min(1).max(100),
  truncation: QaDiffTruncationReportSchema,
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.sources.map(item => `${item.source_ref.source_id}\u0000${item.source_ref.revision}`), ['sources'], 'Changed-code source results must be unique', ctx);
});
export type QaChangedCodeResult = z.infer<typeof QaChangedCodeResultSchema>;

export const QaSemanticCandidateSchema = z.object({
  candidate_id: stableIdSchema,
  content: z.string().max(20_000),
  mandatory: z.boolean().optional(),
  baseline_rank: z.number().int().min(0).max(500),
}).strict();
export type QaSemanticCandidate = z.infer<typeof QaSemanticCandidateSchema>;

export const QaRetrievalMetadataSchema = z.object({
  strategy: QaRetrievalStrategySchema,
  model_revision: revisionSchema.optional(),
  fallback_reason: QaRetrievalFallbackReasonSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.strategy === 'semantic' && !value.model_revision) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['model_revision'], message: 'Semantic retrieval metadata requires a model revision' });
  }
  if (value.strategy === 'semantic' && value.fallback_reason) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['fallback_reason'], message: 'Semantic retrieval metadata cannot contain a fallback reason' });
  }
});
export type QaRetrievalMetadata = z.infer<typeof QaRetrievalMetadataSchema>;

export const EmbeddingRequestSchema = z.object({
  project: QaProjectIdentitySchema,
  model_revision: revisionSchema,
  texts: z.array(z.string().max(20_000)).min(1).max(500),
}).strict();
export type EmbeddingRequest = z.infer<typeof EmbeddingRequestSchema>;

export const EmbeddingResultSchema = z.object({
  model_revision: revisionSchema,
  vectors: z.array(z.array(z.number().finite()).min(1).max(4096)).min(1).max(500),
}).strict().superRefine((value, ctx) => {
  const dimension = value.vectors[0]?.length;
  if (dimension === undefined) return;
  value.vectors.forEach((vector, index) => {
    if (vector.length !== dimension) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vectors', index], message: 'Embedding vectors must have a stable dimension' });
    }
  });
});
export type EmbeddingResult = z.infer<typeof EmbeddingResultSchema>;

export const RerankingRequestSchema = z.object({
  project: QaProjectIdentitySchema,
  model_revision: revisionSchema,
  query: z.string().max(20_000),
  candidates: z.array(QaSemanticCandidateSchema).min(1).max(500),
}).strict();
export type RerankingRequest = z.infer<typeof RerankingRequestSchema>;

export const RerankingResultSchema = z.object({
  model_revision: revisionSchema,
  scores: z.array(z.object({ candidate_id: stableIdSchema, score: z.number().finite() }).strict()).min(1).max(500),
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.scores.map(item => item.candidate_id), ['scores'], 'Reranking candidate IDs must be unique', ctx);
});
export type RerankingResult = z.infer<typeof RerankingResultSchema>;

export const RequirementSchema = z.object({
  requirement_id: stableIdSchema,
  revision: revisionSchema,
  title: z.string().min(1).max(300),
  description: z.string().max(10_000),
  acceptance_criteria: z.array(z.string().min(1).max(1000)).min(1).max(50),
  source_refs: z.array(SourceRefSchema).min(1).max(50),
}).strict();
export type Requirement = z.infer<typeof RequirementSchema>;

export const ContextPackSchema = z.object({
  project: QaProjectIdentitySchema,
  created_at: timestampSchema,
  requirements: z.array(RequirementSchema).min(1).max(250),
  evidence: z.array(EvidenceChunkSchema).max(500),
  source_refs: z.array(SourceRefSchema).max(500),
  confidence: ConfidenceSchema,
  provenance: ProvenanceSchema,
  retrieval: QaRetrievalMetadataSchema.optional(),
  warnings: z.array(RetrievalWarningSchema).max(100).optional(),
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.requirements.map(item => item.requirement_id), ['requirements'], 'Requirement IDs must be unique', ctx);
  addDuplicateIssues(value.evidence.map(item => item.evidence_id), ['evidence'], 'Evidence IDs must be unique', ctx);
});
export type ContextPack = z.infer<typeof ContextPackSchema>;

export const QaScenarioRevisionSchema = z.object({
  scenario_id: stableIdSchema,
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/i),
}).strict();
export type QaScenarioRevision = z.infer<typeof QaScenarioRevisionSchema>;

const ReviewFeedbackSchema = z.object({
  scenario_id: stableIdSchema,
  requirement_id: stableIdSchema.optional(),
  comment: z.string().min(1).max(2000),
}).strict();
export type QaReviewFeedback = z.infer<typeof ReviewFeedbackSchema>;

const HostAuthorizationSchema = z.object({
  source: z.literal('authenticated_host'),
  explicit_human_approval: z.literal(true),
  authorization_id: stableIdSchema,
  authorized_at: timestampSchema,
  /** Hash of the exact project/session/run/action scope confirmed by the MCP host. */
  scope_hash: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
}).strict();

export const DecisionSchema = z.object({
  decision_id: stableIdSchema,
  project: QaProjectIdentitySchema,
  generation_run_id: stableIdSchema,
  scenario_set_revision: revisionSchema,
  scenario_revisions: z.array(QaScenarioRevisionSchema).min(1).max(100),
  selected_scenario_ids: z.array(stableIdSchema).min(1).max(100),
  decision: z.enum(['approve_and_execute', 'request_changes', 'reject']),
  feedback: z.array(ReviewFeedbackSchema).max(100),
  rationale: z.string().max(5000),
  confidence: ConfidenceSchema,
  provenance: ProvenanceSchema,
  idempotency_key: idempotencyKeySchema,
  decided_at: timestampSchema,
  host_authorization: HostAuthorizationSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const revisionIds = new Set(value.scenario_revisions.map(item => item.scenario_id));
  addDuplicateIssues(value.scenario_revisions.map(item => item.scenario_id), ['scenario_revisions'], 'Scenario revisions must be unique', ctx);
  addDuplicateIssues(value.selected_scenario_ids, ['selected_scenario_ids'], 'Selected scenario IDs must be unique', ctx);
  value.selected_scenario_ids.forEach((id, index) => {
    if (!revisionIds.has(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['selected_scenario_ids', index], message: 'Selected scenario ID has no reviewed revision' });
  });
  value.feedback.forEach((item, index) => {
    if (!revisionIds.has(item.scenario_id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['feedback', index, 'scenario_id'], message: 'Feedback must target a reviewed scenario' });
  });
  if (value.decision === 'approve_and_execute' && !value.host_authorization) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['host_authorization'], message: 'Approval requires an authenticated host authorization attestation' });
  }
  if (value.decision !== 'approve_and_execute' && value.host_authorization) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['host_authorization'], message: 'Host execution authorization is only valid for approve_and_execute' });
  }
  if (value.decision === 'request_changes' && value.feedback.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['feedback'], message: 'Targeted revision requires feedback' });
  }
});
export type Decision = z.infer<typeof DecisionSchema>;

export const ScenarioStepKeywordSchema = z.enum(['given', 'when', 'then', 'and', 'but']);
export type ScenarioStepKeyword = z.infer<typeof ScenarioStepKeywordSchema>;
export const ScenarioTestTypeSchema = z.enum(['positive', 'negative', 'boundary', 'permissions', 'regression']);
export type ScenarioTestType = z.infer<typeof ScenarioTestTypeSchema>;

const scenarioTextSchema = z.string().min(1).max(1000);
const scenarioTagSchema = z.string().min(1).max(64).regex(/^@?[A-Za-z0-9][A-Za-z0-9._:-]*$/);

const ScenarioStepSchema = z.object({
  step_id: stableIdSchema,
  keyword: ScenarioStepKeywordSchema.optional(),
  instruction: z.string().min(1).max(2000),
  requirement_ids: z.array(stableIdSchema).max(50),
}).strict();

export const ScenarioSchema = z.object({
  scenario_id: stableIdSchema,
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/i),
  project: QaProjectIdentitySchema,
  title: z.string().min(1).max(300),
  description: z.string().max(5000),
  requirement_ids: z.array(stableIdSchema).min(1).max(100),
  source_refs: z.array(SourceRefSchema).max(100),
  steps: z.array(ScenarioStepSchema).min(1).max(100),
  tags: z.array(scenarioTagSchema).max(25).optional(),
  test_type: ScenarioTestTypeSchema.optional(),
  evidence_ids: z.array(stableIdSchema).max(100).optional(),
  assumptions: z.array(scenarioTextSchema).max(25).optional(),
  setup_needs: z.array(scenarioTextSchema).max(25).optional(),
  cleanup_needs: z.array(scenarioTextSchema).max(25).optional(),
  confidence: ConfidenceSchema,
  provenance: ProvenanceSchema,
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.requirement_ids, ['requirement_ids'], 'Requirement IDs must be unique', ctx);
  addDuplicateIssues(value.steps.map(step => step.step_id), ['steps'], 'Scenario step IDs must be unique', ctx);
  if (value.tags) addDuplicateIssues(value.tags, ['tags'], 'Scenario tags must be unique', ctx);
  if (value.evidence_ids) addDuplicateIssues(value.evidence_ids, ['evidence_ids'], 'Scenario evidence IDs must be unique', ctx);
  const requirements = new Set(value.requirement_ids);
  value.steps.forEach((step, stepIndex) => step.requirement_ids.forEach((id, idIndex) => {
    if (!requirements.has(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['steps', stepIndex, 'requirement_ids', idIndex], message: 'Step references a requirement outside this scenario' });
  }));
});
/** Scenario objects are revisioned snapshots; consumers must treat all nested data as immutable. */
export type Scenario = DeepReadonly<z.infer<typeof ScenarioSchema>>;

/** Host-facing scenario input. UMB supplies the active project, source provenance,
 * scenario revision, and content hash after checking the caller's BDD content. */
export const QaHostScenarioInputSchema = ScenarioSchema.innerType().omit({ project: true, revision: true, content_hash: true, source_refs: true, provenance: true }).extend({
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  confidence: ConfidenceSchema.optional(),
}).strict();
export type QaHostScenarioInput = z.infer<typeof QaHostScenarioInputSchema>;

export const CoverageReportSchema = z.object({
  total_requirements: z.number().int().min(0).max(250),
  covered_requirement_ids: z.array(stableIdSchema).max(250),
  uncovered_requirement_ids: z.array(stableIdSchema).max(250),
  coverage_percent: z.number().min(0).max(100),
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.covered_requirement_ids, ['covered_requirement_ids'], 'Covered requirement IDs must be unique', ctx);
  addDuplicateIssues(value.uncovered_requirement_ids, ['uncovered_requirement_ids'], 'Uncovered requirement IDs must be unique', ctx);
  const covered = new Set(value.covered_requirement_ids);
  value.uncovered_requirement_ids.forEach((id, index) => {
    if (covered.has(id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['uncovered_requirement_ids', index], message: 'Requirement cannot be both covered and uncovered' });
  });
  if (value.covered_requirement_ids.length + value.uncovered_requirement_ids.length !== value.total_requirements) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['total_requirements'], message: 'Coverage lists must account for every requirement' });
  }
  const expectedPercent = value.total_requirements === 0 ? 0 : Math.round(value.covered_requirement_ids.length * 10_000 / value.total_requirements) / 100;
  if (value.coverage_percent !== expectedPercent) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['coverage_percent'], message: 'Coverage percent must match the covered requirement count' });
  }
});
export type CoverageReport = z.infer<typeof CoverageReportSchema>;

export const QaGenerationDiagnosticSchema = z.object({
  diagnostic_id: stableIdSchema,
  kind: z.enum(['question', 'defect_candidate']),
  message: z.string().min(1).max(2000),
  requirement_ids: z.array(stableIdSchema).max(100),
  evidence_ids: z.array(stableIdSchema).max(100),
  source_refs: z.array(SourceRefSchema).max(100),
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.requirement_ids, ['requirement_ids'], 'Diagnostic requirement IDs must be unique', ctx);
  addDuplicateIssues(value.evidence_ids, ['evidence_ids'], 'Diagnostic evidence IDs must be unique', ctx);
});
export type QaGenerationDiagnostic = z.infer<typeof QaGenerationDiagnosticSchema>;

export const QaTokenUsageSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  z.number().int().min(0).max(1_000_000_000),
);
export type QaTokenUsage = z.infer<typeof QaTokenUsageSchema>;

export const QaContextBudgetSummarySchema = z.object({
  status: z.enum(['complete', 'blocked']),
  batch_count: z.number().int().min(0).max(250),
  aggregate_input_tokens: z.number().int().min(0).max(1_000_000_000),
  max_input_tokens_per_run: z.number().int().min(1).max(1_000_000_000),
  input_measurement_mode: z.enum(['exact', 'estimate']),
  reserved_output_tokens_per_batch: z.number().int().min(0).max(1_000_000_000),
  omitted_optional_count: z.number().int().min(0).max(5_000),
  truncated_optional_count: z.number().int().min(0).max(5_000),
  blocked_mandatory_count: z.number().int().min(0).max(1_000),
  samples: z.array(z.object({
    item_id: stableIdSchema,
    action: z.enum(['omitted_optional', 'truncated_optional', 'blocked_mandatory']),
    reason: z.string().min(1).max(64),
  }).strict()).max(20),
  samples_truncated: z.boolean(),
}).strict();
export type QaContextBudgetSummary = z.infer<typeof QaContextBudgetSummarySchema>;

export const QaFailureSchema = z.object({
  code: z.enum([
    'invalid_request', 'not_found', 'conflict', 'stale_revision', 'invalid_scenario',
    'environment_mismatch', 'invalid_reference', 'provider_unavailable', 'generation_failed',
    'execution_failed', 'capacity_exceeded', 'cancelled', 'internal_error',
    'missing_azure_devops_work_item_id', 'azure_devops_work_item_unavailable',
    'no_linked_pull_requests', 'no_eligible_merged_pull_request', 'out_of_scope_pull_request',
    'incomplete_evidence', 'conflicting_evidence',
  ]),
  message: z.string().min(1).max(1000),
  retryable: z.boolean(),
  provider: z.enum(['jira', 'pull_request', 'retrieval', 'decision', 'generation', 'execution', 'reporting']).optional(),
  retry_after_ms: z.number().int().min(0).max(300_000).optional(),
  diagnostics: z.array(QaGenerationDiagnosticSchema).max(100).optional(),
}).strict();
export type QaFailure = z.infer<typeof QaFailureSchema>;

export const QaRunStatusSchema = z.enum([
  'generating', 'awaiting_generation', 'awaiting_review', 'revising', 'rejected', 'approved_for_execution',
  'executing', 'completed', 'partial', 'blocked', 'cancelled',
]);
export type QaRunStatus = z.infer<typeof QaRunStatusSchema>;

export const QaGenerationStatusSchema = z.enum(['generating', 'awaiting_generation', 'awaiting_review', 'revising', 'rejected', 'approved_for_execution', 'blocked', 'cancelled']);
export const QaExecutionStatusSchema = z.enum(['not_started', 'executing', 'completed', 'partial', 'blocked', 'cancelled']);

export const QaRunLifecycleSchema = z.object({
  status: QaRunStatusSchema,
  generation_status: QaGenerationStatusSchema,
  execution_status: QaExecutionStatusSchema,
}).strict().superRefine((value, ctx) => {
  const projectedStatus = value.execution_status === 'not_started' ? value.generation_status : value.execution_status;
  if (value.status !== projectedStatus) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'Overall status must project the active generation or execution status' });
  }
  if (value.execution_status !== 'not_started' && value.generation_status !== 'approved_for_execution') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['execution_status'], message: 'Execution can begin only after generation is approved for execution' });
  }
});
export type QaRunLifecycle = z.infer<typeof QaRunLifecycleSchema>;

export const GithubProjectIssueSchema = z.object({
  repository: z.string().max(95).regex(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9._-]{0,93}$/i),
  number: z.number().int().min(1).max(999_999_999),
}).strict();
export const GithubProjectRunSourceSchema = GithubProjectIssueSchema.extend({
  board_owner: z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}$/i),
  board_owner_type: z.enum(['organization', 'user']),
  board_number: z.number().int().min(1).max(2_147_483_647),
});
export type GithubProjectRunSource = z.infer<typeof GithubProjectRunSourceSchema>;

export const QaRunRequestSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  requirement_ids: z.array(stableIdSchema).min(1).max(250),
  source_refs: z.array(SourceRefSchema).max(250),
  requested_by: stableIdSchema,
  requested_at: timestampSchema,
  idempotency_key: idempotencyKeySchema,
  azure_devops_work_item_id: AzureDevOpsWorkItemIdSchema.optional(),
  explicit_jira_selection: z.literal(true).optional(),
  github_project_issue: GithubProjectRunSourceSchema.optional(),
  forge_connector_id: stableIdSchema.optional(),
  limits: z.object({ max_scenarios: z.number().int().min(1).max(100), max_evidence_chunks: z.number().int().min(0).max(500) }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.requirement_ids, ['requirement_ids'], 'Requirement IDs must be unique', ctx);
  if (value.forge_connector_id && (value.github_project_issue || value.requirement_ids.length !== 1
      || !value.azure_devops_work_item_id || !value.explicit_jira_selection)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['forge_connector_id'], message: 'Forge requires one explicit Jira issue and one Azure DevOps work item' });
  }
});
export type QaRunRequest = z.infer<typeof QaRunRequestSchema>;

export const GenerationOutputSchema = z.object({
  scenario_set_revision: revisionSchema,
  scenarios: z.array(ScenarioSchema).min(1).max(100),
  coverage: CoverageReportSchema,
  token_usage: QaTokenUsageSchema.optional(),
}).strict();
export type GenerationOutput = z.infer<typeof GenerationOutputSchema>;

export const QaRunResultSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  run_id: stableIdSchema,
  project: QaProjectIdentitySchema,
  idempotency_key: idempotencyKeySchema,
  created_at: timestampSchema,
  updated_at: timestampSchema,
  lifecycle: QaRunLifecycleSchema,
  summary: boundedSummarySchema,
  scenarios: z.array(ScenarioSchema).max(100),
  coverage: CoverageReportSchema,
  decision: DecisionSchema.optional(),
  failure: QaFailureSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (Date.parse(value.updated_at) < Date.parse(value.created_at)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['updated_at'], message: 'Run update time cannot precede creation time' });
  value.scenarios.forEach((scenario, index) => {
    if (!sameProject(value.project, scenario.project)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenarios', index, 'project'], message: 'Scenario project and environment must match the run' });
  });
  if (value.decision && !sameProject(value.project, value.decision.project)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['decision', 'project'], message: 'Decision project and environment must match the run' });
});
export type QaRunResult = DeepReadonly<z.infer<typeof QaRunResultSchema>>;

const ExecutionReferenceBaseSchema = z.object({
  reference_id: stableIdSchema,
  project: QaProjectIdentitySchema,
  revision: revisionSchema,
  validated_at: timestampSchema,
  validated_by: stableIdSchema,
}).strict();

export const ExecutionReferenceSchema = z.discriminatedUnion('kind', [
  ExecutionReferenceBaseSchema.extend({ kind: z.literal('run') }).strict(),
  ExecutionReferenceBaseSchema.extend({ kind: z.literal('assertion') }).strict(),
  ExecutionReferenceBaseSchema.extend({ kind: z.literal('evidence') }).strict(),
]);
export type ExecutionReference = z.infer<typeof ExecutionReferenceSchema>;

export const ExecutionHandoffManifestSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  run_id: stableIdSchema,
  project: QaProjectIdentitySchema,
  target: QaProjectIdentitySchema,
  idempotency_key: idempotencyKeySchema,
  scenario_set_revision: revisionSchema,
  selected_scenario_revisions: z.array(QaScenarioRevisionSchema).min(1).max(100),
  decision: DecisionSchema,
  validated_references: z.array(ExecutionReferenceSchema).max(100),
  created_at: timestampSchema,
}).strict().superRefine((value, ctx) => {
  addDuplicateIssues(value.selected_scenario_revisions.map(item => item.scenario_id), ['selected_scenario_revisions'], 'Selected scenario revisions must be unique', ctx);
  if (!sameProject(value.project, value.target)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['target'], message: 'Execution target must match the approved project and environment' });
  if (!sameProject(value.project, value.decision.project)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['decision', 'project'], message: 'Decision project and environment must match the execution target' });
  if (value.decision.decision !== 'approve_and_execute') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['decision', 'decision'], message: 'Execution requires an approve_and_execute decision' });
  if (value.decision.generation_run_id !== value.run_id) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['decision', 'generation_run_id'], message: 'Decision must reference this generated run' });
  if (value.decision.scenario_set_revision !== value.scenario_set_revision) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['decision', 'scenario_set_revision'], message: 'Decision scenario set revision is stale' });
  const selectedIds = value.selected_scenario_revisions.map(item => item.scenario_id);
  const decisionIds = value.decision.selected_scenario_ids;
  if (!sameStringSet(selectedIds, decisionIds)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['selected_scenario_revisions'], message: 'Execution scenarios must equal the approved selected scenario IDs' });
  const manifestRevisions = new Map(value.selected_scenario_revisions.map(item => [item.scenario_id, `${item.revision}:${item.content_hash.toLowerCase()}`]));
  for (const reviewed of value.decision.scenario_revisions) {
    if (manifestRevisions.has(reviewed.scenario_id) && manifestRevisions.get(reviewed.scenario_id) !== `${reviewed.revision}:${reviewed.content_hash.toLowerCase()}`) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['selected_scenario_revisions'], message: 'Execution scenario revision differs from the approved revision' });
    }
  }
  value.validated_references.forEach((reference, index) => {
    if (!sameProject(value.project, reference.project)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['validated_references', index, 'project'], message: 'Reference project and environment must match the execution target' });
  });
});
export type ExecutionHandoffManifest = DeepReadonly<z.infer<typeof ExecutionHandoffManifestSchema>>;

export const McpStartRequestSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  request: QaRunRequestSchema,
}).strict();
export type McpStartRequest = z.infer<typeof McpStartRequestSchema>;

export const McpStartResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  lifecycle: QaRunLifecycleSchema,
  created: z.boolean(),
  summary: boundedSummarySchema,
}).strict();
export type McpStartResponse = z.infer<typeof McpStartResponseSchema>;

const McpRunAddressSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
}).strict();
export const McpStatusRequestSchema = McpRunAddressSchema.extend({ cursor: z.string().min(1).max(256).optional() }).strict();
export type McpStatusRequest = z.infer<typeof McpStatusRequestSchema>;

export const McpStatusResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  lifecycle: QaRunLifecycleSchema,
  updated_at: timestampSchema,
  summary: boundedSummarySchema,
  next_cursor: z.string().min(1).max(256).optional(),
}).strict();
export type McpStatusResponse = z.infer<typeof McpStatusResponseSchema>;

const ScenarioSummarySchema = z.object({
  scenario_id: stableIdSchema,
  revision: z.number().int().min(1),
  title: z.string().min(1).max(300),
  summary: z.string().max(300),
  confidence: ConfidenceSchema,
}).strict();
export type QaScenarioSummary = z.infer<typeof ScenarioSummarySchema>;
const CoverageSummarySchema = z.object({
  total_requirements: z.number().int().min(0).max(250),
  covered_count: z.number().int().min(0).max(250),
  uncovered_count: z.number().int().min(0).max(250),
  coverage_percent: z.number().min(0).max(100),
}).strict().superRefine((value, ctx) => {
  if (value.covered_count + value.uncovered_count !== value.total_requirements) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['total_requirements'], message: 'Coverage summary counts must account for every requirement' });
  const expected = value.total_requirements === 0 ? 0 : Math.round(value.covered_count * 10_000 / value.total_requirements) / 100;
  if (value.coverage_percent !== expected) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['coverage_percent'], message: 'Coverage percent must match the covered requirement count' });
});
export type QaCoverageSummary = z.infer<typeof CoverageSummarySchema>;

export const McpResultRequestSchema = McpRunAddressSchema.extend({
  cursor: z.string().min(1).max(256).optional(),
  page_size: z.number().int().min(1).max(25).default(10),
}).strict();
export type McpResultRequest = z.infer<typeof McpResultRequestSchema>;

export const McpResultResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  scenarios: z.array(ScenarioSummarySchema).max(25),
  coverage: CoverageSummarySchema,
  summary: boundedSummarySchema,
  next_cursor: z.string().min(1).max(256).optional(),
}).strict();
export type McpResultResponse = z.infer<typeof McpResultResponseSchema>;

export const McpCancelRequestSchema = McpRunAddressSchema.extend({
  idempotency_key: idempotencyKeySchema,
  reason: z.string().max(500).optional(),
}).strict();
export type McpCancelRequest = z.infer<typeof McpCancelRequestSchema>;

export const McpCancelResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  lifecycle: QaRunLifecycleSchema,
  accepted: z.boolean(),
  summary: boundedSummarySchema,
}).strict();
export type McpCancelResponse = z.infer<typeof McpCancelResponseSchema>;

/** Bounded errors used by the QA-18 MCP adapter without changing QaFailure v1. */
export const McpQaErrorSchema = z.object({
  code: z.enum([
    'invalid_request', 'unauthorized', 'project_selection_required', 'qa_disabled',
    'not_found', 'conflict', 'stale_revision', 'environment_mismatch',
    'invalid_reference', 'invalid_state', 'provider_unavailable', 'capacity_exceeded',
    'internal_error',
  ]),
  message: z.string().min(1).max(500),
  retryable: z.boolean().optional(),
}).strict();
export type McpQaError = z.infer<typeof McpQaErrorSchema>;

const mcpQaRunAddressSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
}).strict();

const mcpQaIssueKeySchema = z.string().min(1).max(25).refine(value =>
  value === value.trim() && /^[A-Z][A-Z0-9_]{0,9}-[0-9]+$/i.test(value),
  'Issue key must be a bounded Jira key in PROJECT-123 form',
);
export const QaJiraIssueKeySchema = z.string().min(1).max(25).regex(/^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/i, 'Expected a Jira issue key in PROJECT-123 form');
export const QaJiraIssueSelectionFields = {
  issue_key: QaJiraIssueKeySchema.optional(),
  issue_keys: z.array(QaJiraIssueKeySchema).min(1).max(10).optional(),
};
export function normalizeQaJiraIssueSelection(input: { issue_key?: string; issue_keys?: string[] }): string[] | undefined {
  if ((input.issue_key === undefined) === (input.issue_keys === undefined)) return undefined;
  const values = input.issue_keys ?? [input.issue_key!];
  if (!Array.isArray(values) || values.length < 1 || values.length > 10 || values.some(key => !QaJiraIssueKeySchema.safeParse(key).success)) return undefined;
  const keys = values.map(key => key.toUpperCase()).sort();
  if (new Set(keys).size !== keys.length || new Set(keys.map(key => key.slice(0, key.lastIndexOf('-')))).size !== 1) return undefined;
  return keys;
}

export const McpQaStartRequestSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  ...QaJiraIssueSelectionFields,
  github_issue: GithubProjectIssueSchema.optional(),
  azure_devops_work_item_id: AzureDevOpsWorkItemIdSchema.optional(),
  request_id: idempotencyKeySchema.optional(),
}).strict().refine(input => input.github_issue
  ? input.issue_key === undefined && input.issue_keys === undefined && input.azure_devops_work_item_id === undefined
  : Boolean(normalizeQaJiraIssueSelection(input)), 'Supply github_issue or one Jira selection, not both.');
export type McpQaStartRequest = z.infer<typeof McpQaStartRequestSchema>;

export const McpQaStartResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  lifecycle: QaRunLifecycleSchema,
  created: z.boolean(),
  summary: boundedSummarySchema,
}).strict();
export type McpQaStartResponse = z.infer<typeof McpQaStartResponseSchema>;

export const McpQaStatusRequestSchema = mcpQaRunAddressSchema;
export type McpQaStatusRequest = z.infer<typeof McpQaStatusRequestSchema>;

export const McpQaStatusResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  context_revision: revisionSchema.optional(),
  forge_execution: z.enum(['awaiting_review', 'needs_approval', 'approved', 'in_progress', 'finished']).optional(),
  lifecycle: QaRunLifecycleSchema,
  updated_at: timestampSchema,
  stage: z.enum(['queued', 'collection', 'requirements', 'context_pack', 'generation', 'validation', 'review', 'execution']).optional(),
  counts: z.object({ completed: z.number().int().min(0).max(1000), total: z.number().int().min(0).max(1000) }).strict().optional(),
  blocker_codes: z.array(z.enum([
    'missing_source', 'no_merged_pull_request', 'conflicting_evidence', 'timeout', 'cancelled',
    'retry_exhausted', 'interrupted_execution', 'provider_failure', 'invalid_output',
    'missing_azure_devops_work_item_id', 'azure_devops_work_item_unavailable',
    'no_linked_pull_requests', 'no_eligible_merged_pull_request', 'out_of_scope_pull_request',
    'incomplete_evidence',
  ])).max(20),
  summary: boundedSummarySchema,
}).strict();
export type McpQaStatusResponse = z.infer<typeof McpQaStatusResponseSchema>;

const mcpQaOpaqueReferenceSchema = z.object({
  reference_id: stableIdSchema,
  kind: z.enum(['requirement', 'implementation', 'evidence', 'assertion', 'run']),
  label: z.string().min(1).max(120),
  revision: revisionSchema.optional(),
}).strict();

const mcpQaReviewSummarySchema = z.object({
  decision: z.enum(['approve_and_execute', 'request_changes', 'reject']),
  scenario_set_revision: revisionSchema,
  selected_count: z.number().int().min(0).max(100),
  feedback_count: z.number().int().min(0).max(100),
  decided_at: timestampSchema,
}).strict();

const mcpQaExecutionSummarySchema = z.object({
  status: z.enum(['not_started', 'claimed', 'executing', 'completed', 'partial', 'blocked', 'cancelled']),
  execution_id: stableIdSchema.optional(),
  passed: z.number().int().min(0).max(100),
  failed: z.number().int().min(0).max(100),
  blocked: z.number().int().min(0).max(100),
  not_run: z.number().int().min(0).max(100),
  summary: boundedSummarySchema,
}).strict();

const mcpQaResultSummarySchema = z.object({
  summary: boundedSummarySchema,
  scenario_count: z.number().int().min(0).max(100),
  scenario_preview: z.array(ScenarioSummarySchema).max(5),
  coverage: CoverageSummarySchema,
  token_usage: QaTokenUsageSchema.optional(),
  context_budget: QaContextBudgetSummarySchema.optional(),
  unresolved_questions: z.array(z.string().min(1).max(500)).max(50),
  references: z.array(mcpQaOpaqueReferenceSchema).max(100),
  review: mcpQaReviewSummarySchema.optional(),
  execution: mcpQaExecutionSummarySchema.optional(),
}).strict();

const mcpQaEvidenceExcerptSchema = z.object({
  evidence_ref: mcpQaOpaqueReferenceSchema,
  excerpt: z.string().min(1).max(2_000),
  confidence: ConfidenceSchema.optional(),
}).strict();

export const McpQaResultRequestSchema = mcpQaRunAddressSchema.extend({
  section: z.enum(['summary', 'scenarios', 'scenario_details', 'evidence', 'context', 'execution_handoff']).default('summary'),
  context_revision: revisionSchema.optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(25).default(10),
}).strict().superRefine((value, ctx) => {
  if (value.section === 'context' && !value.context_revision) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['context_revision'], message: 'Context pages require the revision shown in the QA summary or status' });
});
export type McpQaResultRequest = z.infer<typeof McpQaResultRequestSchema>;

export const McpQaContextBatchSchema = z.object({
  batch_id: stableIdSchema,
  index: z.number().int().min(0).max(249),
  total: z.number().int().min(1).max(250),
  requirement_ids: z.array(stableIdSchema).max(250),
  context: ContextPackSchema,
}).strict();

export const McpQaResultResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  section: z.enum(['summary', 'scenarios', 'scenario_details', 'evidence', 'context', 'execution_handoff']),
  context_revision: revisionSchema.optional(),
  result: mcpQaResultSummarySchema,
  scenarios: z.array(ScenarioSummarySchema).max(25).optional(),
  /** Complete immutable BDD records for review before execution approval. */
  scenario_details: z.array(ScenarioSchema).min(1).max(25).optional(),
  /** Scenario-set revision shared by every scenario_details page for this run. */
  scenario_set_revision: revisionSchema.optional(),
  evidence: z.array(mcpQaEvidenceExcerptSchema).max(25).optional(),
  context_batches: z.array(McpQaContextBatchSchema).max(5).optional(),
  forge_review_notes: z.object({
    clarifications: z.array(z.object({ question: z.string().min(1).max(400), answer: z.string().min(1).max(500) }).strict()).max(5),
    feedback: z.array(ReviewFeedbackSchema).max(5),
  }).strict().optional(),
  handoff_scenarios: z.array(ScenarioSchema).max(25).optional(),
  local_references: z.array(mcpQaOpaqueReferenceSchema).max(100).optional(),
  next_cursor: z.string().min(1).max(256).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.forge_review_notes && value.section !== 'context') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['forge_review_notes'], message: 'Operator notes require authorized context access' });
  }
  if (value.section === 'summary' && (value.scenarios || value.scenario_details || value.scenario_set_revision || value.evidence || value.context_batches || value.handoff_scenarios || value.next_cursor)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['section'], message: 'Summary results cannot contain section pages' });
  }
  if (value.section === 'scenarios' && (!value.scenarios || value.scenario_details || value.scenario_set_revision || value.evidence || value.context_batches || value.handoff_scenarios)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenarios'], message: 'Scenario results must contain only a scenario page' });
  }
  if (value.section === 'scenario_details' && (!value.scenario_details || !value.scenario_set_revision || value.scenarios || value.evidence || value.context_batches || value.handoff_scenarios)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenario_details'], message: 'Scenario detail results require a scenario-set revision and only a full scenario page' });
  }
  if (value.section === 'scenario_details' && value.scenario_details) {
    const ids = new Set<string>();
    value.scenario_details.forEach((scenario, index) => {
      if (scenario.project.project_id !== value.project.project_id || scenario.project.environment_id !== value.project.environment_id) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenario_details', index, 'project'], message: 'Scenario details must belong to the response project and environment' });
      }
      if (ids.has(scenario.scenario_id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenario_details', index, 'scenario_id'], message: 'Scenario detail IDs must be unique within a page' });
      }
      ids.add(scenario.scenario_id);
    });
  }
  if (value.section === 'evidence' && (!value.evidence || value.scenarios || value.scenario_details || value.scenario_set_revision || value.context_batches || value.handoff_scenarios)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['evidence'], message: 'Evidence results must contain only an evidence page' });
  }
  if (value.section === 'context' && (!value.context_revision || !value.context_batches || value.scenarios || value.scenario_details || value.scenario_set_revision || value.evidence || value.handoff_scenarios)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['context_batches'], message: 'Context results require a revision and only bounded context batches' });
  }
  if (value.section === 'execution_handoff' && (!value.handoff_scenarios || value.scenarios || value.scenario_details || value.scenario_set_revision || value.evidence || value.context_batches)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['handoff_scenarios'], message: 'Execution handoff results must contain only a bounded handoff page' });
  }
});
export type McpQaResultResponse = z.infer<typeof McpQaResultResponseSchema>;

export const McpQaValidationDiagnosticSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(500),
  scenario_id: stableIdSchema.optional(),
  requirement_id: stableIdSchema.optional(),
}).strict();
export const McpQaValidateRequestSchema = mcpQaRunAddressSchema.extend({
  context_revision: revisionSchema,
  scenario_set_revision: revisionSchema,
  scenarios: z.array(z.unknown()).min(1).max(100),
  token_usage: QaTokenUsageSchema.optional(),
}).strict();
export type McpQaValidateRequest = z.infer<typeof McpQaValidateRequestSchema>;
export const McpQaValidateResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  context_revision: revisionSchema,
  valid: z.boolean(),
  scenario_set_revision: revisionSchema.optional(),
  coverage: CoverageReportSchema.optional(),
  diagnostics: z.array(McpQaValidationDiagnosticSchema).max(100),
}).strict().superRefine((value, ctx) => {
  if (value.valid && (!value.scenario_set_revision || !value.coverage || value.diagnostics.some(item => item.code.startsWith('error')))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['valid'], message: 'Valid QA validation requires a revision and coverage without errors' });
  }
});
export type McpQaValidateResponse = z.infer<typeof McpQaValidateResponseSchema>;

export const McpQaXrayCreateTestsRequestSchema = mcpQaRunAddressSchema.extend({
  source_issue_key: mcpQaIssueKeySchema,
  scenario_set_revision: revisionSchema,
  scenario_ids: z.array(stableIdSchema).min(1).max(100).optional(),
  dry_run: z.boolean().default(true),
}).strict();
export type McpQaXrayCreateTestsRequest = z.infer<typeof McpQaXrayCreateTestsRequestSchema>;
export const McpQaXrayCreateTestsResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  source_issue_key: mcpQaIssueKeySchema,
  scenario_set_revision: revisionSchema,
  status: z.enum(['dry_run', 'created', 'duplicates_found', 'ambiguous', 'failed']),
  scenario_count: z.number().int().min(1).max(100),
  test_issues: z.array(z.object({
    scenario_id: stableIdSchema,
    issue_key: mcpQaIssueKeySchema.optional(),
    existing_issue_keys: z.array(mcpQaIssueKeySchema).max(100).optional(),
  }).strict()).max(100),
  summary: boundedSummarySchema,
}).strict();
export type McpQaXrayCreateTestsResponse = z.infer<typeof McpQaXrayCreateTestsResponseSchema>;

export const McpQaCancelRequestSchema = mcpQaRunAddressSchema.extend({
  idempotency_key: idempotencyKeySchema,
}).strict();
export type McpQaCancelRequest = z.infer<typeof McpQaCancelRequestSchema>;

export const McpQaCancelResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  lifecycle: QaRunLifecycleSchema,
  accepted: z.boolean(),
  stop_requested: z.boolean(),
  summary: boundedSummarySchema,
}).strict();
export type McpQaCancelResponse = z.infer<typeof McpQaCancelResponseSchema>;

const mcpQaFeedbackSchema = z.object({
  scenario_id: stableIdSchema,
  requirement_id: stableIdSchema.optional(),
  comment: z.string().min(1).max(2_000),
}).strict();

export const McpQaReviewRequestSchema = mcpQaRunAddressSchema.extend({
  revision: revisionSchema,
  decision: z.enum(['approve_and_execute', 'request_changes', 'reject']),
  scenario_ids: z.array(stableIdSchema).min(1).max(100).optional(),
  feedback: z.array(mcpQaFeedbackSchema).max(100).optional(),
  request_id: idempotencyKeySchema,
}).strict().superRefine((value, ctx) => {
  if (value.decision === 'request_changes' && !value.feedback?.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['feedback'], message: 'Requesting changes requires targeted feedback' });
  }
  if (value.scenario_ids && new Set(value.scenario_ids).size !== value.scenario_ids.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenario_ids'], message: 'Scenario IDs must be unique' });
  }
});
export type McpQaReviewRequest = z.infer<typeof McpQaReviewRequestSchema>;

export const McpQaReviewResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  lifecycle: QaRunLifecycleSchema,
  created: z.boolean(),
  review: mcpQaReviewSummarySchema,
  summary: boundedSummarySchema,
}).strict();
export type McpQaReviewResponse = z.infer<typeof McpQaReviewResponseSchema>;

export const McpQaExecutionStartRequestSchema = mcpQaRunAddressSchema.extend({
  revision: revisionSchema,
  request_id: idempotencyKeySchema,
  limit: z.number().int().min(1).max(25).default(10),
}).strict();
export type McpQaExecutionStartRequest = z.infer<typeof McpQaExecutionStartRequestSchema>;

export const McpQaExecutionStartResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  execution_id: stableIdSchema,
  attempt_number: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  created: z.boolean(),
  scenario_set_revision: revisionSchema,
  approved_scenario_ids: z.array(stableIdSchema).min(1).max(100),
  handoff_scenarios: z.array(ScenarioSchema).max(25),
  next_cursor: z.string().min(1).max(256).optional(),
  summary: boundedSummarySchema,
}).strict();
export type McpQaExecutionStartResponse = z.infer<typeof McpQaExecutionStartResponseSchema>;

export const McpQaExecutionRecordRequestSchema = mcpQaRunAddressSchema.extend({
  execution_id: stableIdSchema,
  scenario_id: stableIdSchema,
  outcome: z.enum(['passed', 'failed', 'blocked', 'not_run']),
  evidence_refs: z.array(ExecutionReferenceSchema).max(100).optional(),
  reason: z.string().max(2_000).optional(),
  request_id: idempotencyKeySchema,
}).strict();
export type McpQaExecutionRecordRequest = z.infer<typeof McpQaExecutionRecordRequestSchema>;

export const McpQaExecutionRecordResponseSchema = z.object({
  contract_version: z.literal(QA_CONTRACT_VERSION),
  project: QaProjectIdentitySchema,
  run_id: stableIdSchema,
  execution_id: stableIdSchema,
  scenario_id: stableIdSchema,
  outcome: z.enum(['passed', 'failed', 'blocked', 'not_run']),
  created: z.boolean(),
  summary: boundedSummarySchema,
}).strict();
export type McpQaExecutionRecordResponse = z.infer<typeof McpQaExecutionRecordResponseSchema>;

export type QaContractValidationCode = 'stale_revision' | 'invalid_scenario' | 'environment_mismatch' | 'invalid_reference' | 'run_mismatch';
export class QaContractValidationError extends Error {
  readonly code: QaContractValidationCode;
  constructor(code: QaContractValidationCode, message: string) {
    super(message);
    this.name = 'QaContractValidationError';
    this.code = code;
  }
}

/** Validate that a provider echoed the requested project and every requested immutable source. */
export function validateQaChangedCodeResult(requestInput: unknown, resultInput: unknown): QaChangedCodeResult {
  const request = QaChangedCodeRequestSchema.parse(requestInput);
  const result = QaChangedCodeResultSchema.parse(resultInput);
  assertSameEnvironment(result.project, request.project);
  const requestedRefs = new Set(request.source_refs.map(item => `${item.source_id}\u0000${item.revision}`));
  const resultRefs = new Set(result.sources.map(item => `${item.source_ref.source_id}\u0000${item.source_ref.revision}`));
  if (requestedRefs.size !== resultRefs.size || [...requestedRefs].some(reference => !resultRefs.has(reference))) {
    throw new QaContractValidationError('invalid_reference', 'Changed-code result must include exactly the requested implementation source revisions');
  }
  return result;
}

export type ReviewValidationContext = {
  project: QaProjectIdentity;
  generation_run_id: string;
  scenario_set_revision: string;
  scenarios: readonly Scenario[];
};

/** Validate a review against the current immutable scenario snapshot before accepting it. */
export function validateReviewDecision(input: unknown, current: ReviewValidationContext): Decision {
  const decision = DecisionSchema.parse(input);
  assertSameEnvironment(decision.project, current.project);
  if (decision.generation_run_id !== current.generation_run_id) throw new QaContractValidationError('run_mismatch', 'Review references a different generation run');
  if (decision.scenario_set_revision !== current.scenario_set_revision) throw new QaContractValidationError('stale_revision', 'Review references a stale scenario set revision');
  const currentScenarios = new Map(current.scenarios.map(scenario => [scenario.scenario_id, scenario]));
  const reviewedScenarios = new Map(decision.scenario_revisions.map(scenario => [scenario.scenario_id, scenario]));
  assertCurrentScenarioRevisions(reviewedScenarios, currentScenarios);
  for (const scenarioId of decision.selected_scenario_ids) {
    const actual = currentScenarios.get(scenarioId);
    if (!actual) throw new QaContractValidationError('invalid_scenario', `Selected scenario ${scenarioId} does not exist in this run`);
  }
  for (const feedback of decision.feedback) {
    if (!currentScenarios.has(feedback.scenario_id)) throw new QaContractValidationError('invalid_scenario', `Feedback targets unknown scenario ${feedback.scenario_id}`);
  }
  return decision;
}

export type ExecutionValidationContext = ReviewValidationContext & {
  known_references: readonly ExecutionReference[];
};

/** Validate the approved handoff, current scenario revisions, target identity and existing references. */
export function validateExecutionHandoff(input: unknown, current: ExecutionValidationContext): ExecutionHandoffManifest {
  const manifest = ExecutionHandoffManifestSchema.parse(input);
  assertSameEnvironment(manifest.project, current.project);
  assertSameEnvironment(manifest.target, current.project);
  if (manifest.run_id !== current.generation_run_id) throw new QaContractValidationError('run_mismatch', 'Execution handoff references a different generation run');
  if (manifest.scenario_set_revision !== current.scenario_set_revision) throw new QaContractValidationError('stale_revision', 'Execution handoff references a stale scenario set revision');
  const currentScenarios = new Map(current.scenarios.map(scenario => [scenario.scenario_id, scenario]));
  const reviewedScenarios = new Map(manifest.decision.scenario_revisions.map(scenario => [scenario.scenario_id, scenario]));
  assertCurrentScenarioRevisions(reviewedScenarios, currentScenarios);
  const selectedIds = new Set(manifest.selected_scenario_revisions.map(item => item.scenario_id));
  for (const selected of manifest.selected_scenario_revisions) {
    const actual = currentScenarios.get(selected.scenario_id);
    if (!actual) throw new QaContractValidationError('invalid_scenario', `Selected scenario ${selected.scenario_id} does not exist in this run`);
    if (selected.revision !== actual.revision || selected.content_hash.toLowerCase() !== actual.content_hash.toLowerCase()) {
      throw new QaContractValidationError('stale_revision', `Selected scenario ${selected.scenario_id} has changed since approval`);
    }
  }
  for (const feedback of manifest.decision.feedback) {
    if (!currentScenarios.has(feedback.scenario_id)) throw new QaContractValidationError('invalid_scenario', `Feedback targets unknown scenario ${feedback.scenario_id}`);
  }
  const knownReferences = new Set(current.known_references.map(referenceKey));
  for (const reference of manifest.validated_references) {
    assertSameEnvironment(reference.project, current.project);
    if (!knownReferences.has(referenceKey(reference))) throw new QaContractValidationError('invalid_reference', `Reference ${reference.kind}:${reference.reference_id} was not validated for this project and environment`);
  }
  if (selectedIds.size !== manifest.decision.selected_scenario_ids.length) throw new QaContractValidationError('invalid_scenario', 'Approved scenario selection is inconsistent');
  return manifest;
}

export type QaPortResult<T> = { ok: true; value: T } | { ok: false; error: QaFailure };
export type QaExecutionSummary = { status: 'completed' | 'partial' | 'blocked' | 'cancelled'; summary: string; assertion_count: number; passed_assertion_count: number };

/** Provider ports are injected by the host; this contract module contains no network adapters. */
export interface JiraPort {
  getRequirements(input: { project: QaProjectIdentity; requirement_ids: readonly string[] }): Promise<QaPortResult<Requirement[]>>;
}
export interface PullRequestPort {
  getSourceRefs(input: { project: QaProjectIdentity; pull_request_id: string; revision?: string }): Promise<QaPortResult<SourceRef[]>>;
}
/** Optional provider seam for immutable, structured pull-request diff evidence. */
export interface QaChangedCodePort {
  getChangedCode(input: QaChangedCodeRequest): Promise<QaPortResult<QaChangedCodeResult>>;
}
export interface RetrievalPort {
  retrieve(input: {
    project: QaProjectIdentity;
    requirements: readonly Requirement[];
    source_refs: readonly SourceRef[];
    changed_symbols?: readonly string[];
    /** Normalized, bounded implementation diff evidence from QA-10. */
    changed_code_analysis?: QaChangedCodeAnalysis;
    /** Adapter-local policy output; providers that do not support linked context may ignore it. */
    linked_context_plan?: unknown;
  }): Promise<QaPortResult<ContextPack>>;
}
export interface EmbeddingPort {
  embed(input: EmbeddingRequest): Promise<QaPortResult<EmbeddingResult>>;
}
export interface RerankingPort {
  rerank(input: RerankingRequest): Promise<QaPortResult<RerankingResult>>;
}
export interface DecisionPort {
  review(input: { project: QaProjectIdentity; generation_run_id: string; scenario_set_revision: string; scenarios: readonly Scenario[] }): Promise<QaPortResult<Decision>>;
}
export type GenerationPortInput = {
  request: QaRunRequest;
  context: ContextPack;
  instructions?: string;
  /** Output token ceiling reserved by the context builder for this batch. */
  max_output_tokens?: number;
  feedback?: readonly QaReviewFeedback[];
  selected_scenarios?: readonly Scenario[];
};
export interface GenerationPort {
  generate(input: GenerationPortInput): Promise<QaPortResult<GenerationOutput>>;
}
export interface ExecutionPort {
  execute(input: ExecutionHandoffManifest): Promise<QaPortResult<QaExecutionSummary>>;
  getStatus(input: { project: QaProjectIdentity; run_id: string }): Promise<QaPortResult<QaRunLifecycle>>;
  cancel(input: { project: QaProjectIdentity; run_id: string; idempotency_key: string }): Promise<QaPortResult<QaRunLifecycle>>;
}
export interface ReportingPort {
  report(input: { result: QaRunResult }): Promise<QaPortResult<null>>;
}
export type QaEngineProviders = {
  jira: JiraPort;
  pull_request: PullRequestPort;
  changed_code?: QaChangedCodePort;
  retrieval: RetrievalPort;
  embedding?: EmbeddingPort;
  reranking?: RerankingPort;
  decision: DecisionPort;
  generation: GenerationPort;
  execution: ExecutionPort;
  reporting: ReportingPort;
};

function addDuplicateIssues(values: readonly string[], path: (string | number)[], message: string, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  values.forEach((value, index) => {
    if (seen.has(value)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, index], message });
    seen.add(value);
  });
}

function sameProject(left: QaProjectIdentity, right: QaProjectIdentity): boolean {
  return left.project_id === right.project_id && left.environment_id === right.environment_id;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && new Set(left).size === left.length && left.every(value => right.includes(value));
}

function assertSameEnvironment(actual: QaProjectIdentity, expected: QaProjectIdentity): void {
  if (actual.project_id !== expected.project_id || actual.environment_id !== expected.environment_id) {
    throw new QaContractValidationError('environment_mismatch', 'Project and environment must match the active QA run');
  }
}

function referenceKey(reference: ExecutionReference): string {
  return `${reference.kind}\u0000${reference.reference_id}\u0000${reference.revision}\u0000${reference.project.project_id}\u0000${reference.project.environment_id}`;
}

function assertCurrentScenarioRevisions(reviewed: ReadonlyMap<string, QaScenarioRevision>, current: ReadonlyMap<string, Scenario>): void {
  for (const [scenarioId, revision] of reviewed) {
    const actual = current.get(scenarioId);
    if (!actual) throw new QaContractValidationError('invalid_scenario', `Reviewed scenario ${scenarioId} does not exist in this run`);
    if (revision.revision !== actual.revision || revision.content_hash.toLowerCase() !== actual.content_hash.toLowerCase()) {
      throw new QaContractValidationError('stale_revision', `Scenario ${scenarioId} has changed since review`);
    }
  }
  for (const scenarioId of current.keys()) {
    if (!reviewed.has(scenarioId)) throw new QaContractValidationError('stale_revision', `Scenario ${scenarioId} was not present in the reviewed revision`);
  }
}

type DeepReadonly<T> = T extends (...args: never[]) => unknown ? T : T extends readonly (infer U)[] ? readonly DeepReadonly<U>[] : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

import { createHash } from 'node:crypto';
import type {
  McpQaCancelRequest,
  McpQaCancelResponse,
  McpQaError,
  McpQaExecutionRecordRequest,
  McpQaExecutionRecordResponse,
  McpQaExecutionStartRequest,
  McpQaExecutionStartResponse,
  McpQaResultRequest,
  McpQaResultResponse,
  McpQaReviewRequest,
  McpQaReviewResponse,
  McpQaStartRequest,
  McpQaStartResponse,
  McpQaStatusRequest,
  McpQaStatusResponse,
  McpQaValidateRequest,
  McpQaValidateResponse,
  McpQaXrayCreateTestsRequest,
  McpQaXrayCreateTestsResponse,
  QaProjectIdentity,
  Decision,
} from './contracts/index.js';
import type { QaReportWriteAuthorization } from './jira-report-publisher.js';

export type QaXrayWriteAuthorization = {
  source: 'authenticated_host';
  explicit_human_approval: true;
  authorization_id: string;
  authorized_at: string;
  source_issue_key: string;
  jira_site: string;
  site: string;
  operation: 'create_xray_tests';
  scenario_set_revision: string;
  scenario_ids: readonly string[];
  scope_hash: string;
};

export type QaMcpHostAuthorization = {
  /** Set only after the trusted host explicitly confirms the exact request scope. */
  review_authorized: boolean;
  review_authorization_scope_hash?: string;
  /** Required for approve_and_execute and must be supplied only after explicit human approval. */
  execution_authorization?: NonNullable<Decision['host_authorization']>;
  /** Explicit user authorization for a bounded evidence excerpt read. */
  evidence_read_authorized: boolean;
  evidence_read_scope_hash?: string;
  /** One-time per-run authorization for the exact context revision. */
  context_read_authorized?: boolean;
  context_read_scope_hash?: string;
  /** Fresh one-use authorization bound to an exact Jira report publication. */
  report_publication_authorization?: QaReportWriteAuthorization;
  xray_creation_authorization?: QaXrayWriteAuthorization;
  github_publication_authorization?: { scope_hash: string; authorization_id: string };
  pass_recovery_authorization?: { scope_hash: string; authorization_id: string };
};

export type QaMcpHostAuthorizationRequest = {
  project: QaProjectIdentity;
  session_id: string;
  run_id: string;
  action: 'review' | 'evidence_read' | 'context_read' | 'publish_report' | 'create_xray_tests' | 'recover_pass' | 'publish_github_report';
  review?: {
    decision: 'approve_and_execute' | 'request_changes' | 'reject';
    revision: string;
    scenario_ids: readonly string[];
    feedback_sha256: string;
    feedback_count: number;
    feedback_preview?: readonly string[];
  };
  evidence?: { cursor?: string; limit: number };
  context?: { context_revision: string };
  issue_key?: string;
  site?: string;
  operation?: 'publish_qa_report';
  github_publication?: { issue_url: string; execution_id: string; preview_sha256: string; markdown: string };
  recovery?: { execution_id: string; scenario_id: string; assertions: readonly { assertion_run_id: string; evidence_id: string }[] };
  xray?: { source_issue_key: string; jira_site: string; site: string; operation: 'create_xray_tests'; scenario_set_revision: string; scenario_ids: readonly string[] };
};

export function qaMcpAuthorizationScopeHash(request: QaMcpHostAuthorizationRequest): string {
  const scope = {
    project: { project_id: request.project.project_id, environment_id: request.project.environment_id },
    session_id: request.session_id,
    run_id: request.run_id,
    action: request.action,
    ...(request.review ? { review: {
      decision: request.review.decision,
      revision: request.review.revision,
      scenario_ids: [...request.review.scenario_ids],
      feedback_sha256: request.review.feedback_sha256,
      feedback_count: request.review.feedback_count,
    } } : {}),
    ...(request.evidence ? { evidence: { cursor: request.evidence.cursor ?? '', limit: request.evidence.limit } } : {}),
    ...(request.context ? { context: { context_revision: request.context.context_revision } } : {}),
    ...(request.issue_key ? { issue_key: request.issue_key } : {}),
    ...(request.site ? { site: request.site } : {}),
    ...(request.operation ? { operation: request.operation } : {}),
    ...(request.github_publication ? { github_publication: {
      issue_url: request.github_publication.issue_url,
      execution_id: request.github_publication.execution_id,
      preview_sha256: request.github_publication.preview_sha256,
    } } : {}),
    ...(request.recovery ? { recovery: request.recovery } : {}),
    ...(request.xray ? { xray: { source_issue_key: request.xray.source_issue_key, jira_site: request.xray.jira_site, site: request.xray.site, operation: request.xray.operation, scenario_set_revision: request.xray.scenario_set_revision, scenario_ids: [...request.xray.scenario_ids].sort() } } : {}),
  };
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

export function qaMcpFeedbackHash(feedback: readonly { scenario_id: string; requirement_id?: string; comment: string }[] | undefined): string {
  return createHash('sha256').update(JSON.stringify((feedback ?? []).map(item => ({
    scenario_id: item.scenario_id,
    ...(item.requirement_id ? { requirement_id: item.requirement_id } : {}),
    comment: item.comment,
  })))).digest('hex');
}

export type QaMcpOperationContext = {
  session_id: string;
  max_response_bytes: number;
  max_page_size: number;
  host_authorization?: QaMcpHostAuthorization;
};

/**
 * QA-18's injected boundary between the MCP surface and the orchestration/runtime modules.
 * Implementations must scope every call to request.project, keep reads side-effect-free,
 * and return only schema-valid, bounded data. Hosts opt into this port explicitly;
 * the existing QaProjectRuntime MCP API remains available on the default runtime path.
 */
export interface QaMcpWorkflowPort {
  start(request: McpQaStartRequest, context: QaMcpOperationContext): Promise<McpQaStartResponse>;
  refreshContext?(request: McpQaStatusRequest & { request_id: string }, context: QaMcpOperationContext): Promise<McpQaStatusResponse>;
  status(request: McpQaStatusRequest, context: QaMcpOperationContext): Promise<McpQaStatusResponse>;
  result(request: McpQaResultRequest, context: QaMcpOperationContext): Promise<McpQaResultResponse>;
  cancel(request: McpQaCancelRequest, context: QaMcpOperationContext): Promise<McpQaCancelResponse>;
  review(request: McpQaReviewRequest, context: QaMcpOperationContext): Promise<McpQaReviewResponse>;
  executionStart(request: McpQaExecutionStartRequest, context: QaMcpOperationContext): Promise<McpQaExecutionStartResponse>;
  executionRecord(request: McpQaExecutionRecordRequest, context: QaMcpOperationContext): Promise<McpQaExecutionRecordResponse>;
  validate(request: McpQaValidateRequest, context: QaMcpOperationContext): Promise<McpQaValidateResponse>;
  createXrayTests(request: McpQaXrayCreateTestsRequest, context: QaMcpOperationContext): Promise<McpQaXrayCreateTestsResponse>;
}

export class QaMcpError extends Error {
  readonly code: McpQaError['code'];
  readonly retryable?: boolean;

  constructor(code: McpQaError['code'], message: string, retryable?: boolean) {
    super(message.slice(0, 500));
    this.name = 'QaMcpError';
    this.code = code;
    if (retryable !== undefined) this.retryable = retryable;
  }
}

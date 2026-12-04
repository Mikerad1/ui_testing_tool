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
  QaProjectIdentity,
  Decision,
} from './contracts/index.js';
import type { QaReportWriteAuthorization } from './jira-report-publisher.js';

export type QaMcpHostAuthorization = {
  /** Set only after the trusted host explicitly confirms the exact request scope. */
  review_authorized: boolean;
  review_authorization_scope_hash?: string;
  /** Required for approve_and_execute and must be supplied only after explicit human approval. */
  execution_authorization?: NonNullable<Decision['host_authorization']>;
  /** Explicit user authorization for a bounded evidence excerpt read. */
  evidence_read_authorized: boolean;
  evidence_read_scope_hash?: string;
  /** Fresh one-use authorization bound to an exact Jira report publication. */
  report_publication_authorization?: QaReportWriteAuthorization;
};

export type QaMcpHostAuthorizationRequest = {
  project: QaProjectIdentity;
  session_id: string;
  run_id: string;
  action: 'review' | 'evidence_read' | 'publish_report';
  review?: {
    decision: 'approve_and_execute' | 'request_changes' | 'reject';
    revision: string;
    scenario_ids: readonly string[];
    feedback_sha256: string;
    feedback_count: number;
    feedback_preview?: readonly string[];
  };
  evidence?: { cursor?: string; limit: number };
  issue_key?: string;
  site?: string;
  operation?: 'publish_qa_report';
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
    ...(request.issue_key ? { issue_key: request.issue_key } : {}),
    ...(request.site ? { site: request.site } : {}),
    ...(request.operation ? { operation: request.operation } : {}),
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
  status(request: McpQaStatusRequest, context: QaMcpOperationContext): Promise<McpQaStatusResponse>;
  result(request: McpQaResultRequest, context: QaMcpOperationContext): Promise<McpQaResultResponse>;
  cancel(request: McpQaCancelRequest, context: QaMcpOperationContext): Promise<McpQaCancelResponse>;
  review(request: McpQaReviewRequest, context: QaMcpOperationContext): Promise<McpQaReviewResponse>;
  executionStart(request: McpQaExecutionStartRequest, context: QaMcpOperationContext): Promise<McpQaExecutionStartResponse>;
  executionRecord(request: McpQaExecutionRecordRequest, context: QaMcpOperationContext): Promise<McpQaExecutionRecordResponse>;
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

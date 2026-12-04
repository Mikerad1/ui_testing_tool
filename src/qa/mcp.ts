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
  /** Trusted-host assertion after explicit user instruction; it is not independently verified by UMB. */
  review_authorized: boolean;
  /** Required for approve_and_execute and must be supplied only after explicit human approval. */
  execution_authorization?: NonNullable<Decision['host_authorization']>;
  /** Explicit user authorization for a bounded evidence excerpt read. */
  evidence_read_authorized: boolean;
  /** Fresh one-use authorization bound to an exact Jira report publication. */
  report_publication_authorization?: QaReportWriteAuthorization;
};

export type QaMcpHostAuthorizationRequest = {
  project: QaProjectIdentity;
  session_id: string;
  run_id: string;
  action: 'review' | 'evidence_read' | 'publish_report';
  issue_key?: string;
  site?: string;
  operation?: 'publish_qa_report';
};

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

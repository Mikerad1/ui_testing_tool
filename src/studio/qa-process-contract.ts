/** Studio view DTOs. The browser never imports Forge transports, raw evidence, or credentials. */
export type StudioQaProcessSetup = {
  enabled: boolean;
  connectors: { id: string; label: string; jira_projects: string[]; available: boolean }[];
  recent: { run_id: string; issue_key: string; created_at: string }[];
};
export type StudioQaProcessView = {
  run_id: string;
  connector_id: string;
  issue_key: string;
  work_item_id: number;
  collection: 'queued' | 'pending' | 'ready' | 'failed';
  lifecycle: { generation_status: string; execution_status: string };
  summary: string;
  retry_after_ms: number;
  problems: { code: string; source: string; retryable: boolean }[];
  truncated: boolean;
  sources: { kind: string; label: string; detail: string; url: string; revision: string }[];
  questions: { id: string; text: string; answer?: string }[];
  scenario_count: number;
  retryable: boolean;
  can_respond: boolean;
};

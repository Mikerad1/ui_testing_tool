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
  context_revision?: string;
  warnings: string[];
  execution?: StudioQaExecutionView;
  review?: {
    revision: string; offset: number; selected_ids: string[]; approved: boolean;
    coverage: { percent: number; total: number; covered: number; missing: string[] };
    scenarios: { id: string; title: string; description: string; requirements: { id: string; title: string; criteria: string[]; url?: string }[]; evidence_ids: string[];
      assumptions: string[]; steps: { keyword: string; text: string }[] }[];
  };
};

export type StudioQaExecutionView = {
  target: { environment: string; origin: string; browser: string; classification: string } | null;
  scope?: string;
  can_request: boolean;
  permit: boolean;
  attempt?: { id: string; number: number; status: string };
  total: number;
  offset: number;
  summary: { passed: number; failed: number; blocked: number; not_run: number; remaining: number };
  scenarios: {
    id: string;
    title: string;
    requirement_ids: string[];
    outcome: 'queued' | 'passed' | 'failed' | 'blocked' | 'not_run';
    reason?: string;
    evidence: { run_id: string; validated_at: string }[];
    files: { path: string; change: string; verification: string }[];
  }[];
  automation_skip_reason?: string;
};

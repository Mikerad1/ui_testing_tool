export type JiraTestDestination = {
  site: string;
  project: string;
  source_issue: string;
  issue_types: { id: string; name: string }[];
  xray_enabled: boolean;
};

export type JiraTestWriteFields = {
  project: { key: string };
  issuetype: { id: string };
  summary: string;
  description: { type: 'doc'; version: 1; content: { type: 'paragraph'; content: { type: 'text'; text: string; marks?: { type: 'link'; attrs: { href: string } }[] }[] }[] };
  labels: string[];
};

export type JiraTestPreview = {
  approval_token: string;
  issue_type_id: string;
  issue_type_name: string;
  site: string;
  project: string;
  source_issue: string;
  revision: string;
  issues: { scenario_id: string; fields: JiraTestWriteFields; state: 'ready' | 'created' | 'check_jira'; issue_key?: string }[];
};

export type JiraTestPublishResult = {
  next_offset?: number;
  issues: { scenario_id: string; state: 'created' | 'check_jira' | 'rejected'; issue_key?: string; message?: string }[];
};

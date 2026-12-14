import { createHash } from 'node:crypto';
import type { QaConfig } from '../../config/qa.js';
import type { QaFailure, QaPortResult, JiraPort, QaProjectIdentity, Requirement, SourceRef } from '../contracts/index.js';
import { RequirementSchema } from '../contracts/index.js';

type JiraSourceConfig = NonNullable<QaConfig['sources']>;
export type JiraProviderConfig = Extract<JiraSourceConfig['providers'][number], { id: 'jira' }>;

export type JiraReadErrorCode =
  | 'invalid_issue_key'
  | 'invalid_page_size'
  | 'invalid_cursor'
  | 'credentials_missing'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'timeout'
  | 'redirect_refused'
  | 'request_failed'
  | 'invalid_response'
  | 'response_too_large'
  | 'pagination_limit'
  | 'missing_acceptance_criteria';

export class JiraReadError extends Error {
  readonly code: JiraReadErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(code: JiraReadErrorCode, message: string, options: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'JiraReadError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

export type JiraTextReference = {
  kind: 'link' | 'mention' | 'media' | 'inline_card';
  target: string;
  label: string;
  path: string;
};

export type JiraNormalizedText = {
  text: string;
  references: JiraTextReference[];
};

export type JiraIssueReference = {
  issue_key: string;
  issue_id: string | null;
  summary: string | null;
};

export type JiraIssueLink = {
  link_type_id: string | null;
  link_type: string | null;
  inward_description: string | null;
  outward_description: string | null;
  inward: JiraIssueReference | null;
  outward: JiraIssueReference | null;
};

export type JiraAcceptanceCriteriaField = {
  field_id: string;
  value: JiraNormalizedText | null;
};

export type JiraIssueResource = {
  issue_key: string;
  issue_id: string | null;
  summary: string | null;
  description: JiraNormalizedText | null;
  acceptance_criteria_fields: JiraAcceptanceCriteriaField[];
  issue_type: { id: string | null; name: string | null } | null;
  status: { id: string | null; name: string | null } | null;
  created_at: string | null;
  updated_at: string | null;
  resolved_at: string | null;
  parent: JiraIssueReference | null;
  subtasks: JiraIssueReference[];
  issue_links: JiraIssueLink[];
  missing_fields: string[];
  source_ref: SourceRef;
};

export type JiraCommentResource = {
  comment_id: string;
  author: { account_id: string | null; display_name: string | null } | null;
  created_at: string | null;
  updated_at: string | null;
  body: JiraNormalizedText | null;
  missing_fields: string[];
};

export type JiraCommentPage = {
  issue_key: string;
  start_at: number;
  total: number;
  comments: JiraCommentResource[];
  next_cursor?: string;
};

export type JiraRestAdapterOptions = {
  fetcher?: typeof fetch;
  environment?: NodeJS.ProcessEnv;
  timeout_ms?: number;
  max_response_bytes?: number;
};

const issueKeyPattern = /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/;
const defaultTimeoutMs = 15_000;
const defaultMaxResponseBytes = 1_048_576;
const defaultCommentPageSize = 100;
const maxCommentPageSize = 100;
const maxCommentCount = 1_000;
const maxAdfDepth = 128;
const maxAdfNodes = 50_000;
const maxTextReferences = 1_000;
const issueFieldNames = ['summary', 'description', 'issuetype', 'status', 'created', 'updated', 'resolutiondate', 'parent', 'subtasks', 'issuelinks'] as const;

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function recordId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function normalizePlainText(value: string): JiraNormalizedText {
  return { text: value.replace(/\r\n?/g, '\n').trim(), references: [] };
}

export function normalizeContent(value: unknown, fieldPath: string): JiraNormalizedText | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return normalizePlainText(value);
  if (Array.isArray(value)) {
    const normalized = value.map((item, index) => normalizeContent(item, `${fieldPath}[${index}]`)).filter((item): item is JiraNormalizedText => item !== null);
    return {
      text: normalized.map(item => item.text).filter(Boolean).join('\n').trim(),
      references: normalized.flatMap(item => item.references),
    };
  }
  if (!isRecord(value)) throw new JiraReadError('invalid_response', `Jira returned an unsupported value for ${fieldPath}.`);
  if (value.type === 'doc' || Array.isArray(value.content)) return normalizeAdf(value, fieldPath);
  if (typeof value.value === 'string') return normalizePlainText(value.value);
  if (typeof value.text === 'string') return normalizePlainText(value.text);
  throw new JiraReadError('invalid_response', `Jira returned an unsupported value for ${fieldPath}.`);
}

function normalizeAdf(document: UnknownRecord, fieldPath: string): JiraNormalizedText {
  const references: JiraTextReference[] = [];
  let visited = 0;
  const addReference = (reference: JiraTextReference): void => {
    if (references.length >= maxTextReferences) throw new JiraReadError('response_too_large', 'Jira content contains too many references.');
    if (reference.target) references.push(reference);
  };
  const visit = (nodeValue: unknown, nodePath: string, depth: number): string => {
    visited += 1;
    if (visited > maxAdfNodes || depth > maxAdfDepth) throw new JiraReadError('response_too_large', 'Jira document structure exceeds the safe limit.');
    if (!isRecord(nodeValue) || typeof nodeValue.type !== 'string') throw new JiraReadError('invalid_response', `Jira returned invalid document content for ${fieldPath}.`);

    const type = nodeValue.type;
    const attrs = isRecord(nodeValue.attrs) ? nodeValue.attrs : {};
    if (type === 'text') {
      const text = typeof nodeValue.text === 'string' ? nodeValue.text : '';
      if (Array.isArray(nodeValue.marks)) {
        nodeValue.marks.forEach((mark, markIndex) => {
          if (!isRecord(mark) || mark.type !== 'link') return;
          const markAttrs = isRecord(mark.attrs) ? mark.attrs : {};
          const target = stringOrNull(markAttrs.href);
          if (target) addReference({ kind: 'link', target, label: text, path: `${nodePath}.marks[${markIndex}]` });
        });
      }
      return text;
    }
    if (type === 'hardBreak') return '\n';
    if (type === 'mention') {
      const target = stringOrNull(attrs.id) ?? stringOrNull(attrs.userId) ?? '';
      const label = stringOrNull(attrs.text) ?? (target ? `@${target}` : '');
      if (target) addReference({ kind: 'mention', target, label, path: nodePath });
      return label;
    }
    if (type === 'inlineCard') {
      const target = stringOrNull(attrs.url) ?? '';
      const label = stringOrNull(attrs.title) ?? target;
      if (target) addReference({ kind: 'inline_card', target, label, path: nodePath });
      return label;
    }
    if (type === 'media') {
      const target = stringOrNull(attrs.url) ?? stringOrNull(attrs.id) ?? '';
      const label = stringOrNull(attrs.alt) ?? '';
      if (target) addReference({ kind: 'media', target, label, path: nodePath });
      return label;
    }

    const children = Array.isArray(nodeValue.content) ? nodeValue.content.map((child, index) => visit(child, `${nodePath}.content[${index}]`, depth + 1)) : [];
    switch (type) {
      case 'doc':
        return children.join('\n');
      case 'paragraph':
      case 'heading':
      case 'blockquote':
      case 'codeBlock':
      case 'listItem':
      case 'tableCell':
      case 'tableHeader':
        return `${children.join('')}${children.length ? '\n' : ''}`;
      case 'bulletList':
        return children.map(item => `- ${item.trim()}`).join('\n');
      case 'orderedList':
        return children.map((item, index) => `${index + 1}. ${item.trim()}`).join('\n');
      case 'tableRow':
        return `${children.map(item => item.trim()).join(' | ')}\n`;
      case 'table':
        return children.join('');
      default:
        return children.join('');
    }
  };

  if (document.type !== 'doc' || !Array.isArray(document.content)) throw new JiraReadError('invalid_response', `Jira returned invalid document content for ${fieldPath}.`);
  const text = visit(document, fieldPath, 0).split('\n').map(line => line.trimEnd()).join('\n').trim();
  return { text, references };
}

function objectSummary(value: unknown): { id: string | null; name: string | null } | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new JiraReadError('invalid_response', 'Jira returned invalid issue metadata.');
  return { id: recordId(value.id), name: stringOrNull(value.name) };
}

function issueReference(value: unknown): JiraIssueReference | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new JiraReadError('invalid_response', 'Jira returned invalid issue relationship metadata.');
  const issueKey = stringOrNull(value.key);
  if (!issueKey) throw new JiraReadError('invalid_response', 'Jira returned an issue relationship without a key.');
  const fields = isRecord(value.fields) ? value.fields : {};
  return { issue_key: issueKey, issue_id: recordId(value.id), summary: stringOrNull(fields.summary) };
}

function issueLinks(value: unknown): JiraIssueLink[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new JiraReadError('invalid_response', 'Jira returned invalid issue links.');
  return value.map(item => {
    if (!isRecord(item)) throw new JiraReadError('invalid_response', 'Jira returned invalid issue link metadata.');
    const type = isRecord(item.type) ? item.type : {};
    return {
      link_type_id: recordId(type.id),
      link_type: stringOrNull(type.name),
      inward_description: stringOrNull(type.inward),
      outward_description: stringOrNull(type.outward),
      inward: issueReference(item.inwardIssue),
      outward: issueReference(item.outwardIssue),
    };
  });
}

function issueKeyForRead(issueKey: string): void {
  if (!issueKeyPattern.test(issueKey)) throw new JiraReadError('invalid_issue_key', 'Jira issue key is invalid.');
}

function apiUrl(endpoint: string, path: string, query?: Record<string, string>): string {
  const url = new URL(endpoint);
  const prefix = url.pathname.replace(/\/+$/, '');
  url.pathname = `${prefix}/rest/api/3/${path}`;
  url.search = '';
  url.hash = '';
  for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
  return url.toString();
}

function validateEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new TypeError('Jira endpoint must be a configured HTTPS URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new TypeError('Jira endpoint must be a configured HTTPS URL without credentials, query, or fragment.');
  }
  return url.toString();
}

function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cursor)) throw new JiraReadError('invalid_cursor', 'Jira comment cursor is invalid.');
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    throw new JiraReadError('invalid_cursor', 'Jira comment cursor is invalid.');
  }
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== cursor) throw new JiraReadError('invalid_cursor', 'Jira comment cursor is invalid.');
  const match = decoded.match(/^comment-offset:(0|[1-9][0-9]*)$/);
  const startAt = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(startAt) || startAt < 0 || startAt > maxCommentCount) throw new JiraReadError('invalid_cursor', 'Jira comment cursor is invalid.');
  return startAt;
}

function encodeCursor(startAt: number): string {
  return Buffer.from(`comment-offset:${startAt}`, 'utf8').toString('base64url');
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  let milliseconds: number;
  if (/^\d+(?:\.\d+)?$/.test(header.trim())) milliseconds = Number(header.trim()) * 1000;
  else {
    const date = Date.parse(header);
    if (!Number.isFinite(date)) return undefined;
    milliseconds = date - Date.now();
  }
  if (!Number.isFinite(milliseconds)) return undefined;
  return Math.max(0, Math.min(300_000, Math.round(milliseconds)));
}

async function boundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new JiraReadError('response_too_large', 'Jira response exceeded the configured safe size limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function retryableError(error: JiraReadError): boolean {
  if (error.code === 'request_failed' && error.status !== undefined) return error.status >= 500;
  return error.code === 'timeout' || error.code === 'request_failed' || error.code === 'rate_limited';
}

function portFailure(error: unknown): QaFailure {
  const jiraError = error instanceof JiraReadError
    ? error
    : new JiraReadError('request_failed', 'Jira request failed.');
  const code: QaFailure['code'] = jiraError.code === 'invalid_issue_key' || jiraError.code === 'invalid_cursor'
    ? 'invalid_request'
    : jiraError.code === 'invalid_page_size'
      ? 'invalid_request'
      : jiraError.code === 'not_found' || jiraError.code === 'missing_acceptance_criteria'
        ? 'not_found'
        : 'provider_unavailable';
  const failure: QaFailure = {
    code,
    message: jiraError.message,
    retryable: retryableError(jiraError),
    provider: 'jira',
  };
  if (jiraError.code === 'rate_limited' && jiraError.retryAfterMs !== undefined) failure.retry_after_ms = jiraError.retryAfterMs;
  return failure;
}

/** Exact-key, read-only Jira REST adapter. Its fetch transport is injectable for host bridges and tests. */
export class JiraRestAdapter implements JiraPort {
  private readonly endpoint: string;
  private readonly fetcher: typeof fetch;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(private readonly provider: JiraProviderConfig, options: JiraRestAdapterOptions = {}) {
    this.endpoint = validateEndpoint(provider.endpoint);
    const fieldIds = provider.acceptance_criteria_field_ids ?? [];
    if (fieldIds.length > 20 || fieldIds.some(field => !/^customfield_[1-9][0-9]*$/.test(field)) || new Set(fieldIds).size !== fieldIds.length) {
      throw new TypeError('Jira acceptance-criteria field IDs must be unique customfield_<number> IDs, with at most 20 entries.');
    }
    this.fetcher = options.fetcher ?? fetch;
    this.environment = options.environment ?? process.env;
    this.timeoutMs = options.timeout_ms ?? defaultTimeoutMs;
    this.maxResponseBytes = options.max_response_bytes ?? defaultMaxResponseBytes;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 120_000) throw new TypeError('Jira request timeout must be between 1 and 120000 ms.');
    if (!Number.isSafeInteger(this.maxResponseBytes) || this.maxResponseBytes < 1 || this.maxResponseBytes > 10_485_760) throw new TypeError('Jira response limit must be between 1 and 10485760 bytes.');
  }

  /** Read only workflow metadata; never load descriptions, comments or attachments. */
  async getIssueWorkflowStatus(issueKey: string): Promise<string | null> {
    issueKeyForRead(issueKey);
    const data = await this.getJson(apiUrl(this.endpoint, `issue/${encodeURIComponent(issueKey)}`, { fields: 'status' }));
    if (!isRecord(data) || data.key !== issueKey || !isRecord(data.fields)) {
      throw new JiraReadError('invalid_response', 'Jira returned an issue response that did not match the requested issue key.');
    }
    return objectSummary(data.fields.status)?.name?.slice(0, 128) ?? null;
  }

  async getIssueResource(issueKey: string): Promise<JiraIssueResource> {
    issueKeyForRead(issueKey);
    const fieldIds = this.provider.acceptance_criteria_field_ids ?? [];
    const fields = [...issueFieldNames, ...fieldIds].join(',');
    const data = await this.getJson(apiUrl(this.endpoint, `issue/${encodeURIComponent(issueKey)}`, { fields }));
    return this.parseIssue(data, issueKey, fieldIds);
  }

  async getCommentsResource(issueKey: string, options: { cursor?: string; page_size?: number; newest_first?: boolean } = {}): Promise<JiraCommentPage> {
    issueKeyForRead(issueKey);
    const startAt = decodeCursor(options.cursor);
    const pageSize = options.page_size ?? defaultCommentPageSize;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > maxCommentPageSize) throw new JiraReadError('invalid_page_size', 'Jira comment page size must be between 1 and 100.');
    const data = await this.getJson(apiUrl(this.endpoint, `issue/${encodeURIComponent(issueKey)}/comment`, {
      startAt: String(startAt),
      maxResults: String(pageSize),
      ...(options.newest_first ? { orderBy: '-created' } : {}),
    }));
    if (!isRecord(data) || !Number.isSafeInteger(data.startAt) || data.startAt !== startAt || !Number.isSafeInteger(data.total) || (data.total as number) < 0 || !Array.isArray(data.comments)) {
      throw new JiraReadError('invalid_response', 'Jira returned incomplete comment pagination metadata.');
    }
    const total = data.total as number;
    if (total > maxCommentCount) throw new JiraReadError('pagination_limit', `Jira issue has more than ${maxCommentCount} comments.`);
    if (data.comments.length > pageSize || startAt + data.comments.length > total || (data.comments.length === 0 && startAt < total)) {
      throw new JiraReadError('invalid_response', 'Jira returned an incomplete comment page.');
    }
    const comments = data.comments.map((comment, index) => this.parseComment(comment, index));
    const nextStart = startAt + comments.length;
    const page: JiraCommentPage = { issue_key: issueKey, start_at: startAt, total, comments };
    if (nextStart < total) page.next_cursor = encodeCursor(nextStart);
    return page;
  }

  async getRequirements(input: { project: QaProjectIdentity; requirement_ids: readonly string[] }): Promise<QaPortResult<Requirement[]>> {
    void input.project;
    try {
      if (!Array.isArray(input.requirement_ids) || input.requirement_ids.length < 1 || input.requirement_ids.length > 250) {
        throw new JiraReadError('invalid_issue_key', 'Provide between 1 and 250 explicit Jira issue keys.');
      }
      if (new Set(input.requirement_ids).size !== input.requirement_ids.length) throw new JiraReadError('invalid_issue_key', 'Jira issue keys must be unique.');
      const requirements: Requirement[] = [];
      for (const issueKey of input.requirement_ids) {
        const issue = await this.getIssueResource(issueKey);
        if (!issue.summary) throw new JiraReadError('invalid_response', 'Jira issue is missing its summary.');
        const acceptanceCriteria = issue.acceptance_criteria_fields.flatMap(field => {
          if (!field.value?.text) return [];
          return field.value.text.split(/\n+/).map(criterion => criterion.trim()).filter(Boolean);
        });
        if (acceptanceCriteria.length === 0) throw new JiraReadError('missing_acceptance_criteria', 'Jira issue has no value in its configured acceptance-criteria fields.');
        let requirement: Requirement;
        try {
          requirement = RequirementSchema.parse({
            requirement_id: issue.issue_key,
            revision: issue.source_ref.revision,
            title: issue.summary,
            description: issue.description?.text ?? '',
            acceptance_criteria: acceptanceCriteria,
            source_refs: [issue.source_ref],
          });
        } catch {
          throw new JiraReadError('invalid_response', 'Jira issue content exceeds the shared QA requirement limits.');
        }
        requirements.push(requirement);
      }
      return { ok: true, value: requirements };
    } catch (error) {
      return { ok: false, error: portFailure(error) };
    }
  }

  private credentials(): string {
    const tokenEnv = this.provider.credential_env ?? 'JIRA_API_TOKEN';
    const email = this.environment.JIRA_EMAIL;
    const token = this.environment[tokenEnv];
    if (!email || !token || /[\r\n]/.test(email)) throw new JiraReadError('credentials_missing', 'Jira credentials are not configured in the process environment.');
    return `Basic ${Buffer.from(`${email}:${token}`, 'utf8').toString('base64')}`;
  }

  private async getJson(url: string): Promise<unknown> {
    const authorization = this.credentials();
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'GET',
        headers: { Authorization: authorization, Accept: 'application/json' },
        redirect: 'manual',
        signal,
      });
    } catch {
      if (signal.aborted) throw new JiraReadError('timeout', 'Jira request timed out.');
      throw new JiraReadError('request_failed', 'Jira request failed before a response was received.');
    }
    let responseError: JiraReadError | undefined;
    if (response.status >= 300 && response.status < 400) responseError = new JiraReadError('redirect_refused', 'Jira redirect refused; credentials were not forwarded.', { status: response.status });
    else if (response.status === 401) responseError = new JiraReadError('unauthorized', 'Jira rejected the configured credentials.', { status: response.status });
    else if (response.status === 403) responseError = new JiraReadError('forbidden', 'Jira denied access to the requested issue resource.', { status: response.status });
    else if (response.status === 404) responseError = new JiraReadError('not_found', 'The requested Jira issue resource was not found.', { status: response.status });
    else if (response.status === 429) responseError = new JiraReadError('rate_limited', 'Jira rate limited the request.', { status: response.status, retryAfterMs: retryAfterMs(response.headers.get('retry-after')) });
    else if (!response.ok) responseError = new JiraReadError('request_failed', `Jira returned HTTP ${response.status}.`, { status: response.status });
    if (responseError) {
      try { await response.body?.cancel(); } catch { /* Keep the safe status error. */ }
      throw responseError;
    }
    let text: string;
    try {
      text = await boundedResponseText(response, this.maxResponseBytes);
    } catch (error) {
      if (error instanceof JiraReadError) throw error;
      if (signal.aborted) throw new JiraReadError('timeout', 'Jira request timed out.');
      throw new JiraReadError('request_failed', 'Jira response could not be read.');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new JiraReadError('invalid_response', 'Jira returned invalid JSON.');
    }
  }

  private browseUrl(issueKey: string): string {
    const url = new URL(this.endpoint);
    const basePath = url.pathname.replace(/\/rest\/api\/3\/?$/i, '').replace(/\/+$/, '');
    url.pathname = `${basePath}/browse/${encodeURIComponent(issueKey)}`;
    url.search = '';
    url.hash = '';
    return url.toString();
  }

  private parseIssue(data: unknown, requestedKey: string, fieldIds: readonly string[]): JiraIssueResource {
    if (!isRecord(data) || !isRecord(data.fields) || data.key !== requestedKey) throw new JiraReadError('invalid_response', 'Jira returned an issue response that did not match the requested issue key.');
    const fields = data.fields;
    const missing = (field: string) => !Object.prototype.hasOwnProperty.call(fields, field);
    const missingFields: string[] = issueFieldNames.filter(missing);
    for (const fieldId of fieldIds) if (missing(fieldId)) missingFields.push(fieldId);
    const summary = stringOrNull(fields.summary);
    const description = normalizeContent(fields.description, 'description');
    const acceptanceCriteriaFields = fieldIds.map(fieldId => ({
      field_id: fieldId,
      value: normalizeContent(fields[fieldId], fieldId),
    }));
    const parent = issueReference(fields.parent);
    const subtasksValue = fields.subtasks;
    if (subtasksValue !== null && subtasksValue !== undefined && !Array.isArray(subtasksValue)) throw new JiraReadError('invalid_response', 'Jira returned invalid subtask metadata.');
    const subtasks = Array.isArray(subtasksValue) ? subtasksValue.map(issueReference).filter((item): item is JiraIssueReference => item !== null) : [];
    const type = objectSummary(fields.issuetype);
    const status = objectSummary(fields.status);
    const created = fields.created === null || fields.created === undefined ? null : stringOrNull(fields.created);
    const updated = fields.updated === null || fields.updated === undefined ? null : stringOrNull(fields.updated);
    const resolved = fields.resolutiondate === null || fields.resolutiondate === undefined ? null : stringOrNull(fields.resolutiondate);
    if ((fields.created != null && created === null) || (fields.updated != null && updated === null) || (fields.resolutiondate != null && resolved === null)) {
      throw new JiraReadError('invalid_response', 'Jira returned invalid issue timestamps.');
    }
    const revision = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    const issueId = recordId(data.id);
    const sourceRef: SourceRef = {
      source_id: `jira:${requestedKey}`,
      source_type: 'requirement',
      revision: `sha256:${revision}`,
      locator: this.browseUrl(requestedKey),
    };
    return {
      issue_key: requestedKey,
      issue_id: issueId,
      summary,
      description,
      acceptance_criteria_fields: acceptanceCriteriaFields,
      issue_type: type,
      status,
      created_at: created,
      updated_at: updated,
      resolved_at: resolved,
      parent,
      subtasks,
      issue_links: issueLinks(fields.issuelinks),
      missing_fields: missingFields,
      source_ref: sourceRef,
    };
  }

  private parseComment(value: unknown, index: number): JiraCommentResource {
    if (!isRecord(value)) throw new JiraReadError('invalid_response', `Jira returned invalid comment ${index}.`);
    const missingFields: string[] = [];
    if (!Object.prototype.hasOwnProperty.call(value, 'body')) missingFields.push('body');
    if (!Object.prototype.hasOwnProperty.call(value, 'author')) missingFields.push('author');
    if (!Object.prototype.hasOwnProperty.call(value, 'created')) missingFields.push('created');
    if (!Object.prototype.hasOwnProperty.call(value, 'updated')) missingFields.push('updated');
    const commentId = recordId(value.id);
    if (!commentId) throw new JiraReadError('invalid_response', `Jira returned a comment without an ID at position ${index}.`);
    const authorValue = value.author;
    let author: JiraCommentResource['author'] = null;
    if (authorValue !== null && authorValue !== undefined) {
      if (!isRecord(authorValue)) throw new JiraReadError('invalid_response', `Jira returned invalid author metadata for comment ${index}.`);
      author = { account_id: stringOrNull(authorValue.accountId), display_name: stringOrNull(authorValue.displayName) };
    }
    const body = normalizeContent(value.body, `comment[${index}].body`);
    const created = value.created === null || value.created === undefined ? null : stringOrNull(value.created);
    const updated = value.updated === null || value.updated === undefined ? null : stringOrNull(value.updated);
    if ((value.created != null && created === null) || (value.updated != null && updated === null)) throw new JiraReadError('invalid_response', `Jira returned invalid timestamps for comment ${index}.`);
    return { comment_id: commentId, author, created_at: created, updated_at: updated, body, missing_fields: missingFields };
  }
}

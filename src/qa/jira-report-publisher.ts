import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { JiraProviderConfig } from './jira/rest.js';
import { QaProjectIdentitySchema, type QaProjectIdentity } from './contracts/index.js';
import type { QaReportArtifactRef } from './reporting.js';

export const QA_REPORT_PUBLICATION_OPERATION = 'publish_qa_report' as const;
const maxSummaryBytes = 8_000;
const maxResponseBytes = 1_000_000;
const commentPageSize = 100;
const maxCommentCount = 1_000;

export type QaReportWriteAuthorization = {
  source: 'authenticated_host';
  explicit_human_approval: true;
  authorization_id: string;
  authorized_at: string;
  issue_key: string;
  site: string;
  operation: typeof QA_REPORT_PUBLICATION_OPERATION;
  /** Hash of the exact project/session/run/action scope confirmed by the MCP host. */
  scope_hash?: string;
};

export interface QaReportAuthorizationPort {
  /** Consume a single-use host authorization for exactly one target write. */
  consume(input: {
    project: QaProjectIdentity;
    issue_key: string;
    site: string;
    operation: typeof QA_REPORT_PUBLICATION_OPERATION;
    authorization_id: string;
  }): Promise<boolean>;
}

export type QaReportPublicationRequest = {
  project: QaProjectIdentity;
  issue_key: string;
  site: string;
  summary: string;
  artifact_refs: readonly QaReportArtifactRef[];
  write?: boolean;
  authorization?: QaReportWriteAuthorization;
};

export type QaReportPublicationResult =
  | { status: 'dry_run'; issue_key: string; site: string; marker: string }
  | { status: 'already_published'; issue_key: string; site: string; marker: string; comment_id?: string }
  | { status: 'published'; issue_key: string; site: string; marker: string; comment_id: string }
  | { status: 'ambiguous'; issue_key: string; site: string; marker: string; message: string };

export type JiraQaReportPublisherOptions = {
  provider: JiraProviderConfig;
  authorization: QaReportAuthorizationPort;
  fetcher?: typeof fetch;
  environment?: Readonly<Record<string, string | undefined>>;
  known_secrets?: readonly string[];
  now?: () => Date;
};

export class QaReportPublicationError extends Error {
  constructor(readonly code: 'invalid_request' | 'site_mismatch' | 'authorization_required' | 'authorization_denied' | 'credentials_missing' | 'preflight_failed', message: string) {
    super(message);
    this.name = 'QaReportPublicationError';
  }
}

export class JiraQaReportPublisher {
  readonly #provider: JiraProviderConfig;
  readonly #authorization: QaReportAuthorizationPort;
  readonly #fetcher: typeof fetch;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #knownSecrets: readonly string[];
  readonly #now: () => Date;

  constructor(options: JiraQaReportPublisherOptions) {
    this.#provider = options.provider;
    this.#authorization = options.authorization;
    this.#fetcher = options.fetcher ?? fetch;
    this.#environment = options.environment ?? process.env;
    this.#knownSecrets = (options.known_secrets ?? []).filter(secret => secret.length > 0);
    this.#now = options.now ?? (() => new Date());
  }

  async publish(input: QaReportPublicationRequest): Promise<QaReportPublicationResult> {
    let project: QaProjectIdentity;
    try { project = QaProjectIdentitySchema.parse(input.project) as QaProjectIdentity; } catch { throw new QaReportPublicationError('invalid_request', 'QA report project identity is invalid.'); }
    const target = validateTarget(input.issue_key, input.site, this.#provider.endpoint);
    if (Buffer.byteLength(input.summary, 'utf8') > maxSummaryBytes || input.summary.trim().length === 0) {
      throw new QaReportPublicationError('invalid_request', 'QA report publication summary is empty or exceeds the safe size limit.');
    }
    if (input.artifact_refs.length > 3 || input.artifact_refs.some(ref => !validArtifactRef(ref))) {
      throw new QaReportPublicationError('invalid_request', 'QA report publication artifact references are invalid.');
    }
    const dryRunSummary = sanitizePublicationText(input.summary, this.#knownSecrets);
    if (input.write !== true) {
      const marker = publicationMarker(project, input.issue_key, target.site, dryRunSummary, input.artifact_refs);
      return { status: 'dry_run', issue_key: input.issue_key, site: target.site, marker };
    }

    const authorization = validateAuthorization(input.authorization, input.issue_key, target.site, this.#now());
    const email = this.#environment.JIRA_EMAIL;
    const tokenName = this.#provider.credential_env ?? 'JIRA_API_TOKEN';
    const token = this.#environment[tokenName];
    if (!email || !token || /[\r\n]/u.test(email) || /[\r\n]/u.test(token)) {
      throw new QaReportPublicationError('credentials_missing', 'Jira report publication credentials are not configured.');
    }
    const safeSummary = sanitizePublicationText(input.summary, [...this.#knownSecrets, email, token]);
    const marker = publicationMarker(project, input.issue_key, target.site, safeSummary, input.artifact_refs);
    let authorized: boolean;
    try {
      authorized = await this.#authorization.consume({
        project,
        issue_key: input.issue_key,
        site: target.site,
        operation: QA_REPORT_PUBLICATION_OPERATION,
        authorization_id: authorization.authorization_id,
      });
    } catch {
      throw new QaReportPublicationError('authorization_denied', 'Host authorization could not be verified for this Jira report write.');
    }
    if (!authorized) throw new QaReportPublicationError('authorization_denied', 'Jira report publication authorization was declined or already consumed.');
    const authHeader = `Basic ${Buffer.from(`${email}:${token}`, 'utf8').toString('base64')}`;
    const commentUrl = apiUrl(this.#provider.endpoint, `issue/${encodeURIComponent(input.issue_key)}/comment`);
    const existingCommentId = await this.#findMarker(commentUrl, authHeader, marker);
    if (existingCommentId !== undefined) {
      return { status: 'already_published', issue_key: input.issue_key, site: target.site, marker, ...(existingCommentId ? { comment_id: existingCommentId } : {}) };
    }

    const body = {
      body: {
        type: 'doc',
        version: 1,
        content: toAdfParagraphs(`${safeSummary}\n\nLocal QA report artifacts:\n${input.artifact_refs.map(ref => `- ${ref.path}`).join('\n')}\n\n${marker}`),
      },
    };
    let response: Response;
    try {
      response = await this.#fetcher(commentUrl, {
        method: 'POST',
        headers: { Authorization: authHeader, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return { status: 'ambiguous', issue_key: input.issue_key, site: target.site, marker, message: 'Jira did not confirm the comment result. Reconcile by checking the marker before another write.' };
    }
    if (response.status >= 300 && response.status < 400) {
      return { status: 'ambiguous', issue_key: input.issue_key, site: target.site, marker, message: 'Jira redirected the comment request; credentials were not forwarded and the result must be reconciled.' };
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* Keep the bounded outcome. */ }
      return { status: 'ambiguous', issue_key: input.issue_key, site: target.site, marker, message: `Jira returned HTTP ${response.status}; reconcile the marker before another write.` };
    }
    let text: string;
    try {
      text = await boundedResponseText(response);
    } catch {
      return { status: 'ambiguous', issue_key: input.issue_key, site: target.site, marker, message: 'Jira accepted a comment request but returned an unreadable result; reconcile the marker before another write.' };
    }
    let result: unknown;
    try { result = JSON.parse(text) as unknown; } catch {
      return { status: 'ambiguous', issue_key: input.issue_key, site: target.site, marker, message: 'Jira returned an invalid comment result; reconcile the marker before another write.' };
    }
    const commentId = isRecord(result) && (typeof result.id === 'string' || typeof result.id === 'number') ? String(result.id) : undefined;
    if (!commentId) return { status: 'ambiguous', issue_key: input.issue_key, site: target.site, marker, message: 'Jira did not return a comment ID; reconcile the marker before another write.' };
    return { status: 'published', issue_key: input.issue_key, site: target.site, marker, comment_id: commentId };
  }

  async #findMarker(commentUrl: string, authHeader: string, marker: string): Promise<string | null | undefined> {
    let expectedTotal: number | undefined;
    let inspected = 0;
    while (expectedTotal === undefined || inspected < expectedTotal) {
      const url = new URL(commentUrl);
      url.searchParams.set('startAt', String(inspected));
      url.searchParams.set('maxResults', String(commentPageSize));
      let response: Response;
      try {
        response = await this.#fetcher(url, { headers: { Authorization: authHeader, Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      } catch {
        throw new QaReportPublicationError('preflight_failed', 'Jira comment preflight failed; no report comment was written.');
      }
      if (response.status >= 300 && response.status < 400 || !response.ok) {
        try { await response.body?.cancel(); } catch { /* Keep the safe error. */ }
        throw new QaReportPublicationError('preflight_failed', 'Jira comment preflight was not successful; no report comment was written.');
      }
      let data: unknown;
      try { data = JSON.parse(await boundedResponseText(response)) as unknown; } catch {
        throw new QaReportPublicationError('preflight_failed', 'Jira comment preflight returned invalid data; no report comment was written.');
      }
      if (!isRecord(data) || data.startAt !== inspected || !Number.isSafeInteger(data.total) || Number(data.total) < 0 || !Array.isArray(data.comments)) {
        throw new QaReportPublicationError('preflight_failed', 'Jira comment pagination was incomplete; no report comment was written.');
      }
      if (expectedTotal === undefined) {
        expectedTotal = Number(data.total);
        if (expectedTotal > maxCommentCount) throw new QaReportPublicationError('preflight_failed', 'Jira comment history exceeds the safe publication preflight limit.');
      } else if (data.total !== expectedTotal) throw new QaReportPublicationError('preflight_failed', 'Jira comment history changed during preflight; no report comment was written.');
      if (data.comments.length > commentPageSize || inspected + data.comments.length > expectedTotal || (data.comments.length === 0 && inspected < expectedTotal)) {
        throw new QaReportPublicationError('preflight_failed', 'Jira returned an incomplete comment page; no report comment was written.');
      }
      const prior = data.comments.find((item: unknown) => JSON.stringify(item).includes(marker));
      if (prior !== undefined) return isRecord(prior) && (typeof prior.id === 'string' || typeof prior.id === 'number') ? String(prior.id) : null;
      inspected += data.comments.length;
      if (expectedTotal === 0) break;
      if (inspected < expectedTotal && data.comments.length !== commentPageSize) throw new QaReportPublicationError('preflight_failed', 'Jira returned a short comment page; no report comment was written.');
    }
    return undefined;
  }
}

function validateTarget(issueKey: string, siteInput: string, endpoint: string): { site: string } {
  if (!issueKeyPattern.test(issueKey)) throw new QaReportPublicationError('invalid_request', 'Jira issue key is invalid.');
  let site: URL;
  let configured: URL;
  try { site = new URL(siteInput); configured = new URL(endpoint); } catch { throw new QaReportPublicationError('invalid_request', 'Jira site is invalid.'); }
  if (site.protocol !== 'https:' || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+atlassian\.net$/iu.test(site.hostname) || site.port || site.username || site.password || site.pathname !== '/' || site.search || site.hash) {
    throw new QaReportPublicationError('invalid_request', 'Jira site must be an HTTPS *.atlassian.net origin.');
  }
  if (configured.protocol !== 'https:' || configured.username || configured.password || configured.search || configured.hash || configured.origin !== site.origin) {
    throw new QaReportPublicationError('site_mismatch', 'Jira site does not match the configured QA Jira provider.');
  }
  return { site: site.origin };
}

function validateAuthorization(value: QaReportWriteAuthorization | undefined, issueKey: string, site: string, now: Date): QaReportWriteAuthorization {
  if (!value) throw new QaReportPublicationError('authorization_required', 'Explicit host authorization is required for every Jira report write.');
  const authorizedAt = Date.parse(value.authorized_at);
  const ageMs = now.getTime() - authorizedAt;
  if (value.source !== 'authenticated_host' || value.explicit_human_approval !== true || value.issue_key !== issueKey || value.site !== site || value.operation !== QA_REPORT_PUBLICATION_OPERATION
    || (value.scope_hash !== undefined && !/^[a-f0-9]{64}$/iu.test(value.scope_hash))
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value.authorization_id) || !Number.isFinite(authorizedAt) || ageMs < -30_000 || ageMs > 5 * 60_000) {
    throw new QaReportPublicationError('authorization_denied', 'Host authorization is missing, stale, or does not match this exact Jira report write.');
  }
  return value;
}

function publicationMarker(project: QaProjectIdentity, issueKey: string, site: string, summary: string, refs: readonly QaReportArtifactRef[]): string {
  const hash = createHash('sha256').update(JSON.stringify({ project, issueKey, site, summary, refs: refs.map(ref => ({ path: ref.path, sha256: ref.sha256 })) })).digest('hex');
  return `QA-REPORT:${hash}`;
}

function validArtifactRef(ref: QaReportArtifactRef): boolean {
  if (!ref || !['markdown', 'json', 'gherkin'].includes(ref.format) || !Number.isSafeInteger(ref.byte_length) || ref.byte_length < 0 || !/^[a-f0-9]{64}$/iu.test(ref.sha256)) return false;
  if (typeof ref.path !== 'string' || ref.path.length > 2048 || /[\\\u0000-\u001f]/u.test(ref.path) || ref.path.startsWith('/')) return false;
  const segments = ref.path.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return false;
  return segments.some((segment, index) => segment === '.umb-managed' && segments[index + 1] === 'qa-reports');
}

function sanitizePublicationText(text: string, secrets: readonly string[]): string {
  let safe = text;
  for (const secret of secrets) if (secret) safe = safe.split(secret).join('[REDACTED]');
  return safe
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/\b[a-z0-9_-]*(?:api[_-]?key|api[_-]?token|token|access[_-]?token|refresh[_-]?token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/giu, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED]')
    .slice(0, maxSummaryBytes);
}

function apiUrl(endpoint: string, resource: string): string {
  const url = new URL(endpoint);
  const prefix = url.pathname.replace(/\/+$/u, '');
  url.pathname = `${prefix}/rest/api/3/${resource}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

async function boundedResponseText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  let byteCount = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteCount += value.byteLength;
      if (byteCount > maxResponseBytes) {
        await reader.cancel();
        throw new Error('oversize');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function toAdfParagraphs(text: string): Array<Record<string, unknown>> {
  return text.split(/\r?\n/u).map(line => ({
    type: 'paragraph',
    content: line.length ? [{ type: 'text', text: line }] : [],
  }));
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const issueKeyPattern = /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/u;

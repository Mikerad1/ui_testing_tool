import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { sanitizeDiagnosticText } from '../browser/diagnostics.js';
import {
  assertForgeContextResponse, FORGE_CONTEXT_MAX_BYTES, ForgeContextRequestSchema,
  ForgeContextResponseSchema, type ForgeContextResponse, type ForgeContextScope,
} from './forge-context.js';
import { normalizeContent } from './jira/rest.js';
import {
  AzureDevOpsAdapterError, AzureDevOpsPullRequestAdapter, readBoundedJson,
  type AzureDevOpsChangedPath, type AzureDevOpsWorkItemDiscoveryResult,
} from './providers/azure-devops.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
const policySchema = z.object({
  connector_id: id, project_id: id, environment_id: id,
  jira_site: z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]*\.atlassian\.net$/),
  jira_projects: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,19}$/)).min(1).max(25),
  jira_acceptance_field: z.string().regex(/^customfield_[0-9]{1,12}$/).optional(),
  ado_organization: z.string().regex(/^[a-z0-9][a-z0-9-]{0,49}$/i),
  ado_project_id: uuid, ado_project_name: z.string().min(1).max(128),
  ado_repositories: z.array(uuid).min(1).max(25),
}).strict();
export type ForgeProducerPolicy = z.infer<typeof policySchema>;
type Ready = Extract<ForgeContextResponse, { status: 'ready' }>;
type Failure = Extract<ForgeContextResponse, { status: 'failed' }>['errors'][number];
type HandlerInput = { method?: string; headers?: Record<string, string[]>; body?: string };
type HandlerOutput = { statusCode: number; headers: Record<string, string[]>; body: string };
type Request = z.infer<typeof ForgeContextRequestSchema>;

export type ForgeProducerReceipts = {
  get(key: string): Promise<unknown>;
  /** Atomically claim a short term lease, with expiry, across invocations. */
  claim(key: string): Promise<boolean>;
  release(key: string): Promise<void>;
  put(key: string, response: ForgeContextResponse): Promise<void>;
};

type Dependencies = {
  requestJira(path: string): Promise<Response>;
  adoFetch: typeof fetch;
  receipts: ForgeProducerReceipts;
  now?: () => Date;
};

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
function hash(value: string): string { return digest(value).toString('hex'); }
function json(statusCode: number, body: unknown): HandlerOutput {
  return { statusCode, headers: { 'Content-Type': ['application/json; charset=utf-8'], 'Cache-Control': ['no-store'] }, body: JSON.stringify(body) };
}

function envelope(request: Request): ForgeContextScope & { idempotency_key: string } {
  const { operation: _operation, correlation_id: _correlation, ...value } = request;
  return value;
}

function failure(source: Failure['source'], code: Failure['code'], retryable = false): Failure {
  return { source, code, retryable };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function scopedText(text: string, key: string, limit: number): string {
  const scoped = text.replace(/\b[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*\b/giu,
    match => match.toUpperCase() === key ? match : '[unselected Jira issue]');
  return sanitizeDiagnosticText(scoped, limit).replaceAll(/[^\P{Cc}\n\t\r]/gu, '');
}

function compactPatch(file: AzureDevOpsChangedPath, key: string): Ready['context']['pull_requests'][number]['files'][number] {
  const available = (value: typeof file.before) => value.status === 'available' || value.status === 'not_applicable';
  const filePath = file.path.slice(0, 1024);
  if (!available(file.before) || !available(file.after)) return { path: filePath, truncated: true };
  const lines = (value: typeof file.before) => value.content ? value.content.replace(/\r\n?/g, '\n').split('\n') : [];
  const before = lines(file.before), after = lines(file.after);
  let start = 0, suffix = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  if (start === before.length && start === after.length) return { path: filePath, truncated: file.path.length > 1024 };
  while (suffix < before.length - start && suffix < after.length - start
    && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  const removed = before.slice(start, before.length - suffix), added = after.slice(start, after.length - suffix);
  const excerpt = [
    `@@ -${removed.length ? start + 1 : start},${removed.length} +${added.length ? start + 1 : start},${added.length} @@`,
    ...removed.map(line => '-' + line), ...added.map(line => '+' + line),
  ].join('\n');
  const patch = scopedText(excerpt, key, 5_000);
  return { path: filePath, patch, truncated: file.path.length > 1024 || excerpt.length > 5_000 };
}

function boundedResult(value: Ready): ForgeContextResponse {
  const { limits, pull_requests: prs, warnings } = value.context;
  const maxBytes = limits.max_bytes;
  // Drop the largest section first while retaining requested issue/work item and provenance.
  while (Buffer.byteLength(JSON.stringify(value)) > maxBytes) {
    const pr = [...prs].reverse().find(entry => entry.files.length > 0);
    if (!pr) break;
    pr.files.pop();
    limits.omitted_diff_files++;
    limits.truncated = true;
  }
  if (limits.truncated && !warnings.some(w => w.code === 'capacity_exceeded')) {
    warnings.push(failure('pull_requests', 'capacity_exceeded'));
    // Reserve space for the warning even if the previous pass was at the limit.
    while (Buffer.byteLength(JSON.stringify(value)) > maxBytes) {
      const pr = [...prs].reverse().find(entry => entry.files.length > 0);
      if (!pr) break;
      pr.files.pop();
      limits.omitted_diff_files++;
    }
  }
  return assertForgeContextResponse(value, value);
}

async function readJira(request: Request, policy: ForgeProducerPolicy, deps: Dependencies, collectedAt: string): Promise<
  { jira: Ready['context']['jira']; truncated: boolean } | { error: Failure }
> {
  try {
    const fields = ['summary', 'description', 'updated', 'project', ...(policy.jira_acceptance_field ? [policy.jira_acceptance_field] : [])].join(',');
    const response = await deps.requestJira(`/rest/api/3/issue/${request.jira_issue_key}?fields=${fields}`);
    if (!response.ok) {
      return { error: failure('jira', response.status === 404 ? 'not_found' : response.status === 401 || response.status === 403
        ? 'permission_denied' : 'provider_unavailable', response.status === 429 || response.status >= 500) };
    }
    const item = record(await readBoundedJson(response, FORGE_CONTEXT_MAX_BYTES));
    const jiraFields = record(item.fields);
    const project = record(jiraFields.project).key;
    if (item.key !== request.jira_issue_key || project !== request.jira_issue_key.split('-')[0] || typeof jiraFields.summary !== 'string') {
      return { error: failure('jira', 'invalid_response') };
    }
    const description = normalizeContent(jiraFields.description, 'description')?.text ?? '';
    const ac = policy.jira_acceptance_field ? normalizeContent(jiraFields[policy.jira_acceptance_field], 'acceptance')?.text : undefined;
    const jira = {
      source_id: `jira:${request.jira_issue_key}`,
      revision: typeof jiraFields.updated === 'string' && jiraFields.updated.length <= 256
        ? jiraFields.updated : `sha256:${hash(JSON.stringify([jiraFields.summary, description, ac]))}`,
      url: `${policy.jira_site}/browse/${request.jira_issue_key}`,
      collected_at: collectedAt, issue_key: request.jira_issue_key,
      summary: scopedText(jiraFields.summary, request.jira_issue_key, 500),
      description: scopedText(description, request.jira_issue_key, 8_000),
      ...(ac === undefined ? {} : { acceptance_criteria: scopedText(ac, request.jira_issue_key, 8_000) }),
    };
    return { jira, truncated: jiraFields.summary.length > 500 || description.length > 8_000 || (ac?.length ?? 0) > 8_000 };
  } catch (error) {
    const oversized = error instanceof Error && (error.constructor.name === 'ResponseLimitError' || ('code' in error && error.code === 'response_too_large'));
    return { error: failure('jira', oversized ? 'capacity_exceeded' : 'provider_unavailable', !oversized) };
  }
}

async function readAdo(request: Request, policy: ForgeProducerPolicy, token: string, deps: Dependencies): Promise<AzureDevOpsWorkItemDiscoveryResult | Failure> {
  const time = AbortSignal.timeout(7_000);
  let remaining = 45;
  const ado = new AzureDevOpsPullRequestAdapter({
    config: { project: { id: policy.project_id }, qa: { enabled: true, sources: {
      allowed_providers: ['azure_devops'],
      providers: [{ id: 'azure_devops', endpoint: `https://dev.azure.com/${policy.ado_organization}`, credential_env: 'ADO_TOKEN' }],
      project_repository_mappings: [{ project_id: request.jira_issue_key.split('-')[0]!,
        repositories: policy.ado_repositories.map(repository => ({ provider: 'azure_devops', project_id: policy.ado_project_id, repository })) }],
    } } },
    include_pr_comments: false,
    strict_work_item_scope: { project_id: policy.ado_project_id, project_name: policy.ado_project_name },
    env: { ADO_TOKEN: token },
    fetch: (url, init) => {
      if (remaining-- <= 0) return Promise.resolve(new Response(null, { status: 413 }));
      return deps.adoFetch(url, { ...init, signal: init?.signal ? AbortSignal.any([time, init.signal]) : time });
    },
    limits: { max_linked_pull_requests: 5, max_changes_per_pull_request: 12, page_size: 12, max_change_pages: 1,
      max_comment_threads: 1, max_comments: 1, max_description_chars: 8_000,
      max_content_bytes_per_file: 8_000, max_content_bytes_per_pull_request: 28_000,
      max_json_response_bytes: FORGE_CONTEXT_MAX_BYTES, request_timeout_ms: 2_500 },
  });
  try {
    return await ado.discoverForWorkItem({ project: request.project, jira_key: request.jira_issue_key,
      jira_keys: [request.jira_issue_key], work_item_id: request.azure_devops_work_item_id });
  } catch (error) {
    if (time.aborted) return failure('azure_devops', 'timeout', true);
    if (!(error instanceof AzureDevOpsAdapterError)) return failure('azure_devops', 'provider_unavailable', true);
    switch (error.code) {
      case 'work_item_unavailable':
      case 'not_found': return failure('azure_devops', 'not_found');
      case 'permission_denied':
      case 'authentication_failed': return failure('azure_devops', 'permission_denied');
      case 'timeout': return failure('azure_devops', 'timeout', true);
      case 'response_too_large': return failure('azure_devops', 'capacity_exceeded');
      case 'invalid_response': return failure('azure_devops', 'invalid_response');
      default: return failure('azure_devops', 'provider_unavailable', error.retryable);
    }
  }
}

export function createForgeContextProducer(config: { policy: unknown; bearer: string; azureDevOpsToken: string }, deps: Dependencies) {
  const policy = policySchema.parse(config.policy);
  if (!/^[A-Za-z0-9._~+/=-]{32,512}$/.test(config.bearer) || !config.azureDevOpsToken) {
    throw new Error('Forge credential configuration is incomplete');
  }
  const bearerHash = digest(`Bearer ${config.bearer}`);
  return async (event: HandlerInput): Promise<HandlerOutput> => {
    if (event.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const auth = Object.entries(event.headers ?? {}).filter(([name]) => name.toLowerCase() === 'authorization').flatMap(([,values]) => values);
    if (auth.length !== 1 || typeof auth[0] !== 'string' || auth[0].length > 520 || !timingSafeEqual(bearerHash, digest(auth[0]))) {
      return json(401, { error: 'unauthorized' });
    }
    if (typeof event.body !== 'string' || Buffer.byteLength(event.body) > 4_096) return json(413, { error: 'invalid_body_size' });
    let parsed: ReturnType<typeof ForgeContextRequestSchema.safeParse>;
    try { parsed = ForgeContextRequestSchema.safeParse(JSON.parse(event.body)); }
    catch { return json(400, { error: 'invalid_json' }); }
    if (!parsed.success) return json(400, { error: 'invalid_request' });
    const request = parsed.data;
    if (request.connector_id !== policy.connector_id || request.project.project_id !== policy.project_id
      || request.project.environment_id !== policy.environment_id || !policy.jira_projects.includes(request.jira_issue_key.split('-')[0]!)) {
      return json(403, { error: 'scope_denied' });
    }
    // Namespace even within the installation so a policy/credential rotation never replays old data.
    const job = hash(JSON.stringify([policy, bearerHash.toString('hex'), hash(config.azureDevOpsToken), request.idempotency_key]));
    const correlation = `ctx-${job.slice(0, 40)}`;
    if (request.operation === 'status' && request.correlation_id !== correlation) return json(409, { error: 'unknown_correlation' });
    const base = { ...envelope(request), correlation_id: correlation };
    const failed = (errors: Failure[]): ForgeContextResponse => ({ ...base, status: 'failed', errors });
    let acquired = false;
    try {
      const cached = ForgeContextResponseSchema.safeParse(await deps.receipts.get(job));
      if (cached.success && cached.data.status !== 'pending') return json(200, assertForgeContextResponse(request, cached.data, correlation));
      acquired = await deps.receipts.claim(job);
      if (!acquired) return json(202, { ...base, status: 'pending', retry_after_ms: 2_000 });
      // An invocation can resume after a lease expires between the first read and claim.
      const latest = ForgeContextResponseSchema.safeParse(await deps.receipts.get(job));
      if (latest.success && latest.data.status !== 'pending') return json(200, assertForgeContextResponse(request, latest.data, correlation));
      const collected = (deps.now ?? (() => new Date()))().toISOString();
      const jira = await readJira(request, policy, deps, collected);
      let result: ForgeContextResponse;
      if ('error' in jira) result = failed([jira.error]);
      else {
        const ado = await readAdo(request, policy, config.azureDevOpsToken, deps);
        if ('code' in ado) result = failed([ado]);
        else if (!ado.jira_key_evidence) result = failed([failure('azure_devops', 'unverified_link')]);
        else {
          const warnings: Failure[] = [];
          if (ado.linked_pull_request_count === 0) warnings.push(failure('pull_requests', 'missing_links'));
          if (ado.out_of_scope_references) warnings.push(failure('pull_requests', 'permission_denied'));
          if (ado.conflicting_references || ado.incomplete_references) warnings.push(failure('pull_requests', 'unverified_link'));
          if (jira.truncated) warnings.push(failure('jira', 'capacity_exceeded'));
          const prs: Ready['context']['pull_requests'] = [];
          for (const pr of [...ado.merged_pull_requests, ...ado.alternatives]) {
            const stable = hash(pr.pull_request_id);
            prs.push({
              source_id: `ado-pr:${stable}`, pull_request_id: `pr-${stable}`,
              revision: pr.merge_revision ?? pr.source_revision ?? `sha256:${hash(JSON.stringify([pr.title, pr.description, pr.status]))}`,
              url: pr.web_url, collected_at: collected, title: scopedText(pr.title, request.jira_issue_key, 500),
              description: scopedText(pr.description, request.jira_issue_key, 8_000),
              status: pr.status === 'active' ? 'open' : pr.status === 'merged' || pr.status === 'abandoned' ? pr.status : 'unknown',
              files: 'changes' in pr ? pr.changes.map(file => compactPatch(file, request.jira_issue_key)) : [],
            });
          }
          const trimmed = prs.some(pr => pr.files.some(file => file.truncated));
          result = boundedResult({ ...base, status: 'ready', context: {
            jira: jira.jira, azure_devops: {
              source_id: ado.work_item_source_ref.source_id, revision: ado.work_item_source_ref.revision,
              url: ado.work_item_source_ref.locator!, collected_at: collected, work_item_id: ado.work_item_id,
              title: scopedText(ado.work_item_title, request.jira_issue_key, 500),
              description: scopedText(ado.work_item_description, request.jira_issue_key, 8_000),
            },
            pull_requests: prs, warnings, limits: { max_bytes: 180 * 1024,
              truncated: ado.truncated || ado.snapshot_truncated || jira.truncated || trimmed, omitted_pull_requests: ado.omitted_linked_pull_request_count, omitted_diff_files: 0 },
          } });
        }
      }
      if (result.status === 'ready' || (result.status === 'failed' && result.errors.every(error => !error.retryable))) {
        await deps.receipts.put(job, result);
      }
      return json(200, result);
    } catch {
      // Never echo provider response bodies, authorization headers, or external IDs on transport failures.
      return json(200, failed([failure('transport', 'provider_unavailable', true)]));
    } finally {
      if (acquired) await deps.receipts.release(job).catch(() => undefined);
    }
  };
}

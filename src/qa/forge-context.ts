import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AzureDevOpsWorkItemIdSchema, QaProjectIdentitySchema } from './contracts/index.js';

export const FORGE_CONTEXT_MAX_BYTES = 256 * 1024;
const key = z.string().regex(/^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,18}$/);
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const sourceUrl = z.string().max(2048).url().refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}, 'Source links must be credential-free HTTPS links without query or fragment');
export const ForgeContextScopeSchema = z.object({
  contract_version: z.literal(1),
  project: QaProjectIdentitySchema,
  run_id: id,
  jira_issue_key: key,
  azure_devops_work_item_id: AzureDevOpsWorkItemIdSchema,
  connector_id: id,
  // A refresh supplies a new revision; network retries keep the same one.
  context_revision: id,
}).strict();
export type ForgeContextScope = z.infer<typeof ForgeContextScopeSchema>;
export const ForgeContextRequestSchema = ForgeContextScopeSchema.extend({
  idempotency_key: digest,
  operation: z.enum(['gather', 'status']),
  correlation_id: id.optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.operation === 'status') !== Boolean(value.correlation_id)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['correlation_id'], message: 'Only status requests carry a correlation ID' });
  }
  if (value.idempotency_key !== forgeContextIdentity(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['idempotency_key'], message: 'Request identity does not match scope' });
  }
});
const providerSource = z.object({
  source_id: id,
  revision: z.string().min(1).max(256),
  url: sourceUrl,
  collected_at: z.string().datetime({ offset: true }),
}).strict();
const resultCode = z.enum(['not_found', 'permission_denied', 'missing_links', 'unverified_link', 'provider_unavailable', 'timeout', 'capacity_exceeded', 'invalid_response', 'idempotency_conflict']);
const warning = z.object({
  source: z.enum(['jira', 'azure_devops', 'pull_requests', 'transport']),
  code: resultCode,
  retryable: z.boolean(),
}).strict();
const limits = z.object({
  max_bytes: z.number().int().positive().max(FORGE_CONTEXT_MAX_BYTES),
  truncated: z.boolean(),
  omitted_pull_requests: z.number().int().min(0).max(1_000_000),
  omitted_diff_files: z.number().int().min(0).max(1_000_000),
}).strict().refine(value => value.truncated || (value.omitted_pull_requests === 0 && value.omitted_diff_files === 0));
const context = z.object({
  jira: providerSource.extend({
    issue_key: key,
    summary: z.string().max(500),
    description: z.string().max(20_000),
    acceptance_criteria: z.string().max(20_000).optional(),
  }).strict(),
  azure_devops: providerSource.extend({
    work_item_id: AzureDevOpsWorkItemIdSchema,
    title: z.string().max(500),
    description: z.string().max(20_000),
  }).strict(),
  pull_requests: z.array(providerSource.extend({
    pull_request_id: id,
    title: z.string().max(500),
    description: z.string().max(8_000).optional(),
    status: z.enum(['merged', 'open', 'abandoned', 'unknown']),
    files: z.array(z.object({
      path: z.string().min(1).max(1024),
      patch: z.string().max(10_000).optional(),
      truncated: z.boolean(),
    }).strict()).max(100),
  }).strict()).max(25),
  warnings: z.array(warning).max(100),
  limits,
}).strict();
const base = ForgeContextScopeSchema.extend({ idempotency_key: digest });
export const ForgeContextResponseSchema = z.discriminatedUnion('status', [
  base.extend({ status: z.literal('ready'), correlation_id: id.optional(), context }).strict(),
  base.extend({
    status: z.literal('pending'), correlation_id: id,
    retry_after_ms: z.number().int().min(100).max(30_000),
  }).strict(),
  base.extend({ status: z.literal('failed'), correlation_id: id.optional(), errors: z.array(warning).min(1).max(25) }).strict(),
]).superRefine((value, ctx) => {
  if (value.idempotency_key !== forgeContextIdentity(value)
      || (value.status === 'ready' && (value.context.jira.issue_key !== value.jira_issue_key
      || value.context.azure_devops.work_item_id !== value.azure_devops_work_item_id))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Context does not match the exact request scope' });
  }
});
export type ForgeContextResponse = z.infer<typeof ForgeContextResponseSchema>;

export function forgeContextIdentity(scope: ForgeContextScope): string {
  return createHash('sha256').update(JSON.stringify([
    scope.contract_version, scope.project.project_id, scope.project.environment_id, scope.run_id,
    scope.connector_id, scope.jira_issue_key, scope.azure_devops_work_item_id, scope.context_revision,
  ])).digest('hex');
}

export function assertForgeContextResponse(scope: ForgeContextScope, candidate: unknown, correlationId?: string): ForgeContextResponse {
  const response = ForgeContextResponseSchema.parse(candidate);
  if (response.idempotency_key !== forgeContextIdentity(scope)
      || (correlationId !== undefined && response.correlation_id !== correlationId)) {
    throw new Error('Forge context response does not match the run request');
  }
  const limit = response.status === 'ready' ? response.context.limits.max_bytes : FORGE_CONTEXT_MAX_BYTES;
  if (Buffer.byteLength(JSON.stringify(response)) > limit) throw new Error('Forge context exceeds its declared size limit');
  return response;
}

export function createForgeContextClient(options: {
  endpoint: string;
  credential: string;
  timeout_ms?: number;
  fetch?: typeof fetch;
}) {
  const endpoint = new URL(options.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Forge context endpoint requires HTTPS without URL credentials, query or fragment');
  }
  const credential = options.credential;
  if (!/^[A-Za-z0-9._~+/=-]{32,512}$/.test(credential)) throw new Error('Forge context requires a valid bearer credential');
  const timeout = options.timeout_ms ?? 12_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) throw new Error('Invalid Forge context timeout');
  const call = options.fetch ?? fetch;
  return async (scopeInput: ForgeContextScope, correlationId?: string): Promise<ForgeContextResponse> => {
    const scope = ForgeContextScopeSchema.parse(scopeInput);
    const idempotencyKey = forgeContextIdentity(scope);
    const request = ForgeContextRequestSchema.parse({
      ...scope, idempotency_key: idempotencyKey, operation: correlationId === undefined ? 'gather' : 'status',
      ...(correlationId === undefined ? {} : { correlation_id: correlationId }),
    });
    const fail = (code: z.infer<typeof resultCode>, retryable: boolean): ForgeContextResponse => ({
      ...scope, idempotency_key: idempotencyKey, status: 'failed',
      ...(correlationId === undefined ? {} : { correlation_id: correlationId }),
      errors: [{ source: 'transport', code, retryable }],
    });
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await call(endpoint, {
        method: 'POST', redirect: 'error', cache: 'no-store', signal,
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(request),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) return fail('permission_denied', false);
        if (response.status === 409) return fail('idempotency_conflict', false);
        if (response.status === 408) return fail('timeout', true);
        if (response.status === 429 || response.status >= 500) return fail('provider_unavailable', true);
        return fail('invalid_response', false);
      }
      const reader = response.body?.getReader();
      if (!reader) return fail('invalid_response', false);
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > FORGE_CONTEXT_MAX_BYTES) {
            await reader.cancel();
            return fail('capacity_exceeded', false);
          }
          chunks.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      try {
        const output = assertForgeContextResponse(scope, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))), correlationId);
        if ((response.status === 202) !== (output.status === 'pending')) return fail('invalid_response', false);
        return output;
      } catch {
        return fail('invalid_response', false);
      }
    } catch {
      return signal.aborted ? fail('timeout', true) : fail('provider_unavailable', true);
    }
  };
}

import type { StudioQaProcessSetup, StudioQaProcessView } from './qa-process-contract.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sanitizeDiagnosticText } from '../browser/diagnostics.js';
import { AzureDevOpsWorkItemIdSchema, type QaProjectIdentity } from '../qa/contracts/index.js';
import { advanceForgeContext } from '../qa/forge-context-bridge.js';
import { createForgeContextClient, type ForgeContextScope } from '../qa/forge-context.js';
import { QaPersistenceError, type QaPersistence, type QaRunSnapshot } from '../qa/persistence.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const connectorSchema = z.object({
  id, label: z.string().trim().min(1).max(100), project_id: id, environment_id: id,
  jira_projects: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,19}$/)).min(1).max(25),
  endpoint: z.string().max(2048), credential_env: z.string().regex(/^UMB_FORGE_[A-Z0-9_]{1,80}$/),
}).strict();
const connectorsSchema = z.array(connectorSchema).max(30);
export const StudioQaProcessWriteSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('start'), project_id: id, connector_id: id,
    issue_key: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,11}$/),
    work_item_id: AzureDevOpsWorkItemIdSchema,
    request_id: z.string().uuid(), requested_at: z.string().datetime({ offset: true }),
  }).strict(),
  z.object({ action: z.literal('advance'), project_id: id, run_id: id }).strict(),
  z.object({ action: z.literal('respond'), project_id: id, run_id: id,
    question_id: z.string().regex(/^[a-f0-9]{64}$/), answer: z.string().trim().min(1).max(500),
  }).strict(),
]);
export type StudioQaProcessWrite = z.infer<typeof StudioQaProcessWriteSchema>;

function questionRows(run: QaRunSnapshot) {
  const failure = z.object({ diagnostics: z.array(z.unknown()).max(500) }).safeParse(run.failure);
  const schema = z.object({ diagnostic_id: id, kind: z.literal('question'), message: z.string().min(1).max(500) });
  const saved = z.record(z.string().max(500)).safeParse(run.progress.forge_operator_responses);
  const revision = run.scenario_set_revision ?? '';
  const questions = new Map<string, { id: string; text: string; answer?: string }>();
  if (failure.success) for (const entry of failure.data.diagnostics) {
    const question = schema.safeParse(entry);
    if (!question.success) continue;
    const q = question.data;
    const key = createHash('sha256').update(JSON.stringify([revision, q.diagnostic_id, q.message])).digest('hex');
    questions.set(key, { id: key, text: sanitizeDiagnosticText(q.message, 500), ...(saved.success && saved.data[key] ? { answer: saved.data[key] } : {}) });
    if (questions.size >= 30) break;
  }
  return [...questions.values()];
}

export function forgeScopeForStudioRun(run: QaRunSnapshot): ForgeContextScope {
  const { forge_connector_id, requirement_ids, azure_devops_work_item_id } = run.request;
  if (!forge_connector_id || !requirement_ids[0] || !azure_devops_work_item_id) throw new QaPersistenceError('not_found', 'This is not a Forge QA run.');
  return { contract_version: 1, run_id: run.run_id, project: run.project, connector_id: forge_connector_id,
    jira_issue_key: requirement_ids[0], azure_devops_work_item_id, context_revision: 'initial' };
}

export class StudioQaProcess {
  readonly #active = new Set<string>();
  readonly #nextPoll = new Map<string, number>();
  constructor(readonly env: NodeJS.ProcessEnv = process.env, readonly makeFetch: (projectId: string) => typeof fetch | undefined = () => undefined) {}

  #connectors(project: QaProjectIdentity) {
    let raw: unknown;
    try { raw = JSON.parse(this.env.UMB_FORGE_QA_CONNECTORS ?? '[]'); }
    catch { return []; }
    const parsed = connectorsSchema.safeParse(raw);
    if (!parsed.success || new Set(parsed.data.map(connector => JSON.stringify([connector.project_id, connector.environment_id, connector.id]))).size !== parsed.data.length) return [];
    return parsed.data.filter(c => c.project_id === project.project_id && c.environment_id === project.environment_id);
  }

  #client(project: QaProjectIdentity, connector: z.infer<typeof connectorSchema>) {
    return createForgeContextClient({
      endpoint: connector.endpoint, credential: this.env[connector.credential_env] ?? '',
      fetch: this.makeFetch(project.project_id),
    });
  }

  list(store: QaPersistence, project: QaProjectIdentity, enabled: boolean): StudioQaProcessSetup {
    return { enabled, connectors: enabled ? this.#connectors(project).map(c => {
      let available = true;
      try { this.#client(project, c); } catch { available = false; }
      return { id: c.id, label: c.label, jira_projects: c.jira_projects, available };
    }) : [], recent: enabled ? store.listForgeRuns(project) : [] };
  }

  view(store: QaPersistence, project: QaProjectIdentity, runId: string): StudioQaProcessView {
    const run = store.getRun(project, runId);
    const scope = forgeScopeForStudioRun(run);
    const receipt = store.getForgeContext(scope);
    const sources = receipt?.status === 'ready' ? [
      { kind: 'Jira', label: receipt.context.jira.issue_key, detail: receipt.context.jira.summary, url: receipt.context.jira.url, revision: receipt.context.jira.revision },
      { kind: 'Azure DevOps', label: `Work item ${receipt.context.azure_devops.work_item_id}`, detail: receipt.context.azure_devops.title,
        url: receipt.context.azure_devops.url, revision: receipt.context.azure_devops.revision },
      ...receipt.context.pull_requests.map(pr => ({ kind: 'Pull request', label: pr.title || 'Linked pull request',
        detail: `${pr.status} · ${pr.files.length} changed files returned`, url: pr.url, revision: pr.revision })),
    ] : [];
    return { run_id: runId, connector_id: scope.connector_id, issue_key: scope.jira_issue_key, work_item_id: scope.azure_devops_work_item_id,
      collection: receipt?.status ?? 'queued', lifecycle: run.lifecycle, summary: sanitizeDiagnosticText(run.summary, 300),
      retry_after_ms: receipt?.status === 'pending' ? receipt.retry_after_ms : 1_500,
      problems: receipt?.status === 'failed' ? receipt.errors : receipt?.status === 'ready' ? receipt.context.warnings : [],
      truncated: receipt?.status === 'ready' && receipt.context.limits.truncated,
      sources, questions: questionRows(run), scenario_count: run.scenarios.length,
      retryable: !run.cancel_requested && (receipt?.status !== 'failed' || receipt.errors.some(error => error.retryable)),
      can_respond: !run.cancel_requested && run.lifecycle.execution_status === 'not_started'
        && run.lifecycle.generation_status !== 'approved_for_execution' && run.lifecycle.generation_status !== 'rejected',
    };
  }

  async write(store: QaPersistence, project: QaProjectIdentity, input: StudioQaProcessWrite, stillSelected: () => boolean) {
    if (!stillSelected()) throw new QaPersistenceError('project_changed', 'The selected project changed.');
    if (input.action === 'start') {
      const connector = this.#connectors(project).find(c => c.id === input.connector_id);
      if (!connector || !connector.jira_projects.includes(input.issue_key.split('-')[0]!)) {
        throw new QaPersistenceError('connector_unavailable', 'Choose a connector allowed to read this Jira project.');
      }
      try { this.#client(project, connector); }
      catch { throw new QaPersistenceError('connector_unavailable', 'The selected Forge connector needs a valid server credential and endpoint.'); }
      const started = store.startRun({
        contract_version: 1, project, requirement_ids: [input.issue_key], source_refs: [], requested_by: 'studio-forge',
        requested_at: input.requested_at, idempotency_key: `studio-forge:${input.request_id}`,
        explicit_jira_selection: true, azure_devops_work_item_id: input.work_item_id, forge_connector_id: input.connector_id,
      });
      return this.view(store, project, started.run_id);
    }
    const run = store.getRun(project, input.run_id);
    const scope = forgeScopeForStudioRun(run);
    if (input.action === 'respond') {
      if (!questionRows(run).some(q => q.id === input.question_id)) throw new QaPersistenceError('conflict', 'This question changed. Refresh the run and review the latest question.');
      store.saveForgeOperatorResponse(project, input.run_id, input.question_id, input.answer);
      return this.view(store, project, input.run_id);
    }
    if (run.cancel_requested || run.lifecycle.execution_status !== 'not_started'
        || !['generating', 'awaiting_generation', 'revising'].includes(run.lifecycle.generation_status)) return this.view(store, project, input.run_id);
    const connector = this.#connectors(project).find(c => c.id === scope.connector_id && c.jira_projects.includes(scope.jira_issue_key.split('-')[0]!));
    if (!connector) throw new QaPersistenceError('connector_unavailable', 'Restore the original connector or edit the work records to start another run.');
    const key = JSON.stringify([project, scope.run_id]);
    const now = Date.now();
    for (const [expired, expires] of this.#nextPoll) if (expires <= now) this.#nextPoll.delete(expired);
    if (this.#active.has(key) || this.#nextPoll.has(key)) return this.view(store, project, input.run_id);
    if (this.#active.size >= 4) throw new QaPersistenceError('capacity_exceeded', 'Other Forge runs are gathering context. Retry in a moment.');
    this.#active.add(key);
    try {
      let client;
      try { client = this.#client(project, connector); }
      catch { throw new QaPersistenceError('connector_unavailable', 'The selected Forge connector is no longer configured.'); }
      const receipt = await advanceForgeContext(store, async (request, correlation) => {
        if (!stillSelected()) throw new QaPersistenceError('project_changed', 'The selected project changed.');
        const result = await client(request, correlation);
        if (!stillSelected()) throw new QaPersistenceError('project_changed', 'The selected project changed.');
        return result;
      }, scope);
      if (receipt.status === 'pending') this.#nextPoll.set(key, Date.now() + receipt.retry_after_ms);
      return this.view(store, project, input.run_id);
    } finally { this.#active.delete(key); }
  }
}

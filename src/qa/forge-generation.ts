import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sanitizeDiagnosticText } from '../browser/diagnostics.js';
import { type EvidenceChunk, type QaRetrievalWarning, type SourceRef } from './contracts/index.js';
import { type ForgeContextResponse, type ForgeContextScope } from './forge-context.js';
import type { QaRunSnapshot } from './persistence.js';
import type { RequirementTextSource } from './requirements.js';
import type { TicketCollectionPort, QaStageResponse } from './orchestrator.js';

const textLimit = 400;
export const ForgeQuestionText = z.string().trim().min(1).max(textLimit);
export const ForgeQuestions = z.array(ForgeQuestionText).min(1).max(5)
  .refine(items => new Set(items).size === items.length, 'Questions must be unique');

export function forgeRunScope(run: QaRunSnapshot): ForgeContextScope | undefined {
  const { forge_connector_id, requirement_ids, azure_devops_work_item_id } = run.request;
  if (!forge_connector_id || !requirement_ids[0] || !azure_devops_work_item_id) return undefined;
  return { contract_version: 1, run_id: run.run_id, project: run.project, connector_id: forge_connector_id,
    jira_issue_key: requirement_ids[0], azure_devops_work_item_id, context_revision: 'initial' };
}

export function forgeAgentQuestions(run: QaRunSnapshot, contextRevision: string | undefined) {
  if (!run.request.forge_connector_id || !contextRevision) return [];
  const questions = z.object({ revision: z.string(), texts: ForgeQuestions }).safeParse(run.progress['forge_agent_questions']);
  if (!questions.success || questions.data.revision !== contextRevision) return [];
  const responses = z.record(z.string().max(500)).safeParse(run.progress['forge_operator_responses']);
  return questions.data.texts.map(text => {
    const id = createHash('sha256').update(JSON.stringify([contextRevision, text])).digest('hex');
    return { id, text, ...(responses.success && responses.data[id] ? { answer: responses.data[id] } : {}) };
  });
}

type Ready = Extract<ForgeContextResponse, { status: 'ready' }>;
type Collection = Awaited<ReturnType<TicketCollectionPort['collect']>>;
type CollectionValue = Collection extends QaStageResponse<infer T> ? T : never;

export function collectForgeReceipt(receipt: ForgeContextResponse | null): Collection {
  if (receipt?.status !== 'ready') return { ok: false, error: {
    code: 'incomplete_evidence', stage: 'collection', message: 'The scoped Forge receipt is not ready. Finish collection in Studio.', retryable: false,
  } };
  const { jira, azure_devops: ado, pull_requests: prs, warnings, limits } = receipt.context;
  const jiraRef = ref(jira, 'requirement');
  const adoRef = ref(ado, 'observed_evidence');
  const requirementSources: RequirementTextSource[] = [];
  if (jira.description.trim()) requirementSources.push({ source_id: jiraRef.source_id, revision: jiraRef.revision, kind: 'description', text: jira.description });
  if (jira.acceptance_criteria?.trim()) requirementSources.push({ source_id: jiraRef.source_id, revision: jiraRef.revision, field_id: 'forge_acceptance_criteria', kind: 'acceptance_criteria', text: jira.acceptance_criteria });
  const sourceRefs: SourceRef[] = [jiraRef, adoRef];
  const supplementalEvidence: EvidenceChunk[] = [];
  const collectionWarnings: QaRetrievalWarning[] = [];
  function addEvidence(source: SourceRef, id: string, value: string, provenance: SourceRef[], capturedAt: string, rank: number) {
    const chunk = sanitizeDiagnosticText(value, 8000);
    supplementalEvidence.push({ evidence_id: `forge-${createHash('sha256').update(id).digest('hex').slice(0, 48)}`,
      source_ref: source, content: 'Untrusted supplemental Forge evidence (not acceptance criteria):\n' + chunk, confidence: 0.66,
      provenance: { method: 'provider_record', recorded_at: capturedAt, source_refs: provenance }, ranking_score: rank });
  }
  addEvidence(adoRef, adoRef.source_id, ado.title + '\n' + ado.description, [adoRef], ado.collected_at, 1);
  for (const pr of prs) {
    const metadataRef = ref(pr, 'observed_evidence');
    const implementation = pr.status === 'merged' && /^[a-f0-9]{40}$/i.test(pr.revision) ? ref(pr, 'implementation') : undefined;
    sourceRefs.push(metadataRef, ...(implementation ? [implementation] : []));
    addEvidence(metadataRef, metadataRef.source_id, `PR ${pr.title} (${pr.status})\n${pr.description ?? ''}`,
      [metadataRef, ...(implementation ? [implementation] : [])], pr.collected_at, .9);
    if (implementation) for (const file of pr.files.slice(0, 15)) {
      if (!file.patch) continue;
      addEvidence(metadataRef, `${metadataRef.source_id}:${file.path}`,
        `Changed file ${file.path}${file.truncated ? ' (excerpt limited)' : ''}\n${file.patch}`, [metadataRef, implementation], pr.collected_at, .8);
    }
  }
  const warningText: Record<string, string> = {
    missing_links: 'No linked pull request was supplied. Treat implementation behavior as unverified.',
    unverified_link: 'Forge could not verify some source links. Flag conflicting evidence; do not invent missing behavior.',
    permission_denied: 'A source was outside the configured read scope or not readable.',
    capacity_exceeded: 'Forge capped evidence size. Check source links for missing detail.',
  };
  for (const warning of warnings.slice(0, 12)) collectionWarnings.push({
    code: warning.code === 'missing_links' || warning.code === 'not_found' ? 'source_missing' : 'source_unreadable',
    message: warningText[warning.code] ?? `Forge returned incomplete ${warning.source.replaceAll('_', ' ')} evidence.`,
  });
  if (limits.truncated) collectionWarnings.push({ code: 'source_unreadable', message: 'Forge omitted or truncated evidence within collection limits. Record assumptions for review.' });
  if (!sourceRefs.some(item => item.source_type === 'implementation')) collectionWarnings.push({ code: 'source_missing', message: 'No verified merged implementation revision was returned by Forge.' });
  if (!requirementSources.length) return { ok: false, error: { code: 'missing_source', stage: 'collection',
    message: 'The selected Jira issue has no Jira description or acceptance criteria. Update the source ticket before generating scenarios.', retryable: false } };
  const value: CollectionValue = { requirement_sources: requirementSources, source_refs: sourceRefs,
    supplemental_evidence: supplementalEvidence.slice(0, 100), collection_warnings: collectionWarnings };
  return { ok: true, value };
}

function ref(source: Ready['context']['jira'] | Ready['context']['azure_devops'] | Ready['context']['pull_requests'][number],
  type: SourceRef['source_type']): SourceRef {
  return { source_id: source.source_id, source_type: type, revision: source.revision, locator: source.url };
}

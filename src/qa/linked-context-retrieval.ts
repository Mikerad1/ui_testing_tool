import { createHash } from 'node:crypto';
import {
  ContextPackSchema,
  QaProjectIdentitySchema,
  type ContextPack,
  type QaPortResult,
  type QaRetrievalWarning,
  type RetrievalPort,
  type SourceRef,
} from './contracts/index.js';
import {
  LinkedContextRetrievalPlanSchema,
  type LinkedContextRetriever,
  type LinkedContextRetrievalResult,
} from './linked-context.js';

type RetrievalInput = Parameters<RetrievalPort['retrieve']>[0];
type LinkedContextReader = Pick<LinkedContextRetriever, 'retrieve'>;

const MAX_EVIDENCE_CHUNKS = 500;
const MAX_SOURCE_REFS = 500;
const MAX_CONTEXT_WARNINGS = 100;
const MAX_EVIDENCE_CONTENT_LENGTH = 20_000;

/**
 * Adds QA-09 linked excerpts to an existing retrieval provider's context pack.
 * The base retrieval remains authoritative: linked-context errors are warnings
 * and never replace a successful Jira/UMB context result.
 */
export class LinkedContextRetrievalAdapter implements RetrievalPort {
  constructor(
    private readonly base: RetrievalPort,
    private readonly linkedContext: LinkedContextReader,
  ) {}

  async retrieve(input: RetrievalInput): Promise<QaPortResult<ContextPack>> {
    const baseResult = await this.base.retrieve(input);
    if (!baseResult.ok || input.linked_context_plan === undefined) return baseResult;

    const context = ContextPackSchema.safeParse(baseResult.value);
    if (!context.success) return baseResult;

    const requestProject = QaProjectIdentitySchema.safeParse(input.project);
    if (!requestProject.success) {
      return {
        ok: false as const,
        error: { code: 'invalid_request', message: 'The linked-context retrieval project is invalid.', retryable: false, provider: 'retrieval' as const },
      };
    }
    if (!sameProject(context.data.project, requestProject.data)) {
      return {
        ok: false as const,
        error: { code: 'environment_mismatch', message: 'Base retrieval returned context for another project or environment.', retryable: false, provider: 'retrieval' as const },
      };
    }
    const plan = LinkedContextRetrievalPlanSchema.safeParse(input.linked_context_plan);
    if (!plan.success) {
      return successfulWithWarnings(context.data, [warning('invalid_plan', 'The linked-context plan is invalid; optional context was omitted.')]);
    }
    if (!sameProject(plan.data.project, requestProject.data)) {
      return successfulWithWarnings(context.data, [warning('project_mismatch', 'The linked-context plan does not match the requested project and environment; optional context was omitted.')]);
    }

    let linkedResult: LinkedContextRetrievalResult;
    try {
      linkedResult = await this.linkedContext.retrieve(plan.data);
    } catch {
      return successfulWithWarnings(context.data, [warning('provider_failure', 'The linked-context provider failed; optional context was omitted.')]);
    }

    if (!sameProject(linkedResult.project, requestProject.data)) {
      return successfulWithWarnings(context.data, [warning('project_mismatch', 'The linked-context result does not match the requested project and environment; optional context was omitted.')]);
    }

    const pendingWarnings: QaRetrievalWarning[] = linkedResult.failures.map(failure => {
      const sourceRef = plan.data.links.find(link => link.source_id === failure.source_id)?.source_ref
        ?? (plan.data.mandatory_issue.source_id === failure.source_id ? plan.data.mandatory_issue.source_ref : undefined);
      return {
        code: failure.code === 'missing_source' ? 'source_missing' : 'source_unreadable',
        message: `linked_context:${failure.code} source=${failure.source_id}; optional context omitted.`,
        ...(sourceRef ? { source_ref: sourceRef } : {}),
      };
    });
    const hasLimitFailure = linkedResult.failures.some(failure => failure.code === 'depth_limit_exceeded'
      || failure.code === 'item_limit_exceeded'
      || failure.code === 'byte_limit_exceeded');
    if (linkedResult.stats.truncated && !hasLimitFailure) {
      pendingWarnings.push(warning('truncated', 'Linked context was truncated by the configured retrieval limits.'));
    }

    let merged: ContextPack = context.data;
    for (const excerpt of linkedResult.excerpts) {
      if (merged.evidence.length >= MAX_EVIDENCE_CHUNKS) {
        pendingWarnings.push({
          ...warning('evidence_limit', 'Linked context exceeded the QA-01 evidence limit; remaining excerpts were omitted.'),
          source_ref: excerpt.source_ref,
        });
        break;
      }

      const sourceRef = toObservedEvidenceRef(input.project, excerpt.source_ref, excerpt.link_type);
      const requiredRefs = uniqueSourceRefs([excerpt.source_ref, sourceRef])
        .filter(ref => !merged.source_refs.some(existing => sourceRefKey(existing) === sourceRefKey(ref)));
      if (merged.source_refs.length + requiredRefs.length > MAX_SOURCE_REFS) {
        pendingWarnings.push({
          ...warning('source_ref_limit', 'Linked context exceeded the QA-01 source-reference limit; remaining excerpts were omitted.'),
          source_ref: excerpt.source_ref,
        });
        break;
      }

      const content = annotateExcerpt(excerpt);
      const evidence = {
        evidence_id: `linked-${digest([input.project.project_id, input.project.environment_id, excerpt.source_id, excerpt.source_ref.revision, excerpt.link_type].join('\u0000'))}`,
        source_ref: sourceRef,
        content: content.value,
        // The provider returned the exact immutable revision requested by the plan.
        confidence: 1,
        provenance: {
          method: 'provider_record' as const,
          recorded_at: merged.created_at,
          source_refs: [excerpt.source_ref],
        },
        ...(excerpt.link_type === 'mandatory_issue' ? { mandatory: true } : {}),
      };
      merged = {
        ...merged,
        evidence: [...merged.evidence, evidence],
        source_refs: uniqueSourceRefs([...merged.source_refs, excerpt.source_ref, sourceRef]),
        provenance: {
          ...merged.provenance,
          source_refs: uniqueSourceRefs([...merged.provenance.source_refs, excerpt.source_ref]).slice(0, 100),
        },
      };
      if (content.truncated) {
        pendingWarnings.push({
          ...warning('content_limit', 'A linked-context excerpt was shortened to fit the QA-01 evidence content limit.'),
          source_ref: excerpt.source_ref,
        });
      }
    }

    return successfulWithWarnings(merged, pendingWarnings);
  }
}

export function createLinkedContextRetrievalAdapter(
  base: RetrievalPort,
  linkedContext: LinkedContextReader,
): LinkedContextRetrievalAdapter {
  return new LinkedContextRetrievalAdapter(base, linkedContext);
}

function successfulWithWarnings(context: ContextPack, incoming: readonly QaRetrievalWarning[]) {
  if (incoming.length === 0) return { ok: true as const, value: context };
  const warnings = [...(context.warnings ?? [])];
  const available = Math.max(0, MAX_CONTEXT_WARNINGS - warnings.length);
  warnings.push(...incoming.slice(0, available));
  if (incoming.length > available) {
    const summary = warning('additional_warnings', `${incoming.length - available} additional linked-context issues were omitted by the QA-01 warning limit.`);
    if (warnings.length === MAX_CONTEXT_WARNINGS) warnings[MAX_CONTEXT_WARNINGS - 1] = summary;
    else warnings.push(summary);
  }
  try {
    return { ok: true as const, value: ContextPackSchema.parse({ ...context, warnings }) as ContextPack };
  } catch {
    // An optional context merge must not turn a valid base context into a failed retrieval.
    return { ok: true as const, value: context };
  }
}

function warning(code: string, message: string): QaRetrievalWarning {
  return { code: 'source_unreadable', message: `[${code}] ${message}`.slice(0, 500) };
}

function sameProject(left: unknown, right: unknown): boolean {
  const a = QaProjectIdentitySchema.safeParse(left);
  const b = QaProjectIdentitySchema.safeParse(right);
  return a.success && b.success
    && a.data.project_id === b.data.project_id
    && a.data.environment_id === b.data.environment_id;
}

function toObservedEvidenceRef(
  project: RetrievalInput['project'],
  sourceRef: SourceRef,
  linkType: string,
): SourceRef {
  const sourceId = `linked-src-${digest([
    project.project_id,
    project.environment_id,
    sourceRef.source_id,
    sourceRef.revision,
    linkType,
  ].join('\u0000'))}`;
  return {
    source_id: sourceId,
    source_type: 'observed_evidence',
    revision: sourceRef.revision,
    locator: sourceRef.locator ?? `linked-context:${sourceRef.source_id}`,
  };
}

function annotateExcerpt(excerpt: LinkedContextRetrievalResult['excerpts'][number]): { value: string; truncated: boolean } {
  const prefix = `[linked_context link_type=${excerpt.link_type} trust_classification=${excerpt.trust_classification} depth=${excerpt.depth}]\n`;
  const marker = '\n[excerpt shortened to fit QA-01 v1 limits]';
  const available = MAX_EVIDENCE_CONTENT_LENGTH - prefix.length;
  if (excerpt.content.length <= available) return { value: prefix + excerpt.content, truncated: false };
  const keep = Math.max(0, available - marker.length);
  let body = '';
  for (const character of excerpt.content) {
    if (body.length + character.length > keep) break;
    body += character;
  }
  return { value: prefix + body + marker, truncated: true };
}

function uniqueSourceRefs(values: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  const result: SourceRef[] = [];
  for (const value of values) {
    const key = sourceRefKey(value);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function sourceRefKey(value: SourceRef): string {
  return JSON.stringify([value.source_id, value.source_type, value.revision, value.locator ?? null]);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

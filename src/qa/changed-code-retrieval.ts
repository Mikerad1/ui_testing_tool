import { ContextPackSchema, type ContextPack, type QaChangedCodeAnalysis, type RetrievalPort, type SourceRef } from './contracts/index.js';

type RetrievalInput = Parameters<RetrievalPort['retrieve']>[0];

/** Adds bounded QA-10 diff evidence after the configured knowledge retrieval stack. */
export class ChangedCodeRetrievalAdapter implements RetrievalPort {
  constructor(private readonly base: RetrievalPort, private readonly maxEvidenceChunks = 100) {
    if (!Number.isInteger(maxEvidenceChunks) || maxEvidenceChunks < 0 || maxEvidenceChunks > 500) {
      throw new Error('Changed-code retrieval evidence limit must be between 0 and 500.');
    }
  }

  async retrieve(input: RetrievalInput) {
    const result = await this.base.retrieve(input);
    if (!result.ok || !input.changed_code_analysis) return result;
    const parsed = ContextPackSchema.safeParse(result.value);
    if (!parsed.success) return result;
    const analysis = input.changed_code_analysis as QaChangedCodeAnalysis;
    if (analysis.contract_version !== 1 || analysis.files.length > 500 || analysis.evidence_chunks.length > 2_000) return result;

    const evidence = [...parsed.data.evidence];
    const knownEvidence = new Set(evidence.map(item => item.evidence_id));
    const available = Math.max(0, 500 - evidence.length);
    const limit = Math.min(this.maxEvidenceChunks, available);
    let added = 0;
    for (const chunk of analysis.evidence_chunks.slice(0, limit)) {
      if (knownEvidence.has(chunk.evidence_id)) continue;
      evidence.push(chunk);
      knownEvidence.add(chunk.evidence_id);
      added += 1;
    }

    const sourceRefs = uniqueSourceRefs([
      ...parsed.data.source_refs,
      ...analysis.files.flatMap(file => file.source_ref ? [file.source_ref] : []),
      ...analysis.evidence_chunks.slice(0, limit).map(chunk => chunk.source_ref),
    ]).slice(0, 500);
    const warnings = [...(parsed.data.warnings ?? [])];
    if (analysis.truncation.truncated || analysis.evidence_chunks.length > added) {
      const message = `Changed-code evidence was bounded (${added} chunk(s) included; ${analysis.truncation.reasons.join(', ') || 'evidence_limit'}).`;
      if (warnings.length < 100) warnings.push({ code: 'source_unreadable', message: message.slice(0, 500) });
    }

    const next = ContextPackSchema.safeParse({
      ...parsed.data,
      evidence,
      source_refs: sourceRefs,
      provenance: { ...parsed.data.provenance, source_refs: uniqueSourceRefs([
        ...parsed.data.provenance.source_refs,
        ...analysis.files.flatMap(file => file.source_ref ? [file.source_ref] : []),
      ]).slice(0, 100) },
      ...(warnings.length ? { warnings } : {}),
    });
    return next.success ? { ok: true as const, value: next.data as ContextPack } : result;
  }
}

function uniqueSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  return refs.filter(ref => {
    const key = `${ref.source_type}\0${ref.source_id}\0${ref.revision}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

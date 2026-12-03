import { createHash } from 'node:crypto';

import {
  EmbeddingPort,
  EmbeddingRequestSchema,
  EmbeddingResult,
  EmbeddingResultSchema,
  ContextPack,
  EvidenceChunk,
  QaFailure,
  QaPortResult,
  QaProjectIdentity,
  QaRetrievalFallbackReason,
  QaRetrievalMetadata,
  QaSemanticCandidate,
  Requirement,
  RetrievalPort,
  RerankingPort,
  RerankingRequestSchema,
  RerankingResult,
  RerankingResultSchema,
} from './contracts/index.js';

export type SemanticAdapterLimits = {
  timeout_ms?: number;
  batch_size?: number;
  max_input_bytes?: number;
};

const DEFAULT_LIMITS = {
  timeout_ms: 5_000,
  batch_size: 32,
  max_input_bytes: 16 * 1024,
} as const;

type ResolvedLimits = {
  timeout_ms: number;
  batch_size: number;
  max_input_bytes: number;
};

export class EmbeddingCache {
  #values = new Map<string, readonly number[]>();

  get(project: QaProjectIdentity, modelRevision: string, content: string): readonly number[] | undefined {
    return this.#values.get(cacheKey(project, modelRevision, content));
  }

  set(project: QaProjectIdentity, modelRevision: string, content: string, vector: readonly number[]): void {
    this.#values.set(cacheKey(project, modelRevision, content), Object.freeze([...vector]));
  }

  clear(): void {
    this.#values.clear();
  }

  get size(): number {
    return this.#values.size;
  }
}

export type SemanticRetrievalOptions = SemanticAdapterLimits & {
  baseline: RetrievalPort;
  model_revision: string;
  embedding?: EmbeddingPort;
  reranking?: RerankingPort;
  enabled?: boolean;
  cache?: EmbeddingCache;
};

class SemanticAdapterError extends Error {
  constructor(readonly reason: QaRetrievalFallbackReason) {
    super(`Semantic retrieval failed: ${reason}`);
    this.name = 'SemanticAdapterError';
  }
}

export function createSemanticRetrievalPort(options: SemanticRetrievalOptions): RetrievalPort {
  const limits = resolveLimits(options);
  const cache = options.cache ?? new EmbeddingCache();

  return {
    async retrieve(input): Promise<QaPortResult<ContextPack>> {
      const baseline = await options.baseline.retrieve(input);
      if (!baseline.ok) return baseline;

      if (options.enabled === false || (!options.embedding && !options.reranking)) {
        return { ok: true, value: withRetrievalMetadata(baseline.value, { strategy: 'lexical', fallback_reason: 'semantic_disabled' }) };
      }
      if (baseline.value.evidence.length === 0) {
        return { ok: true, value: withRetrievalMetadata(baseline.value, { strategy: 'lexical', fallback_reason: 'no_candidates' }) };
      }

      try {
        const query = buildRetrievalQuery(input.requirements);
        if (options.reranking) {
          return {
            ok: true,
            value: await rankWithReranker(baseline.value, input.project, query, options.reranking, options.model_revision, limits),
          };
        }
        return {
          ok: true,
          value: await rankWithEmbeddings(baseline.value, input.project, query, options.embedding!, options.model_revision, limits, cache),
        };
      } catch (error) {
        const reason = error instanceof SemanticAdapterError ? error.reason : 'semantic_provider_error';
        return { ok: true, value: withRetrievalMetadata(baseline.value, { strategy: 'lexical', fallback_reason: reason }) };
      }
    },
  };
}

function resolveLimits(options: SemanticRetrievalOptions): ResolvedLimits {
  const timeout_ms = options.timeout_ms ?? DEFAULT_LIMITS.timeout_ms;
  const batch_size = options.batch_size ?? DEFAULT_LIMITS.batch_size;
  const max_input_bytes = options.max_input_bytes ?? DEFAULT_LIMITS.max_input_bytes;
  if (!Number.isInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > 300_000) throw new Error('timeout_ms must be an integer from 1 to 300000');
  if (!Number.isInteger(batch_size) || batch_size < 1 || batch_size > 500) throw new Error('batch_size must be an integer from 1 to 500');
  if (!Number.isInteger(max_input_bytes) || max_input_bytes < 1 || max_input_bytes > 1_000_000) throw new Error('max_input_bytes must be an integer from 1 to 1000000');
  if (!options.model_revision.trim() || options.model_revision.length > 256) throw new Error('model_revision must be a non-empty string of at most 256 characters');
  return { timeout_ms, batch_size, max_input_bytes };
}

function buildRetrievalQuery(requirements: readonly Requirement[]): string {
  return requirements.flatMap(requirement => [requirement.title, requirement.description, ...requirement.acceptance_criteria]).join('\n');
}

function withRetrievalMetadata(context: ContextPack, retrieval: QaRetrievalMetadata): ContextPack {
  return { ...context, retrieval };
}

async function rankWithReranker(
  context: ContextPack,
  project: QaProjectIdentity,
  query: string,
  reranking: RerankingPort,
  modelRevision: string,
  limits: ResolvedLimits,
): Promise<ContextPack> {
  const candidates = toCandidates(context.evidence);
  assertInputsWithinLimit([query, ...candidates.map(candidate => candidate.content)], limits.max_input_bytes);
  const request = RerankingRequestSchema.parse({ project, model_revision: modelRevision, query, candidates });
  const result = await withTimeout(reranking.rerank(request), limits.timeout_ms, 'reranker_timeout');
  const reranked = unwrapProviderResult(result, 'reranker');
  validateRerankingResult(reranked, modelRevision, candidates);
  const scores = new Map(reranked.scores.map(item => [item.candidate_id, item.score]));
  const evidence = context.evidence
    .map((item, baselineRank) => ({ ...item, ranking_score: scores.get(item.evidence_id), baselineRank }))
    .sort((left, right) => compareRankedEvidence(left, right));
  return withRetrievalMetadata({ ...context, evidence: evidence.map(({ baselineRank: _baselineRank, ...item }) => item) }, { strategy: 'semantic', model_revision: modelRevision });
}

async function rankWithEmbeddings(
  context: ContextPack,
  project: QaProjectIdentity,
  query: string,
  embedding: EmbeddingPort,
  modelRevision: string,
  limits: ResolvedLimits,
  cache: EmbeddingCache,
): Promise<ContextPack> {
  const contents = [query, ...context.evidence.map(item => item.content)];
  assertInputsWithinLimit(contents, limits.max_input_bytes);
  const vectors = await getEmbeddings(project, contents, embedding, modelRevision, limits, cache);
  const queryVector = vectors[0];
  if (!queryVector) throw new SemanticAdapterError('embedding_invalid_response');
  const evidence = context.evidence
    .map((item, index) => ({ ...item, ranking_score: cosineSimilarity(queryVector, vectors[index + 1] ?? []), baselineRank: index }))
    .sort((left, right) => compareRankedEvidence(left, right));
  return withRetrievalMetadata({ ...context, evidence: evidence.map(({ baselineRank: _baselineRank, ...item }) => item) }, { strategy: 'semantic', model_revision: modelRevision });
}

async function getEmbeddings(
  project: QaProjectIdentity,
  contents: readonly string[],
  embedding: EmbeddingPort,
  modelRevision: string,
  limits: ResolvedLimits,
  cache: EmbeddingCache,
): Promise<readonly (readonly number[])[]> {
  const vectors = new Map<string, readonly number[]>();
  const missing: string[] = [];
  for (const content of contents) {
    const cached = cache.get(project, modelRevision, content);
    if (cached) vectors.set(content, cached);
    else if (!missing.includes(content)) missing.push(content);
  }

  for (let offset = 0; offset < missing.length; offset += limits.batch_size) {
    const batch = missing.slice(offset, offset + limits.batch_size);
    const request = EmbeddingRequestSchema.parse({ project, model_revision: modelRevision, texts: batch });
    const result = await withTimeout(embedding.embed(request), limits.timeout_ms, 'embedding_timeout');
    const embedded = unwrapProviderResult(result, 'embedding');
    validateEmbeddingResult(embedded, modelRevision, batch.length);
    batch.forEach((content, index) => {
      const vector = embedded.vectors[index];
      if (!vector) throw new SemanticAdapterError('embedding_invalid_response');
      cache.set(project, modelRevision, content, vector);
      vectors.set(content, vector);
    });
  }

  return contents.map(content => vectors.get(content) ?? []);
}

function toCandidates(evidence: readonly EvidenceChunk[]): QaSemanticCandidate[] {
  return evidence.map((item, baseline_rank) => ({
    candidate_id: item.evidence_id,
    content: item.content,
    ...(item.mandatory === undefined ? {} : { mandatory: item.mandatory }),
    baseline_rank,
  }));
}

function compareRankedEvidence(left: { ranking_score?: number; baselineRank: number; evidence_id: string }, right: { ranking_score?: number; baselineRank: number; evidence_id: string }): number {
  const leftScore = left.ranking_score ?? Number.NEGATIVE_INFINITY;
  const rightScore = right.ranking_score ?? Number.NEGATIVE_INFINITY;
  return rightScore - leftScore || left.baselineRank - right.baselineRank || Buffer.compare(Buffer.from(left.evidence_id), Buffer.from(right.evidence_id));
}

function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) throw new SemanticAdapterError('embedding_invalid_response');
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    dot += leftValue * rightValue;
    leftNorm += leftValue * leftValue;
    rightNorm += rightValue * rightValue;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function assertInputsWithinLimit(contents: readonly string[], maxInputBytes: number): void {
  if (contents.some(content => Buffer.byteLength(content, 'utf8') > maxInputBytes)) throw new SemanticAdapterError('input_too_large');
}

function validateEmbeddingResult(result: EmbeddingResult, modelRevision: string, expectedCount: number): void {
  const parsed = EmbeddingResultSchema.safeParse(result);
  if (!parsed.success || parsed.data.model_revision !== modelRevision || parsed.data.vectors.length !== expectedCount) {
    throw new SemanticAdapterError('embedding_invalid_response');
  }
}

function validateRerankingResult(result: RerankingResult, modelRevision: string, candidates: readonly QaSemanticCandidate[]): void {
  const parsed = RerankingResultSchema.safeParse(result);
  if (!parsed.success || parsed.data.model_revision !== modelRevision || parsed.data.scores.length !== candidates.length) {
    throw new SemanticAdapterError('reranker_invalid_response');
  }
  const expected = new Set(candidates.map(candidate => candidate.candidate_id));
  if (result.scores.some(item => !expected.has(item.candidate_id)) || result.scores.some(item => !expected.delete(item.candidate_id)) || expected.size !== 0) {
    throw new SemanticAdapterError('reranker_invalid_response');
  }
}

function unwrapProviderResult<T>(result: QaPortResult<T>, kind: 'embedding' | 'reranker'): T {
  if (result.ok) return result.value;
  throw new SemanticAdapterError(failureReason(result.error, kind));
}

function failureReason(error: QaFailure, kind: 'embedding' | 'reranker'): QaRetrievalFallbackReason {
  if (/timeout|timed out/i.test(error.message)) return kind === 'embedding' ? 'embedding_timeout' : 'reranker_timeout';
  if (error.code === 'provider_unavailable') return kind === 'embedding' ? 'embedding_unavailable' : 'reranker_unavailable';
  return 'semantic_provider_error';
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number, reason: QaRetrievalFallbackReason): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new SemanticAdapterError(reason));
    }, timeoutMs);
    operation.then(value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }).catch(error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

function cacheKey(project: QaProjectIdentity, modelRevision: string, content: string): string {
  return createHash('sha256')
    .update('qa-embedding-cache\0v1\0')
    .update(project.project_id).update('\0')
    .update(project.environment_id).update('\0')
    .update(modelRevision).update('\0')
    .update(content)
    .digest('hex');
}

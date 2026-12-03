import {test} from 'node:test';
import assert from 'node:assert/strict';

import {
  ContextPackSchema,
  EmbeddingPort,
  QaPortResult,
  QaProjectIdentity,
  Requirement,
  RetrievalPort,
  RerankingPort,
} from '../src/qa/contracts/index.js';
import {createHttpEmbeddingPort, createHttpRerankingPort} from '../src/qa/http-semantic-adapters.js';
import {createSemanticRetrievalPort, EmbeddingCache} from '../src/qa/semantic-adapters.js';
import {qaContractFixtures} from './fixtures/qa-contracts.js';

const project: QaProjectIdentity = {project_id: 'storefront', environment_id: 'staging'};
const requirement = qaContractFixtures.RequirementSchema.valid as Requirement;

function ok<T>(value: T): QaPortResult<T> {
  return {ok: true, value};
}

function failed(code: 'provider_unavailable' | 'internal_error' = 'provider_unavailable'): QaPortResult<never> {
  return {ok: false, error: {code, message: code === 'provider_unavailable' ? 'Provider is unavailable.' : 'Provider returned an invalid response.', retryable: code === 'provider_unavailable', provider: 'retrieval'}};
}

function evidence(id: string, content: string, mandatory = false) {
  const base = qaContractFixtures.EvidenceChunkSchema.valid as Record<string, unknown>;
  return {...base, evidence_id: id, content, ...(mandatory ? {mandatory: true} : {})};
}

function contextWith(...items: Array<{id: string; content: string; mandatory?: boolean}>) {
  return ContextPackSchema.parse({
    ...qaContractFixtures.ContextPackSchema.valid,
    project,
    requirements: [requirement],
    evidence: items.map(item => evidence(item.id, item.content, item.mandatory)),
  });
}

function baseline(context: ReturnType<typeof contextWith>): RetrievalPort {
  return {retrieve: async () => ok(context)};
}

async function retrieve(port: RetrievalPort, query = 'important requirement') {
  const result = await port.retrieve({
    project,
    requirements: [{...requirement, title: query, description: 'The requirement must be satisfied.'}],
    source_refs: [],
  });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

test('embedding ranking is deterministic, records semantic metadata, and preserves every evidence chunk', async () => {
  const context = contextWith({id: 'evidence-other', content: 'A different result.'}, {id: 'evidence-important', content: 'The important result.', mandatory: true});
  const embedding: EmbeddingPort = {
    embed: async input => ok({
      model_revision: input.model_revision,
      vectors: input.texts.map(text => text.includes('important') ? [1, 0] : [0, 1]),
    }),
  };

  const result = await retrieve(createSemanticRetrievalPort({baseline: baseline(context), embedding, model_revision: 'embed:v1'}));

  assert.deepEqual(result.evidence.map(item => item.evidence_id), ['evidence-important', 'evidence-other']);
  assert.equal(result.evidence.length, 2);
  assert.equal(result.evidence[0]?.mandatory, true);
  assert.deepEqual(result.retrieval, {strategy: 'semantic', model_revision: 'embed:v1'});
  assert.equal(result.evidence[0]?.ranking_score, 1);
});

test('embedding calls batch missing content, caches by model revision, and invalidates on revision changes', async () => {
  const context = contextWith({id: 'evidence-one', content: 'One.'}, {id: 'evidence-two', content: 'Two.'});
  const calls: string[][] = [];
  const embedding: EmbeddingPort = {
    embed: async input => {
      calls.push([...input.texts]);
      return ok({model_revision: input.model_revision, vectors: input.texts.map(() => [1, 0])});
    },
  };
  const cache = new EmbeddingCache();
  const first = createSemanticRetrievalPort({baseline: baseline(context), embedding, model_revision: 'embed:v1', batch_size: 2, cache});

  await retrieve(first);
  await retrieve(first);
  assert.equal(calls.length, 2, 'the query and two candidates are fetched in two batches once');
  assert.equal(cache.size, 3);

  const secondRevision = createSemanticRetrievalPort({baseline: baseline(context), embedding, model_revision: 'embed:v2', batch_size: 2, cache});
  await retrieve(secondRevision);
  assert.equal(calls.length, 4, 'a model revision change invalidates the previous cache entries');
});

test('provider failure and timeout return the deterministic baseline with bounded reasons', async () => {
  const context = contextWith({id: 'evidence-one', content: 'One.'}, {id: 'evidence-two', content: 'Two.'});
  const unavailable: EmbeddingPort = {embed: async () => failed()};
  const failedResult = await retrieve(createSemanticRetrievalPort({baseline: baseline(context), embedding: unavailable, model_revision: 'embed:v1'}));
  assert.deepEqual(failedResult.evidence.map(item => item.evidence_id), ['evidence-one', 'evidence-two']);
  assert.deepEqual(failedResult.retrieval, {strategy: 'lexical', fallback_reason: 'embedding_unavailable'});

  const neverResolves: EmbeddingPort = {
    embed: () => new Promise<QaPortResult<Awaited<ReturnType<EmbeddingPort['embed']>> extends QaPortResult<infer T> ? T : never>>(() => {}),
  };
  const timeoutResult = await retrieve(createSemanticRetrievalPort({baseline: baseline(context), embedding: neverResolves, model_revision: 'embed:v1', timeout_ms: 10}));
  assert.deepEqual(timeoutResult.retrieval, {strategy: 'lexical', fallback_reason: 'embedding_timeout'});
});

test('input bounds and malformed provider output fail closed to lexical ranking', async () => {
  const context = contextWith({id: 'evidence-one', content: 'One.'});
  const embedding: EmbeddingPort = {
    embed: async input => ok({model_revision: input.model_revision, vectors: [[1, 0]]} as never),
  };
  const oversized = await retrieve(createSemanticRetrievalPort({baseline: baseline(context), embedding, model_revision: 'embed:v1', max_input_bytes: 4}));
  assert.deepEqual(oversized.retrieval, {strategy: 'lexical', fallback_reason: 'input_too_large'});

  const malformed = await retrieve(createSemanticRetrievalPort({baseline: baseline(context), embedding, model_revision: 'embed:v1'}));
  assert.deepEqual(malformed.retrieval, {strategy: 'lexical', fallback_reason: 'embedding_invalid_response'});
});

test('reranking scores every candidate and rejects output that would omit mandatory evidence', async () => {
  const context = contextWith({id: 'evidence-other', content: 'Other.'}, {id: 'evidence-important', content: 'Important.', mandatory: true});
  const reranking: RerankingPort = {
    rerank: async input => ok({
      model_revision: input.model_revision,
      scores: input.candidates.map(candidate => ({candidate_id: candidate.candidate_id, score: candidate.content.includes('Important') ? 1 : 0})),
    }),
  };
  const ranked = await retrieve(createSemanticRetrievalPort({baseline: baseline(context), reranking, model_revision: 'rerank:v1'}));
  assert.deepEqual(ranked.evidence.map(item => item.evidence_id), ['evidence-important', 'evidence-other']);
  assert.equal(ranked.evidence.length, 2);

  const omitting: RerankingPort = {
    rerank: async input => ok({model_revision: input.model_revision, scores: [{candidate_id: input.candidates[0]!.candidate_id, score: 1}]} as never),
  };
  const fallback = await retrieve(createSemanticRetrievalPort({baseline: baseline(context), reranking: omitting, model_revision: 'rerank:v1'}));
  assert.deepEqual(fallback.evidence.map(item => item.evidence_id), ['evidence-other', 'evidence-important']);
  assert.deepEqual(fallback.retrieval, {strategy: 'lexical', fallback_reason: 'reranker_invalid_response'});
});

test('disabled semantic retrieval remains backward compatible', async () => {
  const context = contextWith({id: 'evidence-one', content: 'One.'});
  const embedding: EmbeddingPort = {embed: async () => { throw new Error('must not be called'); }};
  const result = await retrieve(createSemanticRetrievalPort({baseline: baseline(context), embedding, model_revision: 'embed:v1', enabled: false}));
  assert.deepEqual(result.evidence.map(item => item.evidence_id), ['evidence-one']);
  assert.deepEqual(result.retrieval, {strategy: 'lexical', fallback_reason: 'semantic_disabled'});
});

test('HTTP embedding and reranking providers validate endpoints, send bounded authenticated JSON, and reject malformed responses', async () => {
  const requests: Array<{url: string; body: string; authorization: string | null}> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({url: String(input), body: String(init?.body), authorization: headers.get('authorization')});
    const body = JSON.parse(String(init?.body)) as {model_revision: string; texts?: string[]; candidates?: Array<{candidate_id: string}>};
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body.texts ? {model_revision: body.model_revision, vectors: body.texts.map(() => [1, 0])} : {model_revision: body.model_revision, scores: body.candidates!.map((candidate, index) => ({candidate_id: candidate.candidate_id, score: index}))}),
    } as Response;
  }) as typeof fetch;
  const embedding = createHttpEmbeddingPort({endpoint: 'http://127.0.0.1:7317/embed', credential: 'secret-token', fetch: fetchImpl});
  const reranking = createHttpRerankingPort({endpoint: 'https://model.example.test/rerank', credential: 'secret-token', fetch: fetchImpl});

  assert.equal((await embedding.embed({project, model_revision: 'embed:v1', texts: ['one']})).ok, true);
  assert.equal((await reranking.rerank({project, model_revision: 'rerank:v1', query: 'one', candidates: [{candidate_id: 'evidence-one', content: 'one', baseline_rank: 0}]})).ok, true);
  assert.equal(requests[0]?.authorization, 'Bearer secret-token');
  assert.equal(JSON.parse(requests[0]?.body ?? '{}').project.project_id, 'storefront');

  const malformed = createHttpEmbeddingPort({endpoint: 'http://127.0.0.1:7317/embed', fetch: async () => ({ok: true, status: 200, text: async () => '{"model_revision":"embed:v1","vectors":[[1],[0,1]]}'} as Response)});
  const malformedResult = await malformed.embed({project, model_revision: 'embed:v1', texts: ['one', 'two']});
  assert.equal(malformedResult.ok, false);
  if (!malformedResult.ok) assert.equal(malformedResult.error.code, 'internal_error');

  assert.throws(() => createHttpEmbeddingPort({endpoint: 'http://model.example.test/embed'}), /HTTPS or loopback HTTP/);
  assert.throws(() => createHttpEmbeddingPort({endpoint: 'https://user:password@model.example.test/embed'}), /credentials/);
});

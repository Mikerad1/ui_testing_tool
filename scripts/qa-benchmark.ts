import {readFile} from 'node:fs/promises';
import {createHttpGenerationPort} from '../src/qa/http-generation-adapter.js';
import {createHttpRerankingPort} from '../src/qa/http-semantic-adapters.js';
import {createHttpJevDecisionProvider} from '../src/qa/http-jev-adapter.js';
import {
  createQaBenchmarkTokenCounter,
  parseQaBenchmarkManualTrace,
  runQaBenchmark,
  type QaBenchmarkProviders,
} from '../src/qa/benchmark.js';
import {qaBenchmarkFixtures} from './qa-benchmark-fixtures.js';

type CliOptions = {live: boolean; tracePaths: string[]};

function parseArgs(args: readonly string[]): CliOptions {
  const result: CliOptions = {live: false, tracePaths: []};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--live') result.live = true;
    else if (arg === '--trace') {
      const path = args[index + 1];
      if (!path || path.startsWith('--')) throw new Error('--trace requires a path to a QA-22 JSON trace.');
      result.tracePaths.push(path);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: npm run qa:benchmark -- [--trace PATH]... [--live]',
        '',
        'Default mode runs synthetic fixtures only and makes no network calls.',
        '--trace PATH imports host/manual-agent metrics for one synthetic ticket.',
        '--live opts into configured generation, reranking, and decision HTTP providers.',
        'Live provider settings are read from QA_BENCHMARK_* environment variables.',
      ].join('\n') + '\n');
      process.exit(0);
    } else throw new Error(`Unknown QA benchmark argument: ${arg}`);
  }
  return result;
}

function fixtureProviders(): QaBenchmarkProviders {
  const semanticPriority = new Map(qaBenchmarkFixtures.flatMap(fixture => fixture.evidence.map(item => [
    item.content,
    fixture.semantic_priorities?.[item.evidence_id] ?? 0,
  ] as const)));
  const selectedByTicket = new Map(qaBenchmarkFixtures.map(fixture => [fixture.ticket_id, new Set(fixture.decision_relevant_evidence_ids ?? [])]));
  return {
    semantic_model_revision: 'qa22-fixture-reranker:v1',
    provider_identity: {
      semantic: {provider: 'fixture', model: 'ranked-fixture', model_revision: 'qa22-fixture-reranker:v1'},
      decision: {provider: 'fixture', model: 'authored-fixture-gate', model_revision: 'qa22-fixture-decision:v1'},
    },
    reranking: {
      async rerank(input) {
        return {ok: true, value: {model_revision: input.model_revision, scores: input.candidates.map(candidate => ({candidate_id: candidate.candidate_id, score: semanticPriority.get(candidate.content) ?? 0}))}};
      },
    },
    decision: {
      metadata: {provider: 'fixture', model: 'authored-fixture-gate', model_revision: 'qa22-fixture-decision:v1'},
      async decide(input) {
        let state: {linked_context?: Array<{evidence_id: string}>};
        try {state = JSON.parse(input.state) as typeof state;} catch {return {ok: false, error: {reason: 'malformed_response', message: 'Fixture selector state was invalid.', retryable: false}};}
        const known = state.linked_context ?? [];
        const relevant = [...selectedByTicket.values()].find(ids => known.some(item => ids.has(item.evidence_id))) ?? new Set<string>();
        const answers = Object.fromEntries(input.questions.map(question => {
          if (question.kind === 'context_relevance') {
            const evidenceId = question.question_id.slice('context:'.length);
            return [question.question_id, {choice: relevant.has(evidenceId) ? 'yes' as const : 'no' as const, confidence: 0.99}];
          }
          return [question.question_id, {choice: 'yes' as const, confidence: 0.99}];
        }));
        return {ok: true, value: {provider: 'fixture', model: 'authored-fixture-gate', model_revision: 'qa22-fixture-decision:v1', answers}};
      },
    },
  };
}

function liveProviders(): QaBenchmarkProviders {
  const generationEndpoint = process.env.QA_BENCHMARK_GENERATION_ENDPOINT;
  const generationModel = process.env.QA_BENCHMARK_GENERATION_MODEL;
  const generationRevision = process.env.QA_BENCHMARK_GENERATION_REVISION;
  if (!generationEndpoint || !generationModel || !generationRevision) throw new Error('--live requires QA_BENCHMARK_GENERATION_ENDPOINT, QA_BENCHMARK_GENERATION_MODEL, and QA_BENCHMARK_GENERATION_REVISION.');
  const providers: QaBenchmarkProviders = {
    generation: createHttpGenerationPort({endpoint: generationEndpoint, credential: process.env.QA_BENCHMARK_GENERATION_TOKEN}),
    provider_identity: {generation: {provider: 'http', model: generationModel, model_revision: generationRevision}},
  };
  const rerankEndpoint = process.env.QA_BENCHMARK_RERANK_ENDPOINT;
  const rerankRevision = process.env.QA_BENCHMARK_RERANK_REVISION;
  if (rerankEndpoint && rerankRevision) {
    providers.reranking = createHttpRerankingPort({endpoint: rerankEndpoint, credential: process.env.QA_BENCHMARK_RERANK_TOKEN});
    providers.semantic_model_revision = rerankRevision;
    providers.provider_identity = {...providers.provider_identity, semantic: {provider: 'http', model: process.env.QA_BENCHMARK_RERANK_MODEL ?? 'reranker', model_revision: rerankRevision}};
  }
  const decisionEndpoint = process.env.QA_BENCHMARK_DECISION_ENDPOINT;
  const decisionModel = process.env.QA_BENCHMARK_DECISION_MODEL;
  const decisionRevision = process.env.QA_BENCHMARK_DECISION_REVISION;
  if (decisionEndpoint && decisionModel && decisionRevision) {
    providers.decision = createHttpJevDecisionProvider({endpoint: decisionEndpoint, model: decisionModel, model_revision: decisionRevision, credential: process.env.QA_BENCHMARK_DECISION_TOKEN});
    providers.provider_identity = {...providers.provider_identity, decision: {provider: 'jev-http', model: decisionModel, model_revision: decisionRevision}};
  }
  return providers;
}

try {
  const args = parseArgs(process.argv.slice(2));
  const traces = await Promise.all(args.tracePaths.map(async path => parseQaBenchmarkManualTrace(await readFile(path, 'utf8'))));
  const report = await runQaBenchmark({
    fixtures: qaBenchmarkFixtures,
    token_counter: createQaBenchmarkTokenCounter(),
    providers: args.live ? liveProviders() : fixtureProviders(),
    mode: args.live ? 'injected_providers' : 'fixtures',
    manual_traces: traces,
  });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'QA benchmark failed.'}\n`);
  process.exitCode = 1;
}

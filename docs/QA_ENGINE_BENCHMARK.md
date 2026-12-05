# QA-22 benchmark

QA-22 compares context and scenario quality for the same synthetic ticket under full-context, lexical, optional semantic, and optional decision-based evidence selection. It is an offline benchmark harness; it does not add QA MCP tools, change QA-01 contracts, or alter UMB startup and disabled-QA behavior.

## Run the fixtures

From the repository root:

```sh
npm run --silent qa:benchmark
```

The checked-in fixtures are synthetic and contain no private Jira or proprietary source data. This mode uses fixture-authored generation, ranking, decision, and execution behavior. It requires no credentials, paid model, or network access. The report is JSON on stdout. Its timestamp and machine description identify the run; local timing measurements can vary between runs.

The fixture CLI supplies synthetic ranking and decision providers so all four strategies can be compared. Library users can omit `providers.embedding`, `providers.reranking`, and `providers.decision`; omitted strategies are then reported as `unavailable`. The fixture generator also abstains when required evidence was not selected. This measures deterministic harness behavior, not model accuracy or browser performance.

## Live providers and manual-agent traces

Real providers are opt-in:

```sh
QA_BENCHMARK_GENERATION_ENDPOINT=https://provider.example/generate \
QA_BENCHMARK_GENERATION_MODEL=model-name \
QA_BENCHMARK_GENERATION_REVISION=model-version \
npm run --silent qa:benchmark -- --live
```

The optional standalone benchmark `--live` mode still accepts a generation endpoint to compare provider-backed strategies; this is separate from the default QA MCP workflow, which uses the calling agent and needs no generation endpoint. Semantic reranking is enabled when both `QA_BENCHMARK_RERANK_ENDPOINT` and `QA_BENCHMARK_RERANK_REVISION` are set. The decision gate is enabled when `QA_BENCHMARK_DECISION_ENDPOINT`, `QA_BENCHMARK_DECISION_MODEL`, and `QA_BENCHMARK_DECISION_REVISION` are set. Optional token variables are `QA_BENCHMARK_GENERATION_TOKEN`, `QA_BENCHMARK_RERANK_TOKEN`, and `QA_BENCHMARK_DECISION_TOKEN`. Credentials are used only by the benchmark HTTP adapters and are never written to reports. Provider endpoints must implement the benchmark's generation, reranking, and JEV adapter protocols.

To compare a manual agent, export its captured measurements in the versioned trace format and pass one or more files:

```sh
npm run --silent qa:benchmark -- --trace ./manual-search-trace.json
```

Trace files must use `schema_version: 1` and refer to one checked-in synthetic `ticket_id`. A trace `calls` entry describes one observed event and may include `stage` (`host_context`, `retrieval`, `generation`, `revision`, or `execution`), provider/model/version, input and output tokens, latency, tool-call counts, request/response bytes, and retry/failure status. Each value has a `quality` of `exact` or `estimated`. Missing measurements stay unavailable; the importer does not infer tool-call or token values. Optional coverage lists record the expected scenarios, approved scenarios, and executed assertions observed in that manual run. Use only synthetic data in traces committed to this public repository.

Example trace:

```json
{
  "schema_version": 1,
  "ticket_id": "SYNTH-SEARCH-01",
  "calls": [
    {
      "stage": "host_context",
      "tool_calls": {"value": 3, "quality": "exact"},
      "input_tokens": {"value": 420, "quality": "estimated"},
      "response_bytes": {"value": 1200, "quality": "exact"},
      "retry": false,
      "status": "success"
    },
    {
      "stage": "generation",
      "provider": "manual-agent",
      "model": "synthetic-model",
      "model_revision": "model-v1",
      "input_tokens": {"value": 900, "quality": "exact"},
      "output_tokens": {"value": 180, "quality": "exact"},
      "latency_ms": {"value": 1100, "quality": "exact"},
      "retry": false,
      "status": "success"
    }
  ],
  "expected_scenario_ids": ["scenario-search-results", "scenario-search-empty"],
  "approved_scenario_ids": ["scenario-search-results", "scenario-search-empty"],
  "executed_assertion_ids": [
    "scenario-search-results:matching-products-appear-in-the-result-list",
    "scenario-search-empty:the-empty-results-notice-is-visible"
  ]
}
```

## Reading measurements

Each ticket and strategy reports selected, omitted, and truncated evidence; mandatory-evidence retention; expected scenario, requirement, human-approval, assertion, and executed-assertion coverage; duplicates; abstentions; failures; and stage costs. Aggregate values report coverage/omission means, provider-call/retry/failure totals, and stage token, byte, and local-compute totals. The manual baseline aggregates captured trace values across available tickets.

Generation and review revision are separate benchmark stages. Browser execution measurements are supplied by an injected benchmark execution adapter, a manual trace, or an explicitly labeled fixture simulation. The production MCP browser handoff is verified separately by the HTTP/stdio workflow composition fixtures and is not invoked by the standalone benchmark.

The report keeps these measures separate:

- `context_input_tokens` is the packed generator context for that strategy.
- Generation and revision call metrics report provider request and response tokens. Provider-reported token usage is exact; otherwise the injected counter is used and its quality is preserved. The default counter estimates one token per four UTF-8 bytes.
- `host_context` records the bytes and estimated tokens in a compact QA-01 result response. Initiating-agent tool-call counts are unavailable unless an imported trace supplies them.
- Local retrieval and decision compute are reported separately from provider latency and token usage. Lexical CPU time is locally measured; semantic/decision compute subtracts provider call latency and is labeled estimated.
- Request and response byte counts are exact serialized byte counts. Hardware and Node/OS details describe the benchmark host, not a remote provider.

Token reduction includes selection, generation, revision, execution, and compact host-response tokens. `token_reduction_quality` labels the derived comparison as exact, estimated, or unavailable from its input measurements. `cost_savings_vs_full_context_percent` is populated only if mandatory evidence is retained and expected scenario, requirement, approval, assertion, and executed-assertion coverage are no lower than full-context. This is a token-based comparison, not a currency estimate. A reduced token count with lower coverage is not reported as a cost win.

## Decision-model rollout criteria and limits

Decision selection is experimental until it consistently retains every mandatory and expected critical evidence item, meets full-context requirement and expected-scenario coverage, preserves all human approvals and assertions, and passes every expected assertion in an observed (non-simulated) execution. The per-ticket `rollout_eligible` flag applies these strict checks to one run; it is not a deployment recommendation or a statistical conclusion. Rollout evaluation also needs a representative, independently authored fixture set and repeated measurements against the same workload and provider/model versions.

The fixture set is small and synthetic; fixture outputs do not model real model quality, latency, cost, or browser behavior. Token estimates are not tokenizer measurements. Provider latency is remote wall time; local compute is kept separate. Manual-agent comparisons are only as complete as their imported traces. Uncaptured host calls, tokens, retries, or execution work remain unavailable. No performance claim should be based on fixture-only runs.

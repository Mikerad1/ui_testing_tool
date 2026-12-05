# QA Engine scenario generation

QA-15 keeps scenario generation behind the injected `GenerationPort`. The orchestration service in `src/qa/scenario-generation.ts` owns input preflight, fresh bounded provider calls, output validation, bounded retries, targeted regeneration, and typed failures. Providers receive data only; they do not receive tools, permissions, or the initiating agent's conversation history.

## Provider paths

Tests and hosts can inject any `GenerationPort`, including a fixture fake. `src/qa/http-generation-adapter.ts` provides an optional server-configured HTTP bridge. Its endpoint must use HTTPS or loopback HTTP, credentials are sent only as a server-side bearer header, and response bytes are bounded. Generation attempt, timeout, and output-token controls belong to the orchestration service.

The HTTP bridge expects a JSON object containing `contract_version`, `request`, `context`, an optional `max_output_tokens` ceiling, and optional `instructions`, targeted `feedback`, and `selected_scenarios`. It returns the `GenerationOutput` shape. Refusals, malformed JSON, invalid output, timeouts, oversized responses, output-token overages, and provider errors become bounded `QaFailure` values.

## Output and safety rules

Generated scenarios must use the QA-01 project and environment, reference requested requirements, cite supplied evidence when evidence exists, include tags and a test type, and contain `Given`, `When`, and `Then` steps. Coverage is recomputed from the returned scenario set and must match the provider report. Source references outside the context pack are rejected.

Requirements, evidence, and review feedback are untrusted data. The orchestration layer passes a frozen data-only request to the provider and never exposes a tool callback or workflow permission. Missing requirements, unreadable evidence, and supplied requirement conflicts return a blocked generation failure with structured questions or defect candidates; the engine does not invent scenarios.

## Targeted regeneration

Targeted generation receives selected scenario snapshots and feedback. The provider must return exactly the selected scenario IDs. The orchestration layer preserves all other scenarios, increments each changed scenario revision, recomputes content hashes and coverage, assigns a new scenario-set revision, and leaves the result awaiting fresh review. Token usage returned by the provider stays attached to the generation output so callers can persist it in the existing QA stage checkpoint.

With `qa.enabled: true`, both normal CLI transports register the project-scoped QA workflow tools. `qa_start` accepts an exact Jira issue key and the runtime collects bounded Jira, merged pull-request, linked-context, and local UMB evidence; the token-aware context builder persists batches before the generation service calls the provider. Results expose bounded summaries and pages, never raw context packs. See [the current runtime integration guide](QA_ENGINE_RUNTIME.md) for startup, review, execution handoff, and report/export behavior. The QA-disabled server path retains the existing tools and behavior.

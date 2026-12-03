# QA Engine scenario generation

QA-15 keeps scenario generation behind the injected `GenerationPort`. The orchestration service in `src/qa/scenario-generation.ts` owns input preflight, fresh bounded provider calls, output validation, bounded retries, targeted regeneration, and typed failures. Providers receive data only; they do not receive tools, permissions, or the initiating agent's conversation history.

## Provider paths

Tests and hosts can inject any `GenerationPort`, including a fixture fake. `src/qa/http-generation-adapter.ts` provides an optional server-configured HTTP bridge. Its endpoint must use HTTPS or loopback HTTP, credentials are sent only as a server-side bearer header, and response bytes are bounded. Generation attempt, timeout, and output-token controls belong to the orchestration service.

The HTTP bridge expects a JSON object containing `contract_version`, `request`, `context`, and optional targeted `feedback` and `selected_scenarios`. It returns the `GenerationOutput` shape. Refusals, malformed JSON, invalid output, timeouts, oversized responses, and provider errors become bounded `QaFailure` values.

## Output and safety rules

Generated scenarios must use the QA-01 project and environment, reference requested requirements, cite supplied evidence when evidence exists, include tags and a test type, and contain `Given`, `When`, and `Then` steps. Coverage is recomputed from the returned scenario set and must match the provider report. Source references outside the context pack are rejected.

Requirements, evidence, and review feedback are untrusted data. The orchestration layer passes a frozen data-only request to the provider and never exposes a tool callback or workflow permission. Missing requirements, unreadable evidence, and supplied requirement conflicts return a blocked generation failure with structured questions or defect candidates; the engine does not invent scenarios.

## Targeted regeneration

Targeted generation receives selected scenario snapshots and feedback. The provider must return exactly the selected scenario IDs. The orchestration layer preserves all other scenarios, increments each changed scenario revision, recomputes content hashes and coverage, assigns a new scenario-set revision, and leaves the result awaiting fresh review. Token usage returned by the provider stays attached to the generation output so callers can persist it in the existing QA stage checkpoint.

The current MCP server exposes no QA initiation tools. A future MCP integration can call this service and map `provider_unavailable` with a blocked lifecycle to the existing start response contract without passing evidence packs through the initiating agent.

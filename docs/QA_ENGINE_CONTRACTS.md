# QA Engine shared contracts (v1)

`src/qa/contracts/index.ts` defines the version 1 QA Engine wire and provider contracts. The module is independent of the existing UMB MCP server; it adds no tools, adapters, network calls, or behavior when QA is unused. Hosts can implement the contracts behind dependency-injected providers while those modules are developed separately.

## Identity and immutable inputs

Every run, decision, scenario, and execution reference uses a `project_id` plus an `environment_id`. Providers must preserve both fields and reject cross-project or cross-environment records. `SourceRef` uses a stable `source_id`, a source category (`requirement`, `implementation`, `documentation`, or `observed_evidence`), and an immutable provider revision. A changed source is a new revision, not a mutation of the cited snapshot.

Scenarios carry a numeric revision and a SHA-256 `content_hash`. A new scenario revision is required whenever its content changes. Consumers should treat a published scenario and all nested values as an immutable snapshot. `Decision` records the complete scenario IDs, revisions, and hashes that were presented for review; `selected_scenario_ids` can be a subset. `validateReviewDecision` compares the submission with the current run before accepting it; it rejects a changed scenario-set revision, any stale or unknown scenario revision, an incomplete reviewed snapshot, a different generation run, and project/environment mismatches. A reviewer can approve a subset by listing only the selected IDs. `request_changes` must contain feedback tied to a reviewed scenario and may optionally point to a requirement.

## Lifecycle

`QaRunLifecycle` keeps generation and execution state separate:

| Generation status | Meaning |
| --- | --- |
| `generating` | Context and scenarios are being produced. |
| `awaiting_review` | A scenario revision is ready for a review decision. |
| `revising` | Targeted feedback is being applied to produce a new revision. |
| `rejected` | The reviewed scenario set was rejected. |
| `approved_for_execution` | A host supplied an explicit approval attestation for selected scenarios. |
| `blocked`, `cancelled` | Generation ended before execution. |

Execution is `not_started`, `executing`, `completed`, `partial`, `blocked`, or `cancelled`. The top-level `status` is the generation status while execution has not started, and the execution status afterward. Execution cannot start until generation is `approved_for_execution`.

## Review authorization and handoff

An `approve_and_execute` decision must contain `host_authorization` with `source: authenticated_host` and `explicit_human_approval: true`. Decision confidence and provenance capture the human-authored review record separately from that authorization attestation. This is an attestation supplied by the authenticated host. The contract schema can check its shape, but an MCP request by itself cannot prove that a person approved it; the host must authenticate the user and create the attestation only after explicit approval.

`ExecutionHandoffManifest` binds the run, project/environment, scenario-set revision, approved scenario revisions, and idempotency key. Existing run, assertion, and evidence references carry their project/environment, immutable revision, validation time, and validating provider. Before execution, the host must call `validateExecutionHandoff` with the current scenario snapshot and the provider's known validated-reference set. This rejects stale revisions, unknown scenario IDs, unvalidated references, and mismatched environments.

## MCP-facing payloads

The four operation pairs (`McpStart*`, `McpStatus*`, `McpResult*`, and `McpCancel*`) are versioned contract schemas only; they do not register or change MCP tools. Requests and responses carry project/environment identity. Start and cancel use idempotency keys scoped to the operation and project/environment: repeating the same key with the same payload returns the original operation, while reusing a key with a different payload returns a typed `conflict`. Status and result cursors are opaque bounded strings; consumers must pass them back unchanged and must not infer offsets or expose their contents.

Response bounds are encoded in the schemas: summaries are at most 500 characters; scenario-result pages contain at most 25 compact scenario summaries; cursors are at most 256 characters; result page requests are 1–25 items. The full `QaRunResult` remains an internal/provider contract and must be paged or summarized before returning through MCP.

## Dependency injection and failures

`QaEngineProviders` groups ports for Jira requirements, pull-request source references, retrieval, review decisions, generation, execution, and reporting. Implementations are supplied by the host; each operation returns `QaPortResult<T>` so provider failures use the bounded `QaFailure` codes rather than leaking provider exceptions or credentials into a wire response. Tests can implement each port as a local fake without network access.

## QA-09 linked context adapter

`src/qa/linked-context.ts` adds a plan-aware, read-only adapter for explicitly linked Jira issues and configured Confluence pages. A policy layer supplies one mandatory Jira issue, an allowlisted graph of optional links, approved Jira projects and Confluence spaces, allowed origins, immutable `SourceRef` metadata, trust classifications, and depth, item, and byte limits.

The adapter calls only the exact `readIssue` and `readPage` methods supplied through dependency injection. It does not search, discover links, write to Jira or Confluence, or follow a URL merely because it appears in source content. Unapproved origins, projects, spaces, and untrusted links are recorded as bounded failures before a provider call. The mandatory issue is fetched independently of optional linked-source failures.

Returned excerpts preserve the link type, source revision through `source_ref`, trust classification, traversal depth, and UTF-8 byte count. The result also reports permission denial, missing sources, stale provider revisions, cycle detection, deduplication, and configured limit stops without exposing provider exceptions.

This adapter intentionally does not change the v1 `RetrievalPort`: that shared port currently accepts requirements and source references but has no retrieval-plan field. The future policy/engine integration must pass the plan into this adapter and map its excerpts into the host's `ContextPack`; no Jira or Confluence network behavior is added when QA is disabled.

## Local UMB retrieval

`src/qa/retrieval.ts` provides `LocalUmbKnowledgeRetrievalAdapter`, a read-only `RetrievalPort` implementation over the existing UMB memory read paths. Inject a `Store` (or the narrower `LocalUmbKnowledgeReader` test seam); the adapter searches requirement terms, expands bounded graph neighbors, and includes bounded workflow recall. It preserves the QA project/environment identity and returns QA-01 `ContextPack` values with stable evidence IDs and provenance.

Use `retrieveDetailed()` when the host needs local trust metadata. YAML-authored records are labeled `trusted_seed` or `authored_unverified` and their evidence content carries an explicit warning that it cannot override Jira requirements. Set `include_unverified_yaml: false` to omit them. The adapter performs no reconciliation, NLP, candidate write, or YAML mutation, and it does not require `memory.persistent_learning_writes`.

## Fixtures and compatibility

The named version 1 payload fixtures are in [`tests/fixtures/qa-contracts.ts`](../tests/fixtures/qa-contracts.ts). The contract test keeps the fixture registry aligned with every exported Zod wire schema and parses both its valid and invalid payload. The same fixture module includes partial approval, targeted revision, and a validated execution handoff. Add a new versioned fixture set if a future contract version needs an incompatible change; do not silently change v1 fields. Existing UMB workflows and MCP behavior are unchanged when QA is not used.

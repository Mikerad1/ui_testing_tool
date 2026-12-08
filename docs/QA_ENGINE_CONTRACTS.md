# QA Engine shared contracts (v1)

`src/qa/contracts/index.ts` defines the version 1 QA Engine wire and provider contracts. This document also records module-level ticket boundaries from when those pieces were first introduced; statements below that describe runtime wiring as future work have been superseded by the integrated QA-enabled profile. The current end-to-end behavior is documented in [QA Engine runtime integration](QA_ENGINE_RUNTIME.md). QA-disabled projects retain their existing MCP behavior.

## Structured changed-code extension (QA-58)

The `QaChangedCode*` schemas add a separate, versioned diff handoff while leaving `EvidenceChunk`, `ContextPack`, and all other QA-01 v1 payload shapes unchanged. `QaChangedCodePort` is optional on `QaEngineProviders`; a host can inject it to obtain project-scoped, immutable implementation source refs and normalized changed files for QA-10. `validateQaChangedCodeResult` checks that the provider echoed the requested project and exact source revisions. No GitHub or Azure DevOps adapter is wired to the port by this extension.

Diff file and hunk records carry paths, statuses, revisions, ranges, and added/removed content as structured fields. Missing-evidence codes and truncation reasons remain explicit. QA-10 analysis signals link to their hunk and available evidence and require `advisory: true`; the contract contains no expected-behavior, requirement, scenario, or execution-decision fields. Diff metadata is not encoded into `SourceRef.locator`.

## Identity and immutable inputs

Every run, decision, scenario, and execution reference uses a `project_id` plus an `environment_id`. Providers must preserve both fields and reject cross-project or cross-environment records. `SourceRef` uses a stable `source_id`, a source category (`requirement`, `implementation`, `documentation`, or `observed_evidence`), and an immutable provider revision. A changed source is a new revision, not a mutation of the cited snapshot.

Scenarios carry a numeric revision and a SHA-256 `content_hash`. A new scenario revision is required whenever its content changes. Consumers should treat a published scenario and all nested values as an immutable snapshot. `Decision` records the complete scenario IDs, revisions, and hashes that were presented for review; `selected_scenario_ids` can be a subset. `validateReviewDecision` compares the submission with the current run before accepting it; it rejects a changed scenario-set revision, any stale or unknown scenario revision, an incomplete reviewed snapshot, a different generation run, and project/environment mismatches. A reviewer can approve a subset by listing only the selected IDs. `request_changes` must contain feedback tied to a reviewed scenario and may optionally point to a requirement.

## Lifecycle

`QaRunLifecycle` keeps generation and execution state separate:

| Generation status | Meaning |
| --- | --- |
| `generating` | Collection, retrieval, or context batching is in progress. |
| `awaiting_generation` | Bounded context is ready; the host agent generates scenarios and submits them to `qa_validate`. |
| `awaiting_review` | A scenario revision is ready for a review decision. |
| `revising` | Targeted feedback is being applied to produce a new revision. |
| `rejected` | The reviewed scenario set was rejected. |
| `approved_for_execution` | A host supplied an explicit approval attestation for selected scenarios. |
| `blocked`, `cancelled` | Generation ended before execution. |

Execution is `not_started`, `executing`, `completed`, `partial`, `blocked`, or `cancelled`. The top-level `status` is the generation status while execution has not started, and the execution status afterward. Execution cannot start until generation is `approved_for_execution`.

## Review authorization and handoff

An `approve_and_execute` decision must contain `host_authorization` with `source: authenticated_host` and `explicit_human_approval: true`. Decision confidence and provenance capture the human-authored review record separately from that authorization attestation. This is an attestation supplied by the authenticated host. The contract schema can check its shape, but an MCP request by itself cannot prove that a person approved it; the host must authenticate the user and create the attestation only after explicit approval. The default MCP server uses elicitation for one-time context access and exact-scope review, execution, Xray, and Jira publication authorization.

`ExecutionHandoffManifest` binds the run, project/environment, scenario-set revision, approved scenario revisions, and idempotency key. Existing run, assertion, and evidence references carry their project/environment, immutable revision, validation time, and validating provider. Before execution, the host must call `validateExecutionHandoff` with the current scenario snapshot and the provider's known validated-reference set. This rejects stale revisions, unknown scenario IDs, unvalidated references, and mismatched environments.

## MCP-facing payloads

The four operation pairs (`McpStart*`, `McpStatus*`, `McpResult*`, and `McpCancel*`) are versioned contract schemas only; they do not register or change MCP tools. Requests and responses carry project/environment identity. Start and cancel use idempotency keys scoped to the operation and project/environment: repeating the same key with the same payload returns the original operation, while reusing a key with a different payload returns a typed `conflict`. Status and result cursors are opaque bounded strings; consumers must pass them back unchanged and must not infer offsets or expose their contents.

Response bounds are encoded in the schemas: summaries are at most 500 characters; scenario-result pages contain at most 25 compact scenario summaries; cursors are at most 256 characters; result page requests are 1–25 items. The full `QaRunResult` remains an internal/provider contract and must be paged or summarized before returning through MCP.

## Dependency injection and failures

`QaEngineProviders` groups ports for Jira requirements, pull-request source references, retrieval, review decisions, generation, execution, and reporting in the programmatic orchestration API. The default MCP workflow uses the calling agent for scenario generation and `qa_validate` for server-side validation; it does not invoke a configured model endpoint. Tests can implement provider ports as local fakes without network access.

### QA-04 Jira REST adapter

`src/qa/jira/rest.ts` implements the v1 `JiraPort` and also exposes adapter-local `getIssueResource` and `getCommentsResource` reads. `getRequirements` treats each explicitly supplied `requirement_id` as a Jira issue key; it performs one issue GET per key and does not search or follow parent/link references. Comments are fetched only by the separate bounded comment operation.

The local issue resource preserves normalized ADF text plus link, mention, media, and card references; selected issue metadata; relation references; configured acceptance-criteria fields; and missing selected fields. `acceptance_criteria_field_ids` is an optional Jira provider configuration property, limited to 1–20 distinct `customfield_<number>` IDs. The adapter uses the configured token environment variable with `JIRA_EMAIL` for Basic authentication, refuses redirects, bounds response bytes and comment pagination, and reports sanitized typed failures.

The shared v1 `JiraPort` still returns only `Requirement[]`; issue metadata and comment pages are not part of that port. They remain adapter-local until a future shared-contract version defines how the engine consumes them. The QA-04 implementation does not add MCP tools or change the QA-01 v1 schemas.

## QA-09 linked context adapter

`src/qa/linked-context.ts` adds a plan-aware, read-only adapter for explicitly linked Jira issues and configured Confluence pages. A policy layer supplies one mandatory Jira issue, an allowlisted graph of optional links, approved Jira projects and Confluence spaces, allowed origins, immutable `SourceRef` metadata, trust classifications, and depth, item, and byte limits.

The adapter calls only the exact `readIssue` and `readPage` methods supplied through dependency injection. It does not search, discover links, write to Jira or Confluence, or follow a URL merely because it appears in source content. Unapproved origins, projects, spaces, and untrusted links are recorded as bounded failures before a provider call. The mandatory issue is fetched independently of optional linked-source failures.

Returned excerpts preserve the link type, source revision through `source_ref`, trust classification, traversal depth, and UTF-8 byte count. The result also reports permission denial, missing sources, stale provider revisions, cycle detection, deduplication, and configured limit stops without exposing provider exceptions.

`TicketCollectionPort` can return an optional `linked_context_plan`. QA-17 forwards it through the additive, optional `RetrievalPort.retrieve` input field; existing providers can ignore the field. `LinkedContextRetrievalAdapter` decorates an injected base retrieval provider and an injected `LinkedContextRetriever`. It validates the plan and its project/environment before making linked Jira or Confluence reads. With no plan, the base provider result is returned unchanged.

Successful excerpts become QA-01 v1 evidence chunks. Their exact planned `SourceRef` and revision are retained in evidence provenance and `ContextPack.source_refs`; a derived `observed_evidence` ref is used for the evidence chunk's required QA-01 `source_ref`. Link type and trust classification are included as bounded labels in the evidence content. The adapter obeys the QA-01 evidence, source-reference, content, and warning limits. Linked permission, missing-source, stale-revision, provider, and traversal-limit failures become bounded `source_missing` or `source_unreadable` retrieval warnings. They do not discard a successful base result, which retains the ticket requirements collected from Jira.

This is an additive TypeScript provider handoff only: QA-01 serialized schemas and `contract_version: 1` do not change. The adapter makes no writes, link discovery, or unrelated crawling. It is only invoked by an explicitly configured QA retrieval provider, so existing UMB behavior when QA is disabled is unchanged.

## Local UMB retrieval

`src/qa/retrieval.ts` provides `LocalUmbKnowledgeRetrievalAdapter`, a read-only `RetrievalPort` implementation over the existing UMB memory read paths. Inject a `Store` (or the narrower `LocalUmbKnowledgeReader` test seam); the adapter searches requirement terms, expands bounded graph neighbors, and includes bounded workflow recall. It preserves the QA project/environment identity and returns QA-01 `ContextPack` values with stable evidence IDs and provenance.

Use `retrieveDetailed()` when the host needs local trust metadata. YAML-authored records are labeled `trusted_seed` or `authored_unverified` and their evidence content carries an explicit warning that it cannot override Jira requirements. Set `include_unverified_yaml: false` to omit them. The adapter performs no reconciliation, NLP, candidate write, or YAML mutation, and it does not require `memory.persistent_learning_writes`.
## Lexical retrieval metadata

QA-11 keeps retrieval behind the injected `RetrievalPort`. Its input may include optional `changed_symbols` so a provider can rank source-boundary chunks against both requirement text and changed implementation symbols. Existing callers that omit the field remain valid.

`EvidenceChunk` accepts optional `score` and `selection_reasons` fields. `ContextPack` accepts a bounded optional `warnings` list for missing or unreadable sources. These additions are backward compatible with existing v1 payloads. A retrieval provider may return partial context with warnings for an unavailable individual source, but must fail closed for project or environment mismatches and stale revisions.

The QA-11 implementation uses a QA-specific local lexical index and does not depend on UMB memory search tables or adapters. Exact normalized excerpts and conservative near-duplicates merge their original `SourceRef` values into derived provenance; deterministic ordering keeps the highest lexical score first and uses stable tie breakers for equal results.

## Semantic retrieval ports

QA-12 adds optional `embedding` and `reranking` ports to `QaEngineProviders`. `EmbeddingPort` accepts a project/environment identity, a model revision, and a bounded batch of texts. `RerankingPort` accepts the same identity and revision plus a query and candidate records. Both return `QaPortResult<T>` and must preserve the supplied project/environment identity.

`EvidenceChunk` has optional `mandatory` and `ranking_score` fields. `ContextPack.retrieval` is also optional, so existing QA v1 payloads remain valid. When present, retrieval metadata identifies the `lexical` or `semantic` strategy, the model revision used, and a bounded fallback reason. Semantic ranking may reorder evidence, but it must never remove a candidate marked mandatory.

The semantic retrieval adapter first obtains the deterministic baseline through `RetrievalPort`. It then uses the injected reranker when available, or embeddings and cosine similarity otherwise. It returns the unchanged baseline with a recorded fallback reason when semantic processing is disabled, exceeds input limits, times out, returns malformed data, or reports a provider failure. Stable baseline rank and evidence ID tie-breaks keep results deterministic.

## Configurable HTTP providers

The HTTP factories in `src/qa/http-semantic-adapters.ts` accept an endpoint, an optional credential, an injected `fetch`, a timeout, and a response-size limit. Hosts should supply these values through dependency injection; this ticket does not add MCP exposure or wire semantic providers into the UMB runtime.

Embedding endpoints receive a JSON body shaped like:

```json
{"project":{"project_id":"storefront","environment_id":"staging"},"model_revision":"bge-small:v1","texts":["first text","second text"]}
```

They return `{ "model_revision": "bge-small:v1", "vectors": [[0.1, 0.2], [0.3, 0.4]] }`. Reranking endpoints receive the same project and revision fields plus `query` and bounded `candidates`; each candidate includes `candidate_id`, `content`, `baseline_rank`, and optional `mandatory`. They return `{ "model_revision": "bge-reranker:v1", "scores": [{ "candidate_id": "evidence-1", "score": 0.9 }] }` with one score for every candidate.

Endpoints must use HTTPS, or HTTP on a loopback host for a local model server. Credentials are sent only through an injected bearer token and are never stored in configuration files or error messages. Model weights are not bundled in this repository; operators are responsible for the hardware, runtime, and license terms of a local BGE-compatible service or remote model endpoint. Keep source-data consent and endpoint policy checks at the host configuration boundary.

## Jev-compatible decision gates (QA-13)

`src/qa/decision-gates.ts` defines an adapter-local decision interface for linked-context relevance, test-type applicability, and additional-evidence requirements. It deliberately does not extend QA-01 `DecisionPort`: that port represents human review and execution authorization. Model decisions cannot authorize execution or writes.

The decision values are `YES`, `NO`, and `UNSURE`. A bounded confidence threshold is supplied by the host with a conservative default. A result at or below the threshold, `UNSURE`, missing mandatory evidence, malformed output, timeout, or provider failure takes the conservative path. Mandatory explicit Jira requirements and associated merged pull-request metadata are always preserved. When test-type applicability is uncertain, all bounded caller-supplied candidate types remain applicable; only a valid confident `NO` may narrow that list.

`src/qa/http-jev-adapter.ts` uses the standard Jev/Ollaya System One wire format: `POST /v1/systemone` (or the compatible `/v1/decisions` alias) with `model`, `state`, and typed `choice` questions. The adapter injects `fetch`, validates HTTPS or loopback HTTP endpoints, bounds request and response sizes, applies a timeout, validates the response schema, and returns sanitized typed failures. The host supplies the model revision and credential; no credential or private source content is stored in this repository.

Each gate result includes an adapter-local audit record with provider, model, model revision, effective threshold, request ID when supplied, input fingerprint, question IDs, timestamp, and fallback reasons. These records are returned with the result and are not persisted by QA-13; adding durable storage would require a future shared persistence contract.

The HTTP adapter should be tested with injected local fakes and, when available, a contract test against a supported CPU-local Jev-compatible service such as Ollaya/Laya. These tests validate the wire contract and failure handling; they do not establish model accuracy or benchmark claims.

## Azure DevOps pull requests (QA-05)

The `AzureDevOpsPullRequestAdapter` is an opt-in, read-only provider under `src/qa/providers/azure-devops.ts`. Its configuration comes from the project's `qa` section: QA must be enabled, `azure_devops` must be allowlisted, and the Jira project key must map to one or more Azure DevOps projects and repositories. For those mappings, the runtime requires a positive 32-bit work item ID and discovers PRs only through that work item's relations. It validates linked PR artifact IDs against the configured organization, project, and repository allowlist and never enumerates repository history. Exact Jira-key association evidence is required from the work item or linked PR metadata. Configure the provider endpoint as the organization URL (for example, `https://dev.azure.com/example-org`) and keep any PAT in the configured `credential_env`; the adapter sends it only as a server-side Basic authorization header. No token is included in adapter results or provider errors.

The default QA workflow uses `discoverForWorkItem`: it reads the work item with relations, deduplicates pull request artifact references, validates each linked PR against the mapped Azure DevOps projects and repositories, and fetches bounded evidence only for those linked PRs. Missing Jira-key association or any different Jira key/work-item association blocks collection. The adapter's lower-level `discover` API remains available to direct adapter callers that provide issue keys, optional PR links, branch names, and commit IDs; the QA workflow does not invoke that repository discovery path. A PR is marked merged only after its completed status, successful merge status, immutable merge SHA, and commit lookup all agree. The rich PR snapshot API is adapter-local and includes bounded comments, paths, change types, and before/after content pinned to immutable commits. Deleted, renamed, binary, unavailable, and truncated content are represented explicitly; pagination or adapter limits are reported through completeness flags.

`PullRequestPort.getSourceRefs` implements the QA-01 port for a known adapter PR ID and returns its verified merge revision as an implementation `SourceRef`. QA-01's port does not define Jira-key discovery or a rich PR detail/diff result, so future workflow orchestration will need a shared discovery/detail interface. Existing Jira, pull-request, retrieval, and execution contracts remain unchanged by QA-15, and the ticket does not register MCP tools.

## QA-15 scenario generation

QA-15 adds backward-compatible optional `Scenario` metadata for BDD step keywords, tags, test type, evidence IDs, assumptions, setup needs, and cleanup needs. It also adds structured diagnostics to `QaFailure` and optional token usage to `GenerationOutput`. Existing v1 payloads remain valid; generated output is stricter and must include BDD keywords, tags, test type, and evidence linkage when evidence is available.

`GenerationPort` remains available to injected programmatic hosts and historical compatibility tests. It accepts optional targeted feedback and selected scenario snapshots. The default MCP path does not use `GenerationPort` or the HTTP adapter: the caller reads authorized context pages, generates scenarios, and submits them through `qa_validate`. The legacy `qa.model` configuration remains accepted with a deprecation warning, but is never called by the default workflow.

## Fixtures and compatibility

The named version 1 payload fixtures are in [`tests/fixtures/qa-contracts.ts`](../tests/fixtures/qa-contracts.ts). The contract test keeps the fixture registry aligned with every exported Zod wire schema and parses both its valid and invalid payload. The same fixture module includes partial approval, targeted revision, and a validated execution handoff. Add a new versioned fixture set if a future contract version needs an incompatible change; do not silently change v1 fields. Existing UMB workflows and MCP behavior are unchanged when QA is not used.

## Local persistence (QA-03)

The existing project SQLite database adds a version 19 QA namespace and version 20 host-generation/Xray state. QA rows are keyed by project and QA environment and do not reference learned graph nodes, YAML ownership, or browser evidence rows. The additive migrations create only QA-owned state; existing UMB tools and MCP behavior do not change when QA is disabled.

The Store.qa repository is the internal persistence boundary. It validates writes and reads against the v1 contracts, stores run and source revisions, SHA-256 evidence hashes, bounded ContextPack snapshots, token counts, coverage, immutable scenario revisions, append-only review decisions, execution manifests and result references. ContextPack evidence text stays in the local database for restart and cache reuse; it is not returned by the persistence run summary or exposed through the default MCP result contract. Retention policy is supplied by the caller so configuration and workflow integration remain separate.

Stage cache keys include the stage input and its source revisions and content hashes. Repeating a completed write for the same key reuses the stored record. A changed source revision or hash marks dependent checkpoints stale for that run; old immutable snapshots remain available until retention removes the eligible QA run.

Generation ownership uses a persisted lease. On restart, an interrupted generation releases its owner while keeping committed stage checkpoints available for resumption. An execution attempt found active during recovery becomes blocked and interrupted. It cannot be claimed again until an explicit reconciliation records whether retry is safe or the result is already terminal. Recovery never replays browser side effects automatically.

Retention removes only expired terminal QA runs with no active generation owner and no unreconciled interrupted execution. It cascades through QA-owned rows, including Xray import outcomes, and removes orphaned QA stage cache entries; it does not delete or mutate existing browser evidence or learned memory. Existing database upgrades continue to use Store.open() and its validated migration backup behavior. A failed migration rolls back its tables and marker together.

## Programmatic orchestration (QA-17)

`src/qa/orchestrator.ts` exposes the QA-17 programmatic orchestrator. It has no MCP registration and never invokes browser execution. `QaOrchestrator.start()` validates and durably accepts a `QaRunRequest`, then enqueues generation through the injected `QaScheduler`; callers can observe the durable state immediately through `status()` and obtain a contract-validated draft through `getDraftResult()`.

The worker depends on the narrow `QaRunStore` seam. `QaPersistenceRunStore` is the production adapter over `Store.qa`; tests and hosts can supply an in-memory implementation. `TicketCollectionPort` is intentionally local because ticket-to-source and merged-pull-request discovery are provider-specific. `GenerationCoordinatorPort` receives the immutable context, prior scenarios, targeted review feedback, and a stable generation idempotency key; an adapter can translate those values to the selected generation provider without changing QA-01.

Generation runs through collection, deterministic requirement extraction, context retrieval, generation, validation, and an immutable scenario-set checkpoint. Provider calls are bounded by injected retry, timeout, deadline, and scheduler policies. Local failures use a bounded taxonomy (`missing_source`, `no_merged_pull_request`, `conflicting_evidence`, `timeout`, `cancelled`, `retry_exhausted`, `interrupted_execution`, `provider_failure`, and `invalid_output`) and are mapped to the broad QA-01 failure codes only when a `QaRunResult` is requested. Cancellation is cooperative and terminalizes generation before an in-flight provider result can commit. `resume()` releases interrupted generation leases and schedules only resumable generation; interrupted execution remains blocked for explicit reconciliation.

Review remains a host action. `review()` validates the full immutable scenario revision against the current project, environment, run, and scenario set before persisting a decision. New decisions are accepted only at `awaiting_review`; an identical idempotent retry may return the already-recorded decision. Approval requires QA-01's authenticated-host explicit-approval attestation and returns a validated `ExecutionHandoffManifest` without executing a browser action.

For `request_changes`, the generation boundary receives only the reviewed feedback targets. Orchestration rejects output that changes an unrequested scenario, omits or adds scenarios, fails to advance a targeted scenario revision, or reports coverage inconsistent with the resulting scenario set. A valid revision is stored as a new immutable scenario-set revision, which clears the previous approval and returns the run to `awaiting_review`. Rejection is terminal; timeouts and provider failures never imply approval. QA-24 adds no QA-01 schema or database migration. QA-19 owns the atomic execution claim and browser handoff; QA-21 owns runtime wiring. Remaining integration dependencies are the ticket collection provider, a generation coordinator, a scheduler/queue, and host wiring for programmatic or MCP exposure.

## MCP workflow surface (QA-18)

`src/qa/mcp.ts` defines the injected `QaMcpWorkflowPort`; when supplied through `ServeOptions.qaWorkflowProvider`, the MCP server binds every QA-18 operation to the selected project's `project_id` and `Store.memoryEnvironment`. Existing QA-01 payloads remain unchanged. The new `McpQa*` schemas add the issue-key start request, operation responses, compact result sections, and typed MCP error codes while retaining `contract_version: 1`.

The MCP argument shapes include `qa_start({issue_key, request_id?})`, `qa_status({run_id})`, `qa_result({run_id, section?, context_revision?, cursor?, limit?})`, `qa_validate({run_id, context_revision, scenario_set_revision, scenarios, token_usage?})`, `qa_cancel`, `qa_review`, `qa_execution_start`, `qa_execution_record`, `qa_report`, `qa_export`, `qa_publish_report`, `qa_publish_github_report`, and `qa_xray_create_tests`. Context result pages require the current context revision and one-time elicitation bound to project/session/run/revision. Scenario summaries, full review scenarios, authorized context/evidence, and approved execution-handoff pages use bounded cursors. Invalid validation returns bounded diagnostics without closing the run; valid host scenarios are persisted immutably at `awaiting_review`. Xray creation is dry-run by default, separately authorized for the exact source Jira issue and scenario selection, and is independent of execution approval. Serialized results are capped by `qa.limits.max_result_page_bytes`; evidence excerpts are bounded to 2,000 characters and never resolve caller-supplied URLs.

QA-23 adds the `scenario_details` result section required to review before approval. Each page contains 1–25 complete QA-01 `Scenario` records, the immutable current `scenario_set_revision`, and an optional opaque `next_cursor`. The provider must keep the revision stable across pages; clients must discard the partial review and restart result reading if it changes. Existing result sections and the core QA-01 `Scenario`, `Decision`, and `ExecutionHandoffManifest` schemas do not change. The existing `contract_version: 1` remains, and old clients retain their prior result shapes unless they request the new section.

HTTP tools use the existing bearer-token authentication; stdio remains local-process scoped. In an instance, a project must be selected before QA calls; calls against a selected QA-disabled project fail with `qa_disabled`. QA tools are registered only when at least one hosted project enables QA, leaving all-disabled projects' tool lists unchanged. The default HTTP and stdio CLI path creates a concrete runtime per project; injected `qaWorkflowProvider` remains available for custom hosts and fixtures. Ordinary MCP arguments do not assert user identity. Execution start atomically claims and returns a bounded manifest page but does not launch a browser; the same host session uses the existing UMB browser tools and `umb-ui-testing` skill.

The installable `umb-qa-workflow` skill is independently managed from `umb-ui-testing`. It calls the default project runtime through `qa_start`, authorized context pages, host-side BDD generation, `qa_validate`, review, and optional Xray creation. After an approved execution claim, it activates the existing `umb-ui-testing` skill in the same host session, records actual per-scenario outcomes through `qa_execution_record`, and reads the final summary. Repository fixtures prove protocol behavior; actual Codex/Copilot skill recognition remains a client-specific smoke check.

## Benchmark methodology (QA-22)

`src/qa/benchmark.ts` compares full-context, lexical, and explicitly injected semantic and decision selection against authored expected coverage. The standalone CLI runs only synthetic fixtures by default; optional providers are injected through existing retrieval, decision, generation, and execution seams. It emits a versioned JSON report and accepts versioned manual-agent traces. See [QA-22 benchmark methodology](QA_ENGINE_BENCHMARK.md) for metrics, trace format, decision rollout criteria, and limitations. QA-22 does not add or change QA-01 wire contracts, register MCP tools, or implement QA-21 execution wiring.

## Approved browser execution handoff (QA-19)

`src/qa/execution-handoff.ts` validates the persisted run, QA-01 manifest, host approval attestation, scenario revisions, selected IDs, configured safe test-data environment, and browser origin allowlist before claiming an execution attempt. It hands the existing `umb-ui-testing` skill immutable BDD scenario pages of at most 25 items, further bounded by `qa.limits.max_result_page_bytes`. `Then` steps are surfaced as expected assertions. Unselected scenarios remain visible in separate excluded pages.

The bridge has no Playwright or browser MCP calls. The host skill resolves screen, action, and workflow targets using its existing UMB knowledge and safety policy; unresolved targets are reported as blocked. The injected lease port must use existing coordination tools and release its lease in `finally`; existing origin and high-risk approval gates remain enforced by UMB tools. Unsupported browser cases are recorded as `not_run` with a bounded reason.

Each reported assertion includes the active QA execution ID, scenario and BDD step IDs, and actual UMB run/assertion/evidence IDs. `UmbQaExecutionEvidenceVerifier` checks the selected Store project/environment, session, run creation time, assertion outcome, and evidence identity before converting them to validated QA references. A scenario is recorded as passed only when every expected `Then` step has a matching PASS assertion and verified references. QA execution results are persisted as they arrive, so a later disconnect retains completed scenario outcomes. Unexpected interruption leaves the attempt claimed for restart recovery and explicit reconciliation; it is never replayed automatically.

The skill, lease, and assertion-reference ports are injected. Per-scenario outcomes flow through the injected `QaExecutionRecordPort`; `QaPersistenceExecutionRecordAdapter` is the local QA-03 implementation, and QA-18 can wire the same port to `qa_execution_record`. QA-21 must wire these ports to the active host and existing UMB tools, including associating tool results with the claimed execution ID. No QA-01 wire contract, MCP tool, or browser behavior changes in QA-19.

## Local report export and publication (QA-20)

`src/qa/reporting.ts` provides a provider-neutral `QaReportingService` for read-only previews, bounded result views, and project-confined Markdown/JSON/Gherkin exports. Its data port is adapter-local; `QaPersistence.getReportSnapshot()` supplies a consistent view of the run, latest review decision, execution attempts, per-scenario outcomes, and validated execution evidence refs without returning ContextPack evidence text. The reporter preserves execution attempts and reports generated, currently approved-only, and observed pass coverage separately.

`QaReportSupplementPort` is an optional injected source for changed-code risks, context omissions, and unresolved questions. An absent or failed source is shown as unavailable instead of being interpreted as an empty result. QA-20 does not add fields to the QA-01 v1 contracts: `McpResultResponse` has no artifact-ref field and `ReportingPort` returns `null`, so QA-21 must coordinate a backward-compatible contract extension before exposing these references through MCP.

`src/qa/jira-report-publisher.ts` is a separate optional Jira comment writer. It defaults to dry-run, requires fresh host authorization naming the exact issue, site, and `publish_qa_report` operation for each write, and is independent of `approve_and_execute`. It publishes a bounded summary only, refuses blind retries after ambiguous writes, and does not change screenshot publisher semantics. See [`QA_ENGINE_REPORTING.md`](QA_ENGINE_REPORTING.md) for output paths, limits, and host integration details.

# QA Engine host-generated scenarios

The default MCP workflow does not invoke a server-side model. `qa_start` collects bounded provider and UMB evidence, builds and persists token-budgeted context batches, then stops at `awaiting_generation`. The calling agent reads the context pages, generates BDD scenarios using its own model, and submits them with `qa_validate`.

The first `qa_result({ section: 'context', context_revision })` call requires one-time MCP elicitation bound to the project, session, run, and context revision. The agent must read every bounded page and use only that returned context to generate scenarios. Context packs are not included in ordinary summary or report results.

`qa_validate` checks the host payload schema, Gherkin syntax, project and revision scope, duplicate scenarios, requirement/evidence references, and complete requirement coverage. Invalid submissions return bounded diagnostics and leave the run at `awaiting_generation`. A valid submission receives server-owned source provenance, scenario revisions, and content hashes and is persisted as an immutable scenario-set revision at `awaiting_review`. Host token usage is recorded only when the caller supplies real counts; missing usage remains absent.

After `qa_review({ decision: 'request_changes' })`, the run returns to `awaiting_generation`. The host agent revises only the selected scenarios, resubmits the complete set, and UMB validates a new immutable revision. Execution remains a separate step that requires exact-scope approval before the existing UMB browser and `umb-ui-testing` skill flow.

The old `qa.model` configuration remains accepted for migration compatibility and emits a deprecation warning. It is not called by the default workflow and no generation endpoint is required. Programmatic legacy orchestration APIs and the isolated HTTP adapter remain available for compatibility tests and injected hosts; they are not part of the default MCP scenario-generation path.

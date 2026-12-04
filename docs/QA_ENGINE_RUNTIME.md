# QA Engine runtime integration

QA tools are registered when at least one served project has `qa.enabled: true`. Both `umb serve` (HTTP) and `umb mcp --stdio` use the QA-18 workflow profile by default. In a multi-project instance, each selected project gets its own Jira/PR adapters, UMB retrieval, QA persistence, report root, and environment identity. A project with QA disabled does not get a runtime; selecting it returns `qa_disabled` from QA tools.

The older `QaProjectRuntime` argument shape remains available to programmatic hosts by setting `qaProfile: 'legacy'` on `serve()`. The CLI does not select that profile. Tests that exercise the compatibility API opt into it explicitly.

## Configuration

Enabled QA requires an exact Jira issue source and an explicit provider/repository allowlist. One or both of Azure DevOps and GitHub can supply a merged pull request. If both providers are enabled, ambiguous or incomplete discovery fails closed. Changed-code evidence is normalized and bounded before it is added to the context pack. Jira links are followed only for same-project Jira issues through the configured Jira origin. Local UMB knowledge retrieval always remains available as the base context source.

```yaml
qa:
  enabled: true
  sources:
    allowed_providers: [jira, github]
    providers:
      - id: jira
        endpoint: https://example.atlassian.net
        credential_env: QA_JIRA_TOKEN
        acceptance_criteria_field_ids: [customfield_10001]
      - id: github
        endpoint: https://api.github.com
        credential_env: QA_GITHUB_TOKEN
    project_repository_mappings:
      - project_id: SHOP
        repositories:
          - {provider: github, project_id: example-org, repository: storefront}
  limits:
    max_active_runs: 4
    per_run_deadline_ms: 120000
    max_result_page_size: 20
    max_result_page_bytes: 65536
    max_context_tokens: 16384
    reserved_output_tokens: 2000
    max_input_tokens_per_run: 16384
  model:
    endpoint: http://127.0.0.1:8080/generate
    credential_env: QA_MODEL_TOKEN
  execution:
    environments:
      - id: staging
        base_url: http://127.0.0.1:3000
        classification: staging
        safe_test_data: true
memory:
  environment: staging
```

The QA execution environment ID must match `memory.environment`, and its URL origin must match `project.base_url`. Only `local`, `test`, and `staging` environments with `safe_test_data: true` are permitted. Jira, Azure DevOps, and GitHub use configured HTTPS endpoints; loopback HTTP is permitted for the model and test application. A model provider is required to generate scenarios; without one, the run records a provider failure. Remote models require `external_data_policy.allow_source_data: true`. Unverified YAML seeds are omitted unless `memory.trust_yaml_seeds: true` is set.

The context builder keeps the QA-01 `ContextPack` contract unchanged and stores a separate, versioned batch manifest. It budgets the serialized request, full context pack, and instructions within `max_context_tokens` (including `reserved_output_tokens`), then admits or truncates optional excerpts within `max_input_tokens_per_run`. The default token counter is a conservative UTF-8 byte estimate; a host can inject a model-specific counter. The configured output reserve is sent to the generation provider as its per-batch output ceiling, and reported overages fail validation. Targeted revisions remeasure their context, selected scenarios, and feedback before provider access. Runs stop before generation when required context cannot fit. Context budget, omission counts, bounded omission samples, measured generation inputs, and cumulative provider token usage appear in summaries and reports. Raw packs are never returned by MCP.

Put credentials in the process environment or adjacent `.env` file, never in YAML:

```sh
export JIRA_EMAIL='qa-reader@example.test'
export QA_JIRA_TOKEN='...'
export QA_GITHUB_TOKEN='...'
export QA_MODEL_TOKEN='...'
export UMB_MCP_TOKEN='...'
umb serve --config ./umb.config.yaml
```

The HTTP endpoint remains `/mcp`; stdio uses `umb mcp --stdio --config ./umb.config.yaml`. QA setup does not install or register MCP connections. Install the workflow skill separately with `umb agent install --runtime codex --scope project --skill umb-qa-workflow` (or choose Copilot/user scope). The installer still defaults to `umb-ui-testing` when `--skill` is omitted.

## Workflow and approval boundary

The default tool profile is the one expected by `umb-qa-workflow`:

1. `qa_start({ issue_key, request_id })` starts a durable run for exactly one supplied Jira key. Reusing a request ID with the same issue returns the original run; reusing it for another issue conflicts.
2. `qa_status({ run_id })` reads progress without restarting work. `qa_result` returns a compact summary or bounded pages of scenarios, full scenario details, authorized evidence excerpts, or an already claimed execution handoff.
3. The host presents the complete scenario revision, coverage, assumptions, and selected scope. The default server uses MCP form elicitation to ask for confirmation of the exact project, environment, session, run, decision, revision, and selected scenario IDs. It denies the operation if the client does not support elicitation or the user declines or cancels. Injected host authorizers remain supported, but their attestation must echo the computed scope hash. Tool arguments cannot create authorization.
4. `qa_execution_start` atomically claims the approved manifest and returns bounded scenario pages. It does not launch a second browser or runner. The same UMB session uses the installed `umb-ui-testing` skill with existing coordination, browser, `test_assert`, and `test_report` tools.
5. `qa_execution_record` validates supplied run/assertion/evidence references against actual assertion evidence in the selected Store, project, environment, active host session, and execution attempt. A `passed` outcome requires a matching passing assertion. Outcomes and verified refs are persisted; restart recovery marks an interrupted claim so browser actions are not replayed.
6. `qa_report` reads bounded report pages. `qa_export` writes local Markdown, JSON, and Gherkin files beneath the configured artifacts directory. Identical files can be reused; conflicting content is not overwritten unless `overwrite: true` is explicitly supplied.
7. `qa_publish_report` is separate from report retrieval and export. It defaults to a dry-run. A write needs a fresh elicitation (or injected host authorization) bound to the exact project, environment, session, run, Jira issue, site, and `publish_qa_report` operation. The runtime publishes only to the issue used to start the run, and the publisher performs a bounded preflight before its one comment write.

Evidence excerpts require trusted-host authorization. Provider payloads and context packs are not exposed by MCP result tools. The report view caps each scenario page at 25, uses configured response-byte limits, and returns artifact refs only for existing managed exports. Jira publication never happens from report retrieval, skill execution, or local export.

## Runtime composition and verification boundary

The default per-project runtime composes configured Jira, Azure DevOps/GitHub, same-project linked Jira context, changed-code analysis, local UMB knowledge retrieval, scenario generation and validation, SQLite QA persistence, report rendering/export, and the separately authorized Jira publisher. `qaWorkflowProvider` remains an injection point for host adapters and fixtures; the CLI path no longer depends on it to register the expected tool profile.

The repository tests can prove the logical workflow with fixture providers, a loopback application, MCP elicitation fixtures, and the ordinary UMB browser/assertion tools. They cannot prove that a user's Codex or Copilot client recognizes the installed `umb-qa-workflow` skill; install it with the steps above, confirm that the client exposes the QA tools and invokes the skill, then perform one fixture or non-production client smoke check. No GitHub issue/project state or live Jira write is part of this code audit.

# QA Engine runtime integration

QA tools are registered when at least one served project has `qa.enabled: true`. Both `umb serve` (HTTP) and `umb mcp --stdio` use the QA-18 workflow profile by default. In a multi-project instance, each selected project gets its own issue/PR adapters, UMB retrieval, QA persistence, report root, and environment identity. A project with QA disabled does not get a runtime; selecting it returns `qa_disabled` from QA tools.

The older `QaProjectRuntime` argument shape remains available to programmatic hosts by setting `qaProfile: 'legacy'` on `serve()`. The CLI does not select that profile. Tests that exercise the compatibility API opt into it explicitly.

## GitHub Projects (without Jira)

Configure the exact modern Projects board and the repositories UMB is allowed to read. A UMB project can have one GitHub board, and can also keep its existing Jira mappings if needed.

```yaml
qa:
  enabled: true
  sources:
    allowed_providers: [github]
    providers:
      - {id: github, endpoint: https://api.github.com, credential_env: UMB_GITHUB_TOKEN}
  github_projects:
    owner: example-org
    owner_type: organization
    number: 7
    repositories: [example-org/storefront]
  execution:
    environments:
      - {id: staging, base_url: https://staging.example.test, classification: staging, safe_test_data: true}
```

Use `owner_type: user` for a personal board. Pass `github_issue: {repository: 'example-org/storefront', number: 42}` to `qa_start`, not a Jira key or Azure DevOps work item ID. Only repository issues explicitly chosen by the operator are supported. They must have a non-archived card on the configured board. UMB uses the issue’s acceptance criteria and the verified merge commits of linked PRs; it does not scan the board for work, or run any browser action before review. Intake itself is read-only. Jira/Xray publishing is not available for a GitHub issue run. See [GitHub Projects API setup](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects) for Projects read permissions.

### Publish QA evidence to GitHub

Leave publishing disabled unless you need it. In **Studio → QA policy → GitHub Projects board**, set **Evidence publishing credential variable**, or set `qa.github_projects.report_credential_env: UMB_GITHUB_ISSUES_WRITE_TOKEN`. Supply a separate repository-scoped token with GitHub [Issues: write](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment) in that environment variable and restart the server. Do not reuse the intake token or put a token value in YAML or Studio.

1. After a GitHub issue run finishes, call `qa_publish_github_report` with its `run_id`, exact finished `execution_id` (from the execution handoff or run report), and matching `github_issue: {repository, number}`. Default `mode: preview` is local and returns the full Markdown and its `preview_sha256`.
2. Use the same inputs with `mode: publish` and that exact `preview_sha256`. The MCP host displays the full comment and exact issue destination for fresh confirmation. Declining or using a host without confirmation support leaves the issue untouched.
3. If UMB returns `ambiguous`, call again with `mode: reconcile` and no digest. This looks for the original comment and returns its URL if found. It never resends. If GitHub still does not confirm it, verify the issue manually. Do not rerun the test just to retry publishing.

The comment includes scenario outcomes in their local QA report order, the attempt and run, the tested environment ID, verified linked PRs, and a bounded number of opaque evidence IDs. It excludes scenario prose, assertion contents, local files, screenshots, and arbitrary links. The issue may be public, so review the exact audience and comment. UMB creates at most one issue comment per attempt in the same UMB database, records the result across restarts and checks for an existing matching comment before posting. It does not send PR comments, close issues, or update Projects fields.

## Jira configuration

Enabled QA requires an explicit issue selection and a provider/repository allowlist. The configuration below is for Jira. One or both of Azure DevOps and GitHub can supply a merged pull request. For Jira projects mapped to Azure DevOps, `qa_start` also requires the positive 32-bit `azure_devops_work_item_id`; that work item's linked pull request relations are the only Azure DevOps discovery source. UMB validates each reference against the configured organization, project, and repository allowlist and never scans repository history. The work item or linked PR metadata must evidence every selected Jira key. An explicit `issue_keys` selection ignores mentions of other tickets; legacy `issue_key` starts still reject conflicting associations. Missing or incomplete evidence fails closed. Changed-code evidence is normalized and bounded before it is added to the context pack. For legacy single-key starts, Jira links are followed only for same-project Jira issues through the configured Jira origin. Local UMB knowledge retrieval always remains available as the base context source.

Jira/Azure DevOps runs also add optional, bounded context excerpts for the Jira summary, work-item title and description, and eligible linked PR metadata. Each excerpt carries a source link and provenance; PR metadata is tied to its immutable implementation revision. External record text is treated as untrusted context, unselected Jira keys are redacted, and provider or token-budget truncation is surfaced in the context warnings and budget report. Jira acceptance criteria remain the mandatory requirements.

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
  # Optional Xray Cloud integration. Credentials are separate from Jira.
  xray:
    enabled: true
    endpoint: https://xray.cloud.getxray.app
    client_id_env: XRAY_CLIENT_ID
    api_key_env: XRAY_API_KEY
  execution:
    environments:
      - id: staging
        base_url: http://127.0.0.1:3000
        classification: staging
        safe_test_data: true
memory:
  environment: staging
```

The QA execution environment ID must match `memory.environment`, and its URL origin must match `project.base_url`. Only `local`, `test`, and `staging` environments with `safe_test_data: true` are permitted. Jira, Azure DevOps, GitHub, and Xray Cloud use configured HTTPS endpoints; loopback HTTP is permitted for the test application. A server-side generation model is not required: the calling agent generates scenarios from authorized context pages. The legacy `qa.model` setting is accepted and emits a deprecation warning, but the default workflow never calls it. Xray is opt-in and uses its own `client_id_env` and `api_key_env`; Xray credentials are not Jira credentials. Unverified YAML seeds are omitted unless `memory.trust_yaml_seeds: true` is set.

The context builder keeps the QA-01 `ContextPack` contract unchanged and stores a separate, versioned batch manifest. It budgets the serialized context and instructions within `max_context_tokens` (including `reserved_output_tokens`), then admits or truncates optional excerpts within `max_input_tokens_per_run`. The default token counter is a conservative UTF-8 byte estimate; a host can inject a model-specific counter. The output reserve is exposed as planning metadata for the calling agent; it is not sent to a server generation provider. Targeted revisions reuse the current context revision and selected scenario/feedback scope. Runs stop before host generation when required context cannot fit. Context budget, omission counts, bounded omission samples, measured inputs, and any supplied host token usage appear in summaries and reports; missing host token usage remains absent. Context packs are returned only through authorized context pages.

Put credentials in the process environment or adjacent `.env` file, never in YAML:

```sh
export JIRA_EMAIL='qa-reader@example.test'
export QA_JIRA_TOKEN='...'
export QA_GITHUB_TOKEN='...'
export QA_ADO_TOKEN='...'
export XRAY_CLIENT_ID='...'
export XRAY_API_KEY='...'
export UMB_MCP_TOKEN='...'
umb serve --config ./umb.config.yaml
```

The HTTP endpoint remains `/mcp`; stdio uses `umb mcp --stdio --config ./umb.config.yaml`. QA setup does not install or register MCP connections. Install the workflow skill separately with `umb agent install --runtime codex --scope project --skill umb-qa-workflow` (or choose `--runtime copilot` or `--runtime claude`, and `--scope user` where appropriate). The installer still defaults to `umb-ui-testing` when `--skill` is omitted.

## Workflow and approval boundary

The default tool profile is the one expected by `umb-qa-workflow`:

1. `project_list` and `project_select` expose `qa_source_requirements`; use the Jira project prefix to determine whether an Azure DevOps work item ID is required. `qa_start({ issue_key, azure_devops_work_item_id?, request_id })` starts a durable single-ticket run for the supplied Jira key and, when required, its Azure DevOps work item. The ID is part of request idempotency: a request ID can be retried only with the same Jira key and work item ID. The worker collects evidence and budgeted context batches, then pauses at `awaiting_generation`.

   To test only a subset of tickets connected to a shared work item or pull request, pass `issue_keys` instead of `issue_key`. For example: `qa_start({ issue_keys: ["SHOP-101", "SHOP-102", "SHOP-103"], azure_devops_work_item_id: 4567, request_id: "checkout-selection-1" })`. Supply 1–10 distinct keys from one Jira project; order is immaterial for an idempotent retry. The run reads only those Jira requirements, does not expand Jira links, and blocks if a selected association cannot be verified. A related PR shared by multiple selected tickets is counted once. Existing single-ticket input remains valid. Jira report and Xray writes remain single-ticket only.

2. `qa_status({ run_id })` reads progress without restarting work. Read `qa_result({ run_id, section: 'summary' })` and keep its `context_revision`. Before returning any source context, the default server asks once for MCP elicitation bound to the exact project, session, run, and revision. A decline, cancellation, or unsupported elicitation fails closed.
3. Read every bounded page with `qa_result({ run_id, section: 'context', context_revision, cursor? })`. The calling agent generates BDD scenarios and calls `qa_validate({ run_id, context_revision, scenario_set_revision, scenarios, token_usage? })`. UMB returns bounded diagnostics for invalid submissions and leaves the run open. A valid set is immutable at `awaiting_review`. Host token usage is omitted unless the caller supplied actual counts.
   If an essential requirement remains ambiguous, use `qa_request_clarification({ run_id, context_revision, questions })` to save up to five focused questions on the same run. The operator can answer from Studio QA History; no Forge connector is needed. Read saved answers in the run summary before validation. Questions are bound to the current context revision; refreshing invalidates old questions and answers. Validation remains blocked until the current questions are answered. Do not include credentials in questions or answers.
4. The host presents the complete scenario revision, coverage, assumptions, and target environment. `qa_review` can reject, request targeted changes, or approve the exact revision and selected scenarios. A change request returns the run to `awaiting_generation`; the host agent revises the selected scenarios and submits the full set again for validation. Approval uses MCP form elicitation bound to the exact project, environment, session, run, decision, revision, and selected scenario IDs. Tool arguments cannot create authorization.
5. `qa_xray_create_tests` is a separate optional call available for a validated revision at `awaiting_review`. It defaults to dry-run; a write requires fresh MCP elicitation bound to the Jira and Xray sites, exact source issue, run, scenario revision/selection, and operation. It imports Cucumber features into Xray Cloud, creating one Test per scenario associated with the source Jira issue. It does not require QA execution approval. An ambiguous import outcome is persisted and never automatically replayed.
6. After execution approval, `qa_execution_start` atomically claims the approved manifest and returns bounded scenario pages. It does not launch a second browser or runner. The same UMB session uses the installed `umb-ui-testing` skill with existing coordination, browser, `test_assert`, and `test_report` tools.
7. `qa_execution_record` validates supplied run/assertion/evidence references against actual assertion evidence in the selected Store, project, environment, active host session, and execution attempt. A `passed` outcome requires a matching passing assertion. Outcomes and verified refs are persisted; restart recovery marks an interrupted claim so browser actions are not replayed.
8. `qa_report` reads bounded report pages. `qa_export` writes local Markdown, JSON, and Gherkin files beneath the configured artifacts directory. Identical files can be reused; conflicting content is not overwritten unless `overwrite: true` is explicitly supplied.
9. `qa_publish_report` is separate from report retrieval and export. It defaults to a dry-run. A write needs a fresh elicitation (or injected host authorization) bound to the exact project, environment, session, run, Jira issue, site, and `publish_qa_report` operation. The runtime publishes only to the issue used to start the run, and the publisher performs a bounded preflight before its one comment write.

Context and evidence pages require trusted-host authorization. Provider payloads are not exposed; the bounded context-pack batches are returned only through the one-time authorized `context` section. The report view caps each scenario page at 25, uses configured response-byte limits, and returns artifact refs only for existing managed exports. Xray and Jira publication never happen from report retrieval, skill execution, or local export.

## Playwright follow-up in QA History

After an approved QA attempt finishes, the installed QA skill asks the agent to reuse the application's existing Playwright setup to author regressions for safely reproducible, recorded passing scenarios. It does not install Playwright, change dependencies, use the UMB server's own browser dependencies, or replay the approved QA run. The target checkout is the app repository, not the UMB checkout; if the target is ambiguous or unavailable, the agent skips instead. An existing runner's [test discovery](https://playwright.dev/docs/test-cli) is distinct from running the resulting tests.

The same executing MCP session saves one follow-up via `qa_record_playwright_followup({run_id, execution_id, report})`. The report either lists added/updated repository-relative paths with exact passing scenario IDs and a verification state (`not_run`, `discovered`, `passed`, `failed`), or a structured skip reason. This metadata is agent-reported, not a filesystem operation or UMB-verified Playwright result. Studio shows it under each attempt in **QA History**. It does not change the UMB result or publish anything externally.

## Runtime composition and verification boundary

The default per-project runtime composes configured Jira, Azure DevOps/GitHub, same-project linked Jira context, changed-code analysis, local UMB knowledge retrieval, context batching, host-scenario validation, SQLite QA persistence, report rendering/export, and separately authorized Jira/Xray publishers. The caller's model generates scenarios; UMB has no generation endpoint dependency. `qaWorkflowProvider` remains an injection point for host adapters and fixtures; the CLI path no longer depends on it to register the expected tool profile.

The repository tests can prove the logical workflow with fixture providers, a loopback application, MCP elicitation fixtures, and the ordinary UMB browser/assertion tools. They cannot prove that a user's Codex, Copilot, or Claude Code client recognizes the installed `umb-qa-workflow` skill; install it with the steps above, confirm that the client exposes the QA tools and invokes the skill, then perform one fixture or non-production client smoke check. No GitHub issue/project state or live Jira write is part of this code audit.

### Ticket discussion

For QA runs, UMB reads up to five recent comments per explicitly selected Jira
issue or verified GitHub Projects issue using the existing read credentials.
Comments are bounded, cited, optional context for scenario generation; they
do not replace acceptance criteria or authorize actions. UMB skips its own
published QA report comments. Unavailable or truncated discussion is reported
in retrieval warnings and does not by itself block generation. Comments use
the same host approval as the rest of the QA context.

Before scenarios are validated, use `qa_refresh_context({ run_id, request_id })`
on a blocked or context-ready run to re-read its pinned sources under the same
run ID. Poll `qa_status` and request the new context revision with fresh
approval; old revisions and cursors are no longer usable. Use a fresh request ID
for a new refresh. Active runs and runs with validated scenarios are unchanged.

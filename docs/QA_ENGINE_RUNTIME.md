# QA Engine runtime integration

QA tools are registered only when at least one project served by UMB has `qa.enabled: true`. In a multi-project instance, the active MCP session's selected project supplies the QA project identity and its own store, providers, credentials, environment policy, and artifact root. Projects with QA disabled do not get a QA runtime.

## Configuration

Add a strict `qa` section to the project's `umb.config.yaml`. Jira is the issue source; Azure DevOps is enabled below for merged pull-request discovery. Use read-only provider credentials and put values in the environment, never YAML. Jira Basic auth reads `JIRA_EMAIL` plus the configured token variable. The model credential is optional when the endpoint does not require one. A configured model endpoint receives Jira, pull-request, and local knowledge context; remote endpoints require the explicit `allow_source_data: true` policy.

```yaml
qa:
  enabled: true
  sources:
    allowed_providers: [jira, azure_devops]
    providers:
      - id: jira
        endpoint: https://jira.example.test/rest/api/3
        credential_env: QA_JIRA_TOKEN
        acceptance_criteria_field_ids: [customfield_10001]
      - id: azure_devops
        endpoint: https://dev.azure.com/example-org
        credential_env: QA_ADO_TOKEN
    project_repository_mappings:
      - project_id: SHOP
        repositories:
          - {provider: azure_devops, project_id: Storefront, repository: shop-web}
  limits:
    max_active_runs: 4
    per_run_deadline_ms: 120000
    max_result_page_size: 20
    max_result_page_bytes: 65536
  model:
    endpoint: http://127.0.0.1:8080/generate
    credential_env: QA_MODEL_TOKEN
  execution:
    environments:
      - id: staging
        base_url: https://staging.example.test
        classification: staging
        safe_test_data: true
memory:
  environment: staging
```

Every `execution.environments[].id` used by QA must exactly match `memory.environment`, and its URL origin must match the active UMB project's `project.base_url` origin. Only `local`, `test`, and `staging` environments with `safe_test_data: true` are permitted; production-like IDs are rejected. Provider endpoints must use HTTPS (the model and test application may use loopback HTTP). The configured Jira key is supplied explicitly for each run; QA does not search Jira for work. Azure DevOps discovery is bounded and generation blocks if matching merged implementation evidence is missing, ambiguous, or truncated.

Set the configured values in the host environment or the project's adjacent `.env` file:

```sh
export JIRA_EMAIL='qa-reader@example.test'
export QA_JIRA_TOKEN='...'
export QA_ADO_TOKEN='...'
export QA_MODEL_TOKEN='...'
export UMB_MCP_TOKEN='...'
umb serve --config ./umb.config.yaml
```

The ordinary UMB authenticated HTTP MCP endpoint remains `/mcp`; stdio is available through `umb mcp --stdio --config ./umb.config.yaml`. QA does not install or register an MCP connection. Install the skill separately using `umb agent install --runtime codex --scope project` or the corresponding supported runtime/scope.

### QA-23 installable QA workflow skill

Install the separate workflow skill with `umb agent install --runtime codex --scope project --skill umb-qa-workflow` (or select the Copilot runtime/user scope). The omitted `--skill` default remains `umb-ui-testing`. The installer only writes the skill file; manually configure UMB MCP and the project QA providers. This skill requires the QA-18 `qaWorkflowProvider` tool profile (`qa_start` with `issue_key`/`request_id`, `qa_status`, compact `qa_result`, `qa_review`, `qa_execution_start`, and `qa_execution_record`). The older `QaProjectRuntime` profile keeps its existing argument shapes and does not provide the separate execution-claim sequence; the skill stops if the required profile or review details are unavailable.

The QA-18 workflow calls `project_list`/`project_select` when multi-project selection is needed, starts once for the exact user-supplied issue key, then checks `qa_status` at most six times with 1/2/4/8/15-second waits between active checks. After generation it reads a summary and every `scenario_details` page. Each page contains complete validated QA-01 `Scenario` records and the same `scenario_set_revision`; the current host must not approve if a page is missing, crosses projects, or changes revision. The skill presents all scenarios, coverage, gaps, assumptions, and the selected project/environment before requesting a decision.

Only explicit approval of the displayed project, environment, revision, and selected scenario IDs calls `qa_review(approve_and_execute)` and then `qa_execution_start`. Rejection stops; change requests retrieve and present a new revision. After the claim, the same host session loads the already-installed `umb-ui-testing` skill and follows its coordination, browser, assertion, and high-risk safety rules without starting another QA run. A missing runner skill triggers a cooperative cancel request and blocks browser work. Observed outcomes and validated evidence are recorded with `qa_execution_record`, then the host reads the final `qa_result` summary. No raw Jira/PR retrieval, local scenario generation, credentials, Jira publication, or silent MCP setup is part of this skill.

The QA-18 `scenario_details` section is an additive QA MCP result contract extension. It is paged at the configured response/page limits and does not alter the existing summary/scenario/evidence/execution-handoff response shapes. A host should smoke-test actual skill recognition in Codex and Copilot separately; fixture transcripts establish only the simulated tool handoff, not host recognition.

## Tool sequence and approval boundary

For the established `QaProjectRuntime` profile, the existing `umb-ui-testing` QA path follows this sequence:

1. Call `qa_start` with exactly one uppercase Jira issue key, a permitted `environment_id`, a fresh `idempotency_key`, and a stable `requested_at`. Reuse the same values when retrying that request.
2. Poll `qa_status` until generation reaches `awaiting_review`, `blocked`, or `cancelled`.
3. Read bounded summary pages with `qa_result`, then request only the selected complete BDD scenarios with `qa_scenario_page`. These tools never return the raw context pack.
4. Review the exact `scenario_set_revision`, every scenario revision/hash, and the selected IDs. Revisions can be requested with targeted feedback; stale decisions are rejected. Re-read the current scenarios after a revision.
5. Only after the host has recorded explicit human approval, call `qa_review` with the QA-01 `DecisionSchema` payload and the host's `host_authorization` attestation. UMB records the decision through `QaOrchestrator`, then passes the validated manifest and selected scenarios to the injected QA-19 execution bridge.
6. After approval, the host uses the existing UMB coordination, browser, `test_assert`, and `test_report` tools. QA-21 does not start another browser runner. Call `qa_report` to read the bounded QA-19 execution summary and assertion evidence references.
7. `qa_export` writes draft Gherkin and coverage JSON under that project's artifact directory. Existing files are reused only when the content matches; conflicting output is preserved and returned as an error.

Generation, review preparation, and exports do not write Jira, mutate persistent learning, or perform browser actions. Existing assertion calls create operational evidence records. A host attestation is the boundary that records the host's approval; callers must not manufacture it before a person approves the reviewed selection. If the QA-19 bridge or its report operation is not configured, approval fails closed and no execution occurs.

QA-21 provides only its required local draft Gherkin and coverage export while QA-20 remains open. This is not the QA-20 reporting feature. Export sizes are capped at 2 MiB, scenario pages at five scenarios and the configured byte limit, summary pages at 25 scenarios, and all MCP output omits context packs and raw provider payloads. QA runs and providers are project/environment scoped. QA tools are not registered at all when no served project has QA enabled; in a multi-project instance with QA enabled elsewhere, selecting a disabled project returns a disabled-state error.

## Integration status and verification limits

QA-24 implements the review and targeted-revision gate in `QaOrchestrator`: decisions bind to the current immutable scenario revision, explicit approval requires the trusted host attestation, targeted generation preserves unaffected scenarios and recomputes coverage, and rejection is terminal. QA-19 (#47) remains an integration dependency for deployments that need the approved-manifest browser handoff. The runtime accepts an injected QA-19 bridge; a deployment must provide its approved-manifest handoff and execution report methods. If the bridge contract cannot consume QA-01's current `ExecutionHandoffManifest`, raise that as a shared-contract change rather than silently changing QA-01.

The fixture suite uses fake Jira, Azure DevOps, and generation providers, an authenticated HTTP MCP server, a stdio MCP server, a loopback app, and a fake execution bridge. It exercises UMB browser assertions only after approval and checks that reports cite actual project/environment-scoped assertion evidence. This proves fixture behavior for the tested server code; it does not prove Codex or Copilot skill recognition. Verify recognition separately in each supported host. Existing implementation boundaries and QA-01 contracts are summarized in [QA_ENGINE_CONTRACTS.md](QA_ENGINE_CONTRACTS.md).

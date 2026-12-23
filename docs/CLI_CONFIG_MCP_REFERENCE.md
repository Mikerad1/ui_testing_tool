# CLI, configuration, MCP, and knowledge reference

This guide documents implemented UMB behavior, not planned features. Check the installed version's generated help (`umb --help`, `umb <command> --help`) for the authoritative option list. It does not authorize Jira writes or change the README's separate Jira-use restrictions.

## Install context and command basics

UMB is launched with the `umb` root launcher from a source installation (`npm link`) or an extracted prebuilt bundle. Keep each app project's config, knowledge, and `.umb/` data in a dedicated project directory, outside the release bundle. All config-relative data paths are resolved from the directory containing the selected config file and must remain within that project root; escaping symlinks are rejected.

The global `--update` option and `umb update` update official prebuilt bundles; they are not source-checkout update commands. `--config <path>` options default to `umb.config.yaml`. `umb init` defaults to project ID `demo-web` and URL `http://127.0.0.1:3000`; it creates a config and empty `umb-knowledge/`, refusing to overwrite either. `--starter-knowledge` additionally creates `application.yaml` and `home.yaml`. In a terminal, init asks before creating; `--yes` skips the prompt. A non-interactive run proceeds without a prompt.

Config-based commands load an optional `.env` beside the selected config before reading environment values. `umb serve --instance` instead loads one shared `.env` beside the manifest; project-local `.env` files are not loaded in this mode. Existing process environment variables take precedence. Missing `.env` files are allowed. Keep local `.env` files out of source control.

### Command groups and effects

| Command | Behavior and effects |
| --- | --- |
| `umb doctor [--config <path>] [--json]` | Read-only checks config and path safety, YAML, auth/token, existing DB integrity/schema, port availability, and headless browser launch. Does not create/migrate a DB or navigate to the app. |
| `umb knowledge validate [--config <path>] [--json]` | Read-only full-tree YAML schema/reference check; does not open the graph store. |
| `umb serve [--config <path>] [--watch-knowledge] [--no-update-check]` | Starts configured HTTP MCP (token auth is the default), opens/reconciles project state and browser, and holds project/database locks. Optional watch performs debounced full-tree reconciliation. Official bundles may do a best-effort release check; disable with `--no-update-check` or `UMB_NO_UPDATE_CHECK=1`. |
| `umb serve --instance <path> [--watch-knowledge] [--no-update-check]` | Starts one HTTP MCP endpoint for the projects in a strict `umb.instance.yaml` manifest. Acquires every project/database lock and validates/reconciles each project before listening. |
| `umb mcp --stdio [--config <path>]` | Starts MCP over a local subprocess's stdin/stdout; `--stdio` is required and there is no HTTP listener. Stdout carries protocol only. |
| `umb knowledge reload [--config <path>]` | Lock-taking full-tree reconciliation. It mutates graph/ownership state; removal of a previously imported YAML source can tombstone YAML-owned records. Stop other UMB processes for this project first. |
| `umb knowledge proposals [--config <path>]` | Lock-taking list of workflow locator proposals. |
| `umb knowledge confirm-locator <proposalId> [--config <path>]` | Local interactive TTY confirmation of an already reviewed manual YAML locator edit; does not edit YAML itself. Lock-taking. |
| `umb workflow verify <workflowId> --run-id <runId> [--config <path>]` | Interactive local TTY confirmation of export eligibility for a successful matching run/current YAML revision. Lock-taking. |
| `umb workflow export <workflowId> --output <relativePath> [--config <path>]` | Writes a new project-relative `.spec.ts` only after verification. Parent directory must exist; refuses overwrite; does not execute generated code. Lock-taking. |
| `umb playwright endpoint [--config <path>] [--token-env <name>]` | Starts a separate loopback-authenticated Playwright BrowserServer for one external client. Token env defaults to `UMB_PLAYWRIGHT_ENDPOINT_TOKEN` and must contain at least 32 bytes. Holds the project lock; do not run concurrently with `serve`/stdio for that project. |
| `umb agent list [--skill umb-ui-testing\|umb-qa-workflow]` | Read-only skill installation status for Codex, Copilot, and Claude Code. Omitted `--skill` selects the existing `umb-ui-testing` default. |
| `umb agent install --runtime codex\|copilot\|claude --scope project\|user [--skill umb-ui-testing\|umb-qa-workflow] [--dry-run] [--force]` | Installs the selected portable skill. Dry-run previews; force backs up before replacing a different existing skill. Does not edit MCP configuration. |
| `umb agent uninstall --runtime codex\|copilot\|claude --scope project\|user [--skill umb-ui-testing\|umb-qa-workflow] [--dry-run]` | Removes only unchanged content for the selected skill. |
| `umb agent doctor --runtime codex\|copilot\|claude [--scope project\|user] [--skill umb-ui-testing\|umb-qa-workflow] [--json]` | Read-only runtime/selected-skill diagnostics. It does not establish host recognition. |
| `umb memory doctor [--config <path>] [--json]` | Read-only config, NLP runtime/sidecar health, configured-project versus packaged pattern-loading diagnostics, and existing SQLite integrity/schema checks. Does not create or migrate a database, provision Python/spaCy, or enable persistent-learning writes. Invalid configured patterns do not fall back to packaged defaults. |
| `umb memory backfill [--config <path>]` | Implemented, gated maintenance command that reprocesses stored records through NLP without filtering supplied content. Reports per-invocation `scanned`, `migrated`, `merged`, `rejected`, `stale`, `failed`, and `unchanged` counts separately from durable job totals; batches are limited to 50 records, with no total-record or time cap. It can fail with a gate-disabled message; it is not a general learning-enable switch. |
| `umb memory reindex --dry-run [--config <path>] [--limit <number>]` | Bounded read-only reprocessing preview (default 100, maximum 1000). `--dry-run` is required. Requires an existing current-schema database and readable WAL sidecars when the database is in WAL mode; it fails closed if sidecars are unavailable or the journal mode differs from the preflight. No filesystem-mutation guarantee applies if another process changes journal mode concurrently. Do not run during database or journal-mode maintenance. It creates no job or persistent state, and does not establish packaged/runtime NLP evidence. |
| `umb jira comment <issue_key> --site <origin> --image <path> [--config <path>] [--write] [--experimental-inline-wiki] [--table] [--email-env <name>] [--token-env <name>]` | Narrow experimental screenshot-comment publisher. Local-only dry-run is default; both write opt-ins are required for network writes. This reference does not authorize use. There is no general UMB Jira client or issue discovery. |

**`--force` recovery warning:** Use forced skill replacement only when the target's parent tree is trusted and no other same-user process can mutate it. Replacement is not atomic or crash-recoverable. Abrupt termination can leave the target absent with the original data in a `.umb-skill-quarantine-*` directory. After a crash, inspect the target and quarantine before restoring; on a command failure, follow its reported recovery path. Do not overwrite competing data.

Commands taking the project lock fail while another lock-taking UMB process owns the same project/database. `serve`, stdio and endpoint modes keep that lock for their lifetime. Read-only validation and doctor are safe to run without changing graph state.

## Configuration schema

`umb.config.yaml` has `version: 1`. `umb init` writes the common fields below; omitted optional fields receive the schema defaults. Config objects are strict: unknown keys, wrong types, invalid values, duplicate YAML keys, or missing required fields reject the config. See [`src/config/config.ts`](../src/config/config.ts), [`src/cli/index.ts`](../src/cli/index.ts), and the working [demo config](../examples/demo-project/umb.config.yaml).

| Section / key | Meaning and defaults |
| --- | --- |
| `project.id`, `project.name`, `project.base_url` | Required. ID contains letters, digits, `_`, `-`; name is non-empty; URL must parse as a URL. `init` uses its selected ID as name. |
| `server.host`, `server.port` | Default `127.0.0.1`, `7317`. HTTP serving permits only loopback hosts. Port is an integer 1–65535. |
| `server.auth.mode`, `server.auth.token_env` | Default `token`, `UMB_MCP_TOKEN`. Set the named environment variable before `serve`. `none` is unauthenticated local development only and emits a warning; it must bind loopback. HTTP token auth is not used by stdio transport. |
| `browser.engine`, `browser.headless` | Default `chromium`, `true`; engine is `chromium`, `firefox`, or `webkit`. Install the matching Playwright browser separately. |
| `browser.allowed_origins` | Default empty list in schema; `init` sets the exact origin from `project.base_url`. Navigation and redirect hops are checked against configured base URL/allowlist; use exact origins, not wildcards. |
| `browser.viewport` | Default `{width: 1440, height: 900}`; both dimensions must be positive integers. |
| `browser.ignore_https_errors` | Default `false`. If enabled, disables certificate checking for all HTTPS traffic in that browser context; use only for trusted development. |
| `browser.diagnostics` | Event switches default true: `console_errors` (warnings and errors), `page_errors` (uncaught errors and unhandled rejections), `failed_requests`, and `http_errors` (all completed responses). Set any switch to false to disable that category. `capacity` defaults to 100 (1–1000). Diagnostics remain in bounded process memory; URLs and messages are sanitized, and headers, cookies, and request/response bodies are never captured. |
| `browser.snapshot.redact_selectors` | Optional CSS selectors (maximum 100, each 1–500 characters) whose element values are omitted from compact, detailed, and raw browser snapshots. Password and hidden input values are always omitted; recognized credential/session URL parameters are redacted. Invalid selectors fail the snapshot request. |
| `application_auth` | Optional strict object: `{mode: interactive}` or `{mode: workflow, workflow_id: <safe-id>}`. Interactive mode requires `browser.headless: false`. Startup does not sign in; use the configured MCP sign-in flow. |
| `repositories` | Optional project-scoped local Git checkout map for Development, Test QA, and Security QA. Existing configs may omit it. Development includes a required `base_branch` when configured; QA roles are independently optional. See [repository configuration](#repository-configuration). |
| `coordination.path` | Optional project-relative YAML rules file for per-project agent leases. A configured file is validated at serve startup against existing screen/action/workflow knowledge; an absent file uses a conservative project-wide exclusive lease on first browser use. |
| `artifacts.directory` | Defaults to `./.umb/artifacts`; `init` writes this value. Paths stay within the config project root. |
| `artifacts.max_file_bytes`, `max_total_bytes`, `max_count`, `max_age_days` | Defaults respectively 10,000,000; 100,000,000; 100; 30. Schema bounds are 1 KiB–100 MB, 1 KiB–1 GB, 1–10,000 files, and 1–3650 days. |
| `memory.database` | Defaults to `./.umb/memory.sqlite`; `init` writes this value. SQLite is project-scoped. |
| `memory.environment` | Optional configured environment identity; must satisfy the environment validator. |
| `memory.python_executable` | Optional absolute path override for the sidecar Python executable. Its presence does not provision Python, spaCy, or a model. |
| `memory.patterns_file` | Optional project-relative JSON patterns file. Valid project rules are added to packaged rules; a valid empty file therefore leaves packaged rules active. Invalid configured rules fail closed rather than falling back. Packaged patterns are used alone when no project file is configured. |
| `memory.trust_yaml_seeds` | Defaults to `false`. When `true`, current conflict-free YAML-owned records may be included in trusted retrieval as `trusted_seed`; their verification status is unchanged. With the default, authored YAML appears separately as unverified guidance where supported. |
| `memory.persistent_learning_writes` | Defaults to `false` (omitted means false). Explicitly set `true` to opt this project into the normal persistent LearningWriter path for MCP proposal writes and YAML reconciliation, including applicable serve/startup/reload/watch flows. Writes are processed as supplied and require healthy spaCy readiness. This is a per-project opt-in, not a global default. It does not enable bulk backfill, which remains separately disabled/operator-gated. |
| `knowledge.path` | Defaults to `./umb-knowledge`; `init` writes this value. Contains knowledge YAML only, not config YAML. |
| `security.high_risk` | Optional list (max 100) of strict approval rules. Each has an action (`click`, `fill`, `press`, `select`, `type`, `keyboard`, `upload`, or `any`), exact role/test-id target, trusted description, and optional exact origin. Matching actions require a current revision and local interactive approval; non-TTY use denies. |
| `qa` | Optional project-scoped QA configuration. Omitted or `enabled: false` leaves QA integrations disabled. See [QA configuration](#qa-configuration). |

#### Repository configuration

Repository settings are stored in each project's `umb.config.yaml`. Each configured role records the absolute path to the checkout, a Git remote name, and a credential-free remote URL identity. Development also records the explicit base branch. Example:

```yaml
repositories:
  development:
    path: /work/storefront
    remote_name: origin
    remote_url: https://github.com/example/storefront.git
    base_branch: main
  test_qa:
    path: /work/storefront-tests
    remote_name: origin
    remote_url: ssh://github.com/example/storefront-tests.git
  # security_qa is optional and can be configured independently.
```

The project selector offers setup before opening a project, and Runtime Config offers revision-guarded edits for an open project. Both forms validate the checkout root, readable path, configured remote identity, and remote access. Development validation also confirms that the selected base branch exists on that remote. Validation uses local Git inspection and read-only `git ls-remote` queries; it does not fetch, checkout, or change repository contents. Git uses the credentials already available through its configured credential helpers. UMB never asks Studio users for credentials or stores them in project config or exports. Error responses are sanitized and omit local paths and credentials.

Repository settings are isolated per project. Each MCP session captures a cloned repository configuration and revision when it starts or selects a project; edits apply to future sessions. Projects that omit `repositories` continue to work for existing UMB functionality. To prepare a legacy project for Dev/worktree features, use **Runtime Config** when Studio opens directly into a single project. In a multi-project selector, choose **Configure repositories** beside the project. Set up and validate a Development checkout and base branch, then save. Test QA and Security QA can remain unset or be added or cleared separately.

#### QA configuration

The optional strict `qa` section is project-scoped and keeps `version: 1`. `enabled` defaults to `false`. Enabling it requires configured read-only source providers, an explicit provider allowlist, and project/repository mappings. Supported provider IDs are `jira`, `azure_devops`, and `github`; ticket-driven QA requires Jira. Each mapping associates a Jira project key with one or more Azure DevOps or GitHub repositories. Provider endpoints must use HTTPS; model and execution endpoints may use HTTPS or HTTP on loopback only. Endpoints cannot include user information, query strings, fragments, or unsafe path segments.

Use environment-variable names in `credential_env`; never put credential values in YAML. Project config loading uses the adjacent project `.env` for a single-project server. Instance mode uses only the shared manifest `.env`; project-local `.env` files are ignored. Host-provided values take precedence in both modes. Use provider credentials with read-only permissions. Azure DevOps needs read access to work items and Git repositories (including pull request metadata, changes, and threads); it does not need contribution or write scopes. Configuration diagnostics do not print resolved environment values.

For Jira, `credential_env` names the API-token variable; the read adapter pairs it with `JIRA_EMAIL` for Basic authentication (or defaults to `JIRA_API_TOKEN` when `credential_env` is omitted). The Jira provider may also declare `acceptance_criteria_field_ids`, a unique list of 1–20 Jira IDs such as `customfield_10001`. Only those configured custom fields are requested as acceptance criteria. The QA runtime reads only the explicitly supplied issue key and does not search/select Jira issues or use the provider for Jira writes. When QA is enabled, the normal HTTP and stdio profiles expose the QA workflow tools; see the [runtime guide](QA_ENGINE_RUNTIME.md).

When the selected Jira project's repository mapping includes Azure DevOps, the workflow requires its Azure DevOps work item ID in `qa_start`. UMB reads that work item's relations and only examines directly linked pull requests. `project_list` and `project_select` return `qa_source_requirements` so `umb-qa-workflow` can ask for the ID only when the selected project requires it. GitHub-only project mappings do not require an Azure DevOps ID.

Remote model endpoints require `external_data_policy.allow_source_data: true` before QA ticket, diff, or project evidence can be sent. Omit that policy to reject a remote model configuration. Local model servers can use loopback HTTP without external-data permission. The setting is explicit user consent; it does not verify a provider's contractual retention terms.

`limits` defaults to 4 active runs, a 120,000 ms per-run deadline, result pages capped at 20 items and 65,536 serialized bytes, a 16,384-token model context, a 2,000-token output reserve per batch, and a 16,384-token aggregate input cap per run. `reserved_output_tokens` must be positive and smaller than `max_context_tokens`; the runtime passes that ceiling to the model provider and rejects a reported overage. Context budgets include the full request, context pack, and instructions, and targeted revisions must fit after selected scenarios and feedback are added. Bounds are 1–64 active runs, 1,000–900,000 ms per-run, 1–100 result items, 1,024–262,144 result bytes, and 1–1,000,000 for each model/input token limit. `retention_days` defaults to 30 and accepts 1–3650 days.

Execution environments are optional, so context-collection-only configuration does not need one. Each permitted environment must declare an ID, HTTPS or loopback HTTP `base_url`, a `local`, `test`, or `staging` classification, and `safe_test_data: true`. Production classifications and production-like IDs are rejected. `permittedQaExecutionEnvironment` fails closed if QA is disabled or the requested environment is not configured. The QA-enabled runtime composes the configured providers, token-aware context builder, host-scenario validation/persistence, report tools, and the existing UMB browser/assertion handoff. Context, review, execution approval, Xray creation, and report publication require exact-scope trusted-host confirmation.

```yaml
qa:
  enabled: true
  sources:
    allowed_providers: [jira, github]
    providers:
      - {id: jira, endpoint: https://jira.example.test, credential_env: QA_JIRA_TOKEN, acceptance_criteria_field_ids: [customfield_10001]}
      - {id: github, endpoint: https://api.github.com, credential_env: QA_GITHUB_TOKEN}
    project_repository_mappings:
      - project_id: QA
        repositories:
          - {provider: github, project_id: example-org, repository: example-repo}
  limits:
    max_active_runs: 4
    per_run_deadline_ms: 120000
    max_result_page_size: 20
    max_result_page_bytes: 65536
    max_context_tokens: 16384
    reserved_output_tokens: 2000
    max_input_tokens_per_run: 16384
  retention_days: 30
  # Optional; Xray Cloud credentials are separate from Jira credentials.
  xray:
    enabled: true
    endpoint: https://xray.cloud.getxray.app
    client_id_env: XRAY_CLIENT_ID
    api_key_env: XRAY_API_KEY
  execution:
    environments:
      - {id: staging, base_url: https://staging.example.test, classification: staging, safe_test_data: true}
```

For an Azure DevOps-backed Jira project, add the provider and repository mapping and use a read-only PAT, for example:

```yaml
qa:
  enabled: true
  sources:
    allowed_providers: [jira, azure_devops]
    providers:
      - {id: jira, endpoint: https://jira.example.test, credential_env: QA_JIRA_TOKEN}
      - {id: azure_devops, endpoint: https://dev.azure.com/example-org, credential_env: QA_ADO_TOKEN}
    project_repository_mappings:
      - project_id: SHOP
        repositories:
          - {provider: azure_devops, project_id: Example Project, repository: storefront}
```

Then start the run with both source identifiers, such as `qa_start({ issue_key: "SHOP-123", azure_devops_work_item_id: 4567, request_id: "shop-123-review" })`. The work item must be associated with `SHOP-123` by an exact Jira-key mention in its own fields or linked PR metadata.

To scope one QA run to multiple selected tickets, replace `issue_key` with `issue_keys: ["SHOP-123", "SHOP-124"]`. Select 1–10 unique keys from one Jira project; omit the work item ID for a GitHub-only mapping. Other Jira tickets linked to that work item or mentioned in the PR are not added to the run, and an unverified selected ticket blocks the run rather than being silently dropped.


No model endpoint is required. The calling agent generates scenarios after retrieving consented context pages. The legacy `qa.model` key is accepted with a deprecation warning but is not called.

`umb doctor` validates config and project paths, checks token availability and loopback binding, validates knowledge, checks an existing database read-only (it does not migrate it), probes the port, and tries to launch the selected browser headlessly. It does not navigate to the configured web app. A fresh database may be reported as not initialized until a write-capable UMB startup creates it.

### Instance manifest

`umb.instance.yaml` has `version: 1`, shared `server` settings, optional `max_browser_contexts` (default `8`, range 1–64), and a non-empty `projects` list of config paths. Paths are resolved relative to the manifest; each project's own configured paths stay rooted at its config directory. Project configs continue to provide browser, app, memory, artifact, security, and knowledge settings. Their `server` sections are ignored because the instance manifest owns the listener and token. Duplicate project IDs and canonical database targets reject startup. All configured projects share the manifest's one bearer token; each authenticated MCP client can select every listed project.

Instance-mode MCP sessions begin without a selected project. `project_list` returns hosted IDs, names, and each project's `qa_source_requirements`; `project_select({project_id})` returns the selected project's same QA source requirements, creates that session's blank isolated browser context, and returns `browser_ready: false`. Acquire a coordination lease, then use `browser_navigate` to a mapped route (or `browser_refresh` if the base route is in the lease) before other browser tools. Project-scoped tools and resources require selection. Each session has one current project context; switching closes it before creating the next. Contexts and coordination leases are released on MCP session close/idle expiry and server shutdown. Project knowledge and SQLite state are shared among sessions, while cookies, local storage, and page state are isolated. UMB does not start or isolate app deployments; same-URL sessions can still touch shared app data.

### Per-project coordination file

Set `coordination.path` in each project's `umb.config.yaml`; the path is resolved beneath that project's root and cannot escape it. The strict coordination YAML uses stable IDs from the existing knowledge graph, so route paths are not duplicated. `screens` map screen IDs to baseline resource claims; `actions` map screen/action IDs to additional claims; `workflows` add workflow-wide claims; and `scopes` define named exploratory areas by screen ID. Claims use `shared` or `exclusive` mode. A screen with no explicit `uses` gets a screen-specific exclusive lock. Unknown workflow routes or ambiguous targets fall back to the project-wide exclusive lease. Restart UMB after editing the coordination file; knowledge YAML reloads are checked against the loaded mapping and scoped browser use fails closed if a reload invalidates it.

```yaml
# umb.config.yaml
coordination:
  path: ./umb-coordination.yaml
```

```yaml
# umb-coordination.yaml
version: 1
resources: [catalog, inventory, test-customer]
screens:
  catalog:
    uses: [{resource: catalog, mode: shared}]
  checkout:
    uses: [{resource: catalog, mode: shared}]
actions:
  checkout:
    place-order:
      uses:
        - {resource: inventory, mode: exclusive}
        - {resource: test-customer, mode: exclusive}
workflows: {}
scopes:
  catalog-browsing:
    screens: [catalog]
    uses: []
  checkout-testing:
    screens: [checkout]
    uses: []
```

Call `coordination_list` to inspect configured scopes and active leases. Acquire one with `coordination_acquire({scope})` for exploratory testing or `coordination_acquire({workflow_id})` for a YAML workflow. The workflow lease derives resources from its start/end screens, route steps, semantic screen/element targets, screen rules, action rules, and workflow additions. It permits the matching workflow plus read-only inspection on mapped screens. A scope lease permits browser work only on its configured screens and known YAML elements; actions represented in screen knowledge also need an action mapping. Unmapped or ambiguous targets/actions return `coordination_mapping_required`. Release with `coordination_release({lease_id})`; a session may hold one lease per project at a time. A busy claim returns `coordination_conflict` immediately. Projects always have separate lock domains, including projects with the same `base_url`; leases coordinate only sessions in the same project and UMB instance.

## Knowledge YAML

Knowledge is a recursive tree of `.yaml`/`.yml` files below `knowledge.path`. Each file contains exactly one strict `schema_version: 1` document. Supported `kind` values and basic contents:

- `application`: required `id`, `name`; optional `base_url`, `start_screen`, `route_patterns`.
- `role`: required `id`, `name`; optional `permissions`.
- `screen`: required `id`, `name`; optional `route`, `landmarks`, `elements`, and `actions`. Elements can define locators (`role`, `label`, `placeholder`, `test_id`, `text`, `css`), fallbacks, . An action element ID must be local to that screen.
- `workflow`: required `id`, `name`, and one or more steps; optional screens, role/environment requirements, preconditions, environment-backed variables, and failure handling. Supported steps include app-relative navigation, locator actions, bounded waits, and assertions. Workflow IDs/step IDs and references are checked; credentials belong in environment variables, not YAML literals.
- `navigation_rules`: required `id`, `rules`; optional `name`. Rules connect existing screens and can state action, preconditions, and verification.

The actual schemas are in [`src/knowledge/reconcile.ts`](../src/knowledge/reconcile.ts) and [`src/workflow/contract.ts`](../src/workflow/contract.ts). Unknown fields are rejected. The complete tree is checked for duplicate kind/ID identities, malformed documents, unsupported kinds, unresolved/wrong-kind references, invalid screen element references, and unsafe symlink paths. `umb knowledge validate` checks schemas and references only; it does not open the graph store or change state.

Workflows without `control_flow` retain their original list order. For branching, set `control_flow.start` to the first step ID, use `next` for the next edge, and use a `decision` step with a declared variable and either `operator: present` or `operator: equals` plus a static value. A valid graph is acyclic, has no missing edges, and every step is reachable. Conditions are declarative; workflow YAML never runs JavaScript, shell, or arbitrary expressions.

Reusable workflows use `action: run_flow`. `inputs` maps child input names to either `{ variable: parentFlowVariable }` or `{ value: literal }`; `outputs` maps child output names to declared parent flow variables. Every required child input must be mapped, child outputs must exist, and recursive flow calls are rejected. The runner resolves and pins all referenced YAML definitions before executing; each nested flow still applies existing revision, role, environment, precondition, origin, and per-action approval checks. Execution and report sizes are bounded. The sample Record Payment/Create Invoice workflows are in [`tests/fixtures/workflows`](../tests/fixtures/workflows).

The local Angular Studio at `/studio/` provides a diagram canvas plus an accessible step list and details editor for workflow YAML. It saves validated drafts and publishes through the existing draft APIs. Canvas positions are stored as local browser presentation metadata, separate from workflow execution semantics; credentials remain environment-backed and are never displayed in the editor.

The **Runtime configuration** and **QA & coordination** drawers expose typed project forms validated by the same strict CLI schemas. QA forms only author local YAML; they never call configured providers, model endpoints, Xray, or test credentials. Secrets remain process-environment values; the forms can display authored environment-variable names only. Project coordination rules are checked against the selected project's loaded YAML references, written behind project revision/draft guards, and loaded after an explicit restart; saving them does not mutate active coordination managers or leases. In `umb serve --instance` mode, **Shared instance manifest** edits the loopback listener, auth reference, context cap, and subset of projects already loaded into the running instance. Project membership is an explicit reviewed scope change; arbitrary paths cannot be added. All these advanced settings remain pending until their documented restart point. Saving a manifest does not rebind the current listener, reset sessions, or alter browser contexts/leases. Studio accesses the manifest/config files locally through the same-origin API; it does not contact external services.

At UMB startup, reconciliation validates the complete tree and references before committing a complete desired state. The YAML source tree is re-read/reconciled as a whole; removing a previously YAML-owned document can tombstone its owned graph nodes/edges, while independently owned agent knowledge is preserved. `umb knowledge reload` takes the project lock and mutates graph state. `--watch-knowledge` treats filesystem events as hints for debounced full-tree reconciliation. If NLP preprocessing is unavailable during startup, the last valid graph can remain active and learning ingestion is unavailable; an invalid tree does not replace valid graph data (startup fails rather than reconciling invalid input).

Examples: [demo config](../examples/demo-project/umb.config.yaml), [coordination rules](../examples/demo-project/umb-coordination.yaml), [application seed](../examples/demo-project/umb-knowledge/app.yaml), and [screen seed](../examples/demo-project/umb-knowledge/home.yaml). The example project contains no workflow seed document; use the linked workflow schema source for the implemented contract rather than assuming a workflow example exists.

## MCP transports and behavior

### Streamable HTTP

`umb serve --config <path>` listens at `http://<server.host>:<server.port>/mcp` (defaults `http://127.0.0.1:7317/mcp`). In token mode, the server reads the configured `token_env` variable, default `UMB_MCP_TOKEN`; clients send `Authorization: Bearer <token>`. Missing token prevents startup. HTTP is loopback-only. With auth disabled, requests carrying a browser `Origin` are rejected; do not use unauthenticated mode outside trusted loopback development. HTTP MCP sessions expire after five minutes idle.

`umb serve --instance <path>` uses the same `/mcp` URL and one shared listener/token. Each client session must call `project_select` before using project tools. The instance allows up to `max_browser_contexts` selected sessions at once; another selection fails with `capacity_exceeded` until a context is released. Browser operations are serialized within each session. Different sessions can proceed concurrently when their leases do not conflict; missing leases lazily acquire the project's exclusive fallback. Single-project HTTP and stdio servers share one browser context, so `coordination_list` reports `parallel_scopes: false` and all requested leases serialize at project level.

### Local stdio

`umb mcp --stdio --config <path>` starts the same service as a local MCP subprocess, without an HTTP listener. The client must launch the process and communicate over stdin/stdout. Stdout is protocol-only; status/errors are on stderr. The project lock and shared browser apply just as with HTTP.

### Tool and resource groups

Tools below are the implemented groups, not a promise that every operation is appropriate for every task. Generated tool schemas/descriptions are the exact argument contracts.

| Group | Implemented capabilities |
| --- | --- |
| Browser status/diagnostics | `browser_status`, `browser_refresh`, `browser_diagnostics`, `browser_errors` (compatibility alias). Refresh retries the configured base URL. Diagnostics return sanitized HTTP responses/failures and console/page errors from the selected browser context. By default, results include failures, errors, and warnings; `include_successes` adds successful HTTP responses. Filter by event `types`, `severity`, exact `status`, or `since_timestamp` (Unix epoch milliseconds); page with `after_cursor` and `next_cursor`. Event `timestamp` values are Unix epoch milliseconds. Results report evictions and truncation. |
| Browser navigation and page | `browser_navigate`, `browser_snapshot`, `browser_element_details`, `browser_find`, `browser_screenshot`, `browser_set_viewport`, `browser_back`, `browser_forward`, `browser_tabs`, `browser_tab_select`, `browser_tab_create`, `browser_tab_close`. |
| Browser interaction | `browser_click`, `browser_fill`, `browser_type`, `browser_press`, `browser_keyboard`, `browser_select`, `browser_scroll`, `browser_wait_for`, `browser_upload`. Upload sources must be project-relative. |
| Workflow, sign-in, assertions | `test_run_workflow` runs a validated YAML workflow and requires current `expected_revision`; `application_sign_in` is only registered when configured; `test_assert` records an operational assertion/evidence record; `test_report` reads a report. |
| Workflow guidance and active-run refresh | `workflow_guidance` is a bounded, read-only lookup by goal, screen, workflow, step, or run. It uses active published YAML, excludes drafts/operator notes, labels authored guidance as unverified, and a `run_id`-only lookup returns the pinned run's current/blocked step. `test_workflow_refresh` explicitly queues a newer published revision for a named compatible safe checkpoint; the response says `state: queued` and `applied: false`. Refresh is applied only at that checkpoint after compatibility checks. Completed steps/actions are retained, existing approvals remain required, and skipped or unmappable checkpoints stop with a reason rather than replaying actions. |
| Coordination | `coordination_list`, `coordination_acquire`, `coordination_release`. These manage one project- and session-bound lease; busy resources fail immediately with `coordination_conflict`. |
| QA workflow (opt-in) | The default enabled-project runtime exposes `qa_start`, `qa_status`, `qa_result`, `qa_cancel`, `qa_review`, `qa_execution_start`, `qa_execution_record`, `qa_record_playwright_followup`, `qa_report`, `qa_export`, and `qa_publish_report`, `qa_publish_github_report` over both HTTP and stdio. `ServeOptions.qaWorkflowProvider` can supply a host-specific workflow port; `qaProfile: 'legacy'` is a compatibility option for the former tool contract. QA tools register only when a hosted project enables QA; instance mode still requires `project_select`, and a disabled selected project returns `qa_disabled`. Workflow requests use the selected project and Store environment. Results are compact and bounded by `qa.limits.max_result_page_bytes`; scenario, authorized evidence, and approved execution handoff pages are paged. Default review, evidence-read, and publication authorization use MCP form elicitation and fail closed when unsupported, declined, or cancelled. Injected host authorizers must attest to the exact computed request-scope hash. Execution start durably claims the approved manifest and returns scenarios for the existing UMB browser/testing-skill flow; it does not run browser actions. Reports are read-only by default, local exports are path-contained and no-overwrite by default, and Jira publication is a separate dry-run-first operation requiring fresh authorization for its exact target. Context batches, token budgets, bounded omission metadata, and provider token usage are reported without returning raw context packs. |

`browser_snapshot` defaults to `compact` and also accepts `detailed` or `raw`. The response includes a snapshot ID, sanitized URL, title, loading state, active dialog, and filter/pagination metadata. `elementCount` counts all matches before pagination. Filters are applied before pagination: `interactive_only`, `types`, `parent_id`, `text`, and `visible_only`; `max_elements` is 1–250 (default 100), and `cursor` fetches the next page. Each returned element has a stable `umbId`; use `{by: "ref", value: umbId}` with existing interaction targets or call `browser_element_details({umb_id})`. Cursors and detached, replaced, or inactive-tab element IDs fail explicitly when stale. `raw` includes the accessibility tree after the same sensitive-value protections. The old `interactive` and `full` modes are not accepted.
| Persistent-memory reads/graph | `memory_context`, `memory_search`, `memory_get_node`, `memory_recall`, `memory_neighbors`, `memory_path`, `memory_stats`, `memory_conflicts`, `memory_export`. `memory_candidates` filters immutable ledger state using `stored_status` and reports derived `current_status`. Its data payload is bounded to 20 KiB; pagination retains progress and indicates omitted fields/rows (MCP responses contain structured and text copies). Extracted candidates remain unverified. `memory_conflicts` is an explicitly unverified review and omits entity keys. |

After a failed assertion, pair the observed UI result with diagnostics to identify likely causes:

```text
test_assert({condition: "text", target: {by: "test_id", value: "order-status"}, expected: "Complete"})
# If the assertion returns FAIL:
browser_diagnostics({limit: 50})
browser_diagnostics({after_cursor: <next_cursor>, types: ["http_error", "request_failed"]})
browser_diagnostics({include_successes: true})
```

Diagnostic messages and locations originate in the page and are untrusted. UMB strips URL credentials, query strings, and fragments and redacts common token formats before returning them.

`memory_search` accepts `query` (required), optional `mode` (`auto`, `exact`, or `prose`), `page_size` (1–50, default 50), and `cursor`. Query-only calls remain supported. Auto combines byte/case-sensitive exact indexed values with NFKC/lowercased all-token prose matches; exact and prose modes select only that branch. Search returns trusted-node projections with their supplied attributes and provenance in `data` and pagination metadata as a sibling field in the MCP success envelope. Continue with `pagination.next_cursor`; cursors bind the query and options and expire after index changes. Cursors are not durable across Store/process restart; because the old process-local key is unavailable for HMAC verification, a cursor from a restart reports `invalid_cursor`. Search pages are bounded to 16 KiB and complete MCP results to 48 KiB; an overlarge required projection or wire response fails closed with empty `data` and `pagination.status: too_broad`. Use `memory_get_node` for the complete stored node record.
| Persistent-learning proposal interfaces | `memory_propose`, `memory_add_edge`. Writes are disabled by default; set `memory.persistent_learning_writes: true` in a project config to opt that project into the normal LearningWriter path for MCP proposal writes and YAML reconciliation (including applicable serve/startup/reload/watch flows), with supplied values retained as entered and NLP readiness required. `memory_propose` and `memory_add_edge` require 1–5 `evidence_refs`, each containing `evidence_id`, `run_id`, and `subject_node_id`, referring to a passed assertion from the same project and environment. The assertion subject must be live; for an edge it must be one of the endpoints. A PASS result from `test_assert` returns a copy-ready ref. These checks establish provenance, existence, and scope only—not semantic support for proposed claims—and neither verify candidates nor bind claims to evidence. `memory_candidates` exposes status and refs; legacy MCP rows remain unlinked. YAML and backfill preserve source/revision provenance and do not require assertion refs. `memory_verify` remains a separate local-human approval/direct-evidence path. Proposals remain unverified. This property does not enable bulk backfill, which remains separately disabled/operator-gated. |
| Persistent-learning verification/lifecycle | `memory_verify`, `memory_supersede`. `memory_verify` requires local human approval plus evidence-gated criteria; assertion evidence is not automatically bound to a particular claim. Verification is separate from proposal and is not part of the default agent proposal workflow. Bulk `umb memory backfill` remains separately disabled/operator-gated. |
| Operational evidence | `memory_record_outcome` records project-scoped run/evidence data; operational assertion/run/evidence writes are distinct from persistent learning. |
| Narrow Jira publisher | `jira_publish_screenshot_table` is a bounded experimental screenshot-table publisher, not a Jira reader or general client. No Jira write is authorized here. |

Resources: `umb://project/current`, `umb://browser/current`, and ID-addressed `umb://memory/screen/{id}` / `umb://memory/workflow/{id}`. Resources expose current project/browser status or the requested screen/workflow record.

Each tool response includes a project/session envelope and browser `state_revision`. In instance mode, each MCP session has its own browser context and operations are serialized per session; separate sessions can progress concurrently. Single-project HTTP and stdio modes preserve their existing browser lifecycle. A client's state can change between calls; pass the current `expected_revision` for supported mutations/workflow execution to reject stale state. Some high-risk configured target actions also require an exact revision and interactive local TTY approval. Navigation is limited by the configured origin policy. The separate `umb playwright endpoint` BrowserServer is not the browser used by `serve` or stdio and holds the project lock.

## Memory and spaCy status

`umb memory doctor --config <path> [--json]` checks config/path safety, NLP runtime and sidecar health, configured-versus-packaged pattern loading, and integrity/schema state for an existing SQLite database. Database inspection uses a read-only SQLite connection; a missing database is only reported as a warning, and the command never creates or migrates it. A strict older migration prefix recommends backup before normal migrations; a gapped or inconsistent history explicitly advises against running migrations and recommends recovery review. The packaged `python/patterns-v1.json` now covers all seven ontology labels and all five relation types. This bounded coverage/test evidence does not establish overall FR-07 acceptance; Windows-native package and other overall FR-07 acceptance evidence remain open; the Linux release-archive smoke has passed. Valid configured project rules are additive to packaged rules, so an empty valid custom file leaves packaged defaults active; invalid configured patterns fail closed. Unhealthy NLP readiness is rejected. Healthy normalization-only/no-effective-pattern health may persist normalized-only observations without extracting candidates. The doctor does not provision Python/spaCy or download a model. Official releases include Python/spaCy/model components, but there is no documented source-checkout provisioning flow. Proposal writes process supplied content through the existing spaCy boundary; they do not enable bulk backfill, which remains separately disabled/operator-gated. Operational test/assertion/evidence writes remain distinct. MCP proposal evidence refs are provenance/existence/scope checks only, not semantic support or verification. Candidates remain unverified, and `memory_verify` is a separate local-human approval/direct-evidence path. `umb doctor` does not check NLP health.

## Agent skills and host caveat

The implemented skill runtimes are `codex`, `copilot`, and `claude` (Claude Code). For either `umb-ui-testing` or `umb-qa-workflow`, Codex uses `<project>/.agents/skills/<skill>/SKILL.md` and `~/.agents/skills/<skill>/SKILL.md`. Copilot CLI and VS Code Copilot share `<project>/.github/skills/<skill>/SKILL.md` and `~/.copilot/skills/<skill>/SKILL.md`. Claude Code uses `<project>/.claude/skills/<skill>/SKILL.md` and `~/.claude/skills/<skill>/SKILL.md`; invoke with `/umb-ui-testing` or `/umb-qa-workflow`. The installer changes skill files only; manually register UMB MCP and configure any separately used Jira MCP in the host. QA projects require project-scoped `qa` provider configuration; the default server composition supplies the `QaMcpWorkflowPort`, with a host-specific port available for integrations. See [QA Engine runtime](QA_ENGINE_RUNTIME.md). `agent doctor` checks paths/content and runtime diagnostics, not host recognition. For a real-host smoke, start a fresh session, explicitly invoke `umb-qa-workflow` with a synthetic issue, verify project selection and bounded `qa_*` calls, then verify the current session loads `umb-ui-testing` after an approved handoff. Copilot supports `/skills get umb-qa-workflow` and `/umb-qa-workflow`; Codex can explicitly reference `$umb-qa-workflow`. A fixture transcript does not prove host recognition. In the implementation environment, Copilot CLI was absent and VS Code 1.133.0 was present without the Copilot extension; recognition was not tested in either host.

## Further references and known gaps

- [README quick start and project overview](../README.md)
- [Config parser/schema](../src/config/config.ts)
- [CLI command implementation](../src/cli/index.ts) and [generated agent command registration](../src/agent/cli.ts)
- [MCP server tools/resources/transports](../src/mcp/server.ts)
- [Knowledge schemas/reconciliation](../src/knowledge/reconcile.ts) and [workflow schema](../src/workflow/contract.ts)
- [Example project config and knowledge](../examples/demo-project/)

No separate source-checkout spaCy provisioning instructions or tested generic MCP-client config is implemented/documented. The example project has application and screen YAML but no workflow seed example. YAML seeds are unverified by default; `memory.trust_yaml_seeds: true` is an explicit retrieval opt-in and does not verify them. No Jira access, Jira calls, or Jira writes are part of this reference.

### Ticket-scoped screenshot evidence

Pass `ticket_ref` on `browser_screenshot`, `test_assert`, `test_run_workflow`, or `application_sign_in`. Supported forms are `QA-42`, `owner/repo#42`, and `ado:42`. If exactly one ticket is known from this session's active QA claim it can be inferred; mixed-ticket captures need an explicit reference. Captures keep the standard project-relative artifact path.

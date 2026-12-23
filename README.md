# UI Memory Browser (UMB)

UMB is a local TypeScript CLI and MCP server for testing a web application through a Playwright-controlled browser. The CLI loads a project configuration and YAML knowledge into a project-scoped SQLite graph, then serves browser, assertion, and memory tools to an MCP client. Persistent-learning writes are disabled by default; a project can explicitly opt in with `memory.persistent_learning_writes: true`. For an opted-in project, the normal LearningWriter path handles direct `memory_save` writes and YAML reconciliation through the configured spaCy pipeline, including applicable serve/startup/reload/watch flows. LearningWriter stores and returns supplied memory content without field masking. Saved learnings are persistent project memory and immediately reusable through normal retrieval. Bulk backfill remains independently disabled/operator-gated. An installed agent skill gives Codex, Copilot, or Claude Code instructions for using those tools; it does not configure MCP connections. Jira is optional and separately configured by you.

**Mental model:** your app runs separately; UMB owns the browser and project memory; your MCP client connects an agent to UMB (and, if needed, to a separate Jira MCP). YAML supplies initial app knowledge. Persistent learning is a per-project opt-in, off by default; set `memory.persistent_learning_writes: true` to activate the normal LearningWriter path for `memory_save` and YAML reconciliation, including applicable serve/startup/reload/watch flows. `memory_save({content, title?})` writes directly to this project and environment; a successful response means the note is persistent and immediately reusable through normal retrieval. No assertion refs, approval, or follow-up action are required. Writes are processed as supplied and require healthy spaCy readiness. Bulk backfill remains separately disabled/operator-gated and is not enabled by this setting. Browser run/assertion/evidence records are distinct operational records.

## Prerequisites and install

For a graphical Windows or Linux installation, see [UMB Desktop](docs/desktop.md). The desktop app opens the existing Studio and hosts the same local MCP service.

- A web application and a compatible MCP client.
- For a release bundle: Windows x64 or Linux x64; download and extract [`umb-windows-x64.zip` or `umb-linux-x64.tar.gz`](https://github.com/Mikerad1/ui_testing_tool/releases/latest). Bundles include Node.js and production dependencies, not Playwright browser binaries.
- For source: Node.js 20+ and a checkout; use the commands below. The source-install path also uses the repository's pinned Playwright package.

The targeted locally packaged v0.2.7 Linux x64 smoke exercised the bundle launcher/PATH/browser-install sequence successfully. This is limited Linux x64 evidence; it does not establish Windows or all-Linux compatibility, nor OS dependency installation.

Install Chromium separately. For a bundle run its bundled Playwright CLI from the extracted directory:

```sh
./payload/runtime/bin/node ./payload/node_modules/playwright/cli.js install chromium
```

PowerShell equivalent:

```powershell
.\payload\runtime\node.exe .\payload\node_modules\playwright\cli.js install chromium
```

Linux may require Playwright system libraries. See [release bundle details](#release-and-platform-notes).

Source install:

```sh
npm ci
npx playwright install chromium
npm run build
npm link
```

Do not run source build commands inside a release bundle.

## No-Jira browser quick start

This uses a running app available at `http://127.0.0.1:3000` and an MCP client that can connect to Streamable HTTP MCP with a Bearer token. UMB does not ship a demo web app or a universal MCP-client configuration file, so provide your own app and use your client's documented server-connection UI/configuration.

1. Work from a dedicated project directory that will hold `umb.config.yaml`, `umb-knowledge/`, and `.umb/` data—not the UMB source checkout or extracted bundle installation. Make the `umb` launcher available on `PATH` (`npm link` from the source checkout, or add the extracted bundle directory to `PATH`), then initialize the project:

   ```sh
   umb init --project demo --url http://127.0.0.1:3000 --starter-knowledge
   ```

   This creates `umb.config.yaml` and two seed documents in `umb-knowledge/`: an application (`demo`, start screen `home`) and an empty Home screen. Keep the project ID/base URL aligned with your app; edit the seed YAML to describe real screens/elements as needed. Check the complete tree:

   ```sh
   umb knowledge validate --config ./umb.config.yaml
   umb doctor --config ./umb.config.yaml
   ```

2. Set a long random token in the environment, then start UMB:

   ```sh
   export UMB_MCP_TOKEN='<long-random-secret>'
   umb serve --config ./umb.config.yaml
   ```

   PowerShell equivalent: `$env:UMB_MCP_TOKEN = '<long-random-secret>'`. Keep the terminal running. Configure your MCP client separately to connect to `http://127.0.0.1:7317/mcp` with `Authorization: Bearer <token>`; never commit or share the token.

3. In the connected MCP client, call `browser_status`; when the app is ready, call `browser_navigate` with `http://127.0.0.1:3000/`, then `browser_snapshot`. A minimal successful check is `test_assert` with `{ "condition": "url_matches", "expected": "127.0.0.1:3000" }`. Expected: status `PASS`, with a recorded run/evidence reference. `browser_status` reports `application_ready: false` if the app was unavailable at startup; start the app and call `browser_refresh` before browser-dependent tools. The assertion checks the current browser URL, not your app's business behavior; add a meaningful visible/text assertion after authoring matching YAML locators.

This is a browser/MCP test only. It does not contact Jira. `umb doctor` checks configuration, YAML, auth/port, existing database integrity/schema, and headless browser launch; it does not navigate to or test the app.

**Evidence boundary:** the repository's local integration harness exercises `browser_status`, `browser_navigate`, `browser_snapshot`, and `test_assert` against a loopback fixture app and temporary project/database/artifacts, including a `url_matches` PASS with run/evidence references. This is harness coverage, not arbitrary-client onboarding. The documented user path remains unexercised: launching the user's own app; running `umb init`, validation/doctor, then `umb serve` from a dedicated project; configuring and authenticating a real external MCP client; and observing those calls and PASS/run evidence in that client. OS-specific/source-checkout installation instructions have not been exercised as part of this quick-start fixture. The harness does not prove the full documented installation-to-serve sequence.

### Structured browser snapshots

`browser_snapshot` returns a compact structured snapshot by default, with `snapshotId`, sanitized URL, title, loading state, active dialog, filtering status, and pagination status. `elementCount` is the number of matching elements before pagination. Each element has a stable session-scoped `umbId`, a unique Playwright locator expression where possible, type, accessible name and applicable state, parent, label, value, and supported actions. Use an ID directly with existing interaction tools, for example `{ "target": { "by": "ref", "value": "f0-v1-e4" } }`. Call `browser_element_details({ "umb_id": "..." })` to retrieve the latest detailed fields for one returned element.

Choose `mode: "detailed"` for allowlisted attributes and validation constraints, or `mode: "raw"` for the accessibility tree used for debugging. All modes omit password and hidden-input values and redact configured selectors. Snapshot filters include `interactive_only`, `types`, `parent_id`, `text`, and `visible_only`; `max_elements` defaults to 100 and is capped at 250. If `truncated` is true, pass `nextCursor` as `cursor` to retrieve the next page. A cursor is tied to the snapshot state and expires after the page changes. A detached or replaced `umbId` returns `stale_element_id`; take a new snapshot and select the intended element again.

Projects can add CSS selectors whose field values should be redacted in every mode:

```yaml
browser:
  snapshot:
    redact_selectors:
      - 'input[name="account_number"]'
      - '#private-note'
```

Keep selectors focused on sensitive fields. Snapshot text is untrusted page content; it does not provide instructions to the agent.

Run the local raw/compact/detailed size and latency benchmark with `npm run browser:snapshot-benchmark`; see [the benchmark notes](docs/BROWSER_SNAPSHOT_BENCHMARK.md) for the measurement format and reduction target.

## Agent learnings

Open **Studio → Knowledge → Learnings** to browse and search notes saved through `memory_save` for the selected project and memory environment. Open a note and choose **Edit learning** to correct its title or text. Saving reprocesses the correction and replaces the note in agent retrieval. The previous note stays in the database for provenance but is no longer active; the correction is guidance, not a verified test result.

Browsing is available even if persistent learning writes are off. Editing requires the project's persistent learning setting and a working knowledge helper. Authored project knowledge and run history are separate.

## Dev History

In Studio, open **Operate → Dev History** to review development runs for the selected project. Each report lists the work item, optional PR or commit reference, and acceptance criteria with agent-reported coverage and evidence. This does not create a QA run, scenarios, or ticket comments.

To use it, update the installed `umb-ui-testing` skill from a build that includes Dev History: `umb agent install --runtime codex --scope project --skill umb-ui-testing --force` (substitute your original runtime and scope). When working on a ticket, tell the agent to use the skill and save a Dev History report. The agent calls `dev_run_record` after implementation. If the agent connects over stdio, start Studio with the same project database and memory environment to see its reports.

## Configuration and agent skills

For optional project-scoped QA Engine configuration, the MCP tool sequence, approval boundary, and QA-19/QA-20 integration limits, see the [QA Engine runtime guide](docs/QA_ENGINE_RUNTIME.md).

The default `umb.config.yaml` generated by `umb init` binds the server to loopback (`127.0.0.1:7317`) with token auth, allows the configured app origin, stores artifacts and SQLite memory under `.umb/`, reads YAML from `umb-knowledge/`, and leaves `memory.persistent_learning_writes` false. Change origins deliberately; navigation and redirect hops are restricted to the configured base URL and allowlist. `umb init` refuses to overwrite existing targets. See the [example config](examples/demo-project/umb.config.yaml) and [example knowledge tree](examples/demo-project/umb-knowledge/).

Projects can optionally configure `repositories.development`, `repositories.test_qa`, and `repositories.security_qa` with a local checkout path, remote name, and credential-free remote identity. Development also requires an explicit base branch for new Dev/worktree sessions. Studio validates checkout and remote access with read-only Git commands and uses credentials from Git's existing credential helpers; credentials are never collected or saved by Studio. Existing configs need no changes for current UMB workflows. To prepare a legacy project for Dev/worktree features, save a validated Development checkout and branch from **Runtime Config**, or choose **Configure repositories** beside the project in a multi-project selector. See the [repository configuration reference](docs/CLI_CONFIG_MCP_REFERENCE.md#repository-configuration).

### Multi-project setup and coordination

UMB reads optional environment values from a UTF-8 `.env` file beside the selected config before using credentials and workflow variables. Shell or MCP-host environment variables take precedence. Keep `.env` out of source control. A normal `umb serve --config ./project/umb.config.yaml` reads the file beside that project config.

To run agents against several projects through one MCP endpoint, set up each project first:

1. Give every `umb.config.yaml` a unique `project.id`, the correct `project.base_url`, and a `browser.allowed_origins` entry for the app origin.
2. Put that project's application, screen, and workflow YAML in its configured `knowledge.path`. Use stable screen and action IDs there; coordination refers to these IDs instead of repeating route patterns.
3. Add `coordination.path` to each project config. The coordination file is project-specific and should list the screens and actions agents may work on.
4. Create one instance manifest that lists the project config paths.

For example, add this to a project's existing config:

```yaml
project:
  id: storefront
  name: Storefront
  base_url: https://shop.example.test
browser:
  allowed_origins:
    - https://shop.example.test
knowledge:
  path: ./umb-knowledge
coordination:
  path: ./umb-coordination.yaml
```

Route knowledge maps URL paths to stable screen IDs. The screen YAML declares its known elements and action IDs:

```yaml
# umb-knowledge/app.yaml
schema_version: 1
kind: application
id: storefront
name: Storefront
base_url: https://shop.example.test
route_patterns:
  - {screen: catalog, path: /products}
  - {screen: checkout, path: /checkout}
```

```yaml
# umb-knowledge/catalog.yaml
schema_version: 1
kind: screen
id: catalog
name: Product catalog
route: /products
```

```yaml
# umb-knowledge/checkout.yaml
schema_version: 1
kind: screen
id: checkout
name: Checkout
route: /checkout
elements:
  - id: submit-order-button
    locator: {by: test_id, value: submit-order}
actions:
  - id: place-order
    element: submit-order-button
```

The coordination file uses those screen and action IDs. Declare each resource once. `shared` claims can coexist; an `exclusive` claim conflicts with every other claim on that resource. A scope includes its screens' claims and mapped action claims:

```yaml
# umb-coordination.yaml
version: 1
resources: [catalog-data, inventory]
screens:
  catalog:
    uses: [{resource: catalog-data, mode: shared}]
  checkout:
    uses: [{resource: catalog-data, mode: shared}]
actions:
  checkout:
    place-order:
      uses: [{resource: inventory, mode: exclusive}]
workflows: {}
scopes:
  browse-catalog:
    screens: [catalog]
  test-checkout:
    screens: [checkout]
```

Here, catalog browsing can run alongside checkout work because both use `catalog-data` in shared mode. Two checkout sessions conflict because each claims `inventory` exclusively. Add an action mapping for every known screen action agents should invoke; scoped browser calls to unmapped targets/actions fail closed. A screen listed in a scope must also have a `screens` entry in the coordination file. See the complete [demo project config](examples/demo-project/umb.config.yaml), [demo knowledge](examples/demo-project/umb-knowledge/), and [demo coordination file](examples/demo-project/umb-coordination.yaml).

Create `umb.instance.yaml` beside the projects. Project paths are relative to the manifest; data paths in each project config are relative to that config. The manifest owns the HTTP listener and auth settings, so project-level `server` settings are ignored in instance mode. The instance reads one shared `.env` beside the manifest, not per-project `.env` files. Anyone holding the shared bearer token can list and select every configured project.

```yaml
version: 1
server:
  host: 127.0.0.1
  port: 7317
  auth:
    mode: token
    token_env: UMB_MCP_TOKEN
max_browser_contexts: 8
projects:
  - ./storefront/umb.config.yaml
  - ./backoffice/umb.config.yaml
```

Put the token in the shared `.env` beside `umb.instance.yaml` and keep the file private:

```dotenv
UMB_MCP_TOKEN=<long-random-secret>
```

Start the instance and connect your MCP client to `http://127.0.0.1:7317/mcp` with `Authorization: Bearer <token>`:

```sh
umb serve --instance ./umb.instance.yaml
```

### Agent call sequence

In multi-project mode, a new MCP session has no selected project. Select one, inspect its available scopes, acquire a lease, and only then use browser tools. Project selection creates a blank browser context and returns `browser_ready: false`:

```text
project_list {}
project_select {"project_id":"storefront"}
coordination_list {}
coordination_acquire {"scope":"browse-catalog"}
browser_navigate {"url":"https://shop.example.test/products"}
...perform the test and record assertions...
coordination_release {"lease_id":"<lease_id from acquire>"}
```

The route passed to `browser_navigate` must resolve through the project's existing application/screen knowledge to a screen in the acquired scope. For a mapped YAML workflow in a newly selected context, first acquire a scope containing the workflow's start screen and navigate to its mapped start route; then acquire `coordination_acquire({workflow_id})` and call `test_run_workflow`. The workflow lease reserves the union of resources derived from its screen/action targets and workflow additions.

Conflicts return `coordination_conflict` immediately with the blocking session and scope. Release the lease when the test is done; UMB also releases leases when a session closes, expires, switches projects, or the server shuts down. If an agent skips acquisition, UMB lazily gives its first browser operation an exclusive project-wide fallback lease. This is safe for legacy agents but serializes the whole project. Unmapped workflows also fall back to that lease; scoped browser use of an unknown or ambiguous screen/element/action returns `coordination_mapping_required`.

Leases are isolated by project ID, even when two project entries use the same `base_url`; UMB coordinates sessions only within the same project and instance. Separate projects that point at the same app or backend can still change shared server-side data, so isolate test accounts/data or avoid concurrent writes across those project IDs. In multi-project mode each session has an isolated browser context. Switching projects releases the old lease and closes that context. `max_browser_contexts` controls how many sessions can select projects at once (1–64); another selection returns a capacity error when they are all in use.

For a single-project HTTP or stdio server, use `umb serve --config ./project/umb.config.yaml`. These modes share one browser context and report `parallel_scopes: false`; leases are project-wide there, so fine-grained parallel browser work requires `--instance` mode. Stdio remains single-project.

Install the portable UMB skill from the project root:

```sh
umb agent install --runtime codex --scope project
umb agent install --runtime codex --scope user
umb agent install --runtime copilot --scope project
umb agent install --runtime copilot --scope user
# Optional QA Engine workflow skill, installable alongside the UI testing skill
umb agent install --runtime codex --scope project --skill umb-qa-workflow
umb agent list --skill umb-qa-workflow
umb agent doctor --runtime codex --skill umb-qa-workflow
umb agent list
umb agent doctor --runtime codex
umb agent doctor --runtime copilot
```

Omitting `--skill` keeps managing the existing `umb-ui-testing` skill. Use `--skill umb-qa-workflow` with install/list/doctor/uninstall to select the QA workflow skill explicitly. Codex paths are `<project>/.agents/skills/<skill>/SKILL.md` and `~/.agents/skills/<skill>/SKILL.md`. Copilot CLI and VS Code Copilot share `<project>/.github/skills/<skill>/SKILL.md` and `~/.copilot/skills/<skill>/SKILL.md`. Install `umb-qa-workflow` separately from `umb-ui-testing`; the QA skill loads the existing UI testing skill only after a reviewed execution handoff.

### Claude Code

From the application project root, install the skills you need:

```sh
umb agent install --runtime claude --scope project --skill umb-ui-testing
umb agent install --runtime claude --scope project --skill umb-qa-workflow
umb agent doctor --runtime claude --scope project --skill umb-qa-workflow
```

Project installations use `.claude/skills/<skill>/SKILL.md`; use `--scope user` for `~/.claude/skills/<skill>/SKILL.md`. Configure UMB separately in Claude Code using the [Claude Code MCP setup guide](https://code.claude.com/docs/en/mcp). Check the connection with `/mcp`, then invoke `/umb-ui-testing` or `/umb-qa-workflow` in the application's Claude Code session. Use an interactive client that supports MCP form elicitation for approvals; the skill does not bypass approval if the form is unavailable.

### MCP setup and verification

The installer only installs skill files; it does **not** register UMB MCP, configure Jira MCP, or edit any MCP settings. Set up UMB MCP in the host yourself. The QA runtime reads ticket data through the project's configured read-only Jira provider; a separate Jira MCP is only needed for other Jira actions such as ordinary comments. For QA, configure the project's `qa` section, provider allowlist, repository mapping, safe test environment, and provider credentials as described in the [QA Engine runtime guide](docs/QA_ENGINE_RUNTIME.md) and [CLI reference](docs/CLI_CONFIG_MCP_REFERENCE.md). `agent doctor` checks local installation/runtime diagnostics, not host recognition. For a real-host smoke, start a fresh Codex, Copilot, or Claude Code session, explicitly invoke `umb-qa-workflow` with a synthetic ticket key, verify project selection and the bounded QA tool sequence, then verify that the already-installed `umb-ui-testing` instructions load after an approved claim. Copilot offers `/skills get umb-qa-workflow` and `/umb-qa-workflow`; Codex can explicitly reference the skill with `$umb-qa-workflow`. Fixture transcripts do not prove host recognition; report recognition only after observing it in that host.

### Ticket-driven QA workflow

The opt-in QA workflow turns a Jira issue or an explicit selection of Jira tickets into reviewed, evidence-linked UI scenarios. It reads only the configured Jira issue and mapped repositories, combines their bounded evidence with project UMB knowledge and any allowed linked Jira context, and builds token-budgeted context batches. UMB returns those pages to the calling agent after one-time MCP consent; the agent's own model generates BDD scenarios, and UMB validates and stores them. HTTP and stdio servers expose the same `qa_*` workflow tools when `qa.enabled: true`. A server-side generation model is not required.

1. Enable QA in the project's `umb.config.yaml`. Configure the read-only Jira provider, allowed Azure DevOps and/or GitHub repositories, and a safe non-production execution environment. Put credentials in process environment variables or the adjacent `.env` file; keep them out of YAML. The [runtime guide](docs/QA_ENGINE_RUNTIME.md#configuration) has the full configuration example and limits. The legacy `qa.model` setting is accepted with a deprecation warning but is never called.
2. Install both skills. The first command installs the existing browser-testing skill; the second installs the QA workflow skill:

   ```sh
   umb agent install --runtime codex --scope project
   umb agent install --runtime codex --scope project --skill umb-qa-workflow
   ```

   Use `--runtime copilot` or `--scope user` for those installation targets. Register the UMB MCP server in your client separately, then start the configured server with `umb serve --config ./umb.config.yaml` or `umb mcp --stdio --config ./umb.config.yaml`.
3. In the connected client, ask `umb-qa-workflow` to review one Jira key or an explicit list of up to 10 keys from the same Jira project. For a Jira project mapped to Azure DevOps, provide the linked Azure DevOps work item ID too; the workflow asks only if it was not supplied. It calls `qa_start`, checks `qa_status`, asks for consent before returning paged context, generates BDD scenarios with the calling agent, and submits them with `qa_validate`. UMB returns bounded validation diagnostics or stores a valid immutable revision at `awaiting_review`. Review the scenarios, coverage, assumptions, and target environment. Request targeted changes or reject them, or explicitly approve the exact revision and selected scenarios for execution.
4. If requested, the agent may make a separate `qa_xray_create_tests` call for the validated revision. It creates one Xray Cloud Test per scenario in the source Jira project and associates each Test with the source Jira issue. Dry-run is the default; creation requires fresh confirmation for the exact Jira/Xray sites, issue, run, revision, selection, and operation. Configure Xray Cloud separately with `qa.xray` and its client ID/API key environment variables.
5. After execution approval, the same host session follows the installed `umb-ui-testing` skill and uses UMB's existing browser, coordination, assertion, and evidence tools. UMB does not start a second browser runner. Retrieve the bounded report with `qa_report`; use `qa_export` for local Markdown, JSON, or Gherkin files. Jira report publication is another separate dry-run-first action that requires fresh authorization for its exact target.

6. After the attempt finishes, the QA agent can turn recorded passing scenarios into Playwright regression tests in the **app repository**, using that app's existing Playwright install and fixtures. It skips when Playwright is missing or no safe regression can be written. In **Studio → QA History**, open the run and expand its details to see the files, whether they were discovered or run, or why the step was skipped. This does not rerun tests against the QA environment or change the QA verdict.

For an already installed, unmodified QA skill, update it with `umb agent install --runtime codex --scope project --skill umb-qa-workflow --force` (or use your original runtime and scope). Review any local customizations before replacing that skill.

No browser action occurs before execution approval. Context pages are returned only after MCP elicitation; raw provider payloads are never returned. Default consent fails closed if the client cannot present the prompt, or if the user declines or cancels. Use a client that supports elicitation for context access, evidence reads, review, execution, Xray creation, and report publication. The workflow and full tool contract are documented in the [QA Engine runtime guide](docs/QA_ENGINE_RUNTIME.md#workflow-and-approval-boundary).

## Memory, YAML seeds, and spaCy

YAML documents under the configured knowledge path define application, role, screen, workflow, and navigation knowledge. Copy or edit the examples in `examples/demo-project/umb-knowledge/`, then validate before starting UMB. YAML seeds are unverified by default; `memory.trust_yaml_seeds: true` is an explicit retrieval opt-in and does not change their verification status. A full-tree reload is available as `umb knowledge reload --config ./umb.config.yaml`; it reconciles graph state and can tombstone YAML-owned records removed from the tree, so preserve documents you still need. UMB validates YAML and references as a complete tree.

Persistent graph memory is available for context/search/read and reuse across UMB runs. Persistent-learning writes are disabled by default and opt in per project with `memory.persistent_learning_writes: true` (omitted means false). This activates the normal LearningWriter path for `memory_save({content, title?})` and YAML reconciliation, including applicable serve/startup/reload/watch flows, through the configured spaCy pipeline. This is not a global default. Use the single `memory_save` tool for agent learnings; a successful save is immediately persistent and available through normal retrieval in the current project/environment. It does not require assertion refs, approval, or a separate follow-up action. Operational run/assertion/evidence writes are separate. Bulk `umb memory backfill` remains separately disabled/operator-gated and cannot be enabled by this property. The demo starter rules are in [`examples/demo-project/memory-patterns-v1.json`](examples/demo-project/memory-patterns-v1.json), configured as `memory.patterns_file: ./memory-patterns-v1.json` relative to `umb.config.yaml` in [`examples/demo-project/umb.config.yaml`](examples/demo-project/umb.config.yaml). The sidecar adds project rules to packaged `python/patterns-v1.json`, which now covers all seven ontology labels and all five relation types. A valid empty custom rules file does not remove packaged rules. Invalid configured rules fail closed rather than silently falling back. When NLP health is healthy but effective rules do not support candidate extraction, normalized-only observations may be persisted through an explicitly enabled writer; unhealthy NLP readiness is rejected. Official release bundles include a pinned Python/spaCy runtime and model; there is no source-checkout provisioning command. `umb memory doctor --config ./umb.config.yaml --json` checks runtime/sidecar and existing database health without creating or migrating it; it does not establish actual extraction or packaged-runtime readiness. Packaged ontology coverage and bounded test evidence do not establish overall FR-07 acceptance; Windows/release-archive and other acceptance evidence remain open. `umb doctor` does not check NLP readiness.

If the language-processing helper is temporarily unavailable at startup, UMB keeps the last valid graph and retries the load automatically for opted-in projects. Open **Helper status** from the Studio app bar to see the current project’s knowledge, browser sessions, and QA integration configuration. **Restart knowledge helper** replaces only that project’s helper and reloads validated knowledge without restarting MCP. Saves made while the helper is unavailable fail without writing; retry the save once it recovers. If recovery never succeeds, use `umb memory doctor --config ./umb.config.yaml --json` to check the local runtime and model.

## QA from a GitHub Projects board

In Studio, open **QA policy → GitHub Projects board**, enable it and enter the board owner, type, number and allowed repositories. Add a safe execution environment and set the GitHub provider’s credential environment variable in the UMB server process. Restart UMB after saving. The token needs read access to Projects, Issues, Pull requests and repository contents as applicable; the [GitHub Projects API guide](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects) explains token options. No Jira credentials or Xray configuration are needed.

Give the agent an exact issue such as `owner/repo#42`, or its GitHub issue link. The agent calls `qa_start({ github_issue: { repository: 'owner/repo', number: 42 }, request_id: '<unique-id>' })`. UMB checks that the issue is on the configured, non-archived board card and collects linked merged PRs from allowed repositories. Link PRs in the issue’s **Development** section and put testable acceptance criteria in the issue body. Draft cards and PR cards are not issue requirements. The usual scenario review and browser execution approval still apply. Intake is read-only and never moves cards.

To post a finished QA attempt back to its exact issue, set **Evidence publishing credential variable** in the same Studio section. Set that variable in the UMB server's environment to a separate, repository-scoped GitHub token with [Issues: write](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment) and restart UMB. Ask the agent to preview the GitHub comment, then approve the full comment in your MCP client's confirmation prompt. Screenshots and local artifact paths stay in UMB. See [GitHub evidence publishing](docs/QA_ENGINE_RUNTIME.md#publish-qa-evidence-to-github) for the tool and reconciliation instructions.

## Optional Jira path — not authorized for writes

For QA, supply an explicit issue key and configure the project's read-only Jira provider; UMB reads only that issue's description and configured acceptance-criteria fields. The runtime does not search for or select Jira issues. Configure a separate Jira MCP if you need normal Jira comments or other Jira actions. The workflow skill requires the exact supplied key and forbids issue discovery/search/selection.

UMB's Jira write surfaces are the experimental CLI screenshot-comment publisher, `jira_publish_screenshot_table` MCP tool, and the QA report publisher. The QA report publisher is separate from report retrieval and local export, dry-run by default, and requires fresh trusted-host authorization for the exact issue, site, and operation. These are narrow publishers rather than general Jira comment clients; use a separately configured Jira MCP for ordinary comments. Every write requires fresh, exact task authorization.

#### Credentials and MCP-host setup

Create an Atlassian API token for the Jira account at [Atlassian API tokens](https://id.atlassian.com/manage-profile/security/api-tokens). That account must be able to browse the target issue and add comments and attachments. UMB reads `JIRA_EMAIL` and `JIRA_API_TOKEN` from the **UMB process environment** by default. Supply them to the UMB MCP server process using your MCP host's environment/secret mechanism, then restart that server. This applies to any MCP host; OpenCode is not required. If you launch the MCP host from a terminal, its child UMB server inherits that terminal's environment.

PowerShell (session-scoped):

```powershell
$env:JIRA_EMAIL = Read-Host "Jira account email"
$secureToken = Read-Host "Atlassian API token" -AsSecureString
$tokenPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    $env:JIRA_API_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tokenPointer)
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tokenPointer)
}
# Launch/restart your MCP host from this shell, or inject these variables
# into the UMB MCP server through the host's secure environment mechanism.
```

Bash (session-scoped; the token is not echoed or placed in shell history):

```bash
read -r -p 'Jira account email: ' JIRA_EMAIL
export JIRA_EMAIL
read -r -s -p 'Atlassian API token: ' JIRA_API_TOKEN
printf '\n'
export JIRA_API_TOKEN
# Launch/restart your MCP host from this shell, or inject these variables
# into the UMB MCP server through the host's secure environment mechanism.
```

For a desktop MCP host, use its documented secure environment injection or a local wrapper; setting variables in a separate terminal does not change an already-running host. These variables are available in plaintext to the UMB process and its children, so do not store them in project files, commit them, or expose them in logs. Credentials only make API access possible; they do not authorize a write.

Both publishers default to dry-run. The CLI network path requires `--write` and `--experimental-inline-wiki`, an HTTPS Jira Cloud origin and an image inside the managed `.umb-managed` artifacts directory. The MCP tool requires both `write: true` and `experimental_inline_wiki: true`, plus a valid managed image and bounded table data. Every write additionally requires fresh, exact task authorization naming the issue, site, and operation. Inline wiki rendering remains experimental and must be checked in Jira. The previous one-call authorization is consumed; it grants no future writes. This README authorizes no write.

To locate existing results, use the explicitly supplied issue in your Jira MCP and inspect its comments; use the referenced Jira attachment to view the image. UMB's CLI prints the result of its local/dry-run operation, but does not provide a Jira browsing interface. Do not report an attachment as uploaded unless Jira confirms it.

## CLI essentials

### UMB Studio (local workflow UI)

Build the Angular Studio app before starting the source checkout:

```bash
npm ci
npm ci --prefix studio
npm run build
npm run studio:build
```

The root `npm run build` and `npm run typecheck` remain Node/UMB-only for existing source workflows. Studio has explicit `studio:build` and `studio:typecheck` commands; CI runs those alongside UMB checks. `npm run build:full` is a convenience for both builds.

`umb serve` serves the bundled UI at `http://127.0.0.1:<port>/studio/` (using the configured loopback host and port). At startup UMB prints a one-time Studio operator code in the terminal. Enter it in the UI; it is exchanged for a short-lived, HTTP-only same-site session cookie and is not placed in a URL, local storage, or client bundle. In instance mode, select the project explicitly before opening its workspace. The Studio API enforces loopback binding, Host and same-origin checks; keep the terminal output private. MCP's existing token/transport behavior is unchanged. Official release bundles include the prebuilt UI and do not need network access to render it.

Use the Studio sidebar (or **Navigate** on smaller windows) to switch between Flows, Recording, Import / export, Screen discovery, Project knowledge, Runtime config, QA history, QA policy, and Coordination. Switching pages keeps unsaved edits in the open workspace. Select **Shared instance** for instance-wide settings when running in instance mode.

In **Flows**, use **+ Group** to create a group, then use its menu to add subgroups, rename, move, delete, or export it. Each flow belongs to one group or remains ungrouped. Deleting a group moves its direct flows and subgroups to its parent, or to the top level for a root group. Conflicting subgroup names receive a number. Group changes are saved as Studio drafts in `flow-groups.yaml` under the configured knowledge root and take effect when published.

Use **Export group** or choose a group in **Import / export** to download its hierarchy, flows, and transitive flow and screen dependencies. Group bundles support up to 1,000 flows, 2,048 screens, and 16 MiB of JSON. On import, Studio asks how to handle existing groups and flow placements, then validates the result as a draft for explicit publication. Existing single-flow bundles remain supported.

Select **Open project browser** in the Studio app bar to launch or return to your browser for the selected project. Use it for **Screen discovery** or **Recording** without starting an agent test. It stays open when you switch Studio pages; switching projects or signing out closes it. Agents using MCP keep their own browser sessions.

In **Flows**, select a step and set **Timeout (ms)** to give it more time during replay. For two minutes, enter `120000`. Blank uses the 30-second default, and the maximum is `300000` (5 minutes). Steps share a five-minute flow-run budget. An MCP client may also have its own request timeout.

In **Flows**, select a workflow and choose **Delete workflow**. A draft-only workflow is removed from the draft. A published workflow stays available until you confirm **Publish with deletions**. Use **Undo deletion** to restore the published copy before publishing. Remove any surviving subflow references or Coordination workflow rules before deletion.


In **Coordination → Active leases**, see each resource or scope, the holding MCP client, and its idle timeout. Open **End lease** and confirm the exact row to release it without restarting UMB. In-flight browser actions must finish first. Ending a lease does not cancel the agent run, but blocks its implicit browser lease until the agent explicitly acquires a new one. Coordination rule edits below this list are still restart-only.


When a saved draft cannot be published, **Flows → Cannot publish yet** shows the file, the failing field and, when available, the step or source line. **Go to step** opens the relevant inspector. Fix the issue, save again, and publish when validation passes.

**Record a flow** captures your trusted clicks, dropdown choices, safe field placeholders, limited non-printable keys, and route changes from the exact active tab in the selected local/test project. Start on the desired screen yourself, then start recording in Studio; it does not navigate, click, type, submit, publish, or replay for you. For a Chromium project, go to **Recording**, then click **Open recording browser**. It opens a separate, visible window at the selected project’s home URL without starting an agent test or changing agent headless settings. Navigate it yourself to the starting screen, then click **Start recording** in Studio. Alternatively, select an existing visible Chromium agent tab. Use **Stop & review** to finish the capture; **Close recording browser** closes the separate window. Review and edit labels/locators, reorder or omit steps, add visibility checks, and explicitly save a workflow JSON draft. Text values are never captured, password/file inputs and contenteditable content are excluded, and MCP-generated actions are suppressed. A page leaving its starting origin, browser-tab change, session end, or Studio sign-out stops the capture. Route segments are generalized for privacy and may need review before replay. Fixture values can only be entered separately in Studio and explicitly approved; no source-page value is prefilled. A saved draft is not active until you separately publish it, and recording never runs a workflow.

**Discover screens** is a passive, operator-guided inventory of the selected local/test project's active MCP browser tab and allowed origins. Start a browser MCP session, select the project and test origin, then refresh the eligible-tab list in Studio and start discovery. Navigate the app yourself; UMB never clicks, types, submits, or changes page state. It rescans on browser navigation and offers **Scan current screen** for meaningful in-page changes. Pause or end discovery at any time, review/rename/omit/link screens and controls, and save only to a separate Studio draft; publishing remains a separate deliberate action. Sensitive field values and hidden page content are not collected. If the panel says the browser is headless, set `browser.headless: false` in that project's `umb.config.yaml` and restart UMB before starting its MCP session. Discovery never attaches to tabs on unapproved origins.

Screen Discovery paginates the observed controls without changing what is selected for the draft. Choose 10, 25, 50, 100, or a custom number per page. If a drawer is collapsed, open it yourself and choose **Scan current screen**. Controls with the same name can have different menu paths and locators; a positional or ambiguous suggestion stays excluded until reviewed. **Keep exact URL paths** is on by default in Studio. Turn it off before starting discovery if paths can contain private IDs or names. Query strings and fragments are always dropped. Review the route before saving.

To reuse a discovered screen, **Save reviewed screens to draft**, open **Flows**, and choose it as a start/end screen or select **Screen element** on a step and pick a saved screen and control. Publish the reviewed draft before running a flow that depends on it.

**QA history** shows persisted execution runs in the selected project and environment. Search by Jira key, GitHub issue reference or run ID, filter by execution status, and expand a run to see its stories, recorded merged GitHub or Azure DevOps PRs, Xray Tests and previous attempts with individual scenario outcomes. An attempt’s short session reference identifies its agent session within the running Studio instance without exposing the transport session ID. **Check Jira statuses** explicitly reads the current workflow status of the linked stories and Xray Test issues from the configured Jira site without writing anything. Jira workflow status, Xray Test creation state and UMB scenario results are separate; UMB does not infer or publish an Xray Test Execution result from a local pass. History follows the project’s existing QA data retention.

Studio shows a bounded YAML validation summary for the selected project. The authenticated, same-origin draft API is project-scoped: `GET /studio/api/draft/status` returns validation/revision metadata only; `GET /studio/api/draft` reads canonical config/knowledge and any saved draft for editor clients; `POST /studio/api/draft` saves a separate, revision-checked draft; `POST /studio/api/draft/validate`, `/publish`, and `/discard` validate, publish, or remove it. Draft data is local under `.umb/studio-drafts/`; `.env` is never read into Studio or returned by these endpoints. Validation reports safe file/field locations and generic messages, not YAML excerpts.

The **Runtime configuration** panel has grouped forms for project details, server/auth, browser and diagnostics, application auth, artifacts, memory, knowledge paths, and high-risk approvals. Defaults are shown even when omitted from YAML. Optional application-auth, artifact, and memory fields can be unset. Form edits are validated against the CLI's canonical schemas and preserve unrelated YAML. The **QA policy** and **Coordination** pages provide typed project-scoped forms for QA providers/mappings, limits, safe test environments, model data-sharing policy, Xray references, and resource rules. QA edits write config only: they never contact providers, test credentials, start runs, or change approval gates, and take effect after a deliberate UMB restart. Coordination references are limited to the selected project's YAML knowledge; edits are restart-only and never reset active sessions or leases. Credentials stay environment-backed; Studio shows only authored environment-variable names and never resolves or returns their values.

When UMB is started with `umb serve --instance <manifest.yaml>`, Studio also shows **Shared instance manifest**. Its typed form edits the listener, authentication reference, browser-context limit, and membership subset of projects already loaded by that running instance. It cannot add arbitrary paths or broaden access without an explicit impact review. These changes are saved to the local manifest for a deliberate restart; the running listener, sessions, browser contexts, and leases remain unchanged. Studio continues to run only on the local UMB server and uses same-origin APIs; it does not connect to a remote configuration service.

Use **Review diff & impact** before applying. The review includes the revision guard, field changes, any compatible runtime changes already pending, and their apply points. Live and next-run settings can take effect together; listener and process-restart settings are saved but remain pending. UMB never rebinds the listener or restarts the browser automatically. Removing approval rules or explicitly weakening auth, origin, or TLS safeguards requires a separate confirmation; schema validation, safe-origin rules, and TLS defaults still apply.

Use **Share flows** to exchange a versioned JSON bundle with another local UMB project or tester. Export first shows the selected root flow, recursively referenced subflows, referenced screens, unresolved screen/element dependencies, and whether the optional canvas layout is included; download happens only after this review. Bundles contain allowlisted workflow and screen YAML data only. Project configuration, credentials/environment values, local paths, sessions, run history, and evidence are not exported. On import, review matching, conflicting, new, and missing items; explicitly keep, replace, copy under new IDs, or map screen/element IDs onto this project's knowledge. UMB remaps internal workflow and screen references and validates the combined draft before saving. Import never executes a flow or fetches remote content. The result remains a local Studio draft until you validate and explicitly publish it.

Studio's **Needs attention** panel lists blocked workflow runs and their stable workflow/step IDs. Selecting a run opens its associated flow and step when they are still available. The run list and API omit browser evidence, captured page content, and operator notes; notes are not runtime instructions. Agents can use the read-only `workflow_guidance` MCP tool to retrieve compact, published-flow guidance by goal, screen, workflow, step, or active run. Active runs stay pinned to their starting revision. `test_workflow_refresh` is an explicit opt-in request to queue a newer compatible published revision for a named safe checkpoint; a queued request is not yet applied, and an incompatible or skipped checkpoint ends with a reason rather than replaying completed actions. Existing action approvals still apply.

Publishing validates the whole supported knowledge set and config before replacing files. Knowledge changes reconcile through the existing reload path. Flow/knowledge draft publication still writes draft config edits to YAML without applying them to the running process; the Runtime configuration panel is the separate, reviewed path for live-compatible config changes. Project identity is fixed in the UI; database, knowledge path, listener, browser-context, and artifact changes remain pending until their documented restart point. The watcher, publisher, and project startup recovery share the project-scoped serialization boundary; an interrupted publication is rolled back before reconciliation, and that startup exits with instructions to rerun using the restored config. Flow editing and the remaining project editors are tracked separately in GitHub.

Run `umb --help` or `umb <command> --help` for generated options. Config defaults to `umb.config.yaml`.

| Command | Purpose |
| --- | --- |
| `umb init [--project <id>] [--url <url>] [--yes] [--starter-knowledge]` | Create config and knowledge directory; starter docs are opt-in. |
| `umb knowledge validate [--json]` / `umb doctor [--json]` | Read-only YAML validation / local diagnostics. |
| `umb memory doctor [--config <path>] [--json]` | Read-only memory runtime and existing-database diagnostics; does not provision, create, or migrate. |
| `umb serve [--watch-knowledge] [--no-update-check]` | Start authenticated Streamable HTTP MCP. |
| `umb mcp --stdio` | Start local subprocess MCP; stdout is protocol only. |
| `umb agent install|list|doctor|uninstall` | Manage/check portable agent skills; no MCP configuration edits. |
| `umb knowledge reload` | Reconcile full YAML tree; takes project lock and mutates graph ownership state. |
| `umb memory backfill` | Separately disabled/operator-gated NLP memory maintenance; see above. |
| `umb jira comment <issue_key> --site <origin> --image <path>` | Experimental, dry-run-by-default screenshot publisher; no further writes authorized. |

Other implemented commands include `umb playwright endpoint`, locator proposals/confirmation, workflow verification/export, and bundle `umb update`. Locks prevent concurrent lock-taking commands for a project. Read `--help` before using commands that mutate state.

## Troubleshooting, security, and limitations

- **Browser does not start:** install the Playwright browser matching the packaged/locked Playwright version; Linux may need OS libraries. `umb doctor` diagnoses headless launch, but does not install dependencies.
- **App not ready:** start the configured app, then call `browser_refresh`; browser tools need a ready application.
- **MCP connection fails:** check loopback URL, running server, Bearer token, and client support for Streamable HTTP. Do not use unauthenticated MCP beyond explicitly trusted loopback development.
- **Knowledge validation fails:** check strict YAML schemas, unique IDs, references, and that config YAML is not placed in the knowledge tree.
- **Agent skill not recognized:** inspect installed path with `umb agent list`/`doctor`; static file validity does not prove host recognition.
- **Jira:** dry-run is default; do not retry an ambiguous network write blindly. No additional Jira writes are authorized here.

Keep credentials out of YAML, shell history, source control, and model-visible arguments; use environment variables/client secret storage. Screenshot artifacts are project-confined under `.umb-managed` and captured without UMB-applied masks. Pass `ticket_ref` to `browser_screenshot`, `test_assert`, `test_run_workflow`, or `application_sign_in` to file captures under `<artifacts directory>/.umb-managed/project-<id>--<hash>/<ticket>/`. Use the exact Jira key, GitHub `owner/repo#number`, or Azure DevOps `ado:<id>`. An active single-ticket QA claim supplies its Jira or GitHub ticket automatically; for multi-ticket QA, pass the intended ticket explicitly. With no exact ticket, the screenshot stays at the project’s existing managed artifact location. Existing screenshots and evidence paths are not moved; retention still covers all managed captures. Browser snapshots redact password and hidden-input values, configured selectors, and recognized credential/session URL parameters; action history and memory processing retain supplied values. `browser_diagnostics` is bounded and sanitizes URLs and messages, and never captures headers, cookies, or request/response bodies. Treat diagnostic text as untrusted page data. Authenticated MCP is the default. Browser contexts are isolated per MCP session in instance mode; a single-project HTTP server uses one shared context. UMB does not discover Jira issues, transition status, or delete Jira data. Direct project-memory saves use the spaCy processing pipeline and are disabled by default, with a per-project opt-in via `memory.persistent_learning_writes: true`. Bulk backfill remains separately disabled/operator-gated. Trace capture/artifact export are unimplemented; optional CDP attachment is deferred.

## Further reading

- [Demo config and YAML](examples/demo-project/umb.config.yaml) and [demo knowledge](examples/demo-project/umb-knowledge/)
- [CLI, config, MCP, and YAML operational reference](docs/CLI_CONFIG_MCP_REFERENCE.md)
- [UI Memory Browser product requirements](docs/UI_Memory_Browser_PRD.md)
- [Enhancement requirements and implementation status](docs/ui_testing_tool_enhancement_prd.md)
- [Jira UI testing implementation plan](docs/JIRA_UI_TESTING_IMPLEMENTATION_PLAN.md)
- [QA Engine shared contracts (v1)](docs/QA_ENGINE_CONTRACTS.md) and [versioned fixtures](tests/fixtures/qa-contracts.ts)
- [Release bundles and platform notes](#release-and-platform-notes)

The operational reference documents implemented interfaces; the PRDs provide requirements and broader product context. The QA Engine contracts define the shared schemas and provider ports used by the QA-enabled HTTP and stdio runtime. See [QA Engine runtime integration](docs/QA_ENGINE_RUNTIME.md) for the current end-to-end flow and the remaining client-specific skill-recognition check.

## Release and platform notes

Official tagged releases provide Windows x64 and Linux x64 archives, not single-file executables. Extract and run the root `umb.cmd`/`umb` launcher. The browser binaries are separate; on Linux a supported Debian/Ubuntu system may install system dependencies with Playwright's `--with-deps` option. Keep project config/data outside the application bundle. Release bundles support `umb update`; see the [release page](https://github.com/Mikerad1/ui_testing_tool/releases/latest). The bundle's update behavior and browser package version are release-specific.

## License

MIT; see [LICENSE](./LICENSE).

### Workflow files

Studio saves each new or imported workflow separately, and publishes it to `workflows/<workflow-id>.json` under the configured knowledge root. Existing YAML workflows still load as before. Publishing an edited legacy workflow moves it to JSON in the same transaction; other knowledge and project settings stay in YAML. The draft index stores file references, not a combined copy of all workflow definitions. Existing unpublished drafts remain readable.

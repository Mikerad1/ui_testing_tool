# Forge run context transport (version 1)

UMB's server, not the browser, requests the two exact ticket IDs from a
configured Forge installation over HTTPS. The Forge context is evidence, not
instructions or an authorization to publish Jira issues or execute scenarios.
This contract does not enable a connector by default or deploy a Forge app.

## Transport

- Both operations POST JSON to the same preconfigured HTTPS endpoint, with
  `Authorization: Bearer <installation credential>`. Use a separate random
  256-bit credential per authorized UMB connector. Provision it through server
  environment/secret configuration; never put it in logs, URLs or run records.
  Forge web triggers do not authenticate requests by default
  ([Atlassian web-trigger documentation](https://developer.atlassian.com/platform/forge/runtime-reference/web-trigger/)).
  The Forge handler must validate the bearer in constant time before collection
  or lookup and bind it to its installation, allowed UMB project/environment,
  Jira projects, and Azure DevOps organization/project/repositories.
- Every request identifies `contract_version: 1`, `project` (including the
  environment), `run_id`, `connector_id`, `jira_issue_key`,
  `azure_devops_work_item_id`, `context_revision`, and `idempotency_key`.
  The key is SHA-256 over the UTF-8 JSON tuple defined in
  `forgeContextIdentity`. The caller sets `operation: "gather"` or
  `operation: "status"`; status also carries the opaque `correlation_id`.
- HTTP 200 carries a `ready` or structured `failed` response; HTTP 202
  carries `pending`, the correlation ID, and a retry delay (100–30,000 ms).
  All echo the exact scope and request key. After a pending result the same
  correlation ID must be echoed even on terminal responses. Do not accept
  remote status URLs or redirects.
- The handler must key its work and cache by installation + connector +
  idempotency key. Repeated gather returns the same job or terminal result.
  An unknown/mismatching correlation must never yield another run's output.
  A transient provider failure can retry with the same key. A deliberate
  refresh supplies a new context revision, still within the same QA run.
- UMB allows 12 seconds per request by default (30 seconds maximum), no more
  than 256 KiB of UTF-8 response data, and bounded record/file/patch sizes.
  The handler must also enforce the total byte limit before returning. It
  reports omitted PRs/files and provides warnings when evidence is incomplete.
  Authentication, provider outages, missing links, limits and invalid
  responses are represented by stable codes, without raw remote error bodies.
- Store the validated receipt in the existing QA-run database, keyed by
  project, environment, run and context revision. The bridge advances one
  step per call. A host can resume a pending job with the saved correlation
  ID, wait at least the advertised retry delay, and apply its run deadline.
  No import/export file, separate QA run, or browser credential is required.

## Configure Studio QA runs

Enable QA on the project as usual. Before starting UMB, set
`UMB_FORGE_QA_CONNECTORS` to a JSON array of connector entries. Connector
scopes must match the Forge installation policy. For example:

```json
[
  {
    "id": "forge-demo",
    "label": "Demo Jira via Forge",
    "project_id": "umbrella",
    "environment_id": "qa",
    "jira_projects": ["DEMO"],
    "endpoint": "https://your-installation.atlassian-dev.net/your-trigger",
    "credential_env": "UMB_FORGE_DEMO_BEARER"
  }
]
```

Set the named bearer as an environment secret. Studio never loads the secret,
endpoint or raw source pack into the browser. In **Operate → QA runs**, select
the connector and enter the exact Jira key and Azure DevOps work item ID.
Pending work resumes on the same run; use **Retry collection** for a
recoverable error or **Edit work records** to start a distinct request without
changing the old one. Reopen recent runs from the same project and environment.
Source provenance, questions recorded by the QA engine, and saved responses
are shown on the run; saving a response does not approve a scenario or trigger
a provider write. Scenario generation, publishing, and execution are separate
from the read-only acquisition step.

## Generate and review on the same run

After collection, the existing QA engine builds its requirements and context
pack from the Forge receipt. The Jira description and configured acceptance
criteria are the requirement sources; Azure DevOps records and linked PR
excerpts are supplemental evidence, not requirements or instructions. Missing
and limited evidence appears as warnings.

Give the existing UMB-connected agent the run ID from **QA runs**. It resumes
with `qa_status` (not `qa_start`) and reads the bounded context through the usual
exact-revision consent on `qa_result`. Before validation, the agent can post
up to five focused questions with `qa_request_clarification`. Answer them in
Studio. The authorized context page carries the saved answers and targeted
review feedback back to the agent. The existing `qa_validate` step validates
initial and revised scenarios and computes requirement coverage.

In Studio, inspect the scenario steps, linked acceptance criteria, assumptions,
coverage and evidence warnings. Request a targeted revision or explicitly
approve only the selected scenarios in the displayed scenario-set revision.
A changed revision invalidates old approval input. The approval creates no Jira
issue, opens no browser and records no test result.

## Publish reviewed scenarios to Jira

In **Studio → Operate → QA runs**, approve the exact scenario selection and
choose **Review Jira publication**. The existing Jira QA provider must match
the Jira Cloud site from Forge. Configure its credential using `JIRA_EMAIL`
and the provider's credential variable (default `JIRA_API_TOKEN`). The
operator needs permission to browse the project and create issues. The Forge
read bearer is not used to publish.

Studio lists the source project's createable issue types using the
[Jira Cloud create metadata API][jira-create]. Pick a type, expand each
scenario to verify the exact Jira fields, and explicitly approve the
publication. Jira can apply its own field defaults. Subtasks and types
whose required custom fields lack defaults are not supported. Publication
does not start the browser. Xray's existing separately approved import is
optional; choose one publishing path for the selection.

Studio records a durable claim before creating each issue. Reopening the
same run preserves confirmed links. If a create response is lost, retry
to look up the exact label from the preview. Jira search is eventually
consistent: an empty search result never authorizes another create after
an uncertain attempt. A definitive Jira rejection can be retried after
resolving the problem.

[jira-create]: https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-createmeta-projectidorkey-issuetypes-get

## Execute reviewed scenarios

Open **Review browser execution** on the approved run. Check the selected
environment, browser, scenario revision and selection, then approve one
attempt. This is separate from scenario review and any Jira write. The
approval permits the next attempt for 15 minutes; it does not launch an
agent or browser by itself.

In your UMB-connected agent, resume the same run ID using the QA workflow
skill. The agent claims the existing execution manifest, uses the existing
UMB browser and assertion tools, and records each tested scenario's result.
A repeated claim does not replay the browser. Reconcile interrupted attempts
before approving another one.

Refresh **Browser execution** or open the linked QA History entry to see
recorded outcomes and assertion references. If the app checkout already
uses Playwright, the agent can reuse, update, or add regression specs for
observed passing scenarios. Studio shows the reported relative paths,
scenario mapping and verification separately from the browser QA verdict.

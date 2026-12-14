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

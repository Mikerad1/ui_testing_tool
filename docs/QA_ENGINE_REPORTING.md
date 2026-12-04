# QA Engine local reports and Jira publication (QA-20)

`src/qa/reporting.ts` builds deterministic Markdown, JSON, and Gherkin reports from a project-scoped `QaReportRunSnapshot`. `QaPersistence.getReportSnapshot()` reads the run, latest review, and all execution attempts/results in one read transaction. It returns outcome and evidence references but never includes the saved ContextPack evidence text.

## Preview, result view, and export

`QaReportingService.preview(project, run_id)` renders the three formats in memory. It does not write files. `getResultView()` is a read-only, bounded projection for a future MCP `qa_result` adapter: scenario pages are limited to 25, cursors are opaque to callers, and the view contains report sections and local artifact references without exposing report documents or raw evidence packs.

`export(project, run_id, { overwrite })` writes `report.md`, `report.json`, and `scenarios.feature` below:

```text
<project-root>/<artifacts.directory>/.umb-managed/qa-reports/<run-id>/<content-digest>/
```

The output paths are project-relative. The exporter uses `safePath`, rejects symlink escapes and path traversal, applies the configured per-file and total artifact limits, and stages a complete directory before making it visible. Re-exporting identical content reuses its digest directory. Different revisions get a separate immutable directory. If an existing digest directory was altered or is incomplete, export fails unless `overwrite: true` is provided.

Generated coverage, coverage of currently approved scenarios, and observed pass coverage are separate report values. The document keeps each execution attempt and each scenario outcome, including failed, blocked, and not-run scenarios. Source refs, approved revision, review decision, token counts, and actual execution evidence refs are included. Gherkin output uses the QA-16 renderer and is parsed before return.

`QaReportSupplementPort` can provide changed-code risks, context omissions, and unresolved questions. Missing supplement sections are marked unavailable; a failed supplement provider is not copied into the report. Configure `known_secrets` when the host has secret values to scrub from project text. The renderer also removes common bearer-token and labeled-secret forms. Full documents remain local to the project.

## Jira publication

`JiraQaReportPublisher` is a distinct optional write adapter. The default is dry-run and performs no network access. A write requires `write: true`, an exact HTTPS `*.atlassian.net` site matching the configured Jira provider, and a fresh `authenticated_host` authorization attestation scoped to the issue, site, and `publish_qa_report` operation. The injected `QaReportAuthorizationPort` consumes each authorization ID once. Scenario execution approval does not authorize report publication.

The adapter posts only the bounded summary and project-relative artifact references as a Jira ADF comment; it does not upload the full report and does not use or extend the screenshot publisher. A deterministic marker and bounded comment preflight avoid duplicate comments. Transport errors, redirects, non-success POSTs, and malformed write responses return an ambiguous outcome without retrying; a later explicitly approved call checks the marker before writing again. Provider errors and credentials are not returned to the caller.

## QA-21 integration note

QA-20 intentionally does not register MCP tools. QA-21 can inject `QaPersistenceRunStore` as the report data port and map `getResultView()` to `qa_result`. QA-01 `McpResultResponse` currently has no report-section or artifact-reference fields, and its `ReportingPort` returns `null`; QA-21 must coordinate an additive shared-contract change before returning the report references through that wire response. The existing v1 contracts are unchanged by QA-20.

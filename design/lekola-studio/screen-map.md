# Lekola Studio design inventory

Status: selected direction and review map. City Route Atlas has been chosen; product-wide visual approval is still pending.

## Navigation and existing-screen mapping

| Current destination or surface | Lekola destination | Design treatment |
| --- | --- | --- |
| Angular sign-in (`/studio/`) | Launcher and sign-in | Apply Lekola identity, retain the short-lived local operator-code flow, clear recovery and connection states. |
| Angular project selector | Project selection and setup | Preserve project search, last-opened state, project scope preview, switch-project entry, and empty/error states. Add required development repository/base branch, optional Test QA and Security QA repositories, environments, and provider readiness. |
| Desktop launcher (`desktop/launcher.html`) | Launcher and onboarding | Preserve open project/shared instance, project creation, diagnostics, activity, dependency, and update actions. Map all actions into the new shell or onboarding flow without removing capability. |
| `flows` | Knowledge → Flows | Preserve draft, validation, publish, deletion review, groups, diagram/list authoring, and deep links. Mark as Test QA capability, with shared project knowledge references. |
| `recording` | Knowledge → Recording | Preserve browser recording, draft review, editing, and route back to Flows. |
| `test-flow` | Knowledge → Test flow | Preserve environment selection, preview, confirmation, run, stop, and result review. Keep it usable without ticket-provider integration. |
| `discovery` | Knowledge → Screen discovery | Preserve authorized observation, current-control inventory, review, and save-to-knowledge behavior. |
| `knowledge` | Knowledge → Project knowledge | Preserve existing project-scoped records and editing until the #234/#235 migration is approved; provide an explicit migration/export handoff. |
| `learnings` | Knowledge → Learnings | Preserve existing notes and correction workflow until safe migration; distinguish legacy learning data from verified source-linked notes planned in #234/#235. |
| `sharing` | Settings → Import / export | Keep reviewed flow-bundle import/export reachable, with validation, success, and failure states. |
| `dev-history` | History → Dev History | Preserve criteria coverage and evidence; connect to Dev sessions without merging live sessions and durable history. |
| `qa-history` | History → Test QA History | Rename QA-facing labels to Test QA; preserve issue-linked runs, attempts, report links, and legacy records. |
| New destination | History → Security QA History | Show authorized findings and evidence only when persistence policy allows; show transient-only results distinctly. |
| `runtime` | Settings → Runtime Config | Preserve effective-vs-saved comparison. Add repository, environment, and provider-readiness entry points within project setup or existing settings. |
| `helper-status` | Settings → Helper Status | Preserve health, diagnostics, and recovery actions. |
| `coordination` | Settings → Coordination | Preserve resource scopes, conflict visibility, and lease policy. |
| `instance` | Settings → Shared Instance | Preserve shared listener and project access controls; show only where instance mode applies. |
| `qa` | Settings → QA Policy | Preserve provider, test environment, safe-data, and result-persistence controls. |
| `tools` | Settings → Desktop Tools | Preserve local CLI/MCP operations, browser endpoint, connection details, and update-related tools. |

The signed-in shell has exactly four main sections in this order: Sessions, History, Knowledge, Settings. The project switcher and global status stay in shell chrome. Keep route/page IDs and browser history where practical. Respect the existing unsaved-flow guard when switching destinations or projects.

## New workbench and workflow surfaces

| Surface | Required design content and interactions |
| --- | --- |
| Session groups | Nested group/subgroup tree; create, rename, move, reorder, collapse, and delete with session-retention choice. Include empty and long-tree states. |
| Session list and creation | Search/filter by title, description, provider, role, group, and state. Create with required project and selected provider/role; expose project environment where applicable and per-provider skill scope/source/readiness. |
| Session detail | Show project, role, provider, group, worktree/revision, environment, lifecycle, progress, live agent events/transcript, questions, approvals, and recoverable actions. Preserve identity and context across resume. |
| Contextual side chat (#231) | Separate thread/provider identity beside the active session; context/revision indicators and bounded-context disclosure; independent send/stream/stop/reopen; explicit reviewed handoff; quota/auth/provider limitation and recovery. Read-only by default. |
| Project setup/edit | Required development repository and base branch; optional Test QA and Security QA repositories; Local, Development, QA, and UAT environments; provider auth/health readiness and validation. Do not treat Development/QA/UAT as inherently safe. |
| Development workflow | Optional per-project workflow: ticket/context, requirements, clarification, plan review, human approval, selected worktree/environment, execution, test/review outcome, evidence, and resume/cancel. Manual Dev sessions remain available while disabled. |
| Test QA workflow | Existing approved QA lifecycle and browser/flow capabilities with requirements, clarification, scenario review, authorization, environment, execution, report/findings, and retry/resume. Keep standalone flow recording/replay. |
| Security QA workflow | Optional authorized source-only or environment workflow: scope/authorization, plan review, active-test approval where required, bounded checks, redacted findings, remediation guidance, and blocked/not-run states. |
| Artifact consent | When a role repository is unavailable, show role, destination repository, branch/path, artifact types, and exact permission before asking about a development-repository fallback. Decline or no response leaves results transient and clearly marked. Separate commit/push/publication permission. |
| Runtime Config → Custom agents and hooks (#248/#249) | Empty by default. Search by scope; create from blank or import user definitions; copy, edit, version, enable/disable, export, and delete saved definitions. Configure global/user/project scope, instructions, objective, context and output schemas, provider/model, skills/tools, read/write/network access, selected Knowledge collections/documents/revisions, budgets, and handoff. Existing child runs pin the immutable definition version. Preview is available only after definition values and permissions are explicitly selected. |
| Workflow hook editor (#249) | Empty by default; current workflows behave unchanged. Configure supported lifecycle event, conditions, one or more agent definitions with pinned versions, transferred inputs, provider, sequential or bounded parallel execution, timeout/retry and budgets, advisory/required/blocking policy, failure/insufficient-evidence handling, and reasoned override. |
| Parent/child execution review (#250) | Show isolated run timeline, queued/running/interrupted/cancelled/completed states, pinned definition/provider, selected context, structured status, findings, evidence citations/revisions, uncertainty, usage, failure, retry/cancel/resume, optional handoff, and human gate/override only when configured. Preview states use a clearly labelled user-created fixture outside the empty registry. |


The #230 Knowledge handoff covers the six current destinations above. #251 is withdrawn; no dedicated domain agent, page, template, or workflow is designed. Document Library, Document Retrieval, Technical Notebook, and Research Sources remain detailed design scope for #235; #230 records the migration boundary and cross-links rather than duplicating those screens.

## Connected prototype paths

1. Open launcher → create/open project → configure repositories, environments, and provider readiness → enter the project shell.
2. Create nested group → create Dev, Test QA, or Security QA session → select provider and environment → review session details and lifecycle.
3. Continue primary session work while opening side chat → inspect included context → ask a question → stop/reopen or explicitly hand off a reviewed message; demonstrate quota/auth/error recovery without affecting the primary run.
4. Enable or disable each optional workflow → submit ticket/task → review requirements/plan → answer clarification → approve permitted work → inspect execution/results → retry, resume, or cancel.
5. Run Test QA or Security QA without a role repository → review precise fallback destination and scope → allow persistence or decline → inspect saved or transient result state.
6. Record a browser flow → inspect/edit its draft → configure a safe test environment → preview and approve replay → inspect run outcome.
7. Open Custom agents and hooks from Settings → create a blank agent definition and inspect its configured permissions → configure an unsaved hook draft → preview a clearly labelled user-created sample run → switch among pass, findings, request information or changes, insufficient evidence, not applicable, and fail/error outcomes; switch the child run through queued, running, interrupted, cancelled, and completed states. With no saved, enabled hooks, workflows continue unchanged.

## Shared state and accessibility coverage

Design and connect each relevant screen in these states:

- Loading, first-use empty, no matching results, configured/ready, and completed.
- Disabled workflow/provider/repository, missing configuration, invalid input, provider auth/quota failure, offline/local-service failure, and recoverable error.
- Unsaved edits, stale review/revision, explicit permission/authorization, approval requested/declined, and unpersisted/transient result.
- Running/streaming, waiting for user, interrupted, stopped/cancelled, resumable, failed, and long transcript/tree/report/evidence content.
- Agent configuration: empty registry and hook list, unsaved blank definition, invalid or incomplete schema, disabled definition, pinned revision, unavailable provider, import validation failure, scope isolation, and denied permissions.
- Hook execution: unmatched/skipped conditions, sequential and bounded parallel groups, timeout/retry, cancellation/resume, disabled hook, insufficient evidence, not applicable, invalid output, provider error, advisory result, blocking gate, and reasoned human override.
- Keyboard-only navigation, visible focus, labelled controls and status announcements, contrast-safe states, and narrow-window layout with access to essential session progress and controls.

All examples are synthetic and labelled “Sample”. Do not include credentials or private source/repository data.

# Provider-neutral agent harness

## Baseline audit: PR #212

PR [#212](https://github.com/Mikerad1/ui_testing_tool/pull/212) merged as `8286f17591c7edd0a67268f6eeec8b19953f2ce5`. It extended the existing direct-provider QA workflow with bounded Jira/Azure DevOps context, same-run clarification questions and answers, and Jira Test publication with an exact preview and durable at-most-once claims. It retained the existing QA generation, review, approval, execution, evidence, and reporting paths.

The PR did not add a development-agent session runtime or provider-neutral adapter. `src/agent/codex.ts` continues to manage portable skills; the `codex`, `copilot`, and `claude` names there identify skill-installation targets. PR #212 did not add a Forge app, transport, or configuration dependency.

The PR advanced the QA database through migrations 26 and 27. Migration 26 adds QA context receipts to existing runs (the table retains the historical name `qa_forge_context`); migration 27 adds durable Jira Test creation claims. Neither migration stores agent sessions. These migrations and their history stay intact. This harness adds no database migration. The existing `dev_history` contract remains a project/environment-scoped store for implementation reports, not provider-session storage.

## Harness contract

`src/agent/harness.ts` defines provider discovery and health, capabilities, session start/resume, streamed events, interaction responses, and stop/cancel operations. The initial planned integration IDs are Codex, Copilot, and Claude Code; this change registers no real provider adapter.

Provider-owned session and conversation IDs are opaque, serializable references. A contextual conversation records its primary parent and has its own conversation ID. Callers supply the currently selected project and role when resuming; the harness rejects mismatched references. It also requires streaming for sessions and resume support to resume a saved reference, and rejects contextual sessions unless the provider reports concurrent conversation support. Provider health distinguishes available, unavailable, and authentication-required states. Provider-facing inputs and references contain no credential fields.

The optional workspace binding carries the exact working directory and `read_only` or `read_write` access mode into provider start and resume calls. The harness checks `workspaceAccessModes` before invoking an adapter; a provider that cannot honor the requested mode is rejected before it starts. Dev defaults to read/write, and Test QA and Security QA default to read-only. Resume callers pass the binding returned when reopening the durable session worktree.

Stopping reports an interrupted session and whether its reference can be resumed. Cancelling reports a cancelled session and separately reports resumability. Approval and question responses are explicit typed operations; unsupported provider capabilities return a structured failure.

`FakeAgentProviderAdapter` supplies deterministic lifecycle, event, interaction, capability, and failure behavior for contract tests. It does not call a model or external service.

## Compatibility boundary

This contract does not change the existing standalone Test QA tools, CLI skill installation, or `dev_run_record`. Real Codex, Copilot, and Claude Code adapters remain in their provider tickets. The focused worktree recovery panel does not provide session grouping or side-chat presentation; those remain in the Sessions workbench ticket.

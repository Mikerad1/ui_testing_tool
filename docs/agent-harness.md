# Provider-neutral agent harness

## Baseline audit: PR #212

PR [#212](https://github.com/Mikerad1/ui_testing_tool/pull/212) merged as `8286f17591c7edd0a67268f6eeec8b19953f2ce5`. It extended the existing direct-provider QA workflow with bounded Jira/Azure DevOps context, same-run clarification questions and answers, and Jira Test publication with an exact preview and durable at-most-once claims. It retained the existing QA generation, review, approval, execution, evidence, and reporting paths.

The PR did not add a development-agent session runtime or provider-neutral adapter. `src/agent/codex.ts` continues to manage portable skills; the `codex`, `copilot`, and `claude` names there identify skill-installation targets. PR #212 did not add a Forge app, transport, or configuration dependency.

The PR advanced the QA database through migrations 26 and 27. Migration 26 adds QA context receipts to existing runs (the table retains the historical name `qa_forge_context`); migration 27 adds durable Jira Test creation claims. Neither migration stores agent sessions. These migrations and their history stay intact. This harness adds no database migration. The existing `dev_history` contract remains a project/environment-scoped store for implementation reports, not provider-session storage.

## Harness contract

`src/agent/harness.ts` defines provider discovery and health, capabilities, session start/resume, streamed events, interaction responses, and stop/cancel operations. The initial planned integration IDs are Codex, Copilot, and Claude Code. This change adds the Codex adapter; Copilot and Claude Code remain future provider tickets.

Provider-owned session and conversation IDs are opaque, serializable references. A contextual conversation records its primary parent and has its own conversation ID. Callers supply the currently selected project and role when resuming; the harness rejects mismatched references. It also requires streaming for sessions and resume support to resume a saved reference, and rejects contextual sessions unless the provider reports concurrent conversation support. Provider health distinguishes available, unavailable, and authentication-required states. Provider-facing inputs and references contain no credential fields.

The optional workspace binding carries the exact working directory and `read_only` or `read_write` access mode into provider start and resume calls. The harness checks `workspaceAccessModes` before invoking an adapter; a provider that cannot honor the requested mode is rejected before it starts. Dev defaults to read/write, and Test QA and Security QA default to read-only. Resume callers pass the binding returned when reopening the durable session worktree.

Stopping reports an interrupted session and whether its reference can be resumed. Cancelling reports a cancelled session and separately reports resumability. Approval and question responses are explicit typed operations; unsupported provider capabilities return a structured failure.

`CodexAgentProviderAdapter` uses the installed `codex app-server` over stdio JSON-RPC. It checks the installed CLI version and generates that version's app-server bindings in a temporary directory to discover the methods and sandbox modes it can support. It checks `account/read` without returning account details and uses the existing Codex CLI login. API-key and access-token environment variables are omitted from the spawned CLI processes.

Codex session references map the provider session ID to the native thread-tree session ID and the conversation ID to the native thread ID. Contextual conversations fork the parent thread. Starting and resuming send the allocated worktree path; resume compares Codex's returned working directory to the supplied worktree and fails on a mismatch. `read_only` maps to Codex's `read-only` sandbox and `read_write` maps to `workspace-write`; the adapter does not override the user's approval policy or request full host access. Command, file, and permission approval callbacks are one-time accept or decline decisions; accepted additional filesystem or network permissions use turn scope. Structured Codex questions retain their options and secret-input marker; neither question answers nor account data are logged or persisted by the adapter.

The provider reports only capabilities present in the installed CLI's generated protocol. Missing executables, older versions, authentication requirements, offline request failures, unsupported interactions, and malformed JSON-RPC responses become normalized harness results with safe actionable messages. Codex app-server is an experimental CLI interface; the adapter does not silently switch to another provider or to `codex exec`.

`FakeAgentProviderAdapter` supplies deterministic lifecycle, event, interaction, capability, and failure behavior for shared contract tests. It does not call a model or external service. `tests/agent.codex-provider.test.ts` uses a local JSON-RPC fixture for Codex-specific contract coverage; its live smoke test is gated by `UMB_CODEX_SMOKE=1` and uses an isolated temporary repository plus the user's existing login.

## Compatibility boundary

This harness integration does not change the existing standalone Test QA tools, CLI skill installation, or `dev_run_record`, and it adds no agent-session database migration. Session-reference persistence remains with the caller that owns the allocated worktree. Copilot and Claude Code adapters remain in their provider tickets. The focused worktree recovery panel does not provide session grouping or side-chat presentation; those remain in the Sessions workbench ticket.

# Lekola Studio sessions workbench

The Sessions page starts and recovers project runs in the existing session worktree manager. Every run records its project, role, group, provider reference, capability set, lifecycle state, allocated workspace path, base commit, and current worktree metadata. Session metadata is stored in the user's Studio state directory at `~/.umb/studio/sessions`, with a hashed project-keyed filename and restrictive local file mode where supported. It does not write session metadata into the repository.

## Workbench behavior

- Groups support nesting, rename, move, reorder, and delete. Deleting a group moves its sessions and child groups to its parent, so no session is removed.
- Search covers title, notes, provider, role, and state. Role, provider, and lifecycle filters can be combined with the group view.
- Dev, Test QA, and Security QA are recorded as separate roles. Dev worktrees use the existing writable policy; QA roles use the existing read-only policy.
- Codex is discovered through the installed app-server adapter. Copilot and Claude Code appear as unavailable until their own adapters are installed. Authentication-required or unsupported capabilities block the operation and remain visible in the UI.
- Resume uses the saved provider reference and reopens the same allocated worktree. A changed path or project/role mismatch fails closed. After a Studio restart, orphaned active records become recovery state rather than remaining falsely marked as running.
- Pause uses the provider's stop capability and is shown only when supported. Cancellation, message sending, approvals, questions, and resume are gated by the provider capability response. Approval decisions are one-time explicit actions.
- Up to 100 conversation and provider events per run are retained with that session record. Secret question answers are never copied into the event history. The conversation remains inside its session detail; the workbench does not create a separate side chat.

## API surface

Studio's authenticated same-origin API exposes provider discovery, project-scoped session snapshots and detail, session creation, group mutations, and session actions under `/studio/api/agent-providers`, `/studio/api/sessions`, and `/studio/api/session-groups`. Requests carry the selected project ID; worktree allocation and provider resume use the existing project and role checks.

## Verification

Run the focused store and Studio API lifecycle checks with:

```sh
node --import tsx --test tests/studio.sessions.store.test.ts tests/studio.sessions.api.test.ts tests/studio.sessions.ui.test.ts
```

Studio build and typecheck are available through `npm run studio:build` and `npm run studio:typecheck`. A live provider smoke check requires an existing authorized Codex CLI login and a separately created synthetic temporary repository; no credentials are copied or stored by Studio.


## Codex app-server lifecycle checks

The gated live smoke uses the existing Codex CLI sign-in in a separate temporary repository. Provider health reports CLI/protocol availability and recognized sign-in; only a completed model turn verifies inference. Cancellation waits for a pending approval event, then confirms the provider's terminal interruption before reporting success. The smoke cancels before approving the write and checks that no file was created. It uses no copied credentials and does not change Codex's global config.

Run the focused fixture coverage with:

```sh
node --import tsx --test tests/agent.codex-provider.test.ts
```

Codex pause and cancellation decisions use the native `thread/resume` status and turn list. A verified idle conversation can be paused or cancelled without inventing an active turn; missing or unknown native state fails closed and leaves the recorded session available for recovery.

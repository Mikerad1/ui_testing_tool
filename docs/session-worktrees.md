# Managed session worktrees

Each agent session receives a durable, project-scoped Git worktree record. Managed checkouts live under `~/.umb/worktrees/<project>/<repository>/<session>` and stay outside the configured user checkout. The record stores the project repository configuration revision, canonical checkout path, credential-free remote identity, base commit and branch, exact worktree path, role, workspace access mode, lease, and lifecycle state.

## Allocation rules

- Dev fetches the configured Development base branch into a temporary private ref, records that commit, and creates a unique `umb/session/<project-id>/<session-id>` branch and read/write worktree from it.
- Test QA and Security QA use their configured role repository's committed `HEAD` and create a detached read-only worktree. Local changes in that configured checkout are excluded and shown as a notice.
- If a QA role repository is not configured, the caller must explicitly select and approve a Dev session worktree. The service never redirects QA to Development on its own.
- Existing sessions keep their captured repository path, identity, configuration revision, and worktree when repository settings change.

## Recovery and cleanup

Reopen and reconcile use the recorded path and revision. Missing paths, repository identity changes, changed QA revisions or Dev branch names, Git worktree locks, and invalid registrations return actionable state and do not create replacements. A cleanup interruption remains `cleanup_pending`; reconciliation can finish a previously confirmed removal when Git has already removed the worktree registration and directory.

Cleanup always requires an explicit confirmation. For a dirty worktree, the confirmation includes a SHA-256 fingerprint of current Git status, tracked index entries and working file bytes, and untracked file bytes. If anything changes after review, cleanup returns the new snapshot and requires another review. Confirming dirty cleanup permanently removes those uncommitted changes. Without a matching confirmation, the worktree remains in place.

## Studio API

These same-origin API operations require an authenticated Studio session and a project ID:

- `GET /studio/api/worktrees?project_id=...` lists inspected records.
- `POST /studio/api/worktrees/allocate` accepts a UUID `session_id`, role, and optional explicit QA source session plus approval flag.
- `POST /studio/api/worktrees/reopen` validates and returns the exact workspace binding.
- `POST /studio/api/worktrees/reconcile` checks every recorded path and lifecycle state.
- `POST /studio/api/worktrees/cleanup` requires `confirmed: true`; dirty worktrees also require the current `dirty_fingerprint`.

The repository configuration surface shows each managed worktree's session, role, repository, base revision, branch, path, access mode, dirty state, and recovery state. Allocation and the full Sessions workbench are separate concerns.

## Validation

Focused tests cover per-project isolation, concurrent Dev sessions, configured QA snapshots, explicit QA source selection, exact-path reopen, identity and branch changes, Git locks, missing paths, dirty-state confirmation, interrupted cleanup recovery, API authentication and project scoping, and provider workspace access negotiation.

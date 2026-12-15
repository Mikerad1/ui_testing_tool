// Keep unconfigured steps at 30 seconds. Long steps still share a five-minute run budget.
export const DEFAULT_WORKFLOW_ACTION_TIMEOUT_MS = 30_000;
export const MAX_WORKFLOW_ACTION_TIMEOUT_MS = 300_000;
export const WORKFLOW_RUN_LIMIT_MS = 300_000;

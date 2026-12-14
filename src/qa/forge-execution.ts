import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config/config.js';
import type { Decision, QaProjectIdentity } from './contracts/index.js';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const ForgeExecutionApproval = z.object({
  scope: sha, target_hash: sha, attempt_number: z.number().int().positive(),
  approved_at: z.string().datetime(), expires_at: z.string().datetime(),
}).strict();
export type ForgeExecutionApprovalRecord = z.infer<typeof ForgeExecutionApproval>;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function forgeExecutionTarget(config: Config, project: QaProjectIdentity) {
  const environment = config.qa?.enabled && config.qa.execution.environments.find(env => env.id === project.environment_id);
  if (!environment || config.project.id !== project.project_id) return undefined;
  const target = new URL(environment.base_url);
  const app = new URL(config.project.base_url);
  const browser = config.browser.engine ?? 'chromium';
  if (!['http:', 'https:'].includes(target.protocol) || target.origin !== app.origin ||
    target.username || target.password || app.username || app.password) return undefined;
  return { environment: environment.id, classification: environment.classification, browser, origin: target.origin,
    hash: digest([project.project_id, project.environment_id, environment.base_url, config.project.base_url, environment.classification, browser]) };
}

export function forgeExecutionScope(project: QaProjectIdentity, runId: string, decision: { decision_id: Decision['decision_id']; scenario_set_revision: string; selected_scenario_ids: readonly string[] }, targetHash: string, attemptNumber: number) {
  return digest(['forge-execution-v1', project.project_id, project.environment_id, runId, decision.decision_id,
    decision.scenario_set_revision, [...decision.selected_scenario_ids].sort(), targetHash, attemptNumber]);
}

export function forgeExecutionCanRequest(status: string, lastAttempt?: string) {
  return (status === 'not_started' && !lastAttempt) ||
    (status === 'not_started' && lastAttempt === 'reconciled_retry') ||
    (status === lastAttempt && ['partial', 'blocked', 'cancelled'].includes(status));
}

export function hasForgeExecutionApproval(progress: Record<string, unknown>, scope: string, targetHash: string, attemptNumber: number, now: string) {
  const receipt = ForgeExecutionApproval.safeParse(progress.forge_execution_approval);
  return receipt.success && receipt.data.scope === scope && receipt.data.target_hash === targetHash &&
    receipt.data.attempt_number === attemptNumber && Date.parse(now) <= Date.parse(receipt.data.expires_at);
}

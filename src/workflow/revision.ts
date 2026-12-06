import { createHash } from 'node:crypto';
import { stableJson } from '../memory/content-fingerprint.js';
import type { Store } from '../memory/store.js';
import { parseStoredWorkflowDocument, type WorkflowDocument, type WorkflowStep } from './contract.js';

export function workflowStepHashes(workflow: WorkflowDocument): Record<string, string> {
  return Object.fromEntries(workflow.steps.map(step => [step.id, createHash('sha256').update(stableJson(step)).digest('hex')]));
}

function successors(workflow: WorkflowDocument, stepId: string): string[] {
  const step = workflow.steps.find(item => item.id === stepId);
  if (!step) return [];
  if (step.action === 'decision') return [step.on_true, step.on_false];
  if (step.action === 'choice') return [...step.branches.map(branch => branch.next), ...(step.fallback ? [step.fallback.next] : [])];
  if (step.next) return [step.next];
  if (workflow.control_flow) return [];
  const index = workflow.steps.indexOf(step);
  return index < workflow.steps.length - 1 ? [workflow.steps[index + 1]!.id] : [];
}
function reachable(workflow: WorkflowDocument, fromStepId: string, targetStepId: string): boolean {
  const byId = new Map(workflow.steps.map(step => [step.id, step]));
  const queue = successors(workflow, fromStepId), seen = new Set([fromStepId]);
  while (queue.length && seen.size <= 100) {
    const id = queue.shift()!;
    if (id === targetStepId) return true;
    if (seen.has(id) || !byId.has(id)) continue;
    seen.add(id); queue.push(...successors(workflow, id));
  }
  return false;
}

export type WorkflowRefreshResult = { accepted: true; run_id: string; checkpoint_step_id: string; published_revision: string; state: 'queued'; applied: false } | { accepted: false; reason: string; checkpoint_step_id?: string; pinned_revision?: string; published_revision?: string };

/** Stage an explicit update only when the running executor has yielded at a stable step boundary. */
export function requestWorkflowRefresh(store: Store, input: { runId: string; checkpointStepId: string; expectedRevision: string }): WorkflowRefreshResult {
  const state = store.getWorkflowRunState(input.runId);
  const report = store.getRunReport(input.runId) as any;
  if (!state || report?.run?.status !== 'running' || state.state === 'terminal') return { accepted: false, reason: 'run_not_active' };
  if (!['ready', 'executing'].includes(state.state)) return { accepted: false, reason: 'no_safe_checkpoint', ...(state.checkpointStepId ? { checkpoint_step_id: state.checkpointStepId } : {}), pinned_revision: state.revisionHash };
  if (state.state === 'ready' && input.checkpointStepId !== state.checkpointStepId) return { accepted: false, reason: 'checkpoint_mismatch', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash };
  const node = store.currentYamlWorkflow(state.workflowId) as any;
  const publishedRevision = store.workflowSnapshotHash(state.workflowId);
  if (!node || !publishedRevision) return { accepted: false, reason: 'published_workflow_unavailable', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash };
  if (input.expectedRevision !== publishedRevision) return { accepted: false, reason: 'revision_conflict', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  if (publishedRevision === state.revisionHash) return { accepted: false, reason: 'no_new_published_revision', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };

  let next: WorkflowDocument;
  let previous: WorkflowDocument;
  let oldHashes: Record<string, string>;
  let completed: string[];
  let pinnedFlows: Record<string, string>;
  try {
    next = parseStoredWorkflowDocument(JSON.parse(node.attributes_json));
    previous = parseStoredWorkflowDocument(JSON.parse(state.workflowJson));
    oldHashes = JSON.parse(state.stepHashesJson);
    completed = JSON.parse(state.completedStepsJson);
    pinnedFlows = JSON.parse(state.pinnedFlowRevisionsJson);
  } catch { return { accepted: false, reason: 'pinned_revision_unavailable', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision }; }
  if (next.id !== state.workflowId) return { accepted: false, reason: 'workflow_identity_changed', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  // A refresh may change future workflow steps, but cannot silently rewrite
  // the run's preflight, inputs, policy, variable contract, or outputs.
  for (const key of ['inputs', 'variables', 'requires', 'preconditions', 'start_screen', 'outputs'] as const) {
    if (stableJson((previous as any)[key] ?? null) !== stableJson((next as any)[key] ?? null)) return { accepted: false, reason: 'workflow_policy_changed', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  }
  const nextHashes = workflowStepHashes(next), nextById = new Map(next.steps.map(step => [step.id, step]));
  const inFlightStep = state.state === 'executing' && state.checkpointStepId ? previous.steps.find(step => step.id === state.checkpointStepId) : undefined;
  if (state.state === 'executing' && state.checkpointStepId && (!inFlightStep || inFlightStep.action !== state.checkpointAction || nextHashes[inFlightStep.id] !== oldHashes[inFlightStep.id])) return { accepted: false, reason: 'checkpoint_unmapped', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  const targetStep = nextById.get(input.checkpointStepId) as WorkflowStep | undefined;
  if (!targetStep || completed.includes(input.checkpointStepId) || (state.state === 'ready' && (!state.checkpointStepId || targetStep.id !== state.checkpointStepId))) return { accepted: false, reason: 'checkpoint_unmapped', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  for (const id of completed) {
    if (!nextById.has(id) || !oldHashes[id] || nextHashes[id] !== oldHashes[id]) return { accepted: false, reason: 'completed_step_changed', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  }
  if (completed.length) {
    for (let index = 0; index < completed.length - 1; index++) {
      if (!successors(next, completed[index]!).includes(completed[index + 1]!)) return { accepted: false, reason: 'completed_path_changed', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
    }
    const pathEnd = inFlightStep?.id ?? completed.at(-1)!;
    if (inFlightStep && completed.at(-1) !== inFlightStep.id && !successors(next, completed.at(-1)!).includes(inFlightStep.id)) return { accepted: false, reason: 'checkpoint_unmapped', checkpoint_step_id: input.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
    if (!successors(next, pathEnd).includes(input.checkpointStepId)) return { accepted: false, reason: 'checkpoint_unmapped', checkpoint_step_id: input.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  } else if (inFlightStep) {
    if (!reachable(previous, inFlightStep.id, input.checkpointStepId) || !reachable(next, inFlightStep.id, input.checkpointStepId)) return { accepted: false, reason: 'checkpoint_unmapped', checkpoint_step_id: input.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  } else if ((next.control_flow?.start ?? next.steps[0]?.id) !== input.checkpointStepId) {
    return { accepted: false, reason: 'checkpoint_unmapped', checkpoint_step_id: input.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  }
  for (const [flowId, revision] of Object.entries(pinnedFlows)) {
    if (flowId === state.workflowId) continue;
    const child = store.currentYamlWorkflow(flowId) as any;
    if (!child || child.content_hash !== revision) return { accepted: false, reason: 'subflow_revision_changed', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  }
  // New child workflows must not enter a live run without having been pinned
  // at start. Existing child workflows remain pinned to their original YAML.
  const referencedFlowIds = new Set(next.steps.filter(step => step.action === 'run_flow').map(step => (step as Extract<WorkflowStep, {action:'run_flow'}>).workflow_id));
  for (const flowId of referencedFlowIds) if (!pinnedFlows[flowId]) return { accepted: false, reason: 'new_subflow_not_pinned', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
  const accepted = store.queueWorkflowRunRefresh({ runId: input.runId, checkpointStepId: input.checkpointStepId, revisionHash: publishedRevision, workflowJson: JSON.stringify(next), stepHashes: nextHashes });
  return accepted
    ? { accepted: true, run_id: input.runId, checkpoint_step_id: input.checkpointStepId, published_revision: publishedRevision, state: 'queued', applied: false }
    : { accepted: false, reason: 'checkpoint_no_longer_safe', checkpoint_step_id: state.checkpointStepId, pinned_revision: state.revisionHash, published_revision: publishedRevision };
}

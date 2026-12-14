import { sanitizeDiagnosticText } from '../browser/diagnostics.js';
import { forgeExecutionCanRequest, forgeExecutionScope, hasForgeExecutionApproval, type forgeExecutionTarget } from '../qa/forge-execution.js';
import type { QaProjectIdentity } from '../qa/contracts/index.js';
import type { QaPersistence } from '../qa/persistence.js';
import type { StudioQaExecutionView } from './qa-process-contract.js';

export function studioQaExecutionView(store: QaPersistence, project: QaProjectIdentity, runId: string,
  target: ReturnType<typeof forgeExecutionTarget>, offset: number): StudioQaExecutionView | undefined {
  const { run, latest_decision: decision, execution_attempts } = store.getReportSnapshot(project, runId);
  if (!decision || decision.decision !== 'approve_and_execute' || decision.scenario_set_revision !== run.scenario_set_revision) return;
  const last = execution_attempts.at(-1);
  const attemptNumber = (last?.attempt_number ?? 0) + 1;
  const scope = target ? forgeExecutionScope(project, runId, decision, target.hash, attemptNumber) : undefined;
  const canRequest = !run.cancel_requested && forgeExecutionCanRequest(run.lifecycle.execution_status, last?.status);
  const permit = Boolean(canRequest && target && scope && hasForgeExecutionApproval(run.progress, scope, target.hash, attemptNumber, new Date().toISOString()));
  const selected = new Set(decision.selected_scenario_ids);
  const results = new Map(last?.results.map(result => [result.scenario_id, result]) ?? []);
  const { playwright } = last ?? {};
  const ongoing = last?.status === 'claimed';
  const outcomes = [...results.values()].filter(result => selected.has(result.scenario_id));
  const summary = { passed: outcomes.filter(r => r.outcome === 'passed').length, failed: outcomes.filter(r => r.outcome === 'failed').length,
    blocked: outcomes.filter(r => r.outcome === 'blocked').length,
    not_run: outcomes.filter(r => r.outcome === 'not_run').length,
    remaining: Math.max(0, selected.size - outcomes.length) };
  return {
    target: target ? { environment: target.environment, browser: target.browser, origin: target.origin, classification: target.classification } : null,
    ...(scope && canRequest ? { scope } : {}),
    can_request: Boolean(scope && canRequest && !permit), permit,
    ...(last ? { attempt: { id: last.attempt_id, number: last.attempt_number, status: last.status } } : {}),
    total: selected.size, offset, summary,
    scenarios: run.scenarios.filter(s => selected.has(s.scenario_id)).slice(offset, offset + 5).map(s => {
      const result = results.get(s.scenario_id);
      return { id: s.scenario_id, title: s.title, requirement_ids: [...s.requirement_ids],
        outcome: result?.outcome ?? (ongoing || !last ? 'queued' : 'not_run'),
        ...(result?.reason ? { reason: sanitizeDiagnosticText(result.reason, 400) } : {}),
        evidence: (result?.evidence_refs ?? []).filter(ref => ref.kind === 'run').slice(0, 10).map(ref => ({ run_id: ref.reference_id, validated_at: ref.validated_at })),
        files: playwright?.status === 'generated' ? playwright.files.filter(file => file.scenario_ids.includes(s.scenario_id))
          .map(file => ({ path: file.path, change: file.change, verification: playwright.verification })) : [],
      };
    }),
    ...(playwright?.status === 'skipped' ? { automation_skip_reason: playwright.reason } : {}),
  };
}

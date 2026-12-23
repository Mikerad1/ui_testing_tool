import { isSafeRecordedCss, safeRecordedDirectPath, safeRecordedBranchPath } from '../browser/operator-recorder.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { parseKnowledgeSource } from '../knowledge/source-format.js';
import { reconcile } from '../knowledge/reconcile.js';
import type { LearningWriter, NlpProcessor } from '../memory/learning-writer.js';
import { createLearningWriter } from '../memory/runtime.js';
import { Store } from '../memory/store.js';
import { NLP_PROTOCOL_VERSION } from '../memory/nlp-protocol.js';
import { workflowSchema, type WorkflowDocument } from '../workflow/contract.js';

export type WorkflowTestFile = { path: string; content: string };
export type WorkflowTestStepPreview = {
  flowId: string;
  flowName: string;
  stepId: string;
  label: string;
  action: string;
  target: string;
  detail?: string;
  requiresConfirmation: boolean;
  usesInput: boolean;
};
export type WorkflowTestReviewedStep = { flowId: string; stepId: string; action: string; signature: string };
export function workflowTestStepSignature(step: unknown): string {
  const normalize = (value: unknown): unknown => Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => [key, normalize(entry)])) : value;
  return JSON.stringify(normalize(step));
}

const sensitiveText = /(?:password|passcode|secret|token|credential|authorization|api.?key|private.?key|ssn|cvv|card.?number|account.?number)/i;
const opaqueText = /(?:[a-f\d]{24,}|[a-z0-9_-]{48,}|\d{6,})/i;
const safeText = (value: unknown, limit = 120): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || text.length > limit || sensitiveText.test(text) || opaqueText.test(text)) return undefined;
  return text;
};

function workflowDocuments(files: WorkflowTestFile[]): Map<string, WorkflowDocument> {
  const documents = new Map<string, WorkflowDocument>();
  for (const file of files) {
    if (!file.path.startsWith('knowledge/') || file.path.includes('\\') || file.path.split('/').includes('..')) continue;
    let raw: unknown;
    try { raw = parseKnowledgeSource(file.path, file.content); } catch { continue; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as { kind?: unknown }).kind !== 'workflow') continue;
    const workflow = workflowSchema.parse(raw);
    if (documents.has(workflow.id)) throw new Error('Draft contains duplicate workflow IDs.');
    documents.set(workflow.id, workflow);
  }
  return documents;
}

export function targetDescription(target: unknown): string {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return 'No target';
  const value = target as Record<string, any>;
  if (typeof value.screen === 'string' && typeof value.element === 'string') {
    return `${safeText(value.screen, 80) ?? 'Screen'} / ${safeText(value.element, 80) ?? 'control'}`;
  }
  const describeLocator = (locator: Record<string, any>): string => {
    if (locator.by === 'role') {
      const role = safeText(locator.role, 40) ?? 'control';
      const name = safeText(locator.name, 80);
      return `${role}${name ? ` named “${name}”` : ''}`;
    }
    if (locator.by === 'test_id') return `test ID${safeText(locator.value, 80) ? ` “${safeText(locator.value, 80)}”` : ''}`;
    if (locator.by === 'branch_scope') return `drawer group “${safeText(locator.value, 60) ?? 'verified group'}”`;
    if (locator.by === 'disclosure_parent') return `section expanded by “${safeText(locator.value, 60) ?? 'verified control'}”`;
    if (locator.by === 'heading_parent') return `section headed “${safeText(locator.value, 60) ?? 'verified heading'}”`;
    if (locator.by === 'css' && isSafeRecordedCss(locator.value)) return `named control ${locator.value}`;
    if (locator.by === 'id') return `section${safeText(locator.value, 80) ? ` "${safeText(locator.value, 80)}"` : ''}`;
    if (locator.by === 'label' || locator.by === 'placeholder') {
      const kind = locator.by === 'label' ? 'label' : 'placeholder';
      return `${kind}${safeText(locator.value, 80) ? ` “${safeText(locator.value, 80)}”` : ''}`;
    }
    if (locator.by === 'text') return `text${safeText(locator.value, 80) ? ` “${safeText(locator.value, 80)}”` : ''}`;
    return 'verified control';
  };
  let description = describeLocator(value);
  if (Array.isArray(value.scope) && value.scope.length) {
    const scopes = value.scope.slice(0, 4).map((scope: unknown) => scope && typeof scope === 'object' && !Array.isArray(scope) ? describeLocator(scope as Record<string, any>) : 'verified section');
    description += ` within ${scopes.join(' / ')}`;
  }
  if (value.direct_path) description += ' (exact structural path)';
  if (value.frame && typeof value.frame === 'object') {
    const frameName = safeText(value.frame.name, 80);
    const frameRoute = safeText(value.frame.route, 80);
    description += ` in ${frameName ? `frame “${frameName}”` : 'the verified frame'}${frameRoute ? ` at ${frameRoute}` : ''}`;
  }
  return description;
}

const actionName = (action: string) => action.replaceAll('_', ' ').replace(/^./, letter => letter.toUpperCase());
const needsStepConfirmation = (action: string) => !['assert', 'wait', 'decision'].includes(action);
const reviewedTarget = (target: unknown): boolean => {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
  const value = target as Record<string, any>;
  if ('screen' in value || !['role', 'test_id', 'label', 'placeholder', 'text', 'css'].includes(value.by) || value.by === 'css' && (typeof value.value !== 'string' || !isSafeRecordedCss(value.value,Boolean(value.scope?.length)))) return false;
  if (value.by === 'role' ? !safeText(value.role, 40) || !safeText(value.name, 80) : !safeText(value.value, 120)) return false;
  if (value.scope !== undefined && (!Array.isArray(value.scope) || value.scope.length > 4 || value.scope.some((scope: any) => !scope || typeof scope !== 'object' || Array.isArray(scope) || (scope.by === 'role' ? !safeText(scope.role, 40) || !safeText(scope.name, 80) : !['test_id','id','heading_parent','disclosure_parent','branch_scope'].includes(scope.by) || !safeText(scope.value, 80) || (scope.by==='branch_scope' && (!['heading','disclosure','text'].includes(scope.anchor)||!safeRecordedBranchPath(scope.path))))))) return false;
  if (value.direct_path !== undefined && (!safeRecordedDirectPath(value.direct_path) || !value.scope?.length || !['text','role'].includes(value.by))) return false;
  if (value.frame !== undefined && (!value.frame || typeof value.frame !== 'object' || !safeText(value.frame.route, 180) || (value.frame.name !== undefined && !safeText(value.frame.name, 80)))) return false;
  return true;
};
const stepDetail = (step: any): string | undefined => {
  if (step.action === 'navigate') { const route = safeText(step.path, 120); return route?.startsWith('/') && !route.startsWith('//') ? `Open ${route} on the approved project origin.` : undefined; }
  if (step.action === 'fill' && typeof step.value === 'string' && /^\$\{\{\s*variables\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}$/.test(step.value)) return 'Use the fixture value entered above.';
  if (step.action === 'click' && reviewedTarget(step.target)) return 'Activate this verified control once.';
  if (step.action === 'assert') {
    if (step.capture_as) return undefined;
    if (step.condition === 'text' || step.condition === 'value') { const expected = safeText(step.expected, 120); return expected ? `Expect ${step.match === 'exact' ? 'exact' : 'matching'} text “${expected}”.` : undefined; }
    if (step.condition === 'url_matches') { const expected = safeText(step.expected, 120); return expected ? `Expect the page URL to contain “${expected}”.` : undefined; }
    if (step.condition === 'count') return `Expect ${step.expected} matching controls.`;
    return `Verify the target is ${step.condition}.`;
  }
  if (step.action === 'wait') {
    if (step.condition === 'url') { const route = safeText(step.target, 120); return route ? `Wait for the approved page URL to contain “${route}”.` : undefined; }
    return reviewedTarget(step.target) ? `Wait until this control is ${step.condition}.` : undefined;
  }
  return undefined;
};
const fixedPlanFor = (root: WorkflowDocument, inputVariables: Set<string>): { plan: WorkflowTestReviewedStep[]; reason?: string } => {
  if (root.control_flow || root.start_screen || root.end_screen || root.preconditions?.length || Object.keys(root.outputs ?? {}).length) return { plan: [], reason: 'This flow includes a checkpoint, condition, output, or implicit screen check. Use confirmation before each action.' };
  if (Object.values(root.variables ?? {}).some(declaration => !('source' in declaration && declaration.source === 'flow'))) return { plan: [], reason: 'This flow uses a value that is resolved at run time. Use confirmation before each action.' };
  const plan: WorkflowTestReviewedStep[] = [];
  for (const step of root.steps as any[]) {
    let safe = false;
    if (step.action === 'navigate') safe = !!stepDetail(step);
    else if (step.action === 'click') safe = reviewedTarget(step.target);
    else if (step.action === 'fill') {
      const match = typeof step.value === 'string' ? /^\$\{\{\s*variables\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(step.value) : null;
      const name = match?.[1];
      safe = !!name && inputVariables.has(name) && root.inputs?.[name]?.required === true && reviewedTarget(step.target) && !!stepDetail(step);
    } else if (step.action === 'assert') {
      safe = !step.capture_as && ((step.condition === 'url_matches' && !!stepDetail(step)) || ('target' in step && reviewedTarget(step.target) && !!stepDetail(step)));
    } else if (step.action === 'wait') safe = !!stepDetail(step);
    if (!safe || step.next !== undefined) return { plan: [], reason: 'This flow contains a dynamic, unresolved, or unreviewable step. Use confirmation before each action.' };
    plan.push({ flowId: root.id, stepId: step.id, action: step.action, signature: workflowTestStepSignature(step) });
  }
  return { plan };
};

export function buildWorkflowTestPreview(files: WorkflowTestFile[], workflowId: string) {
  const documents = workflowDocuments(files), root = documents.get(workflowId);
  if (!root) throw new Error('The selected flow is not present in this draft revision.');
  const inputVariables = new Set(Object.entries(root.variables ?? {}).filter(([name, declaration]) => root.inputs?.[name] && 'source' in declaration && declaration.source === 'flow').map(([name]) => name));
  const fixedPlan = fixedPlanFor(root, inputVariables);
  const steps: WorkflowTestStepPreview[] = [];
  const append = (flow: WorkflowDocument, stack: string[]) => {
    if (stack.length > 8 || stack.includes(flow.id) || steps.length >= 300) return;
    for (const step of flow.steps) {
      if (steps.length >= 300) break;
      const label = safeText(step.label, 120) ?? actionName(step.action);
      const target = step.action === 'navigate' ? `project route ${safeText((step as any).path, 120) ?? 'on the selected origin'}` : step.action === 'wait' && typeof (step as any).target === 'string' ? `page URL containing ${safeText((step as any).target, 80) ?? 'the reviewed route'}` : targetDescription((step as any).target);
      steps.push({ flowId: flow.id, flowName: safeText(flow.name, 120) ?? 'Flow', stepId: step.id,
        label, action: actionName(step.action), target, ...(stepDetail(step) ? { detail: stepDetail(step) } : {}),
        requiresConfirmation: needsStepConfirmation(step.action), usesInput: typeof (step as any).value === 'string' && [...String((step as any).value).matchAll(/\$\{\{\s*variables\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].some(match => inputVariables.has(match[1]!)),
      });
      if (step.action === 'run_flow') {
        const child = documents.get(step.workflow_id);
        if (child) append(child, [...stack, flow.id]);
      }
    }
  };
  append(root, []);
  const inputs = Object.entries(root.inputs ?? {}).map(([name, input]) => ({
    name, label: actionName(name), required: input.required,
    sensitive: sensitiveText.test(name),
  }));
  return {
    workflowId: root.id,
    workflowName: safeText(root.name, 120) ?? 'Selected flow',
    requiredRole: root.requires?.role,
    requiredEnvironments: root.requires?.environment ?? [],
    steps,
    inputs,
    hasMutations: steps.some(step => step.requiresConfirmation),
    wholeRunAvailable: fixedPlan.plan.length === root.steps.length && !fixedPlan.reason,
    wholeRunReason: fixedPlan.reason,
    fixedPlan: fixedPlan.plan,
  };
}

function draftNlp(): NlpProcessor {
  const id = 'studio-draft-runner';
  return {
    async health() {
      return { version: NLP_PROTOCOL_VERSION, id, ok: true, op: 'health', health: {
        protocol: NLP_PROTOCOL_VERSION, python: 'in-memory', spacy: 'disabled', model: 'none', model_version: 'none', rules: 'none',
        patterns_schema_version: 1, patterns_digest: '0'.repeat(64), pattern_count: 0, patterns_ready: false, ready: true,
      } } as any;
    },
    async analyze() {
      return { version: NLP_PROTOCOL_VERSION, id, ok: true, op: 'analyze', normalized: 'studio draft test', tokens: [], entities: [], relations: [] } as any;
    },
  };
}

export async function createWorkflowTestStore(files: WorkflowTestFile[], projectId: string, memoryEnvironment: string, config: Config) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'umb-studio-flow-test-'));
  const knowledgeRoot = path.join(directory, 'knowledge');
  let store: Store | undefined, writer: LearningWriter | undefined;
  try {
    for (const file of files) {
      if (!file.path.startsWith('knowledge/') || file.path.includes('\\') || file.path.split('/').some(part => !part || part === '.' || part === '..')) continue;
      const relative = file.path.slice('knowledge/'.length);
      const destination = path.resolve(knowledgeRoot, ...relative.split('/'));
      if (!destination.startsWith(path.resolve(knowledgeRoot) + path.sep)) throw new Error('Draft knowledge path is outside the test snapshot.');
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, file.content, { encoding: 'utf8', mode: 0o600 });
    }
    store = new Store(':memory:', projectId, memoryEnvironment);
    const isolatedConfig: Config = { ...config, memory: { ...config.memory, database: ':memory:', environment: memoryEnvironment, persistent_learning_writes: true } };
    writer = createLearningWriter(store, isolatedConfig, { nlp: draftNlp() });
    await reconcile(knowledgeRoot, store, writer);
    return {
      store, knowledgeRoot,
      async cleanup() {
        try { await writer?.close(); } catch { /* cleanup continues */ }
        store?.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    try { await writer?.close(); } catch { /* cleanup continues */ }
    store?.close();
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export function safeWorkflowText(value: unknown): string | undefined { return safeText(value, 200); }
export function workflowTestActionRequiresConfirmation(action: string): boolean { return needsStepConfirmation(action); }

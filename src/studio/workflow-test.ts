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
  requiresConfirmation: boolean;
  usesInput: boolean;
};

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
  if (value.by === 'role') {
    const role = safeText(value.role, 40) ?? 'control';
    const name = safeText(value.name, 80);
    return `${role}${name ? ` named “${name}”` : ''}${Array.isArray(value.scope) && value.scope.length ? ' in its verified section' : ''}`;
  }
  if (value.by === 'test_id') return `Test ID${safeText(value.value, 80) ? ` “${safeText(value.value, 80)}”` : ''}`;
  if (value.by === 'label' || value.by === 'placeholder') {
    const kind = value.by === 'label' ? 'Label' : 'Placeholder';
    return `${kind}${safeText(value.value, 80) ? ` “${safeText(value.value, 80)}”` : ''}`;
  }
  if (value.by === 'text') return `Text target${safeText(value.value, 80) ? ` “${safeText(value.value, 80)}”` : ''}`;
  return value.by === 'css' ? 'Scoped CSS target' : 'Verified target';
}

const actionName = (action: string) => action.replaceAll('_', ' ').replace(/^./, letter => letter.toUpperCase());
const needsStepConfirmation = (action: string) => !['assert', 'wait', 'decision'].includes(action);

export function buildWorkflowTestPreview(files: WorkflowTestFile[], workflowId: string) {
  const documents = workflowDocuments(files), root = documents.get(workflowId);
  if (!root) throw new Error('The selected flow is not present in this draft revision.');
  const inputVariables = new Set(Object.entries(root.variables ?? {}).filter(([name, declaration]) => root.inputs?.[name] && 'source' in declaration && declaration.source === 'flow').map(([name]) => name));
  const steps: WorkflowTestStepPreview[] = [];
  const append = (flow: WorkflowDocument, stack: string[]) => {
    if (stack.length > 8 || stack.includes(flow.id) || steps.length >= 300) return;
    for (const step of flow.steps) {
      if (steps.length >= 300) break;
      const label = safeText(step.label, 120) ?? actionName(step.action);
      steps.push({ flowId: flow.id, flowName: safeText(flow.name, 120) ?? 'Flow', stepId: step.id,
        label, action: actionName(step.action), target: targetDescription((step as any).target),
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

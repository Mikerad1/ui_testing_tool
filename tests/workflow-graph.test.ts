import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { validateKnowledgeContents, KnowledgeContentValidationError } from '../src/knowledge/reconcile.js';
import { parseWorkflowDocument, workflowSchema, type WorkflowDocument } from '../src/workflow/contract.js';
import { runWorkflow } from '../src/workflow/runner.js';
import type { Store } from '../src/memory/store.js';
import type { BrowserController } from '../src/browser/controller.js';

const invoicePath = fileURLToPath(new URL('./fixtures/workflows/create-invoice.yaml', import.meta.url));
const paymentPath = fileURLToPath(new URL('./fixtures/workflows/record-payment.yaml', import.meta.url));
async function fixtureDocs() {
  return [
    { path: 'workflows/create-invoice.yaml', content: await readFile(invoicePath, 'utf8') },
    { path: 'workflows/record-payment.yaml', content: await readFile(paymentPath, 'utf8') },
  ];
}
async function parsedFixtures() {
  const docs = await fixtureDocs();
  return new Map(docs.map(entry => [parse(entry.content).id as string, parseWorkflowDocument(parse(entry.content))]));
}

test('Record Payment and Create Invoice fixtures validate typed return mapping and branch semantics', async () => {
  const docs = await fixtureDocs();
  assert.equal(await validateKnowledgeContents(docs), 2);
  const workflows = await parsedFixtures();
  const payment = workflows.get('record-payment')!;
  const choice = payment.steps.find(step => step.action === 'decision')! as any;
  assert.equal(choice.variable, 'invoiceId');
  assert.equal(choice.on_true, 'use-existing-invoice');
  assert.equal(choice.on_false, 'create-invoice');
  const call = payment.steps.find(step => step.action === 'run_flow')! as any;
  assert.equal(call.workflow_id, 'create-invoice');
  assert.equal(call.outputs.invoiceId, 'invoiceId');
  const invoice = workflows.get('create-invoice')!;
  assert.deepEqual(invoice.outputs, { invoiceId: { type: 'string', from_variable: 'invoiceId' } });
  assert.equal((invoice.steps[0] as any).capture_as, 'invoiceId');
});

test('rejects missing nested workflow refs, incompatible mappings, and recursive calls', async () => {
  const valid = await fixtureDocs();
  const root = parse(valid[1]!.content) as any;
  const child = parse(valid[0]!.content) as any;

  const missing = structuredClone(root); missing.steps.find((step: any) => step.action === 'run_flow').workflow_id = 'missing-flow';
  await assert.rejects(() => validateKnowledgeContents([{ path: 'workflows/create-invoice.yaml', content: JSON.stringify(child) }, { path: 'workflows/record-payment.yaml', content: JSON.stringify(missing) }]), (error: unknown) => error instanceof KnowledgeContentValidationError && error.code === 'invalid_reference');

  const requiredInputChild = structuredClone(child); requiredInputChild.inputs = { customer: { type: 'string', required: true } };
  await assert.rejects(() => validateKnowledgeContents([{ path: 'workflows/create-invoice.yaml', content: JSON.stringify(requiredInputChild) }, { path: 'workflows/record-payment.yaml', content: JSON.stringify(root) }]), (error: unknown) => error instanceof KnowledgeContentValidationError && error.code === 'invalid_reference');

  const recursive = structuredClone(root); recursive.steps.find((step: any) => step.action === 'run_flow').workflow_id = 'record-payment';
  assert.equal(workflowSchema.safeParse(recursive).success, true);
  await assert.rejects(() => validateKnowledgeContents([{ path: 'workflows/create-invoice.yaml', content: JSON.stringify(child) }, { path: 'workflows/record-payment.yaml', content: JSON.stringify(recursive) }]), (error: unknown) => error instanceof KnowledgeContentValidationError && error.code === 'invalid_reference');

  const cycle = structuredClone(root); cycle.steps.find((step: any) => step.id === 'submit-payment').next = 'invoice-choice';
  assert.equal(workflowSchema.safeParse(cycle).success, false);
});

function fakeRunner(workflows: Map<string, WorkflowDocument>) {
  const nodes = new Map([...workflows].map(([id, doc]) => [id, { id: `node-${id}`, origin: 'yaml', attributes_json: JSON.stringify(doc) }]));
  const attempts: Array<Record<string, unknown>> = [], values: Array<Record<string, unknown>> = [], actions: Array<Record<string, unknown>> = [];
  let sequence = 0;
  const store = {
    currentYamlWorkflow: (id: string) => nodes.get(id),
    workflowSnapshotHash: (id: string) => nodes.has(id) ? `hash-${id}` : undefined,
    createRun: () => 'run-graph',
    createWorkflowStepAttempt: (value: Record<string, unknown>) => { attempts.push({ ...value }); },
    finishWorkflowStepAttempt: (value: Record<string, unknown>) => { const index = attempts.findLastIndex(item => item.stepId === value.stepId && item.attempt === value.attempt); if (index >= 0) attempts[index] = { ...attempts[index], ...value }; },
    getRunReport: () => ({ stepAttempts: attempts }),
    updateRunEnvironment: (_id: string, env: Record<string, unknown>) => { values.push(env); },
    addEvidence: () => undefined,
    finishRun: () => undefined,
  } as unknown as Store;
  const browser = {
    revision: 5,
    page: { url: () => 'http://localhost/payments' },
    consoleErrorCount: () => 0,
    setActionTimeout: () => undefined,
    navigate: async () => undefined,
    scroll: async () => undefined,
    waitFor: async () => undefined,
    assertCondition: async (condition: string) => condition === 'text'
      ? { passed: true, observedCount: 1, observedValue: 'INV-42' }
      : { passed: true, observedCount: 1 },
    act: async (action: string, target: unknown, value?: string) => { actions.push({ action, target, value, order: ++sequence }); },
    type: async (target: unknown, value: string) => { actions.push({ action: 'type', target, value, order: ++sequence }); },
    actionSequence: () => [],
  } as unknown as BrowserController;
  return { store, browser, attempts, values, actions };
}

test('runner reuses a supplied invoice and only takes the create-invoice branch when absent', async () => {
  const workflows = await parsedFixtures();
  const withExisting = fakeRunner(workflows);
  const reused = await runWorkflow({ store: withExisting.store, browser: withExisting.browser, session: { id: 's1', closed: false }, workflowId: 'record-payment', inputs: { invoiceId: 'INV-100' }, expectedRevision: 5, authorize: async () => undefined });
  assert.equal(reused.status, 'passed');
  assert.deepEqual(withExisting.actions.map(item => item.action), ['fill', 'click']);
  assert.equal(withExisting.actions[0]?.value, 'INV-100');
  assert(!JSON.stringify(reused).includes('INV-100'));
  assert(!JSON.stringify(withExisting.values).includes('INV-100'));
  assert.deepEqual((reused.step_attempts as any[]).slice(0, 4).map(item => item.stepId), ['__preflight__', 'invoice-choice', 'use-existing-invoice', 'submit-payment']);

  const withoutExisting = fakeRunner(workflows);
  const created = await runWorkflow({ store: withoutExisting.store, browser: withoutExisting.browser, session: { id: 's2', closed: false }, workflowId: 'record-payment', expectedRevision: 5, authorize: async () => undefined });
  assert.equal(created.status, 'passed', JSON.stringify(created));
  assert.deepEqual(withoutExisting.actions.map(item => item.action), ['fill', 'click']);
  assert.equal(withoutExisting.actions[0]?.value, 'INV-42');
  assert(!JSON.stringify(created).includes('INV-42'));
  assert(!JSON.stringify(withoutExisting.values).includes('INV-42'));
  assert((created.step_attempts as any[]).some(item => item.stepId.startsWith('sub_') && item.stepId.endsWith('_capture-invoice-number')));
  assert((created.step_attempts as any[]).some(item => item.stepId === 'create-invoice' && item.action === 'run_flow'));
});

test('repeated subflow calls have distinct bounded report IDs while legacy root IDs stay stable', async () => {
  const workflows = await parsedFixtures();
  const parent = parseWorkflowDocument({
    schema_version: 1, kind: 'workflow', id: 'repeat-parent', name: 'Repeat invoice creation',
    variables: { firstId: { source: 'flow', type: 'string' }, secondId: { source: 'flow', type: 'string' } },
    steps: [
      { id: 'call-one', action: 'run_flow', workflow_id: 'create-invoice', inputs: {}, outputs: { invoiceId: 'firstId' } },
      { id: 'call-two', action: 'run_flow', workflow_id: 'create-invoice', inputs: {}, outputs: { invoiceId: 'secondId' } },
    ],
  });
  workflows.set(parent.id, parent);
  const setup = fakeRunner(workflows);
  const result = await runWorkflow({ store: setup.store, browser: setup.browser, session: { id: 's3', closed: false }, workflowId: parent.id, expectedRevision: 5, authorize: async () => undefined });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  const rows = result.step_attempts as any[];
  const childSteps = rows.filter(item => item.stepId.endsWith('_capture-invoice-number'));
  assert.equal(childSteps.length, 2);
  assert.notEqual(childSteps[0]?.stepId, childSteps[1]?.stepId, 'the same child called at different sites is namespaced by its call path');
  assert.deepEqual(rows.filter(item => item.stepId === 'call-one' || item.stepId === 'call-two').map(item => item.stepId), ['call-one', 'call-two']);
  assert(rows.every(item => item.stepId.length <= 100 && item.ordinal >= 0 && item.ordinal <= 101));
});

test('nested attempt reports stop at the store limit without truncating legacy root IDs', async () => {
  const child = parseWorkflowDocument({
    schema_version: 1, kind: 'workflow', id: 'two-check-child', name: 'Two checks',
    steps: [
      { id: 'check-one', action: 'assert', condition: 'visible', target: { by: 'test_id', value: 'one' } },
      { id: 'check-two', action: 'assert', condition: 'visible', target: { by: 'test_id', value: 'two' } },
    ],
  });
  const parent = parseWorkflowDocument({
    schema_version: 1, kind: 'workflow', id: 'bounded-parent', name: 'Bounded calls',
    steps: Array.from({ length: 100 }, (_, index) => ({ id: `call-${index}`, action: 'run_flow', workflow_id: child.id, inputs: {}, outputs: {} })),
  });
  const setup = fakeRunner(new Map([[parent.id, parent], [child.id, child]]));
  const result = await runWorkflow({ store: setup.store, browser: setup.browser, session: { id: 's4', closed: false }, workflowId: parent.id, expectedRevision: 5, authorize: async () => undefined });
  assert.equal(result.errorCode, 'timeout');
  const rows = result.step_attempts as any[];
  assert.equal(rows.length, 302);
  assert(rows.some(item => item.stepId === 'call-0'));
  assert(rows.every(item => item.stepId.length <= 100 && item.ordinal >= 0 && item.ordinal <= 101));
});

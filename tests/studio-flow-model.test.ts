import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { automaticLayout, changeWorkflowAction, dumpWorkflow, flowEdges, readLayout, readWorkflowFiles, replaceFixedSelectWithChoice, writeLayout, type WorkflowDoc } from '../studio/src/flow-model.js';
import { parseWorkflowDocument } from '../src/workflow/contract.js';

const document: WorkflowDoc = {
  schema_version: 1, kind: 'workflow', id: 'record-payment', name: 'Record payment',
  private_metadata: { owner: 'team' },
  control_flow: { start: 'choose' },
  steps: [
    { id: 'choose', action: 'decision', variable: 'invoiceId', operator: 'present', on_true: 'reuse', on_false: 'create' },
    { id: 'reuse', action: 'fill', target: { by: 'test_id', value: 'invoice-id' }, value: '${{ variables.invoiceId }}', next: 'submit' },
    { id: 'create', action: 'run_flow', workflow_id: 'create-invoice', inputs: {}, outputs: { invoiceId: 'invoiceId' }, next: 'submit' },
    { id: 'submit', action: 'click', target: { by: 'role', role: 'button', name: 'Submit' } },
  ],
};

test('canonical YAML round-trip preserves execution semantics and unsupported metadata', () => {
  const read = readWorkflowFiles([{ path: 'knowledge/record-payment.yaml', content: dumpWorkflow(document) }]);
  assert.equal(read.length, 1);
  const roundTrip = parse(dumpWorkflow(read[0]!.doc)) as any;
  assert.deepEqual(roundTrip.private_metadata, { owner: 'team' });
  assert.deepEqual(roundTrip.steps, document.steps);
  assert.deepEqual(roundTrip.control_flow, document.control_flow);
});

test('diagram branches are derived from workflow semantics and layout remains independent metadata', () => {
  const edges = flowEdges(document);
  assert.deepEqual(edges, [
    { from: 'choose', to: 'reuse', label: 'Yes' }, { from: 'choose', to: 'create', label: 'No' },
    { from: 'reuse', to: 'submit' }, { from: 'create', to: 'submit' },
  ]);
  const automatic = automaticLayout(document);
  assert.equal(automatic.choose?.x, 64); assert.equal(automatic.reuse?.x, 394); assert.equal(automatic.create?.x, 394);
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const entries = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => entries.set(key, value) } });
  try {
    const positions = { choose: { x: 900, y: 240 } };
    writeLayout('project-a', document.id, positions);
    const restored = readLayout('project-a', document.id, document);
    assert.deepEqual(restored.choose, positions.choose);
    assert.deepEqual(document.steps, (parse(dumpWorkflow(document)) as any).steps, 'moving a canvas node never changes the YAML execution graph');
    assert.equal([...entries.keys()][0], 'umb-studio-flow-layout:project-a:record-payment');
  } finally {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else delete (globalThis as any).localStorage;
  }
});

test('guided action changes preserve unsupported extension fields instead of silently dropping them', () => {
  const step = { id: 'fill-total', label: 'Fill total', action: 'fill', target: { by: 'label', value: 'Total' }, value: '100', timeout_ms: 9000, private_extension: { owner: 'team' } };
  changeWorkflowAction(step, 'click');
  assert.equal(step.action, 'click');
  assert.deepEqual(step.target, { by: 'label', value: 'Button' });
  assert.equal(step.value, undefined);
  assert.equal(step.id, 'fill-total');
  assert.equal(step.timeout_ms, 9000);
  assert.deepEqual(step.private_extension, { owner: 'team' });
});

test('replacing a recorded select discards its fixed value and leaves one shared prefix and continuation',()=>{
  const value='recorded-selection-must-not-survive';
  const doc:WorkflowDoc={schema_version:1,kind:'workflow',id:'invoice',name:'Invoice',steps:[
    {id:'shared-prefix',action:'click',target:{by:'test_id',value:'prepare'},next:'recorded-choice'},
    {id:'recorded-choice',action:'select',target:{by:'test_id',value:'invoice-type'},value,next:'submit-invoice'},
    {id:'submit-invoice',action:'click',target:{by:'test_id',value:'submit'}},
  ]};
  assert.equal(replaceFixedSelectWithChoice(doc,'recorded-choice'),true);
  const choice=doc.steps.find(step=>step.id==='recorded-choice') as any;
  assert.equal(choice.action,'choice');assert.equal('value'in choice,false);assert.equal('next'in choice,false);
  assert.equal(doc.steps.filter(step=>step.action==='select').length,0);
  assert.equal(JSON.stringify(doc).includes(value),false,'recorded selection value is removed from canonical YAML');
  assert.equal(doc.steps.filter(step=>step.id==='shared-prefix').length,1);
  assert.equal(doc.steps.filter(step=>step.id==='submit-invoice').length,1,'the shared continuation is retained only once');
  choice.branches[0].match={value:'credit'};choice.branches[0].label='Credit invoice';choice.branches[1].match={value:'debit'};choice.branches[1].label='Debit invoice';
  assert.equal(parseWorkflowDocument(doc).steps.find(step=>step.id==='recorded-choice')?.action,'choice');
  assert.deepEqual(flowEdges(doc).filter(edge=>edge.from==='recorded-choice'),[
    {from:'recorded-choice',to:'submit-invoice',label:'Credit invoice'},
    {from:'recorded-choice',to:'submit-invoice',label:'Debit invoice'},
  ]);
});

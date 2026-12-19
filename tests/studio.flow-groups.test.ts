import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse, stringify } from 'yaml';
import {
  FLOW_GROUPS_PATH, MAX_GROUP_BUNDLE_BYTES, addFlowGroup, assignFlowGroup, emptyFlowGroups,
  groupTree, removeFlowGroup, updateFlowGroup, validateFlowGroups,
} from '../src/knowledge/flow-groups.js';
import { buildFlowBundle, buildFlowGroupBundle, importFlowBundle, previewFlowBundle } from '../src/studio/flow-bundles.js';
import { KnowledgeContentValidationError, validateKnowledgeContents } from '../src/knowledge/reconcile.js';

const file = (path: string, content: string) => ({ path, content, is_draft: false });
const snapshot = (files: ReturnType<typeof file>[]) => ({ files });
const groupFile = (data: unknown) => file(FLOW_GROUPS_PATH, stringify(data));
const workflow = (id: string, steps: unknown[] = []) => ({ schema_version: 1, kind: 'workflow', id, name: id, steps });
const workflowFile = (id: string, steps: unknown[] = []) => file(`knowledge/workflows/${id}.json`, JSON.stringify(workflow(id, steps)));

test('groups support nesting, moves, deletion promotion and validation', () => {
  let groups = addFlowGroup(emptyFlowGroups(), 'root', 'Root', null);
  groups = addFlowGroup(groups, 'child', 'Child', 'root');
  groups = addFlowGroup(groups, 'grandchild', 'Other', 'child');
  groups = addFlowGroup(groups, 'sibling', 'Other', 'root');
  groups = assignFlowGroup(assignFlowGroup(groups, 'main', 'child'), 'other', 'grandchild');
  assert.deepEqual(groupTree(groups, 'root').map(g => g.id), ['root', 'child', 'sibling', 'grandchild']);
  assert.throws(() => updateFlowGroup(groups, 'root', { parent_id: 'grandchild' }), /contain itself/);
  assert.throws(() => addFlowGroup(groups, 'duplicate', 'cHiLd', 'root'), /already exists/);
  groups = removeFlowGroup(groups, 'child');
  assert.equal(groups.groups.find(g => g.id === 'grandchild')?.parent_id, 'root');
  assert.equal(groups.groups.find(g => g.id === 'grandchild')?.name, 'Other (2)');
  assert.deepEqual(groups.memberships, { main: 'root', other: 'grandchild' });
  groups = removeFlowGroup(groups, 'root');
  assert.deepEqual(groups.memberships, { other: 'grandchild' });
  assert(groups.groups.every(g => g.parent_id === null));
  assert.throws(() => validateFlowGroups(groups, new Set()), /Invalid flow group assignment/);
});

test('group export includes nested flows, transitive dependencies and screen navigation', async () => {
  const payment = parse(await readFile('tests/fixtures/workflows/record-payment.yaml', 'utf8')) as any;
  const invoice = await readFile('tests/fixtures/workflows/create-invoice.yaml', 'utf8');
  payment.steps.find((step: any) => step.id === 'use-existing-invoice').target = { screen: 'billing', element: 'total' };
  const billing = { schema_version: 1, kind: 'screen', id: 'billing', name: 'Billing', landmarks: [{ locator: { by: 'test_id', value: 'billing-title' } }], elements: [{ id: 'total', locator: { by: 'test_id', value: 'total' } }], actions: [{ id: 'details', element: 'total', effect: { navigates_to: 'details' } }] };
  const details = { schema_version: 1, kind: 'screen', id: 'details', name: 'Details', elements: [] };
  let groups = addFlowGroup(emptyFlowGroups(), 'suite', 'Suite', null);
  groups = addFlowGroup(groups, 'payments', 'Payments', 'suite');
  groups = assignFlowGroup(groups, 'record-payment', 'payments');
  const source = snapshot([groupFile(groups), file('knowledge/workflows/record-payment.yaml', stringify(payment)), file('knowledge/workflows/create-invoice.yaml', invoice), file('knowledge/billing.yaml', stringify(billing)), file('knowledge/details.yaml', stringify(details))]);
  const bundle = buildFlowGroupBundle(source, 'suite');
  assert.deepEqual(bundle.group.groups.map(g => g.id), ['suite', 'payments']);
  assert.deepEqual(bundle.group.memberships, { 'record-payment': 'payments' });
  assert.deepEqual(bundle.workflows.map(f => f.id), ['create-invoice', 'record-payment']);
  assert.deepEqual(bundle.screens.map(s => s.id), ['billing', 'details']);
  assert.deepEqual(bundle.screens[0]?.document['landmarks'], billing.landmarks);
  assert.equal(previewFlowBundle(snapshot([]), bundle).valid, true);
  const imported = importFlowBundle(snapshot([]), bundle, {});
  const restored = validateFlowGroups(parse(imported.changes.find(c => c.path === FLOW_GROUPS_PATH)!.content));
  assert.deepEqual(restored, groups);
  assert.equal(imported.changes.length, 5);
  assert.equal(buildFlowBundle(source, 'record-payment').format, 'umb-flow-bundle');
  assert.equal(previewFlowBundle(snapshot([]), { ...bundle, screens: bundle.screens.slice(0, 1) }).valid, false, 'unreported screen navigation is rejected');
  assert.equal(previewFlowBundle(snapshot([]), { ...bundle, workflows: [...bundle.workflows, { id: 'unrelated', document: workflow('unrelated') }] }).valid, false, 'unrelated flows are rejected');
});

test('group and flow placement conflicts require explicit choices', () => {
  let incoming = addFlowGroup(emptyFlowGroups(), 'suite', 'Suite', null);
  incoming = addFlowGroup(incoming, 'child', 'Child', 'suite');
  incoming = assignFlowGroup(incoming, 'main', 'child');
  const bundle = buildFlowGroupBundle(snapshot([groupFile(incoming), workflowFile('main')]), 'suite');
  let local = addFlowGroup(emptyFlowGroups(), 'local-suite', 'Suite', null);
  local = addFlowGroup(local, 'other', 'Other', null);
  local = assignFlowGroup(local, 'main', 'other');
  const destination = snapshot([groupFile(local), workflowFile('main')]);
  const preview = previewFlowBundle(destination, bundle);
  assert(preview.items.some(i => i.kind === 'group' && i.id === 'suite' && i.status === 'conflict'));
  assert.throws(() => importFlowBundle(destination, bundle, {}), /Choose how to import group/);
  assert.throws(() => importFlowBundle(destination, bundle, { 'group:suite': { strategy: 'merge' } }), /group placement/);
  const plan = importFlowBundle(destination, bundle, { 'group:suite': { strategy: 'merge' }, 'membership:main': { strategy: 'move' } });
  const merged = validateFlowGroups(parse(plan.changes.find(c => c.path === FLOW_GROUPS_PATH)!.content));
  assert.equal(merged.groups.find(g => g.id === 'child')?.parent_id, 'local-suite');
  assert.equal(merged.memberships.main, 'child');
  const copied = importFlowBundle(destination, bundle, { 'group:suite': { strategy: 'copy' }, 'membership:main': { strategy: 'keep' } });
  const separate = validateFlowGroups(parse(copied.changes.find(c => c.path === FLOW_GROUPS_PATH)!.content));
  assert(separate.groups.some(g => g.name === 'Suite (2)' && g.parent_id === null));
  assert.equal(separate.memberships.main, 'other');
  const renamed = addFlowGroup(emptyFlowGroups(), 'suite', 'Locally renamed', null);
  const renamedDestination = snapshot([groupFile(renamed)]);
  assert(previewFlowBundle(renamedDestination, bundle).items.some(i => i.kind === 'group' && i.id === 'suite' && i.status === 'conflict'));
  assert.throws(() => importFlowBundle(renamedDestination, bundle, {}), /Choose how to import group/);
  const copiedFlow = importFlowBundle(snapshot([groupFile(local), file('knowledge/workflows/main.json', JSON.stringify({ ...workflow('main'), name: 'Local' }))]), bundle, {
    'group:suite': { strategy: 'merge' }, 'workflow:main': { strategy: 'copy', id: 'main-copy' },
  });
  const copiedGroups = validateFlowGroups(parse(copiedFlow.changes.find(c => c.path === FLOW_GROUPS_PATH)!.content));
  assert.equal(copiedGroups.memberships['main-copy'], 'child');
  assert.equal(copiedGroups.memberships.main, 'other');
});

test('empty groups round trip and distinct groups cannot merge into the same local group', () => {
  let incoming = addFlowGroup(emptyFlowGroups(), 'suite', 'Suite', null);
  incoming = addFlowGroup(incoming, 'local-suite', 'Child', 'suite');
  const bundle = buildFlowGroupBundle(snapshot([groupFile(incoming)]), 'suite');
  const initial = importFlowBundle(snapshot([]), bundle, {});
  assert.deepEqual(validateFlowGroups(parse(initial.changes[0]!.content)), incoming);
  const destination = snapshot([groupFile(addFlowGroup(emptyFlowGroups(), 'local-suite', 'Suite', null))]);
  const child = previewFlowBundle(destination, bundle, { 'group:suite': { strategy: 'merge' } }).items.find(i => i.kind === 'group' && i.id === 'local-suite');
  assert.deepEqual(child?.actions, ['copy']);
  assert.throws(() => importFlowBundle(destination, bundle, { 'group:suite': { strategy: 'merge' }, 'group:local-suite': { strategy: 'merge' } }), /Choose how to import group/);
});

test('screen identifiers that match object properties remain valid dependencies', () => {
  let groups = addFlowGroup(emptyFlowGroups(), 'root', 'Root', null);
  groups = assignFlowGroup(groups, 'main', 'root');
  const bundle = buildFlowGroupBundle(snapshot([groupFile(groups), workflowFile('main', [{ id: 'check', action: 'assert', target: { screen: 'constructor', element: 'total' } }])]), 'root');
  assert.deepEqual(bundle.missing_elements['constructor'], ['total']);
  assert.equal(previewFlowBundle(snapshot([]), bundle).valid, true);
  const withoutElements = { ...bundle, missing_elements: {} };
  assert.equal(previewFlowBundle(snapshot([]), withoutElements).valid, false);
});

test('large group bundles use group limits while legacy bundles retain their limits', () => {
  let groups = addFlowGroup(emptyFlowGroups(), 'root', 'Root', null);
  groups = { ...groups, memberships: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`flow-${i}`, 'root'])) };
  const files = Array.from({ length: 1000 }, (_, i) => workflowFile(`flow-${i}`));
  const bundle = buildFlowGroupBundle(snapshot([groupFile(groups), ...files]), 'root');
  assert.equal(bundle.workflows.length, 1000);
  assert.equal(previewFlowBundle(snapshot([]), bundle).valid, true);
  const over = { ...groups, memberships: { ...groups.memberships, extra: 'root' } };
  assert.throws(() => buildFlowGroupBundle(snapshot([groupFile(over), ...files, workflowFile('extra')]), 'root'), /1,000-flow/);
  const tooLarge = { ...bundle, workflows: [{ id: 'flow-0', document: { ...workflow('flow-0'), description: 'word '.repeat(Math.ceil(MAX_GROUP_BUNDLE_BYTES / 5)) } }] };
  assert.equal(previewFlowBundle(snapshot([]), tooLarge).valid, false);
  const legacy = { format: 'umb-flow-bundle', version: 1, root_workflow_id: 'flow-0', workflows: bundle.workflows, screens: [], missing_screens: [], missing_elements: {} };
  assert.equal(previewFlowBundle(snapshot([]), legacy).valid, false);
});

test('group bundles support 2,048 transitively linked screens', () => {
  const screens = Array.from({ length: 2048 }, (_, i) => ({
    id: `screen-${i}`,
    document: { schema_version: 1, kind: 'screen', id: `screen-${i}`, name: `Screen ${i}`, elements: [],
      ...(i < 2047 ? { actions: [{ id: 'next', element: 'next', effect: { navigates_to: `screen-${i + 1}` } }] } : {}) },
  }));
  const bundle = { format: 'umb-flow-group-bundle', version: 1, group: { root_group_id: 'root', groups: [{ id: 'root', name: 'Root', parent_id: null }], memberships: { main: 'root' } },
    workflows: [{ id: 'main', document: { ...workflow('main'), start_screen: 'screen-0' } }], screens, missing_screens: [], missing_elements: {} };
  assert.equal(previewFlowBundle(snapshot([]), bundle).valid, true);
  assert.equal(previewFlowBundle(snapshot([]), { ...bundle, screens: [...screens, { id: 'extra', document: { schema_version: 1, kind: 'screen', id: 'extra', name: 'Extra' } }] }).valid, false);
});

test('knowledge validation checks group references without treating metadata as a workflow', async () => {
  let groups = addFlowGroup(emptyFlowGroups(), 'root', 'Root', null);
  groups = assignFlowGroup(groups, 'main', 'root');
  const flow = workflowFile('main', [{ id: 'open', action: 'navigate', path: '/' }]);
  const contents = [groupFile(groups), flow].map(f => ({ path: f.path.slice('knowledge/'.length), content: f.content }));
  assert.equal(await validateKnowledgeContents(contents), 1);
  await assert.rejects(() => validateKnowledgeContents(contents.slice(0, 1)), (error: unknown) =>
    error instanceof KnowledgeContentValidationError && error.code === 'invalid_reference' && error.sourcePath === 'flow-groups.yaml');
});

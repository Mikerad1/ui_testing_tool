import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDraftChanges, findKnowledgeReferences, rewriteKnowledgeReferences, type KnowledgeRecord } from '../studio/src/knowledge-model.js';

const record = (path: string, kind: string, id: string, extra: Record<string, unknown> = {}): KnowledgeRecord => ({
  path, isDraft: false, doc: { schema_version: 1, kind, id, name: id, ...extra },
});

test('typed rename impact rewrites only declared screen, role, and local element references', () => {
  const records = [
    record('knowledge/app.yaml', 'application', 'app', { start_screen: 'screen:home', route_patterns: [{ path: '/home', screen: 'home' }] }),
    record('knowledge/home.yaml', 'screen', 'home', { elements: [{ id: 'submit', locator: { by: 'test_id', value: 'submit' } }], actions: [{ id: 'save', element: 'submit', effect: { navigates_to: 'next' } }] }),
    record('knowledge/flow.yaml', 'workflow', 'flow', { requires: { role: 'member' }, start_screen: 'screen:home', steps: [{ id: 'submit', action: 'click', target: { screen: 'screen:home', element: 'submit' }, note: 'home submit stays in prose' }] }),
    record('knowledge/nav.yaml', 'navigation_rules', 'nav', { rules: [{ id: 'go', from: 'home', to: 'next', via: { action: 'navigate' }, preconditions: [{ note: 'home is not a typed reference' }] }] }),
  ];

  const screenRefs = findKnowledgeReferences(records, 'screen', 'home');
  assert.deepEqual(screenRefs.map(ref => `${ref.path}:${ref.field}`).sort(), [
    'knowledge/app.yaml:route_patterns[0].screen',
    'knowledge/app.yaml:start_screen',
    'knowledge/flow.yaml:start_screen',
    'knowledge/flow.yaml:steps[0].target.screen',
    'knowledge/nav.yaml:rules[0].from',
  ]);
  const renamedScreen = rewriteKnowledgeReferences(records, 'screen', 'home', 'dashboard');
  assert.match(renamedScreen.get('knowledge/app.yaml')!, /start_screen: screen:dashboard/);
  assert.match(renamedScreen.get('knowledge/app.yaml')!, /screen: dashboard/);
  assert.match(renamedScreen.get('knowledge/nav.yaml')!, /from: dashboard/);
  assert.match(renamedScreen.get('knowledge/flow.yaml')!, /note: home submit stays in prose/);

  const roleRename = rewriteKnowledgeReferences(records, 'role', 'member', 'staff');
  assert.match(roleRename.get('knowledge/flow.yaml')!, /role: staff/);
  const elementRefs = findKnowledgeReferences(records, 'element', 'submit', 'home');
  assert.deepEqual(elementRefs.map(ref => `${ref.path}:${ref.field}`).sort(), [
    'knowledge/flow.yaml:steps[0].target.element',
    'knowledge/home.yaml:actions[0].element',
  ]);
  const elementRename = rewriteKnowledgeReferences(records, 'element', 'submit', 'save_button', 'home');
  assert.match(elementRename.get('knowledge/home.yaml')!, /element: save_button/);
  assert.match(elementRename.get('knowledge/flow.yaml')!, /element: save_button/);
  assert.match(elementRename.get('knowledge/flow.yaml')!, /note: home submit stays in prose/);
});

test('merging knowledge edits retains all existing flow draft edits and deletions', () => {
  const snapshot = {
    files: [
      { path: 'config', content: 'base config', is_draft: false },
      { path: 'knowledge/app.yaml', content: 'base app', is_draft: false },
      { path: 'knowledge/screen.yaml', content: 'edited screen', is_draft: true },
      { path: 'knowledge/new-flow.yaml', content: 'new flow', is_draft: true },
    ],
    deletions: ['knowledge/old-flow.yaml'],
    source_paths: ['config', 'knowledge/app.yaml', 'knowledge/screen.yaml', 'knowledge/old-flow.yaml'],
  };
  const merged = mergeDraftChanges(snapshot, new Map([
    ['knowledge/app.yaml', 'updated app'],
    ['knowledge/new-screen.yaml', 'new screen'],
    ['knowledge/unsaved-record.yaml', null],
  ]));
  assert.deepEqual(merged, [
    { path: 'knowledge/app.yaml', content: 'updated app' },
    { path: 'knowledge/new-flow.yaml', content: 'new flow' },
    { path: 'knowledge/new-screen.yaml', content: 'new screen' },
    { path: 'knowledge/old-flow.yaml', content: null },
    { path: 'knowledge/screen.yaml', content: 'edited screen' },
  ]);
});

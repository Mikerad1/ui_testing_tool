import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/memory/store.js';
import { reconcile, validateKnowledgeContents } from '../src/knowledge/reconcile.js';
import { StudioDraftError, StudioDraftManager } from '../src/studio/drafts.js';
import { testWriter } from './helpers/learning.js';

const config = `version: 1\nproject:\n  id: demo\n  name: Demo\n  base_url: https://example.test\nserver:\n  host: 127.0.0.1\n  port: 7317\n  auth:\n    mode: none\nmemory:\n  database: ./.umb/memory.sqlite\nknowledge:\n  path: ./knowledge\n`;
const sources: Record<string, string> = {
  'app.yaml': `schema_version: 1\nkind: application\nid: demo-app\nname: Demo app\nstart_screen: screen:home\nroute_patterns: [{screen: home, path: /home}]\n`,
  'member.yaml': `schema_version: 1\nkind: role\nid: member\nname: Member\npermissions: [read]\n`,
  'home.yaml': `schema_version: 1\nkind: screen\nid: home\nname: Home\nroute: /home\nelements: [{id: submit, description: Submit, locator: {by: test_id, value: submit}}]\nactions: [{id: save, element: submit, effect: {navigates_to: next}}]\n`,
  'next.yaml': `schema_version: 1\nkind: screen\nid: next\nname: Next\nroute: /next\n`,
  'workflow.yaml': `schema_version: 1\nkind: workflow\nid: create\nname: Create\nstart_screen: home\nend_screen: next\nrequires: {role: role:member}\nsteps: [{id: submit, action: click, target: {screen: screen:home, element: submit}}]\n`,
  'navigation.yaml': `schema_version: 1\nkind: navigation_rules\nid: routes\nname: Navigation rules\nrules: [{id: submit-next, from: home, to: screen:next, via: {action: click, target: {by: test_id, value: submit}}, preconditions: [{state: authenticated}], verify: {condition: url_matches, pattern: /next}}]\n`,
};

async function knowledgeFiles(root: string) {
  return await Promise.all((await readdir(root)).filter(file => file.endsWith('.yaml')).sort().map(async file => ({ path: file, content: await readFile(path.join(root, file), 'utf8') })));
}

test('Studio drafts round-trip application, role, screen, and navigation YAML without disturbing learned records', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-studio-knowledge-'));
  const knowledgeRoot = path.join(root, 'knowledge'), configPath = path.join(root, 'umb.config.yaml');
  let store: Store | undefined;
  try {
    await mkdir(knowledgeRoot, { recursive: true });
    await mkdir(path.join(root, '.umb'), { recursive: true });
    await writeFile(configPath, config);
    for (const [file, content] of Object.entries(sources)) await writeFile(path.join(knowledgeRoot, file), content);
    store = new Store(path.join(root, '.umb', 'memory.sqlite'), 'demo');
    const writer = testWriter(store);
    await reconcile(knowledgeRoot, store, writer);
    const learned = await writer.propose({ observation_id: 'learned-screen-before-studio', type: 'screen', stable_key: 'learned-only', display_name: 'Agent learned screen' }) as { id: string };
    const beforeLearned = JSON.stringify(store.get(learned.id));

    const manager = new StudioDraftManager({ projectRoot: root, configPath, knowledgeRoot, activateKnowledge: async () => { await reconcile(knowledgeRoot, store!, writer); } });
    const start = await manager.get();
    assert.ok(start.source_paths.includes('config'));
    assert.ok(start.source_paths.includes('knowledge/home.yaml'));

    const broken = await manager.save({ base_revision: start.source_revision, draft_revision: null, changes: [{ path: 'knowledge/home.yaml', content: null }] }, () => true);
    assert.equal(broken.validation.valid, false, 'deleting a referenced screen stays a draft validation error');
    await assert.rejects(() => manager.publish({ base_revision: start.source_revision, draft_revision: broken.draft_revision, project_id: 'demo' }, () => true), (error: unknown) => error instanceof StudioDraftError && error.status === 422);
    assert.equal(await readFile(path.join(knowledgeRoot, 'home.yaml'), 'utf8'), sources['home.yaml'], 'invalid deletes cannot reach the active files');
    await manager.discard();

    const changed: Record<string, string> = {
      'app.yaml': sources['app.yaml'].replace('screen:home', 'screen:dashboard').replace('screen: home', 'screen: dashboard'),
      'member.yaml': sources['member.yaml'].replace('id: member', 'id: staff').replace('name: Member', 'name: Staff'),
      'home.yaml': sources['home.yaml'].replace('id: home', 'id: dashboard').replace('id: submit', 'id: save_button').replace('element: submit', 'element: save_button'),
      'next.yaml': sources['next.yaml'],
      'workflow.yaml': sources['workflow.yaml'].replaceAll('home', 'dashboard').replace('role:member', 'role:staff').replace('element: submit', 'element: save_button'),
      'navigation.yaml': sources['navigation.yaml'].replace('from: home', 'from: dashboard'),
    };
    const changes = Object.entries(changed).map(([file, content]) => ({ path: `knowledge/${file}`, content }));
    const draft = await manager.save({ base_revision: start.source_revision, draft_revision: null, changes, project_id: 'demo' }, () => true);
    assert.equal(draft.validation.valid, true, JSON.stringify(draft.validation.diagnostics));
    assert.equal(await readFile(path.join(knowledgeRoot, 'home.yaml'), 'utf8'), sources['home.yaml'], 'saving from Studio is draft-only until Publish');
    const publication = await manager.publish({ base_revision: start.source_revision, draft_revision: draft.draft_revision, project_id: 'demo' }, () => true);
    assert.equal(publication.knowledge_apply, 'live_current_project_root');

    const current = await knowledgeFiles(knowledgeRoot);
    current.push({path:'workflows/create.json',content:await readFile(path.join(knowledgeRoot,'workflows/create.json'),'utf8')});
    await assert.rejects(() => readFile(path.join(knowledgeRoot,'workflow.yaml')), {code:'ENOENT'});
    assert.equal(await validateKnowledgeContents(current), 6, 'the same strict validator used by the CLI reads the published records');
    const reloaded = new Store(path.join(root, '.umb', 'memory.sqlite'), 'demo');
    try {
      assert.equal((reloaded.getByTypeKey('screen', 'dashboard') as any)?.display_name, 'Home');
      assert.equal((reloaded.getByTypeKey('role', 'staff') as any)?.display_name, 'Staff');
      assert.equal(JSON.stringify(reloaded.get(learned.id)), beforeLearned, 'unowned agent learning stays unchanged through YAML publication');
      assert.equal((reloaded.get(learned.id) as any)?.origin, 'agent');
      assert.equal(reloaded.getByTypeKey('screen', 'home'), null);
    } finally { reloaded.close(); }
  } finally {
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/config.js';
import { StudioDraftError, StudioDraftManager } from '../src/studio/drafts.js';
import { serve } from '../src/mcp/server.js';
import type { Config } from '../src/config/config.js';
import { parse, stringify } from 'yaml';
import { FLOW_GROUPS_PATH, addFlowGroup, assignFlowGroup, emptyFlowGroups, removeFlowGroup, type FlowGroups } from '../src/knowledge/flow-groups.js';

const configText = `# Keep this existing YAML formatting.\nversion: 1\nproject:\n  id: demo\n  name: Demo app\n  base_url: http://127.0.0.1:3000\nserver:\n  host: 127.0.0.1\n  port: 7317\n  auth:\n    mode: none\nmemory:\n  database: ./.umb/memory.sqlite\nknowledge:\n  path: ./knowledge\n`;
const appYaml = `schema_version: 1\nkind: application\nid: demo-app\nname: Demo application\n`;

async function fixture(options: { activateKnowledge?: () => Promise<void>; activeCoordinationWorkflows?: () => ReadonlySet<string> } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-studio-drafts-'));
  const configPath = path.join(root, 'umb.config.yaml'), knowledgeRoot = path.join(root, 'knowledge');
  await mkdir(knowledgeRoot, { recursive: true });
  await writeFile(configPath, configText);
  await writeFile(path.join(knowledgeRoot, 'app.yaml'), appYaml);
  const manager = new StudioDraftManager({ projectRoot: root, configPath, knowledgeRoot, ...options });
  return { root, configPath, knowledgeRoot, manager };
}

async function save(manager: StudioDraftManager, sourceRevision: string, changes: Array<{ path: string; content: string | null }>, draftRevision: string | null = null) {
  return manager.save({ base_revision: sourceRevision, draft_revision: draftRevision, changes });
}

const freePort = async () => {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return port;
};

test('group drafts publish separately and workflow deletion restores its group assignment', async () => {
  let activations = 0;
  const f = await fixture({ activateKnowledge: async () => { activations++; } });
  const flowPath = 'knowledge/workflows/main.json';
  const flow = JSON.stringify({ schema_version: 1, kind: 'workflow', id: 'main', name: 'Main', steps: [{ id: 'open', action: 'navigate', path: '/' }] });
  try {
    await mkdir(path.join(f.knowledgeRoot, 'workflows'));
    await writeFile(path.join(f.knowledgeRoot, 'workflows', 'main.json'), flow);
    let groups = addFlowGroup(emptyFlowGroups(), 'root', 'Root', null);
    groups = addFlowGroup(groups, 'child', 'Child', 'root');
    groups = assignFlowGroup(groups, 'main', 'child');
    const initial = await f.manager.get();
    const saved = await save(f.manager, initial.source_revision, [{ path: FLOW_GROUPS_PATH, content: stringify(groups) }]);
    assert.equal(saved.validation.valid, true);
    assert.equal(activations, 0);
    await f.manager.publish({ base_revision: initial.source_revision, draft_revision: saved.draft_revision });
    assert.equal(activations, 1);
    const published = await f.manager.get();
    const change = (action: 'delete' | 'restore', state: typeof published) => f.manager.changeWorkflowDeletion({ action, path: flowPath, workflow_id: 'main', base_revision: state.source_revision, draft_revision: state.draft_revision }, () => true);
    await change('delete', published);
    const deleted = await f.manager.get();
    assert.equal(deleted.validation.valid, true);
    assert.equal((parse(deleted.files.find(f => f.path === FLOW_GROUPS_PATH)!.content) as FlowGroups).memberships.main, undefined);
    await change('restore', deleted);
    const restored = await f.manager.get();
    assert.equal((parse(restored.files.find(f => f.path === FLOW_GROUPS_PATH)!.content) as FlowGroups).memberships.main, 'child');
    const promoted = removeFlowGroup(groups, 'child');
    const updated = await save(f.manager, restored.source_revision, [{ path: FLOW_GROUPS_PATH, content: stringify(promoted) }], restored.draft_revision);
    assert.equal(updated.validation.valid, true);
    await f.manager.publish({ base_revision: restored.source_revision, draft_revision: updated.draft_revision });
    const disk = parse(await readFile(path.join(f.knowledgeRoot, 'flow-groups.yaml'), 'utf8')) as FlowGroups;
    assert.equal(disk.memberships.main, 'root');
    assert.equal(disk.groups.length, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

 test('drafts preserve untouched legacy YAML, publish a stable disk revision, and activate knowledge once', async () => {
  const f = await fixture(); let activations = 0;
  const manager = new StudioDraftManager({ projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot, activateKnowledge: async () => { activations++; } });
  try {
    const before = await manager.get(); assert.equal(before.validation.valid, true); assert.equal(before.validation.document_count, 1);
    const edited = `${appYaml}# reviewed in Studio\n`;
    const saved = await save(manager, before.source_revision, [{ path: 'knowledge/app.yaml', content: edited }]);
    assert.equal(saved.validation.valid, true); assert.ok(saved.draft_revision);
    const published = await manager.publish({ base_revision: before.source_revision, draft_revision: saved.draft_revision });
    assert.equal(published.published, true); assert.equal(published.config_apply, 'unchanged'); assert.equal(published.knowledge_apply, 'live_current_project_root');
    assert.match(published.published_revision, /^[a-f0-9]{64}$/); assert.equal(activations, 1);
    assert.equal(await readFile(f.configPath, 'utf8'), configText, 'untouched config retains its exact formatting and comments');
    assert.equal(await readFile(path.join(f.knowledgeRoot, 'app.yaml'), 'utf8'), edited);
    const reloaded = await loadConfig(f.configPath, { loadEnv: false }); assert.equal(reloaded.config.project.id, 'demo');
    const after = await manager.get(); assert.equal(after.draft_revision, null); assert.equal(after.stale, false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('project-selection guards abort draft saves and publishes without touching source files', async () => {
  const f = await fixture();
  try {
    const before = await f.manager.get();
    const proposed = `${appYaml}# selected project\n`;
    const saveInput = { base_revision: before.source_revision, draft_revision: null, changes: [{ path: 'knowledge/app.yaml', content: proposed }], project_id: 'demo' };
    await assert.rejects(() => f.manager.save(saveInput, () => false), (error: unknown) => error instanceof StudioDraftError && error.code === 'project_changed');
    assert.equal((await f.manager.get()).draft_revision, null, 'a project switch during a save must not create a draft in the wrong workspace');

    const draft = await f.manager.save(saveInput, () => true);
    await assert.rejects(() => f.manager.publish({ base_revision: before.source_revision, draft_revision: draft.draft_revision, project_id: 'demo' }, () => false), (error: unknown) => error instanceof StudioDraftError && error.code === 'project_changed');
    assert.equal(await readFile(path.join(f.knowledgeRoot, 'app.yaml'), 'utf8'), appYaml, 'a selection change blocks publication before the source YAML is touched');
    assert.equal((await f.manager.get()).draft_revision, draft.draft_revision, 'the draft remains available to its project after a blocked publish');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('validation is strict, reports safe relative file/field locations, and never echoes YAML values', async () => {
  const f = await fixture();
  try {
    const initial = await f.manager.get();
    const invalidConfig = `${configText}\nprivate_key: do-not-return-this-secret\n`;
    const invalidKnowledge = `${appYaml}\nprivate_value: also-do-not-return-this-secret\n`;
    const saved = await save(f.manager, initial.source_revision, [
      { path: 'config', content: invalidConfig }, { path: 'knowledge/app.yaml', content: invalidKnowledge },
    ]);
    assert.equal(saved.validation.valid, false);
    const paths = saved.validation.diagnostics.map((item: { path: string }) => item.path);
    assert.ok(paths.some((item: string) => item.startsWith('config')));
    assert.ok(paths.includes('knowledge/app.yaml'));
    const serialized = JSON.stringify(saved.validation);
    assert.equal(serialized.includes('do-not-return-this-secret'), false);
    assert.equal(serialized.includes('also-do-not-return-this-secret'), false);
    await assert.rejects(() => f.manager.publish({ base_revision: initial.source_revision, draft_revision: saved.draft_revision }), (error: unknown) => error instanceof StudioDraftError && error.status === 422);
    assert.equal(await readFile(f.configPath, 'utf8'), configText, 'invalid drafts cannot alter canonical files');
    await f.manager.discard();
    const referenceError = await save(f.manager, initial.source_revision, [{ path: 'knowledge/app.yaml', content: `${appYaml}start_screen: missing-screen\n` }]);
    assert.equal(referenceError.validation.valid, false);
    assert.ok(referenceError.validation.diagnostics.some((item: { path: string; code: string }) => item.path === 'knowledge/app.yaml' && item.code === 'invalid_reference'));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('runtime identity/path changes are bounded and explicitly restart-scoped', async () => {
  const f = await fixture();
  try {
    const initial = await f.manager.get();
    const moved = configText.replace('path: ./knowledge', 'path: ./next-knowledge');
    const configDraft = await save(f.manager, initial.source_revision, [{ path: 'config', content: moved }]);
    assert.equal(configDraft.validation.valid, true);
    assert.deepEqual(configDraft.validation.effects.map((item: { path: string }) => item.path), ['config.knowledge.path']);
    assert.equal(configDraft.validation.knowledge_scope, 'currently_configured_root');
    const changedRootAndDocs = await save(f.manager, initial.source_revision, [
      { path: 'config', content: moved }, { path: 'knowledge/app.yaml', content: `${appYaml}# changed\n` },
    ], configDraft.draft_revision);
    assert.equal(changedRootAndDocs.validation.valid, false);
    assert.ok(changedRootAndDocs.validation.diagnostics.some((item: { path: string; code: string }) => item.path === 'config.knowledge.path' && item.code === 'restart_required'));
    await f.manager.discard();
    const changedDatabase = await save(f.manager, initial.source_revision, [{ path: 'config', content: configText.replace('database: ./.umb/memory.sqlite', 'database: ./.umb/other.sqlite') }]);
    assert.equal(changedDatabase.validation.valid, false);
    assert.ok(changedDatabase.validation.diagnostics.some((item: { path: string }) => item.path === 'config.memory.database'));
    await f.manager.discard();
    const newIdentity = configText.replace('id: demo', 'id: other').replace('database: ./.umb/memory.sqlite', 'database: ./.umb/other.sqlite');
    const identityDraft = await save(f.manager, initial.source_revision, [{ path: 'config', content: newIdentity }]);
    assert.equal(identityDraft.validation.valid, false);
    assert.ok(identityDraft.validation.diagnostics.some((item: { path: string }) => item.path === 'config.project.id'));
    assert.ok(identityDraft.validation.diagnostics.some((item: { path: string }) => item.path === 'config.memory.database'));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('source and draft revision conflicts preserve external CLI/Git edits', async () => {
  const f = await fixture();
  try {
    const initial = await f.manager.get();
    const editedDraft = await save(f.manager, initial.source_revision, [{ path: 'knowledge/app.yaml', content: `${appYaml}# Studio draft\n` }]);
    await assert.rejects(() => save(f.manager, initial.source_revision, [{ path: 'config', content: `${configText}# another window\n` }]), (error: unknown) => error instanceof StudioDraftError && error.code === 'draft_changed');
    const external = `${appYaml}# edited externally\n`;
    await writeFile(path.join(f.knowledgeRoot, 'app.yaml'), external);
    await assert.rejects(() => f.manager.publish({ base_revision: initial.source_revision, draft_revision: editedDraft.draft_revision }), (error: unknown) => error instanceof StudioDraftError && error.code === 'source_changed');
    const state = await f.manager.get(); assert.equal(state.stale, true);
    assert.equal(await readFile(path.join(f.knowledgeRoot, 'app.yaml'), 'utf8'), external);
    await assert.rejects(() => save(f.manager, state.source_revision, [{ path: 'config', content: `${configText}# second window\n` }], editedDraft.draft_revision), (error: unknown) => error instanceof StudioDraftError && error.code === 'source_changed');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('unsafe YAML paths and symlinked canonical knowledge sources are rejected', async t => {
  const f = await fixture();
  try {
    const state = await f.manager.get();
    await assert.rejects(() => save(f.manager, state.source_revision, [{ path: 'knowledge/../../outside.yaml', content: appYaml }]), (error: unknown) => error instanceof StudioDraftError && error.code === 'invalid_path');
    const external = path.join(f.root, 'outside.yaml'); await writeFile(external, appYaml);
    await rm(path.join(f.knowledgeRoot, 'app.yaml'));
    try { await symlink(external, path.join(f.knowledgeRoot, 'app.yaml')); }
    catch { t.skip('symlink creation is unavailable in this environment'); return; }
    await assert.rejects(() => f.manager.get(), (error: unknown) => error instanceof StudioDraftError && error.code === 'unsafe_source');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('project-root aliases work with lexical and canonical paths without allowing inner symlinks', async t => {
  const f = await fixture();
  try {
    const canonical = await realpath(f.root), alias = path.join(f.root, 'root-alias');
    try { await symlink(canonical, alias, 'junction'); }
    catch (error) {
      if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      t.skip('directory symlinks are unavailable in this environment'); return;
    }
    const configPath = path.join(alias, path.basename(f.configPath));
    const knowledgeRoot = path.join(canonical, 'knowledge');
    let activations = 0;
    const manager = new StudioDraftManager({ projectRoot: alias, configPath, knowledgeRoot, activateKnowledge: async () => {
      if (++activations === 1) throw new Error('simulated activation failure');
    } });
    const source = await manager.get();
    const aliasedPaths = new StudioDraftManager({ projectRoot: alias, configPath, knowledgeRoot: path.join(alias, 'knowledge') });
    assert.equal((await aliasedPaths.get()).source_revision, source.source_revision);
    assert.equal(source.source_revision, (await f.manager.get()).source_revision);
    const changed = appYaml.replace('Demo application', 'Updated application');
    const draft = await save(manager, source.source_revision, [{ path: 'knowledge/app.yaml', content: changed }]);
    const publish = { base_revision: source.source_revision, draft_revision: draft.draft_revision };
    await assert.rejects(() => manager.publish(publish), (error: unknown) => error instanceof StudioDraftError && error.code === 'publish_failed');
    assert.equal((await manager.get()).source_revision, source.source_revision);
    assert.equal(activations, 2, 'recovery reactivates the previous knowledge tree under the canonical path');
    const result = await manager.publish(publish);
    assert.equal((await f.manager.get()).source_revision, result.published_revision);
    assert.equal(await readFile(path.join(knowledgeRoot, 'app.yaml'), 'utf8'), changed);

    const internalAlias = path.join(alias, 'knowledge-link');
    await symlink(knowledgeRoot, internalAlias, 'junction');
    const unsafeTarget = new StudioDraftManager({ projectRoot: alias, configPath, knowledgeRoot: internalAlias });
    await assert.rejects(() => unsafeTarget.get(), (error: unknown) => error instanceof StudioDraftError && error.code === 'unsafe_path');
    const outsideRoot = new StudioDraftManager({ projectRoot: alias, configPath: path.join(path.dirname(canonical), 'outside.yaml'), knowledgeRoot });
    await assert.rejects(() => outsideRoot.get(), (error: unknown) => error instanceof StudioDraftError && error.code === 'unsafe_path');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a partial multi-file write failure restores earlier files and keeps the draft', async () => {
  const f = await fixture();
  try {
    const before = await f.manager.get();
    const changedConfig = `${configText}# pending config\n`, changedKnowledge = `${appYaml}# pending knowledge\n`;
    const managerWithActivation = new StudioDraftManager({ projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot, activateKnowledge: async () => {} });
    const draft = await save(managerWithActivation, before.source_revision, [{ path: 'config', content: changedConfig }, { path: 'knowledge/app.yaml', content: changedKnowledge }]);
    const manager = managerWithActivation as any, replace = manager.replaceTarget.bind(manager); let writes = 0;
    manager.replaceTarget = async (...args: unknown[]) => { if (++writes === 2) throw new Error('simulated disk failure'); return replace(...args); };
    await assert.rejects(() => managerWithActivation.publish({ base_revision: before.source_revision, draft_revision: draft.draft_revision }), (error: unknown) => error instanceof StudioDraftError && error.code === 'publish_failed');
    assert.equal(await readFile(f.configPath, 'utf8'), configText);
    assert.equal(await readFile(path.join(f.knowledgeRoot, 'app.yaml'), 'utf8'), appYaml);
    const after = await f.manager.get(); assert.equal(after.source_revision, before.source_revision); assert.ok(after.draft_revision);
    assert.equal(await readFile(path.join(f.root, '.umb', 'studio-drafts', 'transaction.json')).then(() => true, () => false), false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('knowledge activation failure rolls disk back and re-applies the previous tree', async () => {
  const f = await fixture(); let calls = 0;
  const manager = new StudioDraftManager({ projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot, activateKnowledge: async () => { if (++calls === 1) throw new Error('activation failed'); } });
  try {
    const before = await manager.get(), changed = `${appYaml}# pending\n`;
    const draft = await save(manager, before.source_revision, [{ path: 'knowledge/app.yaml', content: changed }]);
    await assert.rejects(() => manager.publish({ base_revision: before.source_revision, draft_revision: draft.draft_revision }), (error: unknown) => error instanceof StudioDraftError && error.code === 'publish_failed');
    assert.equal(await readFile(path.join(f.knowledgeRoot, 'app.yaml'), 'utf8'), appYaml);
    assert.equal(calls, 2);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('startup recovery restores an interrupted publish and malformed journals fail closed', async () => {
  const f = await fixture();
  try {
    const tx = randomUUID(), target = f.configPath, backup = `${target}.${tx}.bak`;
    const changed = `${configText}# applied but not committed\n`;
    const oldHash = createHash('sha256').update(configText).digest('hex'), newHash = createHash('sha256').update(changed).digest('hex'), mode = (await lstat(target)).mode & 0o777;
    await mkdir(path.join(f.root, '.umb', 'studio-drafts'), { recursive: true });
    await writeFile(backup, configText, { mode: 0o600 }); await writeFile(target, changed);
    await writeFile(path.join(f.root, '.umb', 'studio-drafts', 'transaction.json'), JSON.stringify({
      schema_version: 1, transaction_id: tx, project_root_realpath: await realpath(f.root),
      config_target: 'umb.config.yaml', knowledge_root: 'knowledge', changes: [{ path: 'config', existed: true, old_hash: oldHash, new_hash: newHash, old_mode: mode, new_mode: mode }],
    }), { mode: 0o600 });
    const recovered = new StudioDraftManager({ projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot });
    assert.equal(await recovered.recoverBeforeStartup(), true);
    assert.equal(await readFile(target, 'utf8'), configText);
    assert.equal(await readFile(path.join(f.root, '.umb', 'studio-drafts', 'transaction.json')).then(() => true, () => false), false);
    assert.equal(await new StudioDraftManager({ projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot }).recoverBeforeStartup(), false);
    await writeFile(path.join(f.root, '.umb', 'studio-drafts', 'transaction.json'), JSON.stringify({ schema_version: 1, transaction_id: tx, changes: [{ path: '../../outside', existed: true }] }));
    await assert.rejects(() => new StudioDraftManager({ projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot }).recoverBeforeStartup(), (error: unknown) => error instanceof StudioDraftError && error.code === 'recovery_required');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('CLI restores an interrupted config before it can start with pending settings', async () => {
  const f = await fixture();
  try {
    const tx = randomUUID(), target = f.configPath, backup = `${target}.${tx}.bak`;
    const pending = configText.replace('name: Demo app', 'name: Uncommitted settings');
    const oldHash = createHash('sha256').update(configText).digest('hex'), newHash = createHash('sha256').update(pending).digest('hex'), mode = (await lstat(target)).mode & 0o777;
    await mkdir(path.join(f.root, '.umb', 'studio-drafts'), { recursive: true });
    await writeFile(backup, configText, { mode: 0o600 }); await writeFile(target, pending);
    await writeFile(path.join(f.root, '.umb', 'studio-drafts', 'transaction.json'), JSON.stringify({
      schema_version: 1, transaction_id: tx, project_root_realpath: await realpath(f.root),
      config_target: 'umb.config.yaml', knowledge_root: 'knowledge', changes: [{ path: 'config', existed: true, old_hash: oldHash, new_hash: newHash, old_mode: mode, new_mode: mode }],
    }), { mode: 0o600 });
    const result = spawnSync(process.execPath, ['--import', 'tsx/esm', path.resolve('src/cli/index.ts'), 'knowledge', 'reload', '--config', f.configPath], { cwd: process.cwd(), encoding: 'utf8', timeout: 30000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /rolled back an interrupted YAML publication.*Rerun this command/s);
    assert.equal(await readFile(target, 'utf8'), configText, 'the CLI exits after recovery, so pending settings are not consumed');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('authenticated Studio draft API is project scoped and publishes only explicit YAML revisions', async () => {
  const f = await fixture(); const studioRoot = path.join(f.root, 'studio'); await mkdir(studioRoot); await writeFile(path.join(studioRoot, 'index.html'), '<html>studio</html>');
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, operatorCode = 'test-operator-code';
  const config = {
    project: { id: 'demo', name: 'Demo app', base_url: 'http://127.0.0.1:3000' },
    server: { host: '127.0.0.1', port, auth: { mode: 'none' } }, browser: { allowed_origins: [] },
    memory: { database: './.umb/memory.sqlite' }, knowledge: { path: './knowledge' },
  } as unknown as Config;
  const project = { config, store: {} as any, projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot, createBrowser: () => ({} as any) };
  let stop: (() => Promise<void>) | undefined;
  try {
    stop = await serve(config, project.store, {} as any, { projects: [project], studioRoot, studioOperatorCode: operatorCode });
    assert.equal((await fetch(`${origin}/studio/api/draft`)).status, 401);
    const login = await fetch(`${origin}/studio/api/session`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ operator_code: operatorCode }) });
    assert.equal(login.status, 200); const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    const selected = await fetch(`${origin}/studio/api/project`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'demo' }) }); assert.equal(selected.status, 200);
    const status = await (await fetch(`${origin}/studio/api/draft/status`, { headers: { cookie } })).json() as any;
    assert.equal(Object.hasOwn(status, 'files'), false, 'the summary endpoint does not send YAML values to the UI');
    const snapshot = await (await fetch(`${origin}/studio/api/draft`, { headers: { cookie } })).json() as any;
    assert.equal(snapshot.validation.valid, true); assert.equal(snapshot.files.length, 2);
    const changed = `${configText}# saved through authenticated Studio\n`;
    const savedResponse = await fetch(`${origin}/studio/api/draft`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ base_revision: snapshot.source_revision, draft_revision: null, changes: [{ path: 'config', content: changed }] }) });
    assert.equal(savedResponse.status, 200); const saved = await savedResponse.json() as any;
    const crossOrigin = await fetch(`${origin}/studio/api/draft/publish`, { method: 'POST', headers: { origin: 'http://evil.invalid', cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(crossOrigin.status, 403);
    const publish = await fetch(`${origin}/studio/api/draft/publish`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ base_revision: snapshot.source_revision, draft_revision: saved.draft_revision }) });
    assert.equal(publish.status, 200); const result = await publish.json() as any;
    assert.equal(result.config_apply, 'restart_required'); assert.equal(result.knowledge_apply, 'unchanged');
    assert.equal(await readFile(f.configPath, 'utf8'), changed);
  } finally { await stop?.(); await rm(f.root, { recursive: true, force: true }); }
});

test('workflow deletion respects references and revisions, restores the published copy, and only removes source on publish', async () => {
  let mapped = false;
  const f = await fixture({ activateKnowledge: async () => {}, activeCoordinationWorkflows: () => new Set(mapped ? ['child'] : []) });
  const child = 'schema_version: 1\nkind: workflow\nid: child\nname: Child\nsteps: [{id: open, action: navigate, path: /}]\n';
  const parent = 'schema_version: 1\nkind: workflow\nid: parent\nname: Parent\nsteps: [{id: call, action: run_flow, workflow_id: child, inputs: {}, outputs: {}}]\n';
  try {
    await writeFile(path.join(f.knowledgeRoot, 'child.yaml'), child);
    await writeFile(path.join(f.knowledgeRoot, 'parent.yaml'), parent);
    const change = (action: 'delete' | 'restore', file: string, id: string, state: Awaited<ReturnType<typeof f.manager.get>>, guard = () => true) =>
      f.manager.changeWorkflowDeletion({ action, path: `knowledge/${file}`, workflow_id: id, base_revision: state.source_revision, draft_revision: state.draft_revision }, guard);
    const initial = await f.manager.get();
    assert.equal(initial.validation.valid, true);
    await assert.rejects(() => change('delete', 'child.yaml', 'child', initial), (e: unknown) => e instanceof StudioDraftError && e.code === 'workflow_deletion_invalid');
    await assert.rejects(() => change('delete', 'app.yaml', 'demo-app', initial), (e: unknown) => e instanceof StudioDraftError && e.code === 'workflow_changed');
    assert.equal((await f.manager.get()).draft_revision, null);
    const parentEdited = parent.replace('action: run_flow, workflow_id: child, inputs: {}, outputs: {}', 'action: navigate, path: /');
    const edited = await save(f.manager, initial.source_revision, [{ path: 'knowledge/parent.yaml', content: parentEdited }]);
    await assert.rejects(() => change('delete', 'child.yaml', 'child', initial), (e: unknown) => e instanceof StudioDraftError && e.code === 'draft_changed');
    const current = await f.manager.get();
    await assert.rejects(() => change('delete', 'child.yaml', 'child', current, () => false), (e: unknown) => e instanceof StudioDraftError && e.code === 'project_changed');
    assert.equal((await f.manager.get()).draft_revision, edited.draft_revision);
    mapped = true;
    await assert.rejects(() => change('delete', 'child.yaml', 'child', current), /active Coordination rules/);
    mapped = false;
    assert.equal((await change('delete', 'child.yaml', 'child', current)).staged, true);
    const staged = await f.manager.get();
    assert.deepEqual(staged.workflow_deletions, [{ path: 'knowledge/child.yaml', id: 'child', name: 'Child' }]);
    assert.equal(await readFile(path.join(f.knowledgeRoot, 'child.yaml'), 'utf8'), child);
    assert.equal(staged.files.find(file => file.path === 'knowledge/parent.yaml')?.content, parentEdited);
    assert.equal((await change('restore', 'child.yaml', 'child', staged)).restored, true);
    const restored = await f.manager.get();
    assert.equal(restored.files.find(file => file.path === 'knowledge/child.yaml')?.content, child);
    assert.deepEqual(restored.workflow_deletions, []);

    const draftOnly = child.replace('id: child', 'id: temporary').replace('name: Child', 'name: Temporary');
    await save(f.manager, initial.source_revision, [{ path: 'knowledge/parent.yaml', content: parentEdited }, { path: 'knowledge/temporary.yaml', content: draftOnly }], restored.draft_revision);
    assert.equal((await change('delete', 'temporary.yaml', 'temporary', await f.manager.get())).staged, false);
    assert.deepEqual((await f.manager.get()).deletions, []);
    await change('delete', 'child.yaml', 'child', await f.manager.get());
    const ready = await f.manager.get();
    await f.manager.publish({ base_revision: ready.source_revision, draft_revision: ready.draft_revision });
    await assert.rejects(() => readFile(path.join(f.knowledgeRoot, 'child.yaml')), { code: 'ENOENT' });
    await assert.rejects(() => readFile(path.join(f.knowledgeRoot, 'parent.yaml')), { code: 'ENOENT' });
    assert.equal(JSON.parse(await readFile(path.join(f.knowledgeRoot, 'workflows/parent.json'), 'utf8')).id, 'parent');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a legacy inline draft reopens and two workflows persist as separate JSON drafts and published files', async () => {
  const f = await fixture({activateKnowledge: async () => {}});
  try {
    const before = await f.manager.get();
    const dir = path.join(f.root, '.umb/studio-drafts');
    await mkdir(dir, {recursive:true});
    const json = (id: string) => JSON.stringify({schema_version:1,kind:'workflow',id,name:id,steps:[{id:'open',action:'navigate',path:'/home'}]}, null, 2) + '\n';
    const old = {schema_version:1,base_revision:before.source_revision,changes:[{path:'knowledge/one.yaml',content:json('one')}]};
    await writeFile(path.join(dir,'current.json'),JSON.stringify(old));
    const loaded = await f.manager.get();
    assert.equal(loaded.files.find(file=>file.path==='knowledge/one.yaml')?.content,json('one'));
    const one = {path:'knowledge/workflows/one.json',content:json('one')};
    const two = {path:'knowledge/workflows/two.json',content:json('two')};
    const draft = await save(f.manager,before.source_revision,[one,two],loaded.draft_revision);
    assert.equal(draft.validation.valid,true);
    const index = JSON.parse(await readFile(path.join(dir,'current.json'),'utf8'));
    assert.equal(index.schema_version,2);
    assert.equal(index.changes.some((change: object)=>'content' in change),false);
    const data = path.join(dir,index.generation);
    const files = await readdir(data);
    assert.equal(files.length,2);
    assert.deepEqual(await Promise.all(files.sort().map(async file=>JSON.parse(await readFile(path.join(data,file),'utf8')).id)),['one','two']);
    const restarted = new StudioDraftManager({projectRoot:f.root,knowledgeRoot:f.knowledgeRoot,configPath:f.configPath,activateKnowledge:async()=>{}});
    assert.equal((await restarted.get()).draft_revision,draft.draft_revision);
    await assert.rejects(()=>readFile(path.join(f.knowledgeRoot,'workflows/one.json')),{code:'ENOENT'});
    await restarted.publish({base_revision:before.source_revision,draft_revision:draft.draft_revision});
    assert.equal(await readFile(path.join(f.knowledgeRoot,'workflows/one.json'),'utf8'),one.content);
    assert.equal(await readFile(path.join(f.knowledgeRoot,'workflows/two.json'),'utf8'),two.content);
    assert.deepEqual(await readdir(dir),[]);
    const published = await restarted.get();
    const invalid = await save(restarted,published.source_revision,[{...two,content:'kind: workflow'}]);
    assert.ok(invalid.validation.diagnostics.some(issue=>issue.path===two.path&&issue.code==='invalid_json'));
    await restarted.discard();
    await restarted.changeWorkflowDeletion({action:'delete',path:two.path,workflow_id:'two',base_revision:published.source_revision,draft_revision:null},()=>true);
    const deleting = await restarted.get();
    assert.deepEqual(deleting.workflow_deletions,[{path:two.path,id:'two',name:'two'}]);
    await restarted.publish({base_revision:published.source_revision,draft_revision:deleting.draft_revision});
    await assert.rejects(()=>readFile(path.join(f.knowledgeRoot,'workflows/two.json')),{code:'ENOENT'});
    assert.equal(await readFile(path.join(f.knowledgeRoot,'workflows/one.json'),'utf8'),one.content);
  } finally { await rm(f.root,{recursive:true,force:true}); }
});

test('flow diagnostics identify schema fields, reference locations, and the actual subflow caller', async () => {
  const f=await fixture();
  try {
    const initial=await f.manager.get();
    const recorded={schema_version:1,kind:'workflow',id:'recorded',name:'Recorded flow',steps:[{id:'go',action:'navigate',path:'/home'},{id:'choose',action:'click',target:{screen:'absent-private-value',element:'submit'}}]};
    const recordedPath='knowledge/workflows/recorded.json';
    const edited=await save(f.manager,initial.source_revision,[{path:recordedPath,content:JSON.stringify(recorded)}]);
    assert.deepEqual(edited.validation.diagnostics,[{path:recordedPath,code:'invalid_reference',field_path:['steps',1,'target','screen'],message:'The referenced screen does not exist in this project. Choose an existing screen.'}]);
    await assert.rejects(()=>f.manager.publish({base_revision:initial.source_revision,draft_revision:edited.draft_revision}),error=>error instanceof StudioDraftError&&JSON.stringify(error.details)===JSON.stringify(edited.validation.diagnostics));
    recorded.steps[0]!.path='https://private-value.invalid/';
    const schema=await save(f.manager,initial.source_revision,[{path:recordedPath,content:JSON.stringify(recorded)}],edited.draft_revision);
    assert(schema.validation.diagnostics.some(issue=>issue.code==='invalid_document'&&issue.field_path?.join('.')==='steps.0.path'&&/project-relative/.test(issue.message)));
    assert(!JSON.stringify(schema.validation).includes('private-value'));
    const caller=(id:string,child:string)=>JSON.stringify({schema_version:1,kind:'workflow',id,name:id,steps:[{id:'call',action:'run_flow',workflow_id:child,inputs:{},outputs:{}}]});
    const valid=JSON.stringify({schema_version:1,kind:'workflow',id:'child',name:'Child',steps:[{id:'first',action:'navigate',path:'/home'}]});
    const badPath='knowledge/workflows/z-missing.json';
    const subflows=await save(f.manager,initial.source_revision,[{path:'knowledge/workflows/a-valid.json',content:caller('first-caller','child')},{path:'knowledge/workflows/child.json',content:valid},{path:badPath,content:caller('bad-caller','private-child')}],schema.draft_revision);
    assert.equal(subflows.validation.diagnostics[0]?.path,badPath);
    assert.deepEqual(subflows.validation.diagnostics[0]?.field_path,['steps',0,'workflow_id']);
    assert(!JSON.stringify(subflows.validation).includes('private-child'));
    const malformed=await save(f.manager,initial.source_revision,[{path:'knowledge/app.yaml',content:'schema_version: 1\nkind: application\nname: [secret\nid: malformed\n'}],subflows.draft_revision);
    assert.equal(malformed.validation.diagnostics[0]?.code,'invalid_yaml');
    assert.equal(typeof malformed.validation.diagnostics[0]?.line,'number');
    assert(!JSON.stringify(malformed.validation).includes('secret'));
  }finally{await rm(f.root,{recursive:true,force:true});}
});

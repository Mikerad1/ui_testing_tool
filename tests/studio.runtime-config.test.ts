import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type Config } from '../src/config/config.js';
import { serve } from '../src/mcp/server.js';
import { StudioDraftError, StudioDraftManager } from '../src/studio/drafts.js';
import { StudioMcpApprovalStore } from '../src/studio/sessions.js';
import { applyCompatibleRuntimeConfig, applyRuntimeEdits, applyRuntimeEditsToYaml, compatibleRuntimeConfig, parseRuntimeConfig, runtimeSettingInventory, serializeRuntimeConfig, weakensRuntimeSecurity } from '../src/studio/runtime-config.js';

const configText = `version: 1
project:
  id: demo
  name: Demo app
  base_url: http://127.0.0.1:3000
server:
  host: 127.0.0.1
  port: 7317
  auth:
    mode: none
    token_env: STUDIO_TEST_SECRET_NAME
browser:
  engine: chromium
  headless: true
  ignore_https_errors: false
  viewport: { width: 1440, height: 900 }
  allowed_origins: []
  diagnostics: { console_errors: true, page_errors: true, failed_requests: true, http_errors: true, capacity: 100 }
memory:
  database: ./.umb/memory.sqlite
  persistent_learning_writes: false
  trust_yaml_seeds: false
knowledge:
  path: ./knowledge
`;
const appYaml = `schema_version: 1\nkind: application\nid: demo-app\nname: Demo application\n`;

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-runtime-config-'));
  const configPath = path.join(root, 'umb.config.yaml'), knowledgeRoot = path.join(root, 'knowledge');
  await mkdir(knowledgeRoot, { recursive: true }); await writeFile(configPath, configText); await writeFile(path.join(knowledgeRoot, 'app.yaml'), appYaml);
  return { root, configPath, knowledgeRoot, manager: new StudioDraftManager({ projectRoot: root, configPath, knowledgeRoot }) };
}
const freePort = async () => { const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return port; };

test('runtime inventory classifies all supported groups, keeps restart changes pending, and redacts environment references', async () => {
  const f = await fixture();
  try {
    const source = await f.manager.runtimeSource(), configured = parseRuntimeConfig(source.config_text);
    const effective = structuredClone(configured) as Config;
    effective.server.port = 7318; effective.server.auth.token_env = 'LIVE_SECRET_ENV_NAME';
    const rows = runtimeSettingInventory(effective, configured), serialized = JSON.stringify(rows);
    assert.ok(rows.some(row => row.path === 'project.base_url' && row.apply_point === 'process_restart'));
    assert.ok(rows.some(row => row.path === 'application_auth.workflow_id' && row.apply_point === 'next_run'));
    assert.ok(rows.some(row => row.path === 'server.port' && row.apply_point === 'listener_restart' && row.pending));
    const envName = rows.find(row => row.path === 'server.auth.token_env')!;
    assert.equal(envName.pending, true, 'redaction must not hide that the configured name differs from the effective one');
    assert.equal(envName.configured, 'STUDIO_TEST_SECRET_NAME', 'show only the environment-variable identifier needed by the auth form');
    assert.equal(serialized.includes('LIVE_SECRET_ENV_NAME'), true);
    process.env.STUDIO_TEST_SECRET_NAME = 'very-secret-value';
    assert.equal(serialized.includes('very-secret-value'), false, 'the Studio inventory never reads process.env');
    delete process.env.STUDIO_TEST_SECRET_NAME;
    const withQa = { ...configured, qa: { sources: { providers: [{ endpoint: 'https://user:pw@example.test/provider?credential=PRIVATE_URL_SENTINEL', credential_env: 'QA_PRIVATE_ENV_NAME' }] } } } as Config;
    const qaInventory = JSON.stringify(runtimeSettingInventory(withQa, withQa));
    assert.equal(qaInventory.includes('QA_PRIVATE_ENV_NAME'), false, 'environment references nested in arrays/objects are hidden too');
    assert.equal(qaInventory.includes('PRIVATE_URL_SENTINEL'), false); assert.equal(qaInventory.includes('pw@'), false, 'URL credentials and query strings are not echoed');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('invalid origins and incompatible live projections fail closed before activation', async () => {
  const f = await fixture();
  try {
    for (const origin of ['ftp://example.test', 'https://example.test/path', 'https://user:pass@example.test']) {
      const unsafe = configText.replace('allowed_origins: []', `allowed_origins:\n    - ${origin}`);
      assert.throws(() => parseRuntimeConfig(unsafe), `rejects unsafe origin ${origin}`);
    }
    const current = parseRuntimeConfig(configText), saved = parseRuntimeConfig(configText.replace('headless: true', 'headless: false').replace('knowledge:\n', 'application_auth:\n  mode: interactive\nknowledge:\n'));
    const projected = compatibleRuntimeConfig(current, saved);
    assert.throws(() => parseRuntimeConfig(serializeRuntimeConfig(projected)), 'must not apply interactive auth to the still-headless browser');
    assert.equal(current.browser.headless, true, 'projection validation does not mutate the effective config');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('runtime YAML edits preserve comments and an apply-only operation leaves disk bytes untouched', () => {
  const source = `# operator note: keep this comment\n${configText}`;
  const applied = applyRuntimeEditsToYaml(source, { 'browser.diagnostics.console_errors': false });
  assert.match(applied.content, /^# operator note: keep this comment/m);
  assert.equal(applied.config.browser.diagnostics.console_errors, false);
  const applyOnly = applyRuntimeEditsToYaml(source, {});
  assert.equal(applyOnly.content, source);
});

test('grouped form patches edit typed leaves, round-trip defaults, and clear optional values without rewriting unrelated YAML', () => {
  const rule = { action: 'click', target: { by: 'test_id', value: 'delete-record' }, description: 'Destructive control' };
  const source = `# keep the operator note\n${configText.replace('  persistent_learning_writes: false\n  trust_yaml_seeds: false', '  environment: qa-west\n  python_executable: /usr/bin/python3\n  patterns_file: ./patterns.json\n  persistent_learning_writes: false\n  trust_yaml_seeds: false')}application_auth:\n  mode: workflow\n  workflow_id: old-flow\nartifacts:\n  directory: ./captures\nsecurity:\n  high_risk: []\nqa:\n  enabled: false\n  limits:\n    max_context_tokens: 40000\n    reserved_output_tokens: 3000\n`;
  const edited = applyRuntimeEditsToYaml(source, {
    'project.name': 'Updated app', 'server.port': 7444, 'server.auth.token_env': 'NEW_TOKEN_ENV',
    'browser.engine': 'webkit', 'browser.headless': false, 'browser.ignore_https_errors': false, 'browser.allowed_origins': ['https://qa.example.test'],
    'browser.diagnostics.capacity': 44, 'browser.snapshot.redact_selectors': ['input.secret'],
    'application_auth.mode': 'workflow', 'application_auth.workflow_id': 'login-flow',
    'artifacts.max_count': 22, 'memory.database': './memory-v2.sqlite', 'memory.persistent_learning_writes': true,
    'memory.trust_yaml_seeds': true, 'memory.environment': 'qa-west', 'memory.python_executable': '/usr/bin/python3.11',
    'memory.patterns_file': './patterns-v2.json', 'knowledge.path': './knowledge-v2', 'security.high_risk': [rule],
  });
  assert.match(edited.content, /^# keep the operator note/m);
  assert.equal(edited.config.project.name, 'Updated app'); assert.equal(edited.config.server.port, 7444);
  assert.equal(edited.config.server.auth.token_env, 'NEW_TOKEN_ENV'); assert.equal(edited.config.browser.engine, 'webkit'); assert.equal(edited.config.browser.headless, false);
  assert.deepEqual(edited.config.browser.allowed_origins, ['https://qa.example.test']);
  assert.equal(edited.config.browser.diagnostics.capacity, 44); assert.deepEqual(edited.config.browser.snapshot?.redact_selectors, ['input.secret']);
  assert.deepEqual(edited.config.application_auth, { mode: 'workflow', workflow_id: 'login-flow' });
  assert.equal(edited.config.artifacts?.max_count, 22); assert.equal(edited.config.memory.database, './memory-v2.sqlite');
  assert.equal(edited.config.memory.environment, 'qa-west'); assert.equal(edited.config.memory.python_executable, '/usr/bin/python3.11');
  assert.equal(edited.config.memory.persistent_learning_writes, true); assert.equal(edited.config.knowledge.path, './knowledge-v2');
  assert.deepEqual(edited.config.security?.high_risk, [rule]);
  assert.equal(edited.config.qa?.limits.max_context_tokens, 40000, 'unrelated advanced QA settings survive form edits');
  assert.deepEqual(parseRuntimeConfig(edited.content), edited.config, 'edited YAML round-trips through the CLI parser');

  const cleared = applyRuntimeEditsToYaml(edited.content, {}, ['application_auth', 'artifacts', 'memory.environment', 'memory.python_executable', 'memory.patterns_file']);
  assert.equal(cleared.config.application_auth, undefined); assert.equal(cleared.config.artifacts, undefined);
  assert.equal(cleared.config.memory.environment, undefined); assert.equal(cleared.config.memory.python_executable, undefined);
  assert.equal(cleared.config.memory.patterns_file, undefined); assert.equal(cleared.config.memory.database, './memory-v2.sqlite');
  assert.equal(cleared.config.qa?.limits.max_context_tokens, 40000);
  assert.match(cleared.content, /^# keep the operator note/m);

  const untouched = applyRuntimeEditsToYaml(configText, {});
  assert.equal(untouched.content, configText, 'unchanged implicit defaults do not create a diff or rewrite YAML');
  assert.equal(untouched.config.browser.diagnostics.capacity, 100);
  assert.equal(weakensRuntimeSecurity(edited.config, { ...edited.config, security: { high_risk: [] } }), true);
  const activePolicy = { ...edited.config, security: { high_risk: [rule] } } as Config;
  const configuredWithoutPolicy = parseRuntimeConfig(configText);
  assert.equal(weakensRuntimeSecurity(activePolicy, compatibleRuntimeConfig(activePolicy, configuredWithoutPolicy)), true, 'a previously saved but unapplied policy removal is still detected against the active runtime');
});

test('repository settings can be staged and the complete optional map can be cleared', () => {
  const configured = parseRuntimeConfig(`${configText}repositories:
  development:
    path: /workspace/app
    remote_name: origin
    remote_url: https://github.com/example/app.git
    base_branch: trunk
  test_qa:
    path: /workspace/qa
    remote_name: origin
    remote_url: https://github.com/example/qa.git
`);
  const cleared = applyRuntimeEdits(configured, {}, ['repositories']);
  assert.equal(cleared.repositories, undefined, 'clearing the final repository removes the optional config section');
  const revisedRepositories = structuredClone(configured.repositories)!;
  revisedRepositories.development!.base_branch = 'release';
  const updated = applyRuntimeEdits(configured, { repositories: revisedRepositories });
  assert.equal(updated.repositories?.development?.base_branch, 'release');
  assert.equal(updated.repositories?.test_qa?.remote_url, 'https://github.com/example/qa.git', 'editing Development preserves the independent QA entry');
});


test('project MCP approvals are local, configuration-bound, and fail closed across project roots', async()=>{
 const stateRoot=await mkdtemp(path.join(os.tmpdir(),'umb-mcp-approval-'));
 const projectRoot=path.join(stateRoot,'project-a'),otherRoot=path.join(stateRoot,'project-b');
 const server={name:'inert-fixture',enabled:true,transport:'stdio' as const,command:'fixture-mcp',args:['--mode','inert'],cwd:'.',env_vars:['MCP_FIXTURE_TOKEN']};
 try {
  const approvals=new StudioMcpApprovalStore(path.join(stateRoot,'state'),'demo',projectRoot);
  assert.deepEqual(await approvals.unapprovedNames([server]),['inert-fixture']);
  assert.deepEqual(await approvals.filterApproved([server]),[]);
  await approvals.approve(server);
  assert.deepEqual(await approvals.approvedNames([server]),['inert-fixture']);
  assert.deepEqual(await new StudioMcpApprovalStore(path.join(stateRoot,'state'),'demo',otherRoot).approvedNames([server]),[],'the same project id and definition cannot cross repository roots');
  const changed={...server,args:['--mode','changed']};
  assert.deepEqual(await approvals.unapprovedNames([changed]),['inert-fixture'],'a changed definition needs a fresh local approval');
  await approvals.synchronize([changed]);
  assert.deepEqual(await approvals.approvedNames([changed]),[],'editing a definition removes its prior approval');
  await approvals.synchronize([{...server,enabled:false}]);
  assert.deepEqual(await approvals.approvedNames([server]),[],'disabling a server revokes its local approval');
  const approvalFiles=await readdir(path.join(stateRoot,'state'));
  const saved=await readFile(path.join(stateRoot,'state',approvalFiles[0]!),{encoding:'utf8'});
  assert.equal(saved.includes('MCP_FIXTURE_TOKEN'),false);
  assert.equal(saved.includes('fixture-mcp'),false,'the local approval file stores only a definition hash and name');
 } finally { await rm(stateRoot,{recursive:true,force:true}); }
});

test('MCP approval revision is serialized with launch and revocation blocks later resume', async()=>{
 const stateRoot=await mkdtemp(path.join(os.tmpdir(),'umb-mcp-approval-race-'));
 const projectRoot=path.join(stateRoot,'project');
 const server={name:'inert-fixture',enabled:true,transport:'stdio' as const,command:'fixture-mcp',args:['--mode','inert'],cwd:'.',env_vars:[]};
 try {
  const approvals=new StudioMcpApprovalStore(path.join(stateRoot,'state'),'demo',projectRoot);
  await approvals.approve(server);
  let markEntered:()=>void=()=>undefined, release:()=>void=()=>undefined;
  const entered=new Promise<void>(resolve=>{markEntered=resolve;});
  const hold=new Promise<void>(resolve=>{release=resolve;});
  const launch=approvals.withApproved([server],async approved=>{
    assert.deepEqual(approved,[server]);
    markEntered();
    await hold;
    return 'launch-authorized';
  });
  await entered;
  let revocationFinished=false;
  const revocation=approvals.synchronize([]).then(()=>{revocationFinished=true;});
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(revocationFinished,false,'revocation waits for a launch already inside the approval boundary');
  release();
  assert.equal(await launch,'launch-authorized');
  await revocation;
  await assert.rejects(
    approvals.withApproved([server],async()=> 'must-not-resume'),
    (error:unknown)=>typeof error==='object'&&error!==null&&(error as {code?:string}).code==='mcp_approval_required',
  );
 } finally { await rm(stateRoot,{recursive:true,force:true}); }
});

test('project MCP configuration is reviewed, redacted to references, and projected only for new Codex sessions',()=>{
 const server={name:'inert-fixture',enabled:true,transport:'stdio',command:'fixture-mcp',args:['--mode','inert'],cwd:'.',env_vars:['MCP_FIXTURE_TOKEN']};
 const edited=applyRuntimeEditsToYaml(configText,{'mcp_servers':[server]});
 assert.deepEqual(edited.config.mcp_servers,[server]);
 const compatible=compatibleRuntimeConfig(parseRuntimeConfig(configText),edited.config);
 assert.deepEqual(compatible.mcp_servers,[server]);
 const inventory=runtimeSettingInventory(compatible,edited.config);
 const setting=inventory.find(item=>item.path==='mcp_servers');
 assert.equal(setting?.apply_point,'next_run');
 assert.equal(setting?.pending,false);
 assert.equal(JSON.stringify(setting).includes('private-secret-sentinel'),false);
 assert.equal(JSON.stringify(setting).includes('MCP_FIXTURE_TOKEN'),true,'environment variable names remain editable but values are never read');
 const cleared=applyRuntimeEdits(edited.config,{mcp_servers:[]});
 assert.deepEqual(cleared.mcp_servers,[]);
});

test('config-only apply is atomic, live settings take effect without restart, and invalid edits preserve last good state', async () => {
  const f = await fixture();
  try {
    const loaded = await loadConfig(f.configPath, { loadEnv: false }), effective = loaded.config;
    const before = await f.manager.runtimeSource();
    const proposed = applyRuntimeEdits(parseRuntimeConfig(before.config_text), {
      'browser.diagnostics.console_errors': false,
      'browser.diagnostics.http_errors': false,
      'browser.diagnostics.capacity': 32,
      'memory.trust_yaml_seeds': true,
    });
    assert.throws(() => applyRuntimeEdits(parseRuntimeConfig(before.config_text), { 'browser.diagnostics.capacity': 0 }));
    assert.equal((await f.manager.runtimeSource()).source_revision, before.source_revision, 'invalid edits do not touch the source file');
    let activations = 0;
    const committed = await f.manager.applyRuntimeConfig({ base_revision: before.source_revision, content: serializeRuntimeConfig(proposed) }, () => true, () => { applyCompatibleRuntimeConfig(effective, proposed); activations++; });
    const reread = await f.manager.runtimeSource();
    assert.equal(committed.applied, true); assert.notEqual(reread.source_revision, before.source_revision); assert.equal(activations, 1);
    assert.equal(effective.browser.diagnostics.console_errors, false);
    assert.equal(effective.browser.diagnostics.http_errors, false);
    assert.equal(effective.browser.diagnostics.capacity, 32);
    assert.equal(effective.memory.trust_yaml_seeds, true);
    assert.equal(effective.browser.engine, 'chromium', 'unrelated context-bound settings remain unchanged in memory');
    assert.equal((await loadConfig(f.configPath, { loadEnv: false })).config.browser.diagnostics.capacity, 32);

    const goodContent = await readFile(f.configPath, 'utf8'), goodConfig = structuredClone(effective);
    await assert.rejects(() => f.manager.applyRuntimeConfig({ base_revision: reread.source_revision, content: configText.replace('allowed_origins: []', 'allowed_origins: [ftp://example.test]') }, () => true, () => { effective.browser.diagnostics.capacity = 999; }), (error: unknown) => error instanceof StudioDraftError && error.status === 422);
    assert.equal(await readFile(f.configPath, 'utf8'), goodContent, 'invalid complete candidates leave disk untouched');
    assert.deepEqual(effective, goodConfig, 'invalid candidates leave the last good in-memory config untouched');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a config apply cannot publish other drafts and concurrent revisions never produce mixed config', async () => {
  const f = await fixture();
  try {
    let state = await f.manager.runtimeSource();
    const draft = await f.manager.save({ base_revision: state.source_revision, draft_revision: null, changes: [{ path: 'knowledge/app.yaml', content: `${appYaml}# preserve draft\n` }] });
    await assert.rejects(() => f.manager.applyRuntimeConfig({ base_revision: state.source_revision, content: configText }, () => true, () => {}), (error: unknown) => error instanceof StudioDraftError && error.code === 'draft_exists');
    assert.equal((await f.manager.get()).draft_revision, draft.draft_revision); assert.equal(await readFile(f.configPath, 'utf8'), configText);
    await f.manager.discard();

    state = await f.manager.runtimeSource();
    const first = applyRuntimeEdits(parseRuntimeConfig(state.config_text), { 'browser.diagnostics.console_errors': false, 'browser.diagnostics.http_errors': false });
    const second = applyRuntimeEdits(parseRuntimeConfig(state.config_text), { 'browser.diagnostics.console_errors': true, 'browser.diagnostics.http_errors': false });
    const outcomes = await Promise.allSettled([
      f.manager.applyRuntimeConfig({ base_revision: state.source_revision, content: serializeRuntimeConfig(first) }, () => true, () => {}),
      f.manager.applyRuntimeConfig({ base_revision: state.source_revision, content: serializeRuntimeConfig(second) }, () => true, () => {}),
    ]);
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(item => item.status === 'rejected').length, 1);
    const final = parseRuntimeConfig((await f.manager.runtimeSource()).config_text);
    assert.equal(final.browser.diagnostics.http_errors, false);
    assert.ok([true, false].includes(final.browser.diagnostics.console_errors), 'disk contains one whole committed revision, never a fieldwise mixture');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('authenticated Studio runtime endpoint applies live controls and reports pending listener settings without exposing env names', async () => {
  const f = await fixture(); const studioRoot = path.join(f.root, 'studio'); await mkdir(studioRoot); await writeFile(path.join(studioRoot, 'index.html'), '<html>local studio</html>');
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, operatorCode = 'runtime-test-code';
  const loaded = await loadConfig(f.configPath, { loadEnv: false }), config = loaded.config;
  config.server.port = port;
  const published = structuredClone(config); published.server.port = 7317; published.browser.snapshot = { redact_selectors: ['input.private'] };
  await writeFile(f.configPath, serializeRuntimeConfig(published));
  let failActivation = true;
  const sharedBrowser = { applyDiagnosticCapacity: () => { if (failActivation) throw new Error('Injected activation failure'); } } as any;
  const project = { config, store: {} as any, projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot, createBrowser: () => ({} as any) };
  const otherConfig = structuredClone(config); otherConfig.project = { ...otherConfig.project, id: 'other', name: 'Other project' };
  const otherProject = { config: otherConfig, store: {} as any, projectRoot: f.root, knowledgeRoot: f.knowledgeRoot, createBrowser: () => ({} as any) };
  let stop: (() => Promise<void>) | undefined;
  try {
    stop = await serve(config, project.store, sharedBrowser, { projects: [project, otherProject], studioRoot, studioOperatorCode: operatorCode, studioSessionRoot:path.join(f.root,'session-state') });
    const login = await fetch(`${origin}/studio/api/session`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ operator_code: operatorCode }) });
    assert.equal(login.status, 200); const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    await fetch(`${origin}/studio/api/project`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'demo' }) });
    const get = () => fetch(`${origin}/studio/api/runtime-config`, { headers: { cookie } });
    const initialResponse = await get(); assert.equal(initialResponse.status, 200); const initial = await initialResponse.json() as any;
    assert.equal(initial.instance_mode, true); assert.equal(initial.listener_source, 'instance manifest');
    assert.equal(initial.settings.find((item: any) => item.path === 'server.port').editable, false, 'manifest-owned listener controls are read-only in project forms');
    const blockedListenerEdit = await fetch(`${origin}/studio/api/runtime-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'demo', source_revision: initial.source_revision, changes: { 'server.port': 7320 } }) });
    assert.equal(blockedListenerEdit.status, 409); assert.deepEqual(parseRuntimeConfig(await readFile(f.configPath, 'utf8')), published, 'an instance listener cannot be demoted into project configuration');
    assert.equal(JSON.stringify(initial).includes('STUDIO_TEST_SECRET_NAME'), true, 'only the configured environment-variable name is shown');
    assert.equal(JSON.stringify(initial).includes(process.env.STUDIO_TEST_SECRET_NAME ?? 'unused-secret-value'), false);
    const portSetting = initial.settings.find((item: any) => item.path === 'server.port');
    assert.equal(portSetting.apply_point, 'listener_restart'); assert.equal(portSetting.pending, true);
    assert.equal(initial.settings.find((item: any) => item.path === 'browser.snapshot.redact_selectors').pending, true);
    const originalRuntime = structuredClone(config);
    const failedApply = await fetch(`${origin}/studio/api/runtime-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'demo', source_revision: initial.source_revision, changes: { 'browser.diagnostics.console_errors': false, 'browser.diagnostics.capacity': 24 } }) });
    assert.equal(failedApply.status, 500); assert.deepEqual(config, originalRuntime, 'a failed in-memory activation restores the prior runtime config');
    assert.deepEqual(parseRuntimeConfig(await readFile(f.configPath, 'utf8')), published, 'failed activation restores the previous disk config');
    failActivation = false;
    const apply = await fetch(`${origin}/studio/api/runtime-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'demo', source_revision: initial.source_revision, changes: { 'browser.diagnostics.console_errors': false, 'browser.diagnostics.capacity': 24 } }) });
    assert.equal(apply.status, 200); assert.equal(config.browser.diagnostics.console_errors, false); assert.equal(config.browser.diagnostics.capacity, 24);
    const after = await (await get()).json() as any;
    assert.equal(after.settings.find((item: any) => item.path === 'browser.diagnostics.console_errors').effective, false);
    assert.equal(after.settings.find((item: any) => item.path === 'browser.diagnostics.capacity').effective, 24);
    assert.equal(after.settings.find((item: any) => item.path === 'browser.snapshot.redact_selectors').pending, true, 'an unrelated live apply never rebinds snapshot redaction rules');
    assert.equal(otherConfig.browser.diagnostics.console_errors, true, 'applying one project does not mutate an unrelated project');
    assert.equal(otherConfig.browser.diagnostics.capacity, 100);
    const invalid = await fetch(`${origin}/studio/api/runtime-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'demo', source_revision: after.source_revision, changes: { 'browser.diagnostics.capacity': 0 } }) });
    assert.equal(invalid.status, 422); assert.equal(config.browser.diagnostics.capacity, 24);
    assert.equal((await get()).status, 200, 'the same MCP listener remains available; no restart or rebind occurred');
  } finally { await stop?.(); await rm(f.root, { recursive: true, force: true }); }
});

test('unrelated form publish cannot silently apply a weaker pre-existing pending runtime policy', async () => {
  const f = await fixture(), studioRoot = path.join(f.root, 'studio'); await mkdir(studioRoot); await writeFile(path.join(studioRoot, 'index.html'), '<html>local studio</html>');
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, operatorCode = 'pending-policy-code';
  const loaded = await loadConfig(f.configPath, { loadEnv: false }), config = loaded.config;
  config.server.port = port; config.server.auth.mode = 'none';
  config.security = { high_risk: [{ action: 'click', target: { by: 'test_id', value: 'delete-record' }, description: 'Confirm delete' }] };
  const sharedBrowser = {} as any;
  let stop: (() => Promise<void>) | undefined;
  try {
    stop = await serve(config, {} as any, sharedBrowser, { studioRoot, studioOperatorCode: operatorCode, projectRoot: f.root, configPath: f.configPath, knowledgeRoot: f.knowledgeRoot });
    const login = await fetch(`${origin}/studio/api/session`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ operator_code: operatorCode }) });
    assert.equal(login.status, 200); const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    await fetch(`${origin}/studio/api/project`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'demo' }) });
    const before = await (await fetch(`${origin}/studio/api/runtime-config`, { headers: { cookie } })).json() as any;
    const security = before.settings.find((item: any) => item.path === 'security.high_risk');
    assert.equal(security.pending, true); assert.equal(security.effective.length, 1); assert.equal(security.configured, null);
    const body = { project_id: 'demo', source_revision: before.source_revision, changes: { 'project.name': 'Renamed' } };
    const blocked = await fetch(`${origin}/studio/api/runtime-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(blocked.status, 409); assert.equal((await blocked.json() as any).error, 'security_confirmation_required');
    assert.equal(config.project.name, 'Demo app'); assert.equal(await readFile(f.configPath, 'utf8'), configText, 'blocked unrelated publish makes no disk or runtime change');
    const confirmed = await fetch(`${origin}/studio/api/runtime-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, confirm_security_changes: true }) });
    assert.equal(confirmed.status, 200); assert.equal(config.project.name, 'Renamed'); assert.equal(config.security, undefined);
  } finally { await stop?.(); await rm(f.root, { recursive: true, force: true }); }
});

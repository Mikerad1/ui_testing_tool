import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { configSchema, instanceManifestSchema, parseConfigYaml } from '../src/config/config.js';
import { qaConfigSchema } from '../src/config/qa.js';
import { knowledgeDocumentSchemas } from '../src/knowledge/reconcile.js';
import { coordinationSchema } from '../src/security/coordination.js';
import { serve } from '../src/mcp/server.js';
import { StudioDraftError, StudioDraftManager } from '../src/studio/drafts.js';
import { applyCoordinationRulesToYaml } from '../src/studio/coordination-config.js';
import { parseCoordinationRules } from '../src/security/coordination.js';
import { applyInstanceManifestEditsToYaml, publishInstanceManifest, readInstanceManifest } from '../src/studio/instance-config.js';
import { applyRuntimeEditsToYaml, broadensQaAccess, parseRuntimeConfig } from '../src/studio/runtime-config.js';
import {
  COORDINATION_FORM_COVERAGE, INSTANCE_MANIFEST_FORM_COVERAGE, INSTANCE_MANIFEST_READ_ONLY,
  KNOWLEDGE_FIXED_OR_GENERATED, KNOWLEDGE_FORM_COVERAGE, PROJECT_CONFIG_FORM_COVERAGE, PROJECT_CONFIG_READ_ONLY, QA_FORM_COVERAGE,
} from '../src/studio/schema-coverage.js';

function leafPaths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    if (!value.length) return [`${prefix}[]`];
    if (value.every(item => !item || typeof item !== 'object')) return [`${prefix}[]`];
    return value.flatMap(item => leafPaths(item, `${prefix}[]`));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key));
  }
  return prefix ? [prefix] : [];
}

function schemaPaths(schema: unknown, prefix: string): string[] {
  const def = (schema as any)?._def;
  if (!def) return [prefix];
  const type = def.typeName as string;
  if (type === 'ZodEffects') return schemaPaths(def.schema, prefix);
  if (['ZodOptional', 'ZodNullable', 'ZodDefault', 'ZodCatch', 'ZodBranded', 'ZodReadonly'].includes(type)) return schemaPaths(def.innerType, prefix);
  if (type === 'ZodObject') {
    const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
    return Object.entries(shape).flatMap(([key, value]) => schemaPaths(value, prefix ? `${prefix}.${key}` : key));
  }
  if (type === 'ZodArray') return schemaPaths(def.type, `${prefix}[]`);
  if (type === 'ZodRecord') return schemaPaths(def.valueType, `${prefix}.*`);
  if (type === 'ZodUnion') return (def.options as unknown[]).flatMap(option => schemaPaths(option, prefix));
  if (type === 'ZodDiscriminatedUnion') return [...(def.options as Map<string, unknown>).values()].flatMap(option => schemaPaths(option, prefix));
  if (type === 'ZodIntersection') return [...schemaPaths(def.left, prefix), ...schemaPaths(def.right, prefix)];
  return [prefix];
}

const JSON_CONTROL_PATHS = [
  'screen.landmarks[].locator', 'screen.elements[].locator', 'screen.elements[].fallback_locators[]', 'screen.elements[].options[].locator',
  'navigation_rules.rules[].via.target', 'navigation_rules.rules[].preconditions[]',
  'workflow.preconditions[]', 'workflow.steps[].target', 'workflow.steps[].inputs.*',
];
function collapseJsonControls(paths: string[]): string[] {
  return [...new Set(paths.map(path => JSON_CONTROL_PATHS.filter(control => path === control || path.startsWith(`${control}.`)).sort((a,b)=>b.length-a.length)[0] ?? path))].sort();
}

const fullQa = {
  enabled: true,
  sources: {
    allowed_providers: ['jira', 'azure_devops', 'github'],
    providers: [
      { id: 'jira', endpoint: 'https://example.atlassian.net', credential_env: 'JIRA_TOKEN', acceptance_criteria_field_ids: ['customfield_10001'] },
      { id: 'azure_devops', endpoint: 'https://dev.azure.com/example', credential_env: 'ADO_TOKEN' },
      { id: 'github', endpoint: 'https://api.github.com', credential_env: 'GITHUB_TOKEN' },
    ],
    project_repository_mappings: [{ project_id: 'DEMO', repositories: [
      { provider: 'azure_devops', project_id: 'Project', repository: 'Repo' },
      { provider: 'github', project_id: 'mikerad1', repository: 'ui_testing_tool' },
    ] }],
  },
  github_projects: { owner: 'example-org', owner_type: 'organization', number: 7, repositories: ['example-org/storefront'], report_credential_env: 'UMB_GITHUB_ISSUES_WRITE_TOKEN' },
  limits: { max_active_runs: 3, per_run_deadline_ms: 120000, max_result_page_size: 12, max_result_page_bytes: 32768, max_context_tokens: 16000, reserved_output_tokens: 2000, max_input_tokens_per_run: 14000 },
  retention_days: 31,
  model: { endpoint: 'https://model.example/v1', credential_env: 'MODEL_TOKEN', external_data_policy: { allow_source_data: true } },
  xray: { enabled: true, endpoint: 'https://xray.cloud.getxray.app', client_id_env: 'XRAY_CLIENT', api_key_env: 'XRAY_KEY' },
  execution: { environments: [{ id: 'qa-staging', base_url: 'https://staging.example.test', classification: 'staging', safe_test_data: true }] },
};

const fullProject = {
  version: 1,
  project: { id: 'demo', name: 'Demo', base_url: 'https://app.example.test' },
  repositories: {
    development: { path: '/workspace/app', remote_name: 'origin', remote_url: 'https://github.com/example/app.git', base_branch: 'trunk' },
    test_qa: { path: '/workspace/qa-test', remote_name: 'origin', remote_url: 'https://github.com/example/qa-test.git' },
    security_qa: { path: '/workspace/qa-security', remote_name: 'origin', remote_url: 'https://github.com/example/qa-security.git' },
  },
  server: { host: '127.0.0.1', port: 7317, auth: { mode: 'token', token_env: 'UMB_TOKEN' } },
  browser: { engine: 'chromium', headless: true, ignore_https_errors: false, viewport: { width: 1440, height: 900 }, allowed_origins: ['https://app.example.test'], diagnostics: { console_errors: true, page_errors: true, failed_requests: true, http_errors: true, capacity: 100 }, snapshot: { redact_selectors: ['input.secret'] } },
  application_auth: { mode: 'workflow', workflow_id: 'sign-in' },
  coordination: { path: './umb-coordination.yaml' },
  artifacts: { directory: './.umb/artifacts', max_file_bytes: 10000, max_total_bytes: 100000, max_count: 50, max_age_days: 30 },
  security: { high_risk: [
    { action: 'click', target: { by: 'test_id', value: 'delete' }, origin: 'https://app.example.test', description: 'Delete test data' },
    { action: 'fill', target: { by: 'role', role: 'textbox', name: 'Password' }, description: 'Sensitive input' },
  ] },
  memory: { database: './.umb/memory.sqlite', environment: 'test', python_executable: '/usr/bin/python3', patterns_file: './patterns.json', persistent_learning_writes: false, trust_yaml_seeds: false },
  knowledge: { path: './knowledge' },
  mcp_servers: [
    { name: 'local-fixture', enabled: false, transport: 'stdio', command: 'fixture-mcp', args: ['--mode', 'inert'], cwd: '.', env_vars: ['MCP_FIXTURE_TOKEN'] },
    { name: 'remote-fixture', enabled: false, transport: 'streamable_http', url: 'https://mcp.example.test/mcp', bearer_token_env_var: 'MCP_FIXTURE_TOKEN', env_http_headers: [{ header: 'X-Fixture', env_var: 'MCP_FIXTURE_HEADER' }] },
  ],
  qa: fullQa,
};

test('typed form coverage matches canonical project and QA config leaves', () => {
  const config = parseConfigYaml(stringify(fullProject));
  const all = new Set(leafPaths(config));
  const qaPaths = [...all].filter(item => item.startsWith('qa.'));
  for (const path of qaPaths) all.delete(path);
  const expectedProject = new Set([...PROJECT_CONFIG_FORM_COVERAGE, ...PROJECT_CONFIG_READ_ONLY, 'coordination.path']);
  assert.deepEqual([...all].sort(), [...expectedProject].sort(), 'every CLI project-config leaf has a typed form or an explicitly read-only field');
  assert.deepEqual(qaPaths.sort(), [...QA_FORM_COVERAGE].sort(), 'every QA provider, mapping, limit, policy, Xray, and environment leaf has a typed form');
  assert.ok(COORDINATION_FORM_COVERAGE.includes('coordination.resources[]'));
  assert.deepEqual(INSTANCE_MANIFEST_FORM_COVERAGE, ['server.host', 'server.port', 'server.auth.mode', 'server.auth.token_env', 'max_browser_contexts', 'projects[]']);
  assert.deepEqual(INSTANCE_MANIFEST_READ_ONLY, ['version']);
  const configPaths = [...new Set(schemaPaths(configSchema, ''))].sort();
  assert.deepEqual(configPaths, [...new Set([...PROJECT_CONFIG_FORM_COVERAGE, ...PROJECT_CONFIG_READ_ONLY, ...QA_FORM_COVERAGE, 'coordination.path'])].sort(), 'schema drift in the canonical project config requires a GUI or an explicit read-only exception');
  assert.deepEqual([...new Set(schemaPaths(qaConfigSchema, 'qa'))].sort(), [...QA_FORM_COVERAGE].sort(), 'QA registry is checked against the live Zod schema, including discriminated provider variants');
  assert.deepEqual([...new Set(schemaPaths(instanceManifestSchema, ''))].sort(), [...INSTANCE_MANIFEST_FORM_COVERAGE, ...INSTANCE_MANIFEST_READ_ONLY].sort(), 'instance manifest schema drift cannot bypass the shared settings form');
  assert.deepEqual([...new Set(schemaPaths(coordinationSchema, 'coordination'))].filter(item=>item!=='coordination.version').sort(), [...COORDINATION_FORM_COVERAGE].filter(item=>item!=='coordination.path').sort(), 'coordination rules are compared to their strict canonical schema');
  const knowledgePaths = Object.entries(knowledgeDocumentSchemas).flatMap(([kind, schema]) => schemaPaths(schema, kind));
  const knowledgeGuiPaths = [...new Set([...KNOWLEDGE_FORM_COVERAGE, ...KNOWLEDGE_FIXED_OR_GENERATED])].sort();
  assert.deepEqual(collapseJsonControls(knowledgePaths), knowledgeGuiPaths, 'knowledge schema drift requires a typed/advanced control or a documented fixed/generated field');
});

test('QA form patches preserve comments and reject unsafe values through the CLI parser', () => {
  const source = `# keep this operator note\n${stringify(fullProject)}`;
  const applied = applyRuntimeEditsToYaml(source, { qa: { ...fullQa, limits: { ...fullQa.limits, max_active_runs: 5 } } }, []);
  assert.match(applied.content, /^# keep this operator note/m);
  assert.equal(parseRuntimeConfig(applied.content).qa?.limits.max_active_runs, 5);
  assert.equal(broadensQaAccess(undefined, applied.config.qa), true);
  assert.throws(() => applyRuntimeEditsToYaml(source, { qa: { ...fullQa, sources: { ...fullQa.sources, providers: [{ id: 'github', endpoint: 'https://user:secret@example.test/private?token=leak' }] } } }, []));
  assert.equal(applied.content.includes('JIRA_TOKEN'), true, 'authored environment-variable names round-trip; secret values are never read');
});

test('coordination YAML forms validate the canonical shape and preserve document comments', () => {
  const rules = { version: 1, resources: ['invoice'], screens: { invoices: { uses: [{ resource: 'invoice', mode: 'exclusive' }] } }, actions: { invoices: { save: { uses: [{ resource: 'invoice', mode: 'shared' }] } } }, workflows: { create_invoice: { uses: [] } }, scopes: { billing: { screens: ['invoices'], uses: [{ resource: 'invoice', mode: 'shared' }] } } };
  const edited = applyCoordinationRulesToYaml('# keep rule notes\nversion: 1\nresources: []\n', rules);
  assert.match(edited.content, /^# keep rule notes/m);
  assert.deepEqual(parseCoordinationRules(edited.rules), edited.rules);
  assert.throws(() => parseCoordinationRules({ ...rules, resources: [] }), /Unknown coordination resource/);
});

const manifestText = `# Local instance only\nversion: 1\nserver:\n  host: 127.0.0.1\n  port: 7317\n  auth:\n    mode: token\n    token_env: UMB_TOKEN\nmax_browser_contexts: 8\nprojects:\n  - ./alpha/umb.config.yaml\n  - ./beta/umb.config.yaml\n`;
const projectPaths = ['./alpha/umb.config.yaml', './beta/umb.config.yaml'];

test('instance manifest form edits only loopback controls and a reviewed subset of registered projects', () => {
  const edited = applyInstanceManifestEditsToYaml(manifestText, { 'server.port': 7444, projects: ['./beta/umb.config.yaml'] }, projectPaths);
  assert.match(edited.content, /^# Local instance only/m);
  assert.equal(edited.manifest.server.port, 7444);
  assert.deepEqual(edited.manifest.projects, ['./beta/umb.config.yaml']);
  assert.throws(() => applyInstanceManifestEditsToYaml(manifestText, { projects: ['./outside/umb.config.yaml'] }, projectPaths), /already registered/);
  assert.throws(() => applyInstanceManifestEditsToYaml(manifestText, { 'server.host': '0.0.0.0' }, projectPaths), /loopback/);
  assert.throws(() => applyInstanceManifestEditsToYaml(manifestText, { auth_token: 'secret' }, projectPaths), /Only shared/);
});

test('concurrent instance manifest applies have one revision-guarded winner', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-instance-manifest-'));
  const filename = path.join(root, 'umb.instance.yaml');
  try {
    await writeFile(filename, manifestText);
    const snapshot = await readInstanceManifest(filename);
    const left = applyInstanceManifestEditsToYaml(snapshot.text, { 'server.port': 7444 }, projectPaths).content;
    const right = applyInstanceManifestEditsToYaml(snapshot.text, { 'server.port': 7445 }, projectPaths).content;
    const outcomes = await Promise.allSettled([
      publishInstanceManifest({ filename, source_revision: snapshot.source_revision, content: left, expectedProjectPaths: projectPaths, guard: () => true }),
      publishInstanceManifest({ filename, source_revision: snapshot.source_revision, content: right, expectedProjectPaths: projectPaths, guard: () => true }),
    ]);
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(item => item.status === 'rejected').length, 1);
    assert.ok([7444, 7445].includes((await readInstanceManifest(filename)).manifest.server.port));
  } finally { await rm(root, { recursive: true, force: true }); }
});

const baseConfig = `version: 1\nproject:\n  id: demo\n  name: Demo\n  base_url: http://127.0.0.1:3000\nserver:\n  host: 127.0.0.1\n  port: 7317\n  auth: { mode: none, token_env: UMB_TOKEN }\nbrowser:\n  allowed_origins: []\nmemory:\n  database: ./.umb/memory.sqlite\n  persistent_learning_writes: false\n  trust_yaml_seeds: false\nknowledge:\n  path: ./knowledge\n`;

test('coordination publication serializes with project config/drafts and rejects stale concurrent rules', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-coordination-'));
  const configPath = path.join(root, 'umb.config.yaml'), knowledgeRoot = path.join(root, 'knowledge');
  await mkdir(knowledgeRoot, { recursive: true }); await writeFile(configPath, baseConfig);
  const manager = new StudioDraftManager({ projectRoot: root, configPath, knowledgeRoot });
  try {
    const source = await manager.runtimeSource(), expectedContent = null;
    const rules = [{ version: 1, resources: ['invoice'], screens: {}, actions: {}, workflows: {}, scopes: {} }, { version: 1, resources: ['payment'], screens: {}, actions: {}, workflows: {}, scopes: {} }];
    const outcomes = await Promise.allSettled(rules.map(value => manager.applyCoordinationFile({
      base_revision: source.source_revision, configured_path: './umb-coordination.yaml', expected_content: expectedContent,
      content: stringify(value), guard: () => true, validate: () => undefined,
    })));
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    const rejected = outcomes.find(item => item.status === 'rejected') as PromiseRejectedResult;
    assert.ok(rejected.reason instanceof StudioDraftError);
    assert.equal(rejected.reason.code, 'coordination_changed');
    assert.ok((await readFile(path.join(root, 'umb-coordination.yaml'), 'utf8')).includes('resources:'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('first coordination apply enables its validated project-local config pointer atomically', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-coordination-first-install-'));
  const configPath = path.join(root, 'umb.config.yaml'), knowledgeRoot = path.join(root, 'knowledge');
  await mkdir(knowledgeRoot, { recursive: true }); await writeFile(configPath, baseConfig);
  const manager = new StudioDraftManager({ projectRoot: root, configPath, knowledgeRoot });
  try {
    const source = await manager.runtimeSource();
    const configWithPath = baseConfig.replace('knowledge:\n  path: ./knowledge', 'coordination:\n  path: ./umb-coordination.yaml\nknowledge:\n  path: ./knowledge');
    const saved = await manager.applyCoordinationFile({
      base_revision: source.source_revision, configured_path: './umb-coordination.yaml', expected_content: null,
      content: 'version: 1\nresources: []\nscreens: {}\nactions: {}\nworkflows: {}\nscopes: {}\n',
      enable_config_path: './umb-coordination.yaml', enable_config_content: configWithPath, guard: () => true,
      validate: configText => { parseConfigYaml(configText); },
    });
    assert.equal(saved.config_updated, true);
    assert.equal(parseConfigYaml(await readFile(configPath, 'utf8')).coordination?.path, './umb-coordination.yaml');
    assert.equal(await readFile(path.join(root, 'umb-coordination.yaml'), 'utf8'), 'version: 1\nresources: []\nscreens: {}\nactions: {}\nworkflows: {}\nscopes: {}\n');
    assert.equal(saved.source_revision, (await manager.runtimeSource()).source_revision, 'the response carries the committed source revision');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('coordination Studio endpoints isolate projects and allow one stale-guarded apply without changing leases', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-coordination-api-'));
  const studioRoot = path.join(root, 'studio'); await mkdir(studioRoot, { recursive: true }); await writeFile(path.join(studioRoot, 'index.html'), '<html>local studio</html>');
  const projects: any[] = [];
  let stop: (() => Promise<void>) | undefined;
  const api = (projectId: string, screenId: string) => ({
    projectId, memoryEnvironment: 'test',
    db: { prepare: (sql: string) => ({ all: () => sql.includes("type='screen'") ? [{ canonical_key: `screen:${screenId}`, attributes_json: JSON.stringify({ actions: [{ id: 'save' }] }) }] : [] }) },
    currentYamlWorkflow: () => undefined, listBlockedWorkflowRuns: () => [],
  });
  const freePort = async () => { const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return port; };
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, operatorCode = 'advanced-config-code';
  const manifestPath = path.join(root, 'umb.instance.yaml');
  try {
    for (const [id, name, screen] of [['alpha', 'Alpha', 'home'], ['beta', 'Beta', 'beta-dashboard']] as const) {
      const projectRoot = path.join(root, id), knowledgeRoot = path.join(projectRoot, 'knowledge');
      await mkdir(knowledgeRoot, { recursive: true });
      const configPath = path.join(projectRoot, 'umb.config.yaml');
      const configYaml = baseConfig.replace('id: demo', `id: ${id}`).replace('name: Demo', `name: ${name}`).replace('port: 7317', `port: ${port}`).replace('knowledge:\n  path: ./knowledge', `coordination:\n  path: ./umb-coordination.yaml\nknowledge:\n  path: ./knowledge`);
      await writeFile(configPath, configYaml);
      await writeFile(path.join(projectRoot, 'umb-coordination.yaml'), 'version: 1\nresources: []\nscreens: {}\nactions: {}\nworkflows: {}\nscopes: {}\n');
      const config = parseConfigYaml(configYaml), store = api(id, screen);
      projects.push({ config, store, projectRoot, configPath, knowledgeRoot, createBrowser: () => ({ start: async () => {}, close: async () => {} }) });
    }
    const paths = ['./alpha/umb.config.yaml', './beta/umb.config.yaml'];
    await writeFile(manifestPath, `version: 1\nserver:\n  host: 127.0.0.1\n  port: ${port}\n  auth: { mode: none, token_env: UMB_TOKEN }\nmax_browser_contexts: 4\nprojects:\n  - ./alpha/umb.config.yaml\n  - ./beta/umb.config.yaml\n`);
    stop = await serve(projects[0]!.config, projects[0]!.store, {} as any, { projects, instanceManifestPath: manifestPath, instanceProjectPaths: paths, studioRoot, studioOperatorCode: operatorCode });
    const login = await fetch(`${origin}/studio/api/session`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ operator_code: operatorCode }) });
    assert.equal(login.status, 200); const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    const select = (project_id: string) => fetch(`${origin}/studio/api/project`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id }) });
    await select('alpha');
    const manifestResponse = await fetch(`${origin}/studio/api/instance-config`, { headers: { cookie } });
    assert.equal(manifestResponse.status, 200); const manifestView = await manifestResponse.json() as any;
    assert.equal(JSON.stringify(manifestView).includes(root), false, 'the manifest API returns project IDs/names, not filesystem paths');
    const manifestWrite = (body: unknown) => fetch(`${origin}/studio/api/instance-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const needsScopeReview = await manifestWrite({ source_revision: manifestView.source_revision, changes: { 'server.port': port }, project_ids: ['alpha'] });
    assert.equal(needsScopeReview.status, 409, 'reducing project membership requires explicit scope confirmation');
    const hiddenScopePath = await manifestWrite({ source_revision: manifestView.source_revision, changes: { projects: ['./alpha/umb.config.yaml'] } });
    assert.equal(hiddenScopePath.status, 400, 'membership must use the reviewed project-ID control, not a hidden arbitrary path field');
    assert.deepEqual((await readInstanceManifest(manifestPath)).manifest.projects, paths);
    const getRules = () => fetch(`${origin}/studio/api/coordination`, { headers: { cookie } });
    const initialResponse = await getRules(); assert.equal(initialResponse.status, 200); const initial = await initialResponse.json() as any;
    assert.deepEqual(initial.references.screens, [{ id: 'home', actions: ['save'] }]);
    assert.equal(Object.hasOwn(initial, 'file_content'), false, 'raw snapshots are internal and never returned by the Studio API');
    const rules = { version: 1, resources: ['invoice'], screens: { home: { uses: [{ resource: 'invoice', mode: 'exclusive' }] } }, actions: { home: { save: { uses: [{ resource: 'invoice', mode: 'shared' }] } } }, workflows: {}, scopes: {} };
    const send = () => fetch(`${origin}/studio/api/coordination/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'alpha', source_revision: initial.source_revision, rules_revision: initial.rules_revision, rules }) });
    const outcomes = await Promise.all([send(), send()]);
    assert.deepEqual(outcomes.map(response => response.status).sort(), [200, 409]);
    const applied = await outcomes.find(response => response.status === 200)!.json() as any;
    assert.notEqual(applied.rules_revision, initial.rules_revision, 'successful apply reports the new rules revision');
    assert.equal(applied.active_leases_unchanged, true);
    assert.equal(applied.apply_point, 'process_restart');
    const stale = await send(); assert.equal(stale.status, 409);
    await select('beta');
    const beta = await (await getRules()).json() as any;
    assert.deepEqual(beta.references.screens, [{ id: 'beta-dashboard', actions: ['save'] }], 'reference choices cannot cross project stores');
    const before = await readFile(path.join(root, 'beta/umb-coordination.yaml'), 'utf8');
    const invalid = await fetch(`${origin}/studio/api/coordination/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'beta', source_revision: beta.source_revision, rules_revision: beta.rules_revision, rules }) });
    assert.equal(invalid.status, 400, 'a rule referencing another project’s screen is rejected');
    assert.equal(await readFile(path.join(root, 'beta/umb-coordination.yaml'), 'utf8'), before);
  } finally { await stop?.(); await rm(root, { recursive: true, force: true }); }
});

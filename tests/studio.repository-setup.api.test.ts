import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config/config.js';
import { normalizeRepositoryRemoteIdentity } from '../src/config/repositories.js';
import { serve, type ServeProject } from '../src/mcp/server.js';

const freePort = async () => {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('project selector setup can inspect and save one project without selecting or modifying another', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-project-repository-api-'));
  const remote = path.join(root, 'remote.git'), checkout = path.join(root, 'checkout');
  await mkdir(checkout); execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['-C', checkout, 'init', '-b', 'trunk'], { stdio: 'ignore' });
  git(checkout, 'config', 'user.name', 'API test'); git(checkout, 'config', 'user.email', 'api-test@example.invalid');
  await writeFile(path.join(checkout, 'README.md'), 'fixture\n'); git(checkout, 'add', 'README.md'); git(checkout, 'commit', '-m', 'fixture');
  const remoteUrl = normalizeRepositoryRemoteIdentity(pathToFileURL(remote).href)!;
  git(checkout, 'remote', 'add', 'origin', remoteUrl); git(checkout, 'push', '-u', 'origin', 'trunk');

  const projects: ServeProject[] = [];
  for (const [id, name] of [['demo', 'Demo'], ['other', 'Other']] as const) {
    const projectRoot = path.join(root, id), knowledgeRoot = path.join(projectRoot, 'knowledge'), configPath = path.join(projectRoot, 'umb.config.yaml');
    await mkdir(knowledgeRoot, { recursive: true });
    await writeFile(path.join(knowledgeRoot, 'app.yaml'), `schema_version: 1\nkind: application\nid: ${id}-app\nname: ${name} app\n`);
    await writeFile(configPath, `version: 1\nproject: {id: ${id}, name: ${name}, base_url: http://127.0.0.1:3000}\nserver: {auth: {mode: none}}\nknowledge: {path: ./knowledge}\n`);
    const config = (await loadConfig(configPath, { loadEnv: false })).config;
    projects.push({ config, store: {} as any, projectRoot, configPath, knowledgeRoot, createBrowser: () => ({} as any) });
  }
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, operatorCode = 'repository-api-code';
  projects[0]!.config.server.port = port;
  const studioRoot = path.join(root, 'studio'); await mkdir(studioRoot); await writeFile(path.join(studioRoot, 'index.html'), '<html>studio</html>');
  let stop: (() => Promise<void>) | undefined;
  try {
    stop = await serve(projects[0]!.config, {} as any, {} as any, { projects, studioRoot, studioOperatorCode: operatorCode });
    const login = await fetch(`${origin}/studio/api/session`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ operator_code: operatorCode }) });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    const session = await (await fetch(`${origin}/studio/api/session`, { headers: { cookie } })).json() as any;
    assert.equal(session.selected_project_id, null, 'setup can happen before opening a project');
    assert.deepEqual(session.projects.find((item: any) => item.project_id === 'other').repositories, { development_configured: false, test_qa_configured: false, security_qa_configured: false });

    const getConfig = () => fetch(`${origin}/studio/api/runtime-config?project_id=other`, { headers: { cookie } });
    const initialResponse = await getConfig(); assert.equal(initialResponse.status, 200);
    const initial = await initialResponse.json() as any;
    const inspect = await fetch(`${origin}/studio/api/repositories/inspect`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'other', path: checkout, remote_name: 'origin' }) });
    assert.equal(inspect.status, 200);
    assert.deepEqual((await inspect.json() as any).branches, ['trunk']);

    const repositories = { development: { path: checkout, remote_name: 'origin', remote_url: remoteUrl, base_branch: 'trunk' }, test_qa: { path: checkout, remote_name: 'origin', remote_url: remoteUrl } };
    const save = (sourceRevision: string, value: unknown) => fetch(`${origin}/studio/api/runtime-config/apply`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ project_id: 'other', source_revision: sourceRevision, changes: { repositories: value }, project_setup: true }) });
    const applied = await save(initial.source_revision, repositories);
    assert.equal(applied.status, 200, await applied.text());
    assert.deepEqual((await loadConfig(projects[1]!.configPath!, { loadEnv: false })).config.repositories, repositories);
    assert.equal((await loadConfig(projects[0]!.configPath!, { loadEnv: false })).config.repositories, undefined, 'the other project remains unchanged');

    const stale = await save(initial.source_revision, repositories);
    assert.equal(stale.status, 409, 'stale project revisions cannot overwrite the saved repository map');
    const updated = await (await getConfig()).json() as any;
    const invalid = await save(updated.source_revision, { development: { ...repositories.development, base_branch: 'missing' } });
    assert.equal(invalid.status, 422);
    assert.equal((await loadConfig(projects[1]!.configPath!, { loadEnv: false })).config.repositories?.development?.base_branch, 'trunk', 'failed validation leaves the saved config unchanged');

    const clearRevision = await (await getConfig()).json() as any;
    const cleared = await save(clearRevision.source_revision, { development: repositories.development });
    assert.equal(cleared.status, 200, await cleared.text());
    const afterClear = (await loadConfig(projects[1]!.configPath!, { loadEnv: false })).config.repositories;
    assert.equal(afterClear?.development?.base_branch, 'trunk', 'clearing an optional repository preserves Development');
    assert.equal(afterClear?.test_qa, undefined);
  } finally { await stop?.(); await rm(root, { recursive: true, force: true }); }
});

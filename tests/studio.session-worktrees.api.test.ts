import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseConfigYaml } from '../src/config/config.js';
import { Store } from '../src/memory/store.js';
import { serve, type ServeProject } from '../src/mcp/server.js';

const freePort = async () => {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('authenticated worktree APIs allocate, isolate by project, reopen exact paths, and bind dirty cleanup confirmation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-worktree-api-'));
  const remote = path.join(root, 'remote.git'), checkout = path.join(root, 'checkout');
  await mkdir(checkout); execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['-C', checkout, 'init', '-b', 'main'], { stdio: 'ignore' });
  git(checkout, 'config', 'user.name', 'Worktree API'); git(checkout, 'config', 'user.email', 'worktree-api@example.invalid');
  await writeFile(path.join(checkout, 'README.md'), 'fixture\n'); git(checkout, 'add', 'README.md'); git(checkout, 'commit', '-m', 'fixture');
  const remoteUrl = pathToFileURL(remote).href;
  git(checkout, 'remote', 'add', 'origin', remoteUrl); git(checkout, 'push', '-u', 'origin', 'main');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  const projects: ServeProject[] = [];
  const stores: Store[] = [];
  for (const id of ['project-a', 'project-b']) {
    const projectRoot = path.join(root, id), knowledgeRoot = path.join(projectRoot, 'knowledge');
    await mkdir(knowledgeRoot, { recursive: true });
    const config = parseConfigYaml(`version: 1\nproject: {id: ${id}, name: ${id}, base_url: http://127.0.0.1:3000}\nserver: {auth: {mode: none}}\nrepositories:\n  development: {path: ${checkout}, remote_name: origin, remote_url: ${remoteUrl}, base_branch: main}\n`);
    const store = new Store(path.join(projectRoot, 'memory.sqlite'), id);
    stores.push(store);
    projects.push({ config, store, projectRoot, configPath: path.join(projectRoot, 'umb.config.yaml'), knowledgeRoot, createBrowser: () => ({} as any) });
  }
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, operatorCode = 'worktree-api-code';
  projects[0]!.config.server.port = port;
  const studioRoot = path.join(root, 'studio'); await mkdir(studioRoot); await writeFile(path.join(studioRoot, 'index.html'), '<html>studio</html>');
  let stop: (() => Promise<void>) | undefined;
  try {
    stop = await serve(projects[0]!.config, stores[0]!, {} as any, { projects, studioRoot, studioOperatorCode: operatorCode, sessionWorktreeRoot: path.join(root, 'managed') });
    const unauthorized = await fetch(`${origin}/studio/api/worktrees?project_id=project-a`);
    assert.equal(unauthorized.status, 401);
    const login = await fetch(`${origin}/studio/api/session`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ operator_code: operatorCode }) });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    const post = (route: string, body: unknown) => fetch(`${origin}/studio/api/worktrees/${route}`, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const sessionId = 'd8d74359-8f39-4335-8c7d-7800e1156a24';
    const allocated = await post('allocate', { project_id: 'project-a', session_id: sessionId, role: 'dev' });
    assert.equal(allocated.status, 201);
    const allocation = await allocated.json() as any;
    assert.equal(allocation.workspace.working_directory, allocation.worktree.worktree_path);
    assert.equal(allocation.workspace.access_mode, 'read_write');
    assert.match(allocation.worktree.worktree_path, /managed[\\/]project-a[\\/]/);

    const otherList = await (await fetch(`${origin}/studio/api/worktrees?project_id=project-b`, { headers: { cookie } })).json() as any;
    assert.deepEqual(otherList.worktrees, []);
    const qaWithoutSource = await post('allocate', { project_id: 'project-b', session_id: 'fef09d50-8e08-45c9-a255-a9e6fa6f373e', role: 'test_qa' });
    assert.equal(qaWithoutSource.status, 422);
    assert.equal((await qaWithoutSource.json() as any).error, 'qa_source_required');

    const reopened = await post('reopen', { project_id: 'project-a', session_id: sessionId });
    assert.equal(reopened.status, 200);
    const resumed = await reopened.json() as any;
    assert.equal(resumed.workspace.working_directory, allocation.worktree.worktree_path);
    assert.equal(resumed.worktree.base_commit, allocation.worktree.base_commit);

    await writeFile(path.join(allocation.worktree.worktree_path, 'README.md'), 'dirty from API test\n');
    const cleanup = await post('cleanup', { project_id: 'project-a', session_id: sessionId, confirmed: true });
    assert.equal(cleanup.status, 409);
    const review = await cleanup.json() as any;
    assert.equal(review.worktree.dirty, true);
    assert.match(review.message, /changed after the cleanup review/);
    const confirmed = await post('cleanup', { project_id: 'project-a', session_id: sessionId, confirmed: true, dirty_fingerprint: review.worktree.dirty_fingerprint });
    assert.equal(confirmed.status, 200);
    assert.equal((await confirmed.json() as any).worktree.health, 'removed');
  } finally {
    await stop?.();
    for (const store of stores) store.close();
    await rm(root, { recursive: true, force: true });
  }
});

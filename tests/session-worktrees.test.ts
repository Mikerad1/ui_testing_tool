import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseConfigYaml } from '../src/config/config.js';
import { Store } from '../src/memory/store.js';
import { CoordinationManager } from '../src/security/coordination.js';
import { SessionWorktreeError, SessionWorktreeManager } from '../src/studio/session-worktrees.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const session = () => randomUUID();
const readNormalizedText = async (file: string) => (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');

async function fixture(testQa = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-session-worktrees-'));
  const remote = path.join(root, 'remote.git');
  const development = path.join(root, 'development');
  const qa = path.join(root, 'test-qa');
  await mkdir(development);
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['-C', development, 'init', '-b', 'main'], { stdio: 'ignore' });
  git(development, 'config', 'user.name', 'Worktree test');
  git(development, 'config', 'user.email', 'worktree@example.invalid');
  await writeFile(path.join(development, 'README.md'), 'base\n');
  git(development, 'add', 'README.md'); git(development, 'commit', '-m', 'base');
  const remoteUrl = pathToFileURL(remote).href;
  git(development, 'remote', 'add', 'origin', remoteUrl); git(development, 'push', '-u', 'origin', 'main');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  if (testQa) {
    execFileSync('git', ['clone', remote, qa], { stdio: 'ignore' });
    git(qa, 'remote', 'set-url', 'origin', remoteUrl);
    git(qa, 'config', 'user.name', 'Worktree test');
    git(qa, 'config', 'user.email', 'worktree@example.invalid');
  }
  const database = path.join(root, 'store.sqlite');
  const store = new Store(database, 'project-a');
  const coordination = new CoordinationManager([{ projectId: 'project-a' }]);
  const worktreeRoot = path.join(root, 'managed-worktrees');
  const manager = new SessionWorktreeManager(store.sessionWorktrees, 'project-a', coordination, worktreeRoot);
  const config = (projectId = 'project-a', includeQa = testQa) => parseConfigYaml(`version: 1\nproject: { id: ${projectId}, name: Fixture, base_url: http://127.0.0.1:3000 }\nrepositories:\n  development: { path: ${development}, remote_name: origin, remote_url: ${remoteUrl}, base_branch: main }\n${includeQa ? `  test_qa: { path: ${qa}, remote_name: origin, remote_url: ${remoteUrl} }\n` : ''}`);
  return { root, remote, development, qa, remoteUrl, store, coordination, worktreeRoot, manager, config };
}

test('concurrent Dev sessions get unique branches and paths, and project worktrees stay isolated', async () => {
  const f = await fixture();
  let other: Store | undefined;
  try {
    await writeFile(path.join(f.development, 'README.md'), 'uncommitted source edit\n');
    await writeFile(path.join(f.development, 'source-only.txt'), 'not part of the recorded base commit\n');
    const [firstId, secondId] = [session(), session()];
    const [first, second] = await Promise.all([
      f.manager.allocate(f.config(), { session_id: firstId, role: 'dev' }),
      f.manager.allocate(f.config(), { session_id: secondId, role: 'dev' }),
    ]);
    assert.notEqual(first.branch, second.branch);
    assert.notEqual(first.worktree_path, second.worktree_path);
    assert.equal(first.base_commit, second.base_commit);
    assert.equal(first.access_mode, 'read_write');
    assert.equal(first.source_dirty, true);
    assert.equal(await readNormalizedText(path.join(first.worktree_path, 'README.md')), 'base\n');
    await assert.rejects(readFile(path.join(first.worktree_path, 'source-only.txt'), 'utf8'), { code: 'ENOENT' });
    assert(git(f.development, 'branch', '--list', first.branch!).includes(first.branch!));

    const otherCoordination = new CoordinationManager([{ projectId: 'project-b' }]);
    other = new Store(path.join(f.root, 'store.sqlite'), 'project-b');
    const otherManager = new SessionWorktreeManager(other.sessionWorktrees, 'project-b', otherCoordination, f.worktreeRoot);
    const third = await otherManager.allocate(f.config('project-b', false), { session_id: firstId, role: 'dev' });
    assert.notEqual(third.worktree_path, first.worktree_path);
    assert.notEqual(third.branch, first.branch);
    assert.match(third.worktree_path, /managed-worktrees[\\/]project-b[\\/]/);
    assert.deepEqual(f.manager.store.list().map(record => record.session_id).sort(), [firstId, secondId].sort());
  } finally { other?.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('QA snapshots the configured role repository HEAD as detached read-only and records excluded source changes', async () => {
  const f = await fixture(true);
  try {
    await writeFile(path.join(f.qa, 'local-not-committed.txt'), 'excluded\n');
    const snapshot = await f.manager.allocate(f.config(), { session_id: session(), role: 'test_qa' });
    assert.equal(snapshot.repository_path, await realpath(f.qa));
    assert.equal(snapshot.access_mode, 'read_only');
    assert.equal(snapshot.branch, null);
    assert.equal(snapshot.base_commit, git(f.qa, 'rev-parse', 'HEAD'));
    assert.equal(snapshot.source_dirty, true);
    assert.equal(snapshot.dirty, false);
    assert.match(snapshot.notice ?? '', /uncommitted changes/);
    assert.equal(await readNormalizedText(path.join(snapshot.worktree_path, 'README.md')), 'base\n');
    await assert.rejects(readFile(path.join(snapshot.worktree_path, 'local-not-committed.txt'), 'utf8'), { code: 'ENOENT' });

    const qaOnlyConfig = parseConfigYaml(`version: 1\nproject: { id: project-a, name: QA only, base_url: http://127.0.0.1:3000 }\nrepositories:\n  test_qa: { path: ${f.qa}, remote_name: origin, remote_url: ${f.remoteUrl} }\n`);
    const withoutDevelopment = await f.manager.allocate(qaOnlyConfig, { session_id: session(), role: 'test_qa' });
    assert.equal(withoutDevelopment.health, 'ready', 'a configured QA repository does not require a current Dev repository setting');
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('QA without a role repository requires an explicitly approved Dev target worktree', async () => {
  const f = await fixture(false);
  try {
    await assert.rejects(f.manager.allocate(f.config(), { session_id: session(), role: 'test_qa' }), (error: unknown) => error instanceof SessionWorktreeError && error.code === 'qa_source_required');
    const dev = await f.manager.allocate(f.config(), { session_id: session(), role: 'dev' });
    await assert.rejects(f.manager.allocate(f.config(), { session_id: session(), role: 'test_qa', source_session_id: dev.session_id }), (error: unknown) => error instanceof SessionWorktreeError && error.code === 'target_approval_required');
    const qa = await f.manager.allocate(f.config(), { session_id: session(), role: 'test_qa', source_session_id: dev.session_id, approved_target_worktree: true });
    assert.equal(qa.repository_role, 'development');
    assert.equal(qa.source_session_id, dev.session_id);
    assert.equal(qa.access_mode, 'read_only');
    assert.equal(qa.base_commit, dev.head_commit);
    assert.equal(qa.health, 'ready');
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('cleanup binds confirmation to dirty content and leaves changed work untouched', async () => {
  const f = await fixture();
  try {
    const snapshot = await f.manager.allocate(f.config(), { session_id: session(), role: 'dev' });
    await writeFile(path.join(snapshot.worktree_path, 'README.md'), 'first uncommitted edit\n');
    const dirty = await f.manager.inspect(snapshot.session_id);
    assert.equal(dirty.dirty, true);
    await assert.rejects(f.manager.cleanup(snapshot.session_id, true), (error: unknown) => error instanceof SessionWorktreeError && error.code === 'worktree_changed');
    assert.equal(await readFile(path.join(snapshot.worktree_path, 'README.md'), 'utf8'), 'first uncommitted edit\n');
    await writeFile(path.join(snapshot.worktree_path, 'README.md'), 'different edit with same status\n');
    const changed = await f.manager.inspect(snapshot.session_id);
    assert.notEqual(changed.dirty_fingerprint, dirty.dirty_fingerprint, 'dirty confirmation changes when tracked content changes without changing its status');
    await assert.rejects(f.manager.cleanup(snapshot.session_id, true, dirty.dirty_fingerprint!), (error: unknown) => error instanceof SessionWorktreeError && error.snapshot?.dirty_fingerprint !== dirty.dirty_fingerprint);
    assert.equal(await readFile(path.join(snapshot.worktree_path, 'README.md'), 'utf8'), 'different edit with same status\n');
    const reviewed = await f.manager.inspect(snapshot.session_id);
    const removed = await f.manager.cleanup(snapshot.session_id, true, reviewed.dirty_fingerprint!);
    assert.equal(removed.health, 'removed');
    assert.equal((await f.manager.inspect(snapshot.session_id)).health, 'removed');
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('resume after manager restart uses the exact recorded path and revision without allocating a fallback', async () => {
  const f = await fixture();
  try {
    const original = await f.manager.allocate(f.config(), { session_id: session(), role: 'dev' });
    const restarted = new SessionWorktreeManager(f.store.sessionWorktrees, 'project-a', new CoordinationManager([{ projectId: 'project-a' }]), f.worktreeRoot);
    const resumed = await restarted.reopen(original.session_id);
    assert.equal(resumed.worktree_path, original.worktree_path);
    assert.equal(resumed.base_commit, original.base_commit);
    assert.equal(resumed.branch, original.branch);
    assert.deepEqual(f.store.sessionWorktrees.list().map(record => record.worktree_path), [original.worktree_path]);

    git(f.development, 'remote', 'set-url', 'origin', pathToFileURL(f.remote + '-different').href);
    await assert.rejects(restarted.reopen(original.session_id), (error: unknown) => error instanceof SessionWorktreeError && error.code === 'repository_identity_changed');
    assert.equal(await readNormalizedText(path.join(original.worktree_path, 'README.md')), 'base\n');
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('missing worktrees and Git locks are reported without replacing the recorded workspace', async () => {
  const f = await fixture();
  try {
    const locked = await f.manager.allocate(f.config(), { session_id: session(), role: 'dev' });
    git(f.development, 'worktree', 'lock', '--reason', 'fixture lock', locked.worktree_path);
    assert.equal((await f.manager.inspect(locked.session_id)).health, 'locked');
    await assert.rejects(f.manager.reopen(locked.session_id), (error: unknown) => error instanceof SessionWorktreeError && error.code === 'worktree_locked');
    git(f.development, 'worktree', 'unlock', locked.worktree_path);
    await f.manager.cleanup(locked.session_id, true);

    const missing = await f.manager.allocate(f.config(), { session_id: session(), role: 'dev' });
    await rm(missing.worktree_path, { recursive: true, force: true });
    assert.equal((await f.manager.inspect(missing.session_id)).health, 'missing');
    await assert.rejects(f.manager.reopen(missing.session_id), (error: unknown) => error instanceof SessionWorktreeError && error.code === 'worktree_missing');
    assert.equal(f.store.sessionWorktrees.list().filter(record => record.session_id === missing.session_id).length, 1);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test('altered Dev branches are rejected and cleanup_pending can be reconciled after an interrupted removal', async () => {
  const f = await fixture();
  try {
    const changed = await f.manager.allocate(f.config(), { session_id: session(), role: 'dev' });
    git(changed.worktree_path, 'checkout', '--detach');
    assert.equal((await f.manager.inspect(changed.session_id)).health, 'changed');
    await assert.rejects(f.manager.reopen(changed.session_id), (error: unknown) => error instanceof SessionWorktreeError && error.code === 'worktree_changed');

    const interrupted = await f.manager.allocate(f.config(), { session_id: session(), role: 'dev' });
    f.store.sessionWorktrees.update(interrupted.session_id, { state: 'cleanup_pending' });
    await rm(interrupted.worktree_path, { recursive: true, force: true });
    git(f.development, 'worktree', 'prune', '--expire', 'now');
    const recovered = await f.manager.cleanup(interrupted.session_id, true);
    assert.equal(recovered.health, 'removed');
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

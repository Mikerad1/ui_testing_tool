import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseConfigYaml, type Config } from '../src/config/config.js';
import { normalizeRepositoryRemoteIdentity } from '../src/config/repositories.js';
import { inspectRepository, snapshotProjectRepositories, validateProjectRepositories } from '../src/studio/repositories.js';

const baseConfig = `version: 1
project: {id: demo, name: Demo, base_url: http://127.0.0.1:3000}
`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function treeBytes(root: string): Promise<string> {
  const parts: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory);
    for (const name of entries.sort()) {
      const absolute = path.join(directory, name), relative = path.relative(root, absolute), info = await stat(absolute);
      if (info.isDirectory()) { parts.push(`dir:${relative}`); await visit(absolute); }
      else parts.push(`file:${relative}:${(await readFile(absolute)).toString('base64')}`);
    }
  };
  await visit(root);
  return parts.join('\n');
}

async function gitFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-repository-config-'));
  const checkout = path.join(root, 'checkout'), remote = path.join(root, 'remote.git');
  await mkdir(checkout);
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['-C', checkout, 'init', '-b', 'trunk'], { stdio: 'ignore' });
  git(checkout, 'config', 'user.name', 'Repository test');
  git(checkout, 'config', 'user.email', 'repository-test@example.invalid');
  await writeFile(path.join(checkout, 'README.md'), 'fixture\n');
  git(checkout, 'add', 'README.md');
  git(checkout, 'commit', '-m', 'fixture');
  const remoteUrl = pathToFileURL(remote).href;
  git(checkout, 'remote', 'add', 'origin', remoteUrl);
  git(checkout, 'push', '-u', 'origin', 'trunk');
  return { root, checkout, remoteUrl: normalizeRepositoryRemoteIdentity(remoteUrl)! };
}

test('legacy projects remain valid and the repository config rejects credentialed remotes', () => {
  assert.equal(parseConfigYaml(baseConfig).repositories, undefined);
  const configured = parseConfigYaml(`${baseConfig}repositories:\n  development:\n    path: /workspace/app\n    remote_name: origin\n    remote_url: https://github.com/example/app.git\n    base_branch: trunk\n  test_qa:\n    path: /workspace/qa\n    remote_name: upstream\n    remote_url: ssh://github.com/example/qa.git\n`);
  assert.equal(configured.repositories?.development?.base_branch, 'trunk');
  assert.equal(configured.repositories?.test_qa?.remote_name, 'upstream');
  assert.equal(configured.repositories?.security_qa, undefined);
  assert.throws(() => parseConfigYaml(`${baseConfig}repositories:\n  test_qa:\n    path: /workspace/qa\n    remote_name: origin\n    remote_url: https://user:secret@github.com/example/qa.git\n`));
});

test('repository inspection lists configured remote branches and validation is read-only', async () => {
  const fixture = await gitFixture();
  try {
    const configured = { development: { path: fixture.checkout, remote_name: 'origin', remote_url: fixture.remoteUrl, base_branch: 'trunk' } };
    const before = await treeBytes(path.join(fixture.checkout, '.git'));
    const beforeRemote = await treeBytes(path.join(fixture.root, 'remote.git'));
    const inspected = await inspectRepository(fixture.checkout, 'origin');
    assert.deepEqual(inspected.branches, ['trunk']);
    assert.deepEqual(inspected.remotes, [{ name: 'origin', remote_url: fixture.remoteUrl }]);
    assert.deepEqual(await validateProjectRepositories(configured), { valid: true, issues: [] });
    assert.equal(await treeBytes(path.join(fixture.checkout, '.git')), before, 'read-only inspection must not change checkout metadata');
    assert.equal(await treeBytes(path.join(fixture.root, 'remote.git')), beforeRemote, 'read-only branch queries must not change the bare remote');
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test('repository validation reports a changed remote, a missing base branch, and an invalid checkout without echoing paths', async () => {
  const fixture = await gitFixture();
  try {
    const base = { path: fixture.checkout, remote_name: 'origin', remote_url: fixture.remoteUrl };
    const missingBranch = await validateProjectRepositories({ development: { ...base, base_branch: 'main' } });
    assert.equal(missingBranch.valid, false);
    assert.equal(missingBranch.issues[0]?.code, 'base_branch_missing');
    const wrongRemote = await validateProjectRepositories({ development: { ...base, remote_url: 'https://github.com/example/wrong.git', base_branch: 'trunk' } });
    assert.equal(wrongRemote.issues[0]?.code, 'remote_identity_changed');
    const missingPath = await validateProjectRepositories({ test_qa: { path: path.join(fixture.root, 'missing-private-checkout'), remote_name: 'origin', remote_url: fixture.remoteUrl } });
    assert.equal(missingPath.issues[0]?.code, 'repository_path_unavailable');
    assert.equal(JSON.stringify(missingPath).includes(fixture.root), false, 'diagnostics do not echo local paths');
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test('remote access failures are actionable and do not reveal the configured local URL', async () => {
  const fixture = await gitFixture();
  try {
    const offlineUrl = pathToFileURL(path.join(fixture.root, 'offline-remote.git')).href;
    git(fixture.checkout, 'remote', 'set-url', 'origin', offlineUrl);
    const result = await validateProjectRepositories({ development: { path: fixture.checkout, remote_name: 'origin', remote_url: normalizeRepositoryRemoteIdentity(offlineUrl)!, base_branch: 'trunk' } });
    assert.equal(result.valid, false);
    assert.equal(result.issues[0]?.code, 'remote_unavailable');
    assert.equal(JSON.stringify(result).includes(fixture.root), false);
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test('repository snapshots are project scoped, cloned, and content versioned', () => {
  const config = parseConfigYaml(`${baseConfig}repositories:\n  development:\n    path: /workspace/app\n    remote_name: origin\n    remote_url: https://github.com/example/app.git\n    base_branch: trunk\n`) as Config;
  const first = snapshotProjectRepositories(config);
  config.repositories!.development!.base_branch = 'release';
  assert.equal(first.repositories?.development?.base_branch, 'trunk');
  const second = snapshotProjectRepositories(config);
  assert.equal(first.project_id, 'demo');
  assert.notEqual(first.config_revision, second.config_revision);
});

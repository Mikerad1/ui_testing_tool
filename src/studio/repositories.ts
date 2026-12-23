import { execFile } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeRepositoryRemoteIdentity, type ProjectRepositories, type RepositoryRole } from '../config/repositories.js';
import type { Config } from '../config/config.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 12_000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;
const remoteNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type InspectedRepository = {
  repository_root: string;
  remotes: Array<{ name: string; remote_url: string }>;
  branches: string[];
};
export type RepositoryValidationIssue = { role: RepositoryRole; code: string; message: string };
export type RepositoryValidationResult = { valid: boolean; issues: RepositoryValidationIssue[] };

export type ProjectRepositorySnapshot = {
  project_id: string;
  config_revision: string;
  repositories?: ProjectRepositories;
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function snapshotProjectRepositories(config: Pick<Config, 'project' | 'repositories'>): ProjectRepositorySnapshot {
  const repositories = config.repositories ? structuredClone(config.repositories) : undefined;
  const config_revision = createHash('sha256').update(stableJson(repositories ?? null)).digest('hex');
  return { project_id: config.project.id, config_revision, ...(repositories ? { repositories } : {}) };
}

function git(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', ['-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
  }).then(result => ({ stdout: String(result.stdout), stderr: String(result.stderr) }));
}

function safeGitFailure(error: unknown): { code: string; message: string } {
  const candidate = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  if (candidate.code === 'ENOENT') return { code: 'git_unavailable', message: 'Git is not available on this computer.' };
  if (candidate.killed || candidate.signal === 'SIGTERM') return { code: 'git_timeout', message: 'Git validation timed out. Check repository access and try again.' };
  return { code: 'git_validation_failed', message: 'Git could not inspect this repository. Check its path, remote, and access.' };
}

async function checkoutRoot(repositoryPath: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(repositoryPath);
    await access(resolved, constants.R_OK | constants.X_OK);
  } catch {
    throw { code: 'repository_path_unavailable', message: 'Choose a local repository folder that exists and is readable.' };
  }
  let output: string;
  try {
    ({ stdout: output } = await git(resolved, ['rev-parse', '--show-toplevel']));
  } catch (error) {
    const safe = safeGitFailure(error);
    if (safe.code === 'git_validation_failed') throw { code: 'not_git_repository', message: 'Choose the root folder of a local Git repository.' };
    throw safe;
  }
  let root: string;
  try { root = await realpath(output.trim()); }
  catch { throw { code: 'repository_path_unavailable', message: 'The repository root could not be read.' }; }
  if (path.resolve(root) !== path.resolve(resolved)) {
    throw { code: 'repository_root_mismatch', message: 'Choose the repository root folder, not a folder inside the checkout.' };
  }
  return root;
}

async function remoteUrl(root: string, name: string): Promise<string> {
  if (!remoteNamePattern.test(name)) throw { code: 'invalid_remote', message: 'Choose a valid configured Git remote.' };
  let raw: string;
  try { ({ stdout: raw } = await git(root, ['remote', 'get-url', name])); }
  catch { throw { code: 'remote_missing', message: 'The selected remote is not configured in this repository.' }; }
  const identity = normalizeRepositoryRemoteIdentity(raw.trim());
  if (!identity) throw { code: 'remote_unsupported', message: 'The selected remote must use HTTP(S), SSH, or a local file URL.' };
  return identity;
}

async function branchNames(root: string, remoteName: string): Promise<string[]> {
  let output: string;
  try { ({ stdout: output } = await git(root, ['ls-remote', '--heads', '--refs', remoteName])); }
  catch { throw { code: 'remote_unavailable', message: 'The configured remote could not be reached with the available Git credentials.' }; }
  const branches = output.split(/\r?\n/).flatMap(line => {
    const tab = line.indexOf('\t');
    if (tab < 0) return [];
    const ref = line.slice(tab + 1);
    return ref.startsWith('refs/heads/') ? [ref.slice('refs/heads/'.length)] : [];
  });
  return [...new Set(branches)].sort((a, b) => a.localeCompare(b)).slice(0, 2000);
}

export async function inspectRepository(repositoryPath: string, selectedRemote?: string): Promise<InspectedRepository> {
  const root = await checkoutRoot(repositoryPath);
  let output: string;
  try { ({ stdout: output } = await git(root, ['remote'])); }
  catch (error) { throw safeGitFailure(error); }
  const names = output.split(/\r?\n/).map(item => item.trim()).filter(name => remoteNamePattern.test(name));
  const remotes: InspectedRepository['remotes'] = [];
  for (const name of names.slice(0, 32)) {
    try { remotes.push({ name, remote_url: await remoteUrl(root, name) }); }
    catch { /* Invalid or unavailable remotes are omitted from the picker. */ }
  }
  const branches = selectedRemote ? await branchNames(root, selectedRemote) : [];
  return { repository_root: root, remotes, branches };
}

async function validateRepository(role: RepositoryRole, repository: NonNullable<ProjectRepositories[RepositoryRole]>): Promise<RepositoryValidationIssue[]> {
  const issues: RepositoryValidationIssue[] = [];
  let root: string;
  try { root = await checkoutRoot(repository.path); }
  catch (error) {
    const safe = error as { code?: string; message?: string };
    return [{ role, code: safe.code ?? 'repository_invalid', message: safe.message ?? 'Repository validation failed.' }];
  }
  let identity: string;
  try { identity = await remoteUrl(root, repository.remote_name); }
  catch (error) {
    const safe = error as { code?: string; message?: string };
    return [{ role, code: safe.code ?? 'remote_invalid', message: safe.message ?? 'Repository remote validation failed.' }];
  }
  if (identity !== repository.remote_url) {
    issues.push({ role, code: 'remote_identity_changed', message: 'The configured remote identity no longer matches this checkout. Inspect the repository and select its current remote.' });
    return issues;
  }
  let branches: string[];
  try { branches = await branchNames(root, repository.remote_name); }
  catch (error) {
    const safe = error as { code?: string; message?: string };
    return [{ role, code: safe.code ?? 'remote_unavailable', message: safe.message ?? 'The configured remote could not be reached.' }];
  }
  if (role === 'development') {
    const branch = (repository as ProjectRepositories['development'])?.base_branch;
    if (!branch || !branches.includes(branch)) issues.push({ role, code: 'base_branch_missing', message: 'The configured Development base branch was not found on the selected remote.' });
  }
  return issues;
}

export async function validateProjectRepositories(repositories?: ProjectRepositories): Promise<RepositoryValidationResult> {
  const issues: RepositoryValidationIssue[] = [];
  if (!repositories) return { valid: true, issues };
  for (const role of ['development', 'test_qa', 'security_qa'] as const) {
    const repository = repositories[role];
    if (!repository) continue;
    issues.push(...await validateRepository(role, repository));
  }
  return { valid: issues.length === 0, issues };
}

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { access, lstat, mkdir, readlink, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { Config } from '../config/config.js';
import { normalizeRepositoryRemoteIdentity, type RepositoryRole } from '../config/repositories.js';
import type { CoordinationManager, LeasePlan } from '../security/coordination.js';
import { snapshotProjectRepositories } from './repositories.js';

const execFileAsync = promisify(execFile);
const sessionIdSchema = z.string().uuid();
const roleSchema = z.enum(['dev', 'test_qa', 'security_qa']);
const accessModeSchema = z.enum(['read_only', 'read_write']);
const stateSchema = z.enum(['allocating', 'ready', 'cleanup_pending', 'removed', 'failed', 'stale']);

export type AgentWorktreeRole = z.infer<typeof roleSchema>;
export type AgentWorkspaceAccessMode = z.infer<typeof accessModeSchema>;
export type SessionWorktreeState = z.infer<typeof stateSchema>;

export type SessionWorktreeRecord = {
  project_id: string;
  session_id: string;
  role: AgentWorktreeRole;
  repository_role: RepositoryRole;
  repository_path: string;
  remote_name: string;
  repository_identity: string;
  configuration_revision: string;
  base_commit: string;
  base_branch: string | null;
  branch: string | null;
  worktree_path: string;
  source_session_id: string | null;
  lease_id: string;
  access_mode: AgentWorkspaceAccessMode;
  source_dirty: boolean;
  state: SessionWorktreeState;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

export type SessionWorktreeSnapshot = SessionWorktreeRecord & {
  health: 'ready' | 'missing' | 'changed' | 'locked' | 'cleanup_pending' | 'removed' | 'failed';
  head_commit: string | null;
  dirty: boolean;
  dirty_count: number;
  dirty_fingerprint: string | null;
  notice: string | null;
};

export class SessionWorktreeError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409, readonly snapshot?: SessionWorktreeSnapshot) {
    super(message);
    this.name = 'SessionWorktreeError';
  }
}

type NewWorktree = Omit<SessionWorktreeRecord, 'created_at' | 'updated_at' | 'error_code' | 'error_message' | 'state'>;
type DbRow = Omit<SessionWorktreeRecord, 'source_dirty'> & { source_dirty: number };

export function migrateSessionWorktreesV28(database: Database.Database): void {
  database.exec(`CREATE TABLE session_worktrees(
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL CHECK(length(session_id) BETWEEN 1 AND 256),
    role TEXT NOT NULL CHECK(role IN ('dev','test_qa','security_qa')),
    repository_role TEXT NOT NULL CHECK(repository_role IN ('development','test_qa','security_qa')),
    repository_path TEXT NOT NULL CHECK(length(repository_path) BETWEEN 1 AND 4096),
    remote_name TEXT NOT NULL CHECK(length(remote_name) BETWEEN 1 AND 64),
    repository_identity TEXT NOT NULL CHECK(length(repository_identity) BETWEEN 1 AND 2048),
    configuration_revision TEXT NOT NULL CHECK(length(configuration_revision)=64),
    base_commit TEXT NOT NULL CHECK(length(base_commit) IN (40,64)),
    base_branch TEXT,
    branch TEXT,
    worktree_path TEXT NOT NULL CHECK(length(worktree_path) BETWEEN 1 AND 4096),
    source_session_id TEXT,
    lease_id TEXT NOT NULL CHECK(length(lease_id) BETWEEN 1 AND 256),
    access_mode TEXT NOT NULL CHECK(access_mode IN ('read_only','read_write')),
    source_dirty INTEGER NOT NULL DEFAULT 0 CHECK(source_dirty IN (0,1)),
    state TEXT NOT NULL CHECK(state IN ('allocating','ready','cleanup_pending','removed','failed','stale')),
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(project_id,session_id),
    UNIQUE(project_id,worktree_path),
    UNIQUE(project_id,repository_identity,branch)
  );
  CREATE INDEX session_worktrees_state ON session_worktrees(project_id,state,updated_at DESC);
  INSERT INTO schema_migrations VALUES(28,datetime('now'));`);
}

export class SessionWorktreeStore {
  constructor(private readonly database: Database.Database, private readonly projectId: string) {}

  get(sessionId: string): SessionWorktreeRecord | undefined {
    const row = this.database.prepare('SELECT * FROM session_worktrees WHERE project_id=? AND session_id=?').get(this.projectId, sessionId) as DbRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  list(): SessionWorktreeRecord[] {
    const rows = this.database.prepare('SELECT * FROM session_worktrees WHERE project_id=? ORDER BY created_at DESC,session_id').all(this.projectId) as DbRow[];
    return rows.map(fromRow);
  }

  create(input: NewWorktree): SessionWorktreeRecord {
    const now = new Date().toISOString();
    this.database.prepare(`INSERT INTO session_worktrees(
      project_id,session_id,role,repository_role,repository_path,remote_name,repository_identity,configuration_revision,
      base_commit,base_branch,branch,worktree_path,source_session_id,lease_id,access_mode,source_dirty,state,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'allocating',?,?)`).run(
      this.projectId, input.session_id, input.role, input.repository_role, input.repository_path, input.remote_name, input.repository_identity,
      input.configuration_revision, input.base_commit, input.base_branch, input.branch, input.worktree_path,
      input.source_session_id, input.lease_id, input.access_mode, input.source_dirty ? 1 : 0, now, now,
    );
    return this.get(input.session_id)!;
  }

  update(sessionId: string, changes: Partial<Pick<SessionWorktreeRecord, 'lease_id' | 'state' | 'error_code' | 'error_message'>>): SessionWorktreeRecord {
    const current = this.get(sessionId);
    if (!current) throw new SessionWorktreeError('worktree_not_found', 'That session worktree is not recorded.', 404);
    const next = { ...current, ...changes, updated_at: new Date().toISOString() };
    this.database.prepare(`UPDATE session_worktrees SET lease_id=?,state=?,error_code=?,error_message=?,updated_at=? WHERE project_id=? AND session_id=?`)
      .run(next.lease_id, next.state, next.error_code, next.error_message, next.updated_at, this.projectId, sessionId);
    return next;
  }
}

function fromRow(row: DbRow): SessionWorktreeRecord {
  return { ...row, source_dirty: row.source_dirty === 1 };
}

type GitError = NodeJS.ErrnoException & { killed?: boolean; signal?: string; stderr?: string };

function safeGitError(error: unknown): SessionWorktreeError {
  const candidate = error as GitError;
  if (candidate.code === 'ENOENT') return new SessionWorktreeError('git_unavailable', 'Git is not available on this computer.', 503);
  if (candidate.killed || candidate.signal === 'SIGTERM') return new SessionWorktreeError('git_timeout', 'Git took too long. Check repository access and try again.', 503);
  return new SessionWorktreeError('git_operation_failed', 'Git could not prepare or inspect this worktree. Check repository access, branch state, and disk space.', 409);
}

async function git(cwd: string, args: string[], timeout = 60_000): Promise<string> {
  try {
    const result = await execFileAsync('git', ['-C', cwd, ...args], {
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    });
    return String(result.stdout).trim();
  } catch (error) { throw safeGitError(error); }
}

async function checkoutRoot(repositoryPath: string): Promise<string> {
  let resolved: string;
  try { resolved = await realpath(repositoryPath); await access(resolved, constants.R_OK | constants.X_OK); }
  catch { throw new SessionWorktreeError('repository_path_unavailable', 'The configured repository folder is unavailable or unreadable.', 422); }
  const root = await git(resolved, ['rev-parse', '--show-toplevel']).catch(error => {
    if (error instanceof SessionWorktreeError && error.code === 'git_operation_failed') throw new SessionWorktreeError('not_git_repository', 'The configured folder is no longer a Git repository.', 422);
    throw error;
  });
  let canonicalRoot: string;
  try { canonicalRoot = await realpath(root); }
  catch { throw new SessionWorktreeError('repository_path_unavailable', 'The configured repository root is unavailable.', 422); }
  if (path.resolve(resolved) !== path.resolve(canonicalRoot)) {
    throw new SessionWorktreeError('repository_root_mismatch', 'The configured path must be the repository root, not a nested folder.', 422);
  }
  return canonicalRoot;
}

async function validateRepositoryIdentity(root: string, remoteName: string, expectedUrl: string): Promise<void> {
  const actual = await git(root, ['remote', 'get-url', remoteName]).catch(() => {
    throw new SessionWorktreeError('remote_missing', 'The configured Git remote is missing. Reinspect the repository settings.', 409);
  });
  if (normalizeRepositoryRemoteIdentity(actual) !== expectedUrl) {
    throw new SessionWorktreeError('repository_identity_changed', 'The configured Git remote identity changed. Reinspect repository settings before starting a new session.', 409);
  }
}

async function workingTreeStatus(root: string): Promise<{ dirty: boolean; count: number; fingerprint: string | null }> {
  const output = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const entries = output ? output.split('\0').filter(Boolean) : [];
  let count = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const status = entries[index]!.slice(0, 2);
    count += 1;
    if (status.includes('R') || status.includes('C')) index += 1;
  }
  if (!entries.length) return { dirty: false, count: 0, fingerprint: null };

  // Porcelain status alone misses edits that keep the same paths/status. Hash the
  // index entry and current bytes for changed tracked files; stream file contents.
  const hash = createHash('sha256').update(output).update('\0');
  const tracked = await git(root, ['diff', '--name-only', '-z', 'HEAD']);
  for (const file of tracked ? tracked.split('\0').filter(Boolean).sort() : []) {
    hash.update('\0tracked:').update(file).update('\0').update(await git(root, ['ls-files', '--stage', '-z', '--', file]));
    const fullPath = path.join(root, file);
    try {
      const info = await lstat(fullPath);
      hash.update('\0').update(String(info.mode)).update('\0');
      if (info.isSymbolicLink()) hash.update(await readlink(fullPath));
      else if (info.isFile()) for await (const chunk of createReadStream(fullPath)) hash.update(chunk as Buffer);
      else hash.update('directory-or-special-file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      hash.update('missing');
    }
  }
  const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  for (const file of untracked ? untracked.split('\0').filter(Boolean).sort() : []) {
    const fullPath = path.join(root, file);
    const info = await lstat(fullPath);
    hash.update('\0').update(file).update('\0').update(String(info.mode)).update('\0');
    if (info.isSymbolicLink()) hash.update(await readlink(fullPath));
    else if (info.isFile()) for await (const chunk of createReadStream(fullPath)) hash.update(chunk as Buffer);
    else hash.update('directory-or-special-file');
  }
  return {
    dirty: true,
    count,
    fingerprint: hash.digest('hex'),
  };
}

async function worktreeRegistration(repositoryRoot: string, worktreePath: string): Promise<{ registered: boolean; locked: boolean; lockReason: string | null }> {
  const output = await git(repositoryRoot, ['worktree', 'list', '--porcelain']);
  const expected = path.resolve(worktreePath);
  const entry = output.split(/\r?\n\r?\n/).find(block => {
    const line = block.split(/\r?\n/).find(item => item.startsWith('worktree '));
    return line !== undefined && path.resolve(line.slice('worktree '.length)) === expected;
  });
  const lock = entry?.split(/\r?\n/).find(line => line.startsWith('locked'));
  return { registered: entry !== undefined, locked: lock !== undefined, lockReason: lock?.slice('locked'.length).trim() || null };
}

async function sameGitRepository(repositoryRoot: string, worktreePath: string): Promise<boolean> {
  try {
    const [repositoryGitDir, worktreeGitDir] = await Promise.all([
      git(repositoryRoot, ['rev-parse', '--git-common-dir']),
      git(worktreePath, ['rev-parse', '--git-common-dir']),
    ]);
    const [repositoryCommon, worktreeCommon] = await Promise.all([
      realpath(path.resolve(repositoryRoot, repositoryGitDir)),
      realpath(path.resolve(worktreePath, worktreeGitDir)),
    ]);
    return path.resolve(repositoryCommon) === path.resolve(worktreeCommon);
  } catch { return false; }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function leasePlan(sessionId: string, worktreePath: string): LeasePlan {
  const resource = `worktree:${createHash('sha256').update(path.resolve(worktreePath)).digest('hex').slice(0, 40)}`;
  return {
    kind: 'scope',
    selector: `worktree:${sessionId}`,
    claims: [{ resource, mode: 'exclusive' }],
    projectWide: false,
    screens: [],
  };
}

export type AllocateSessionWorktreeInput = {
  session_id: string;
  role: AgentWorktreeRole;
  approved_target_worktree?: boolean;
  source_session_id?: string;
};

export class SessionWorktreeManager {
  constructor(
    private readonly store: SessionWorktreeStore,
    private readonly projectId: string,
    private readonly coordination: CoordinationManager,
    private readonly userDataRoot = path.join(os.homedir(), '.umb', 'worktrees'),
  ) {}

  async allocate(config: Config, input: AllocateSessionWorktreeInput): Promise<SessionWorktreeSnapshot> {
    const parsed = z.object({
      session_id: sessionIdSchema,
      role: roleSchema,
      approved_target_worktree: z.boolean().optional(),
      source_session_id: sessionIdSchema.optional(),
    }).strict().safeParse(input);
    if (!parsed.success) throw new SessionWorktreeError('invalid_request', 'Choose a valid session and role for the worktree.', 400);
    if (config.project.id !== this.projectId) throw new SessionWorktreeError('project_changed', 'The selected project changed. Refresh Studio before allocating a worktree.', 409);

    const prior = this.store.get(parsed.data.session_id);
    if (prior) {
      if (prior.role !== parsed.data.role) throw new SessionWorktreeError('session_role_changed', 'This session already has a worktree for a different role. Resume its recorded role or choose a new session ID.', 409);
      return this.reopen(prior.session_id);
    }

    const repositoriesSnapshot = snapshotProjectRepositories(config);
    const repositories = repositoriesSnapshot.repositories;
    const devRepository = repositories?.development;

    const role = parsed.data.role;
    if (role === 'dev' && !devRepository) throw new SessionWorktreeError('development_repository_required', 'Configure a Development repository and base branch before starting a Dev worktree.', 422);
    let repositoryRole: RepositoryRole = role === 'dev' ? 'development' : role;
    let repository = repositories?.[repositoryRole];
    let sourceSessionId: string | null = null;
    let sourceRecord: SessionWorktreeRecord | undefined;
    if (role !== 'dev' && parsed.data.source_session_id) {
      if (parsed.data.approved_target_worktree !== true) throw new SessionWorktreeError('target_approval_required', 'Confirm the selected target worktree before using it for QA.', 400);
      const source = this.store.get(parsed.data.source_session_id);
      if (!source || source.role !== 'dev') {
        throw new SessionWorktreeError('source_worktree_unavailable', 'Choose an available Dev session worktree from this project.', 409);
      }
      await this.reopen(source.session_id);
      sourceRecord = this.store.get(source.session_id)!;
      repositoryRole = source.repository_role;
      repository = {
        path: source.repository_path,
        remote_name: source.remote_name,
        remote_url: source.repository_identity,
      } as NonNullable<typeof repository>;
      sourceSessionId = source.session_id;
    }
    if (!repository) {
      if (role !== 'dev' && !parsed.data.source_session_id) {
        throw new SessionWorktreeError('qa_source_required', `Configure a ${role === 'test_qa' ? 'Test QA' : 'Security QA'} repository or explicitly select a Dev target worktree.`, 422);
      }
      throw new SessionWorktreeError('repository_required', 'The selected role has no configured repository.', 422);
    }

    const root = await checkoutRoot(repository.path);
    if (sourceSessionId) {
      const source = this.store.get(sourceSessionId)!;
      if (root !== source.repository_path) throw new SessionWorktreeError('source_repository_changed', 'The selected Dev worktree repository is unavailable. No QA worktree was created.', 409);
    } else {
      await validateRepositoryIdentity(root, repository.remote_name, repository.remote_url);
    }

    const sourceRoot = sourceSessionId ? sourceRecord!.worktree_path : root;
    const sourceStatus = await workingTreeStatus(sourceRoot);
    let baseCommit: string;
    let baseBranch: string | null = null;
    let branch: string | null = null;
    let stagingRef: string | null = null;
    if (role === 'dev') {
      baseBranch = devRepository!.base_branch;
      branch = `umb/session/${this.projectId}/${parsed.data.session_id}`;
      stagingRef = `refs/umb/worktree-base/${createHash('sha256').update(`${this.projectId}\n${parsed.data.session_id}`).digest('hex').slice(0, 32)}`;
      try {
        await git(root, ['fetch', '--no-tags', '--no-write-fetch-head', repository.remote_name, `+refs/heads/${baseBranch}:${stagingRef}`]);
        baseCommit = await git(root, ['rev-parse', '--verify', `${stagingRef}^{commit}`]);
      } catch (error) {
        if (error instanceof SessionWorktreeError) throw new SessionWorktreeError('base_branch_unavailable', 'The configured Development base branch could not be refreshed. Check the remote connection, branch name, and Git credentials.', 409);
        throw error;
      }
    } else if (sourceSessionId) {
      baseCommit = await git(sourceRecord!.worktree_path, ['rev-parse', '--verify', 'HEAD^{commit}']);
      baseBranch = sourceRecord!.branch;
    } else {
      baseCommit = await git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => {
        throw new SessionWorktreeError('qa_revision_unavailable', 'The configured QA repository has no committed revision to inspect.', 409);
      });
      baseBranch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
      if (!baseBranch) baseBranch = null;
    }

    let canonicalUserRoot: string;
    try { await mkdir(this.userDataRoot, { recursive: true }); canonicalUserRoot = await realpath(this.userDataRoot); }
    catch { throw new SessionWorktreeError('worktree_root_unavailable', 'The managed worktree directory under ~/.umb could not be created or accessed.', 503); }
    if (path.resolve(canonicalUserRoot) === path.resolve(root) || isWithin(canonicalUserRoot, root) || isWithin(root, canonicalUserRoot)) {
      throw new SessionWorktreeError('unsafe_worktree_root', 'The managed worktree directory resolves inside the configured repository. Move ~/.umb/worktrees outside that checkout.', 422);
    }
    const repoKey = createHash('sha256').update(`${repository.remote_url}\n${root}`).digest('hex').slice(0, 24);
    const worktreePath = path.join(canonicalUserRoot, this.projectId, repoKey, parsed.data.session_id);
    if (!isWithin(canonicalUserRoot, worktreePath)) throw new SessionWorktreeError('unsafe_worktree_path', 'The managed worktree path is outside the approved local worktree directory.', 500);

    const lease = this.coordination.acquire(this.projectId, parsed.data.session_id, leasePlan(parsed.data.session_id, worktreePath));
    const newRecord: NewWorktree = {
      project_id: this.projectId,
      session_id: parsed.data.session_id,
      role,
      repository_role: repositoryRole,
      repository_path: root,
      remote_name: repository.remote_name,
      repository_identity: repository.remote_url,
      configuration_revision: repositoriesSnapshot.config_revision,
      base_commit: baseCommit,
      base_branch: baseBranch,
      branch,
      worktree_path: worktreePath,
      source_session_id: sourceSessionId,
      lease_id: lease.id,
      access_mode: role === 'dev' ? 'read_write' : 'read_only',
      source_dirty: sourceStatus.dirty,
    };

    try { this.store.create(newRecord); }
    catch (error) {
      const existing = this.store.get(parsed.data.session_id);
      if (existing) {
        if (existing.role !== role) throw new SessionWorktreeError('session_role_changed', 'This session already has a worktree for a different role. Resume its recorded role or choose a new session ID.', 409);
        if (existing.state === 'allocating') throw new SessionWorktreeError('allocation_in_progress', 'This session worktree is already being prepared. Refresh its record before retrying.', 409);
        return this.reopen(existing.session_id);
      }
      this.coordination.release(this.projectId, parsed.data.session_id, lease.id);
      throw new SessionWorktreeError('worktree_record_conflict', 'A worktree record already exists for this session or path. No existing worktree was changed.', 409);
    }

    try {
      await mkdir(path.dirname(worktreePath), { recursive: true });
      const actualParent = await realpath(path.dirname(worktreePath));
      if (!isWithin(canonicalUserRoot, actualParent) || path.resolve(actualParent) !== path.resolve(path.dirname(worktreePath))) {
        throw new SessionWorktreeError('unsafe_worktree_path', 'The managed worktree directory resolves through a link outside ~/.umb/worktrees. It was left untouched.', 409);
      }
      try { await stat(worktreePath); throw new SessionWorktreeError('worktree_path_exists', 'The managed worktree destination already exists. It was left untouched; choose a new session ID.', 409); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (role === 'dev') await git(root, ['worktree', 'add', '-b', branch!, worktreePath, baseCommit]);
      else await git(root, ['worktree', 'add', '--detach', worktreePath, baseCommit]);
      this.store.update(parsed.data.session_id, { state: 'ready', error_code: null, error_message: null });
      return this.inspect(parsed.data.session_id);
    } catch (error) {
      this.store.update(parsed.data.session_id, {
        state: 'failed',
        error_code: error instanceof SessionWorktreeError ? error.code : 'worktree_creation_failed',
        error_message: error instanceof SessionWorktreeError ? error.message : 'Git could not create the session worktree. The destination was left untouched.',
      });
      throw error;
    } finally {
      if (stagingRef) await git(root, ['update-ref', '-d', stagingRef]).catch(() => undefined);
    }
  }

  async list(): Promise<SessionWorktreeSnapshot[]> {
    const records = this.store.list();
    const snapshots: SessionWorktreeSnapshot[] = [];
    for (const record of records) {
      try { snapshots.push(await this.inspect(record.session_id)); }
      catch (error) {
        const state = record.state === 'removed' ? 'removed' : record.state === 'failed' ? 'failed' : error instanceof SessionWorktreeError && error.code === 'worktree_locked' ? 'locked' : 'missing';
        snapshots.push({ ...record, health: state, head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: error instanceof SessionWorktreeError ? error.message : 'Worktree state could not be inspected.' });
      }
    }
    return snapshots;
  }

  async inspect(sessionId: string): Promise<SessionWorktreeSnapshot> {
    const record = this.store.get(sessionId);
    if (!record) throw new SessionWorktreeError('worktree_not_found', 'That session worktree is not recorded.', 404);
    if (record.state === 'removed') return { ...record, health: 'removed', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: null };
    if (record.state === 'failed') return { ...record, health: 'failed', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: record.error_message };
    let managedRoot: string;
    try { managedRoot = await realpath(this.userDataRoot); }
    catch { return { ...record, health: 'missing', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The managed ~/.umb/worktrees directory is missing. The recorded path was not replaced.' }; }
    if (!isWithin(managedRoot, record.worktree_path)) {
      return { ...record, health: 'changed', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The recorded path is outside the managed ~/.umb/worktrees directory. It was left untouched.' };
    }
    const exists = await stat(record.worktree_path).then(() => true, () => false);
    if (!exists) return { ...record, health: record.state === 'cleanup_pending' ? 'cleanup_pending' : 'missing', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The recorded worktree path is missing. No replacement was created.' };
    const currentRepositoryRoot = await checkoutRoot(record.repository_path).catch(error => {
      if (error instanceof SessionWorktreeError && ['git_unavailable', 'git_timeout'].includes(error.code)) throw error;
      throw new SessionWorktreeError('repository_path_changed', 'The recorded repository root is no longer available or no longer points at the same Git checkout. The worktree was left untouched.', 409);
    });
    if (path.resolve(currentRepositoryRoot) !== path.resolve(record.repository_path)) {
      return { ...record, health: 'changed', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The recorded repository root now resolves elsewhere. The worktree was left untouched.' };
    }
    await validateRepositoryIdentity(currentRepositoryRoot, record.remote_name, record.repository_identity).catch(error => {
      if (error instanceof SessionWorktreeError) throw new SessionWorktreeError('repository_identity_changed', 'The recorded repository remote changed or is no longer available. The original worktree was left untouched.', 409);
      throw error;
    });
    if (!await sameGitRepository(currentRepositoryRoot, record.worktree_path)) {
      return { ...record, health: 'changed', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The repository Git metadata changed. The recorded worktree was not attached to the new repository.' };
    }
    const registration = await worktreeRegistration(currentRepositoryRoot, record.worktree_path);
    if (!registration.registered) {
      return { ...record, health: 'changed', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The recorded path is no longer registered as this repository’s worktree. It was left untouched.' };
    }
    let actualPath: string;
    try { actualPath = await realpath(record.worktree_path); }
    catch { return { ...record, health: 'missing', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The recorded worktree path could not be resolved.' }; }
    if (path.resolve(actualPath) !== path.resolve(record.worktree_path)) {
      return { ...record, health: 'changed', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The recorded worktree path now resolves elsewhere. It was left untouched.' };
    }
    const root = await git(record.worktree_path, ['rev-parse', '--show-toplevel']);
    if (path.resolve(root) !== path.resolve(record.worktree_path)) {
      return { ...record, health: 'changed', head_commit: null, dirty: false, dirty_count: 0, dirty_fingerprint: null, notice: 'The recorded worktree now points at a different checkout. It was left untouched.' };
    }
    const headCommit = await git(record.worktree_path, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const branch = await git(record.worktree_path, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
    const status = await workingTreeStatus(record.worktree_path);
    const wrongBranch = record.role === 'dev' && branch !== record.branch;
    const wrongRevision = record.role !== 'dev' && headCommit !== record.base_commit;
    const lease = this.ensureLease(record);
    const current = this.store.get(sessionId)!;
    const leaseId = lease.id;
    if (current.lease_id !== leaseId) this.store.update(sessionId, { lease_id: leaseId });
    const health = record.state === 'cleanup_pending' ? 'cleanup_pending' : registration.locked ? 'locked' : wrongBranch || wrongRevision ? 'changed' : 'ready';
    if (health === 'ready' && record.state === 'stale') this.store.update(sessionId, { state: 'ready', error_code: null, error_message: null });
    return {
      ...this.store.get(sessionId)!,
      health,
      head_commit: headCommit,
      dirty: status.dirty,
      dirty_count: status.count,
      dirty_fingerprint: status.fingerprint,
      notice: wrongBranch ? 'The worktree branch changed. It was not switched back.'
        : wrongRevision ? 'This read-only QA worktree no longer matches its recorded source revision. It was not reset.'
          : registration.locked ? `Git has locked this worktree${registration.lockReason ? `: ${registration.lockReason}` : '.'} Unlock it in Git before reopening or removing it.`
          : record.source_dirty ? 'The source checkout had uncommitted changes; this worktree contains the committed revision only.' : null,
    };
  }

  async reopen(sessionId: string): Promise<SessionWorktreeSnapshot> {
    const snapshot = await this.inspect(sessionId);
    if (snapshot.health !== 'ready') {
      const code = snapshot.health === 'missing' ? 'worktree_missing' : snapshot.health === 'locked' ? 'worktree_locked' : snapshot.health === 'cleanup_pending' ? 'cleanup_pending' : 'worktree_changed';
      throw new SessionWorktreeError(code, snapshot.notice ?? 'The original worktree is not ready to reopen. No fallback worktree was created.', 409, snapshot);
    }
    return snapshot;
  }

  async reconcile(): Promise<SessionWorktreeSnapshot[]> {
    const records = this.store.list();
    for (const record of records) {
      if (record.state === 'removed' || record.state === 'failed') continue;
      try {
        const snapshot = await this.inspect(record.session_id);
        if (snapshot.health === 'missing' || snapshot.health === 'changed' || snapshot.health === 'locked') this.store.update(record.session_id, { state: 'stale', error_code: snapshot.health === 'missing' ? 'worktree_missing' : snapshot.health === 'locked' ? 'worktree_locked' : 'worktree_changed', error_message: snapshot.notice });
        else if (snapshot.health === 'ready') this.store.update(record.session_id, { state: 'ready', error_code: null, error_message: null });
      } catch (error) {
        this.store.update(record.session_id, { state: 'stale', error_code: error instanceof SessionWorktreeError ? error.code : 'worktree_stale', error_message: error instanceof Error ? error.message : 'Worktree reconciliation failed.' });
      }
    }
    return this.list();
  }

  async cleanup(sessionId: string, confirmed: boolean, dirtyFingerprint?: string): Promise<SessionWorktreeSnapshot> {
    const snapshot = await this.inspect(sessionId);
    if (snapshot.health === 'removed') return snapshot;
    if (!confirmed) throw new SessionWorktreeError('confirmation_required', 'Confirm removal of this session worktree.', 409, snapshot);
    if (snapshot.health !== 'ready' && snapshot.health !== 'cleanup_pending') {
      throw new SessionWorktreeError('worktree_changed', snapshot.notice ?? 'The recorded worktree changed. It was left untouched.', 409, snapshot);
    }
    if (snapshot.dirty && dirtyFingerprint !== snapshot.dirty_fingerprint) {
      throw new SessionWorktreeError('worktree_changed', 'The worktree changed after the cleanup review. Review it again before removing it.', 409, snapshot);
    }
    const record = this.store.get(sessionId)!;
    const repositoryRoot = await checkoutRoot(record.repository_path);
    if (path.resolve(repositoryRoot) !== path.resolve(record.repository_path)) {
      throw new SessionWorktreeError('repository_path_changed', 'The recorded repository identity changed during cleanup review. The worktree was left untouched.', 409, snapshot);
    }
    await validateRepositoryIdentity(repositoryRoot, record.remote_name, record.repository_identity);
    const registration = await worktreeRegistration(repositoryRoot, record.worktree_path);
    const pathExists = await stat(record.worktree_path).then(() => true, () => false);
    if (record.state === 'cleanup_pending' && !pathExists && !registration.registered) {
      const currentLease = this.coordination.current(this.projectId, sessionId);
      if (currentLease) this.coordination.release(this.projectId, sessionId, currentLease.id);
      this.store.update(sessionId, { state: 'removed', error_code: null, error_message: null });
      return this.inspect(sessionId);
    }
    if (pathExists && !await sameGitRepository(repositoryRoot, record.worktree_path)) {
      throw new SessionWorktreeError('repository_path_changed', 'The recorded repository identity changed during cleanup review. The worktree was left untouched.', 409, snapshot);
    }
    if (!registration.registered || registration.locked) {
      throw new SessionWorktreeError(registration.locked ? 'worktree_locked' : 'worktree_changed', registration.locked ? 'Git has locked this worktree. Unlock it before removing it.' : 'The repository no longer recognizes this path as the recorded worktree. It was left untouched.', 409, snapshot);
    }
    this.store.update(sessionId, { state: 'cleanup_pending', error_code: null, error_message: null });
    try {
      await git(repositoryRoot, ['worktree', 'remove', ...(snapshot.dirty ? ['--force'] : []), record.worktree_path]);
      const currentLease = this.coordination.current(this.projectId, sessionId);
      if (currentLease) this.coordination.release(this.projectId, sessionId, currentLease.id);
      this.store.update(sessionId, { state: 'removed', error_code: null, error_message: null });
      return this.inspect(sessionId);
    } catch (error) {
      this.store.update(sessionId, {
        state: 'cleanup_pending',
        error_code: error instanceof SessionWorktreeError ? error.code : 'cleanup_interrupted',
        error_message: error instanceof SessionWorktreeError ? error.message : 'Cleanup did not finish. The worktree and its remaining files were preserved for review.',
      });
      throw error;
    }
  }

  private ensureLease(record: SessionWorktreeRecord) {
    const current = this.coordination.current(this.projectId, record.session_id);
    if (current?.selector === `worktree:${record.session_id}`) return current;
    try { return this.coordination.acquire(this.projectId, record.session_id, leasePlan(record.session_id, record.worktree_path)); }
    catch { throw new SessionWorktreeError('worktree_locked', 'This worktree is leased by another active session. Close or recover that session before reopening it.', 409); }
  }
}


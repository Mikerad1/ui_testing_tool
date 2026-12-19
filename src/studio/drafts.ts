import { formatWorkflowJson, isKnowledgeSource, isWorkflowJson, parseKnowledgeSource } from '../knowledge/source-format.js';
import { FLOW_GROUPS_PATH, MAX_GROUP_METADATA_BYTES, assignFlowGroup, validateFlowGroups } from '../knowledge/flow-groups.js';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ZodError } from 'zod';
import { parse, stringify } from 'yaml';
import { parseCoordinationRules } from '../security/coordination.js';
import { parseConfigYaml } from '../config/config.js';
import { KnowledgeContentValidationError, validateKnowledgeContents } from '../knowledge/reconcile.js';

const DRAFT_SCHEMA = 1;
const DRAFT_INDEX_SCHEMA = 2;
const DRAFT_GENERATION = /^files-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function draftFilename(logical: string, index: number): string {
  const basename = logical === 'config' ? 'config.yaml' : logical.split('/').at(-1)!;
  return `${index}-${basename.replace(/[^a-z0-9_.-]/gi, '_').slice(-150)}`;
}
const MAX_FILES = 8192;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024;
const fileLimit = (logical: string) => logical === FLOW_GROUPS_PATH ? MAX_GROUP_METADATA_BYTES : MAX_FILE_BYTES;
type Change = { path: string; content: string | null };
type SavedDraft = { schema_version: 1; base_revision: string; changes: Change[] };
type TransactionManifest = { schema_version: 1; transaction_id: string; project_root_realpath: string; config_target: string; knowledge_root: string; changes: Array<{ path: string; existed: boolean; old_hash: string | null; new_hash: string | null; old_mode: number | null; new_mode: number | null }> };
type SourceFiles = Map<string, { absolute: string; content: string; mode: number }>;
export type StudioDiagnostic = { path: string; code: string; message: string; field_path?: Array<string|number>; line?: number; column?: number };

export class StudioDraftError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) { super(message); }
  toJSON() { return { error: this.code, message: this.message, ...(this.details === undefined ? {} : { details: this.details }) }; }
}

/** Startup recovered a prior publish and must reload config from the restored files. */
export class StudioRecoveryRestartError extends Error {
  constructor() { super('Studio rolled back an interrupted YAML publication. Rerun this command to load the restored config and knowledge files.'); }
}

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function workflowIdentity(content: string, filename: string): { id: string; name: string } | undefined {
  try {
    const doc: unknown = parseKnowledgeSource(filename, content);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return;
    const row = doc as Record<string, unknown>;
    if (row.kind === 'workflow' && typeof row.id === 'string' && typeof row.name === 'string') {
      return { id: row.id, name: row.name };
    }
  } catch { /* Non-workflow or invalid content is not a deletion target. */ }
}

function sourceRevision(files: SourceFiles): string {
  return digest([...files].sort(([a], [b]) => a.localeCompare(b)).map(([logical, value]) => [logical, digest(value.content), value.mode]));
}
function issuePath(pathParts: Array<string | number>): string { return pathParts.length ? pathParts.join('.') : 'config'; }
function configDiagnostics(error: unknown): StudioDiagnostic[] {
  if (error instanceof ZodError) return error.issues.slice(0, 100).map(issue => ({
    path: issuePath(issue.path), code: issue.code, message: issue.code === 'invalid_type' ? 'Value has the wrong type.' : 'Value does not meet the configuration requirements.',
  }));
  return [{ path: 'config', code: 'invalid_yaml', message: 'Configuration YAML could not be parsed.' }];
}

function relativeWithin(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? undefined : relative;
}

async function assertNoSymlinkPath(root: string, target: string, allowMissing = true): Promise<string> {
  const rootReal = await realpath(root);
  const lexicalTarget = path.resolve(root, target);
  // CLI paths can mix an alias of the project root (e.g. macOS /var) and its real path.
  // Only translate these two root prefixes; walking below the real root must still reject links.
  const relative = relativeWithin(root, lexicalTarget) ?? relativeWithin(rootReal, lexicalTarget);
  if (relative === undefined) throw new StudioDraftError(400, 'unsafe_path', 'Draft path must remain inside the selected project.');
  if (!relative) return rootReal;
  const absolute = path.join(rootReal, relative);
  let current = rootReal;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) throw new StudioDraftError(400, 'unsafe_path', 'Drafts cannot follow symbolic links.');
      if (current !== absolute && !entry.isDirectory()) throw new StudioDraftError(400, 'unsafe_path', 'Draft path contains a non-directory parent.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !allowMissing) throw error;
      break;
    }
  }
  return absolute;
}

function logicalPath(pathname: unknown): string {
  if (typeof pathname !== 'string' || pathname.length > 1024 || pathname.includes('\\') || pathname.startsWith('/')) {
    throw new StudioDraftError(400, 'invalid_path', 'Use a project-relative file path.');
  }
  if (pathname === 'config') return pathname;
  if (!pathname.startsWith('knowledge/')) throw new StudioDraftError(400, 'invalid_path', 'Only the project config and knowledge files may be drafted.');
  const rel = pathname.slice('knowledge/'.length);
  if (!rel || rel.split('/').some(part => !part || part === '.' || part === '..') || !isKnowledgeSource(rel)) {
    throw new StudioDraftError(400, 'invalid_path', 'Knowledge draft paths must name a project-relative YAML or JSON file.');
  }
  return `knowledge/${rel}`;
}

async function walkKnowledge(root: string, directory: string, files: SourceFiles, budget: { bytes: number }): Promise<void> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new StudioDraftError(409, 'unsafe_source', 'Knowledge tree contains a symbolic link; remove it before editing in Studio.');
    if (entry.isDirectory()) await walkKnowledge(root, absolute, files, budget);
    else if (entry.isFile()) {
      const rel = path.relative(root, absolute).split(path.sep).join('/');
      if (!isKnowledgeSource(rel)) continue;
      const info = await lstat(absolute);
      if (info.size > fileLimit(`knowledge/${rel}`)) throw new StudioDraftError(413, 'file_too_large', `knowledge/${rel} is larger than the Studio draft limit.`);
      budget.bytes += info.size;
      if (budget.bytes > MAX_TOTAL_BYTES) throw new StudioDraftError(413, 'source_too_large', 'Project files exceed the 64 MiB Studio limit.');
      files.set(`knowledge/${rel}`, { absolute, content: await readFile(absolute, 'utf8'), mode: info.mode & 0o777 });
    }
    if (files.size > MAX_FILES) throw new StudioDraftError(413, 'too_many_files', `Studio supports at most ${MAX_FILES} files per project.`);
  }
}

/** Local, project-scoped draft storage and validated multi-file publication. */
export class StudioDraftManager {
  private queue: Promise<unknown> = Promise.resolve();
  private recovered = false;
  private readonly projectRoot: string;

  constructor(private readonly options: {
    projectRoot: string;
    configPath: string;
    knowledgeRoot: string;
    activateKnowledge?: () => Promise<void>;
    activeCoordinationWorkflows?: () => ReadonlySet<string>;
  }) {
    this.projectRoot = path.resolve(options.projectRoot);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async source(recover = true): Promise<{ files: SourceFiles; revision: string }> {
    if (recover) await this.recoverInterrupted();
    const configPath = await assertNoSymlinkPath(this.projectRoot, path.resolve(this.options.configPath), false);
    const knowledgeRoot = await assertNoSymlinkPath(this.projectRoot, path.resolve(this.options.knowledgeRoot));
    const configStat = await lstat(configPath);
    if (!configStat.isFile() || configStat.isSymbolicLink()) throw new StudioDraftError(409, 'unsafe_source', 'Project config must be a regular local file.');
    if (configStat.size > MAX_FILE_BYTES) throw new StudioDraftError(413, 'file_too_large', 'Project config is larger than the Studio draft limit.');
    const files: SourceFiles = new Map([['config', { absolute: configPath, content: await readFile(configPath, 'utf8'), mode: configStat.mode & 0o777 }]]);
    await walkKnowledge(knowledgeRoot, knowledgeRoot, files, { bytes: configStat.size });
    const revision = sourceRevision(files);
    return { files, revision };
  }

  private async saved(): Promise<SavedDraft | null> {
    await this.recoverInterrupted();
    let text: string;
    try {
      const draftPath = await assertNoSymlinkPath(this.projectRoot, '.umb/studio-drafts/current.json');
      const info = await lstat(draftPath);
      if (!info.isFile() || info.isSymbolicLink()) throw new StudioDraftError(500, 'draft_corrupt', 'Saved Studio draft is not a regular local file.');
      if (info.size > MAX_TOTAL_BYTES * 8 + 65536) throw new StudioDraftError(500, 'draft_corrupt', 'Saved Studio draft is too large to load.');
      text = await readFile(draftPath, 'utf8');
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    try {
      const index = JSON.parse(text);
      let value: SavedDraft;
      if (index?.schema_version === DRAFT_INDEX_SCHEMA) {
        if (typeof index.generation !== 'string' || !DRAFT_GENERATION.test(index.generation)
          || !Array.isArray(index.changes) || index.changes.length > MAX_FILES
          || Object.keys(index).some(key => !['schema_version', 'base_revision', 'generation', 'changes'].includes(key))) throw new Error('index');
        const changes: Change[] = [];
        let bytes = 0;
        for (const [number, entry] of index.changes.entries()) {
          if (!entry || typeof entry !== 'object' || typeof entry.deleted !== 'boolean'
            || Object.keys(entry).some(key => !['path', 'deleted'].includes(key))) throw new Error('index entry');
          const logical = logicalPath(entry.path);
          let content: string | null = null;
          if (!entry.deleted) {
            const file = await assertNoSymlinkPath(this.projectRoot, `.umb/studio-drafts/${index.generation}/${draftFilename(logical, number)}`, false);
            const stat = await lstat(file);
            bytes += stat.size;
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size > fileLimit(logical) || bytes > MAX_TOTAL_BYTES) throw new Error('draft file');
            content = await readFile(file, 'utf8');
          }
          changes.push({ path: logical, content });
        }
        value = {schema_version: DRAFT_SCHEMA, base_revision: index.base_revision, changes};
      } else {
        // Existing inline draft indexes remain readable and convert on the next save.
        value = index as SavedDraft;
      }
      if (!value || value.schema_version !== DRAFT_SCHEMA || typeof value.base_revision !== 'string' || !/^[a-f0-9]{64}$/.test(value.base_revision)
        || !Array.isArray(value.changes) || value.changes.length > MAX_FILES || Object.keys(value).some(key => !['schema_version','base_revision','changes'].includes(key))) throw new Error('shape');
      const seen = new Set<string>(); let total = 0;
      for (const change of value.changes) {
        if (!change || typeof change !== 'object' || Object.keys(change).some(key => !['path','content'].includes(key))) throw new Error('entry');
        const pathname = logicalPath(change.path);
        if (seen.has(pathname) || (pathname === 'config' && change.content === null) || !(change.content === null || typeof change.content === 'string')) throw new Error('change');
        seen.add(pathname);
        if (typeof change.content === 'string') {
          const bytes = Buffer.byteLength(change.content, 'utf8');
          if (bytes > fileLimit(pathname)) throw new Error('file-size');
          total += bytes;
        }
      }
      if (total > MAX_TOTAL_BYTES) throw new Error('total-size');
      return value;
    } catch { throw new StudioDraftError(500, 'draft_corrupt', 'Saved Studio draft is invalid; discard it before continuing.'); }
  }

  private draftRevision(draft: SavedDraft | null): string | null { return draft ? digest(draft) : null; }
  private merged(files: SourceFiles, changes: Change[]): SourceFiles {
    const result = new Map(files);
    for (const change of changes) {
      if (change.content === null) result.delete(change.path);
      else {
        const prior = result.get(change.path);
        result.set(change.path, { absolute: prior?.absolute ?? '', content: change.content, mode: prior?.mode ?? 0o600 });
      }
    }
    return result;
  }

  private validate(files: SourceFiles, baseline?: SourceFiles, hasKnowledgeDraft = false): Promise<{ valid: boolean; diagnostics: StudioDiagnostic[]; effects: StudioDiagnostic[]; document_count: number; knowledge_scope: 'currently_configured_root' }> {
    return (async () => {
      const diagnostics: StudioDiagnostic[] = [];
      const effects: StudioDiagnostic[] = [];
      const config = files.get('config');
      if (!config) diagnostics.push({ path: 'config', code: 'missing_config', message: 'Project config cannot be deleted.' });
      else {
        try {
          const parsed = parseConfigYaml(config.content);
          const remainingWorkflowIds = new Set([...files].flatMap(([key, file]) => {
            const identity = key.startsWith('knowledge/') && workflowIdentity(file.content, key);
            return identity ? [identity.id] : [];
          }));
          const deletedWorkflows = baseline ? [...baseline].flatMap(([key, previous]) => {
            if (!key.startsWith('knowledge/') || files.has(key)) return [];
            const workflow = workflowIdentity(previous.content, key);
            return workflow && !remainingWorkflowIds.has(workflow.id) ? [workflow.id] : [];
          }) : [];
          if (deletedWorkflows.length) {
            const active = this.options.activeCoordinationWorkflows?.();
            if (deletedWorkflows.some(id => active?.has(id))) {
              diagnostics.push({ path: 'config.coordination', code: 'active_workflow_reference', message: 'Remove the workflow from active Coordination rules and restart UMB before deleting it.' });
            }
            if (parsed.coordination) {
              try {
                const file = await assertNoSymlinkPath(this.projectRoot, parsed.coordination.path, false);
                const info = await lstat(file);
                if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('invalid coordination file');
                const rules = parseCoordinationRules(parse(await readFile(file, 'utf8'), { uniqueKeys: true, maxAliasCount: 25 }));
                if (deletedWorkflows.some(id => Object.hasOwn(rules.workflows, id))) {
                  diagnostics.push({ path: 'config.coordination', code: 'workflow_reference', message: 'Remove the workflow from the project’s Coordination rules before deleting it.' });
                }
              } catch { diagnostics.push({ path: 'config.coordination', code: 'coordination_unavailable', message: 'Coordination rules could not be checked for workflow references.' }); }
            }
          }
          const pathFields: Array<{ key: string; value: string; kind: 'file' | 'directory' }> = [
            { key: 'knowledge.path', value: parsed.knowledge.path, kind: 'directory' },
            { key: 'memory.database', value: parsed.memory.database, kind: 'file' },
            ...(parsed.coordination ? [{ key: 'coordination.path', value: parsed.coordination.path, kind: 'file' as const }] : []),
            ...(parsed.artifacts ? [{ key: 'artifacts.directory', value: parsed.artifacts.directory, kind: 'directory' as const }] : []),
            ...(parsed.memory.patterns_file ? [{ key: 'memory.patterns_file', value: parsed.memory.patterns_file, kind: 'file' as const }] : []),
          ];
          for (const field of pathFields) {
            try {
              const target = await assertNoSymlinkPath(this.projectRoot, field.value);
              try {
                const info = await lstat(target);
                if (info.isSymbolicLink() || (field.kind === 'directory' ? !info.isDirectory() : !info.isFile())) throw new Error('wrong-path-kind');
              } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            }
            catch { diagnostics.push({ path: `config.${field.key}`, code: 'unsafe_path', message: 'Configured paths must remain inside the project and cannot traverse symbolic links.' }); }
          }
          if (baseline?.get('config')) {
            try {
              const prior = parseConfigYaml(baseline.get('config')!.content);
              const restartFields: Array<[string, unknown, unknown]> = [
                ['project.id', prior.project.id, parsed.project.id],
                ['memory.database', prior.memory.database, parsed.memory.database],
                ['memory.environment', prior.memory.environment, parsed.memory.environment],
                ['knowledge.path', prior.knowledge.path, parsed.knowledge.path],
              ];
              for (const [field, before, after] of restartFields) if (JSON.stringify(before) !== JSON.stringify(after)) {
                effects.push({ path: `config.${field}`, code: 'restart_required', message: 'This setting is saved to YAML but is not applied to the running UMB process.' });
              }
              if (prior.project.id !== parsed.project.id) diagnostics.push({ path: 'config.project.id', code: 'restart_required', message: 'Project identity cannot be changed from Studio; use the CLI config workflow to avoid changing the project lock identity.' });
              if (prior.memory.database !== parsed.memory.database) diagnostics.push({ path: 'config.memory.database', code: 'restart_required', message: 'The project database path cannot be changed from Studio; use the CLI config workflow to preserve the active project lock.' });
              if (hasKnowledgeDraft && prior.knowledge.path !== parsed.knowledge.path) diagnostics.push({
                path: 'config.knowledge.path', code: 'restart_required',
                message: 'Publish a knowledge-root change separately. Studio edits and activates only the currently configured knowledge root.',
              });
            } catch { /* A corrected invalid legacy config has no reliable prior effective values. */ }
          }
        }
        catch (error) { diagnostics.push(...configDiagnostics(error)); }
      }
      const knowledge = [...files].filter(([key]) => key.startsWith('knowledge/')).map(([key, value]) => ({ path: key.slice('knowledge/'.length), content: value.content }));
      try { await validateKnowledgeContents(knowledge); }
      catch (error) {
        if (error instanceof KnowledgeContentValidationError) {
          const logicalPath=error.sourcePath==='knowledge'?'knowledge':`knowledge/${error.sourcePath}`;
          for(const detail of error.details.length?error.details:[{message:'A field does not meet the knowledge schema requirements.'}]) diagnostics.push({path:logicalPath,code:error.code,...detail});
        }
        else diagnostics.push({ path: 'knowledge', code: 'invalid_knowledge', message: 'Knowledge files have invalid syntax, fields, IDs, or references.' });
      }
      return { valid: diagnostics.length === 0, diagnostics, effects, document_count: knowledge.length, knowledge_scope: 'currently_configured_root' };
    })();
  }

  private async persist(draft: SavedDraft | null): Promise<void> {
    const root = await assertNoSymlinkPath(this.projectRoot, '.umb');
    await mkdir(root, { recursive: true, mode: 0o700 });
    await assertNoSymlinkPath(this.projectRoot, '.umb');
    const directory = await assertNoSymlinkPath(this.projectRoot, '.umb/studio-drafts');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await assertNoSymlinkPath(this.projectRoot, '.umb/studio-drafts');
    const target = await assertNoSymlinkPath(this.projectRoot, '.umb/studio-drafts/current.json');
    let previous: string | undefined;
    try {
      const prior = JSON.parse(await readFile(target, 'utf8'));
      if (prior?.schema_version === DRAFT_INDEX_SCHEMA && typeof prior.generation === 'string' && DRAFT_GENERATION.test(prior.generation)) previous = prior.generation;
    } catch { /* An unreadable or legacy index has no known generation to remove. */ }
    if (!draft) {
      await rm(target, { force: true });
    } else {
      const token = randomUUID();
      const generation = `files-${token}`;
      const files = await assertNoSymlinkPath(this.projectRoot, path.join(directory, generation));
      const temp = `${target}.${token}.tmp`;
      let committed = false, created = false;
      try {
        await mkdir(files, { mode: 0o700 });
        created = true;
        for (const [index, change] of draft.changes.entries()) {
          if (change.content !== null) await writeFile(path.join(files, draftFilename(change.path, index)), change.content, { flag: 'wx', mode: 0o600 });
        }
        const index = { schema_version: DRAFT_INDEX_SCHEMA, base_revision: draft.base_revision, generation, changes: draft.changes.map(change => ({ path: change.path, deleted: change.content === null })) };
        await writeFile(temp, JSON.stringify(index), { flag: 'wx', mode: 0o600 });
        await rename(temp, target);
        committed = true;
      } finally {
        await rm(temp, { force: true }).catch(() => {});
        if (created && !committed) await rm(files, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (previous) await rm(path.join(directory, previous), { recursive: true, force: true }).catch(() => {});
  }

  private async targetFor(logical: string): Promise<string> {
    const pathname = logicalPath(logical);
    const target = pathname === 'config'
      ? path.resolve(this.options.configPath)
      : path.resolve(this.options.knowledgeRoot, pathname.slice('knowledge/'.length));
    return assertNoSymlinkPath(this.projectRoot, target);
  }

  private async transactionPath(): Promise<string> {
    return assertNoSymlinkPath(this.projectRoot, '.umb/studio-drafts/transaction.json');
  }

  /** Restore a transaction left incomplete by a process interruption before accepting more edits. */
  private async recoverInterrupted(): Promise<boolean> {
    if (this.recovered) return false;
    const manifestPath = await this.transactionPath();
    let text: string;
    try {
      const info = await lstat(manifestPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_JOURNAL_BYTES) throw new StudioDraftError(503, 'recovery_required', 'Studio could not safely read its local recovery record. Keep the record and recovery files, then resolve it before restarting.');
      text = await readFile(manifestPath, 'utf8');
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.recovered = true; return false; } throw error; }
    let manifest: TransactionManifest;
    try {
      const value = JSON.parse(text) as TransactionManifest;
      if (Buffer.byteLength(text, 'utf8') > MAX_JOURNAL_BYTES || value.schema_version !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.transaction_id)
        || typeof value.project_root_realpath !== 'string' || typeof value.config_target !== 'string' || typeof value.knowledge_root !== 'string'
        || !Array.isArray(value.changes) || value.changes.length > MAX_FILES
        || Object.keys(value).some(key => !['schema_version','transaction_id','project_root_realpath','config_target','knowledge_root','changes'].includes(key))) throw new Error('shape');
      const seen = new Set<string>();
      for (const entry of value.changes) {
        if (!entry || typeof entry !== 'object' || typeof entry.existed !== 'boolean'
          || !(entry.old_hash === null || typeof entry.old_hash === 'string')
          || !(entry.new_hash === null || typeof entry.new_hash === 'string')
          || !(entry.old_mode === null || Number.isInteger(entry.old_mode) && entry.old_mode >= 0 && entry.old_mode <= 0o777)
          || !(entry.new_mode === null || Number.isInteger(entry.new_mode) && entry.new_mode >= 0 && entry.new_mode <= 0o777)
          || Object.keys(entry).some(key => !['path','existed','old_hash','new_hash','old_mode','new_mode'].includes(key))) throw new Error('entry');
        if (entry.existed !== (entry.old_hash !== null) || entry.existed !== (entry.old_mode !== null) || (entry.new_hash === null) !== (entry.new_mode === null)) throw new Error('old-hash');
        if (entry.new_hash !== null && !/^[a-f0-9]{64}$/.test(entry.new_hash)) throw new Error('new-hash');
        if (entry.old_hash !== null && !/^[a-f0-9]{64}$/.test(entry.old_hash)) throw new Error('old-hash');
        const pathname = logicalPath(entry.path);
        if (seen.has(pathname)) throw new Error('duplicate');
        seen.add(pathname);
      }
      manifest = value;
    } catch { throw new StudioDraftError(500, 'recovery_required', 'A Studio publish needs recovery; its local recovery record is invalid.'); }

    let containsKnowledge = false;
    try {
      const rootReal = await realpath(this.projectRoot);
      const configTarget = await this.targetFor('config');
      if (manifest.project_root_realpath !== rootReal || manifest.config_target !== path.relative(rootReal, configTarget).split(path.sep).join('/')) throw new Error('recovery-root-identity');
      const hasKnowledge = manifest.changes.some(entry => entry.path.startsWith('knowledge/'));
      containsKnowledge = hasKnowledge;
      const configuredKnowledgeRoot = await assertNoSymlinkPath(this.projectRoot, path.resolve(this.options.knowledgeRoot));
      if (hasKnowledge && manifest.knowledge_root !== path.relative(rootReal, configuredKnowledgeRoot).split(path.sep).join('/')) throw new Error('recovery-knowledge-identity');
      for (const entry of manifest.changes) {
        const target = await this.targetFor(entry.path);
        const backup = `${target}.${manifest.transaction_id}.bak`;
        let current: string | null = null, currentMode: number | null = null;
        try { const info = await lstat(target); if (!info.isFile() || info.isSymbolicLink()) throw new Error('recovery-target-type'); current = await readFile(target, 'utf8'); currentMode = info.mode & 0o777; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const currentHash = current === null ? null : createHash('sha256').update(current).digest('hex');
        const matchesNew = currentHash === entry.new_hash && currentMode === entry.new_mode;
        const matchesOld = currentHash === entry.old_hash && currentMode === entry.old_mode;
        if (!matchesNew && !matchesOld) throw new Error('recovery-conflict');
        if (matchesOld) continue;
        if (entry.existed) {
          const safeBackup = await assertNoSymlinkPath(rootReal, backup, false);
          const backupInfo = await lstat(safeBackup); if (!backupInfo.isFile() || backupInfo.isSymbolicLink()) throw new Error('recovery-backup-type');
          const old = await readFile(safeBackup);
          if (createHash('sha256').update(old).digest('hex') !== entry.old_hash) throw new Error('backup-integrity');
          const restore = `${target}.${manifest.transaction_id}.restore`;
          const safeRestore = await assertNoSymlinkPath(rootReal, restore);
          await writeFile(safeRestore, old, { flag: 'w', mode: entry.old_mode! });
          await chmod(safeRestore, entry.old_mode!);
          await rename(safeRestore, target);
        } else await rm(target, { force: true });
      }
      if (containsKnowledge && this.options.activateKnowledge) await this.options.activateKnowledge();
      for (const entry of manifest.changes) {
        const target = await this.targetFor(entry.path);
        await rm(`${target}.${manifest.transaction_id}.bak`, { force: true });
        await rm(`${target}.${manifest.transaction_id}.tmp`, { force: true });
        await rm(`${target}.${manifest.transaction_id}.restore`, { force: true });
      }
      await rm(manifestPath, { force: true });
      this.recovered = true;
      return true;
    } catch {
      throw new StudioDraftError(503, 'recovery_required', 'Studio could not restore the previous project state. Keep the recovery files and restart after resolving the filesystem issue.');
    }
  }

  /** Run the existing knowledge watcher through the same project-local publish queue. */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> { return this.serial(async () => { await this.recoverInterrupted(); return fn(); }); }

  /** Atomically replace only the project config, without publishing flow/knowledge drafts. */
  async applyRuntimeConfig(input: { base_revision: string; content: string }, guard: () => boolean, activate: () => void) {
    return this.serial(async () => {
      const source = await this.source(), draft = await this.saved();
      if (source.revision !== input.base_revision) throw new StudioDraftError(409, 'source_changed', 'Project files changed while configuration was being edited. Reload Studio and try again.', { source_revision: source.revision });
      if (draft?.base_revision !== undefined) {
        throw new StudioDraftError(409, 'draft_exists', 'Save or discard the current Studio draft before applying runtime configuration. No draft files were published.');
      }
      const configFile = source.files.get('config');
      if (!configFile) throw new StudioDraftError(409, 'missing_config', 'Project config is not available.');
      const candidate = new Map(source.files);
      candidate.set('config', { ...configFile, content: input.content });
      const validation = await this.validate(candidate, source.files);
      if (!validation.valid) throw new StudioDraftError(422, 'validation_failed', 'Configuration is invalid and was not applied.', validation.diagnostics);
      if (!guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed. Reload Studio before applying configuration.');
      if (input.content === configFile.content) {
        try { activate(); }
        catch { throw new StudioDraftError(500, 'activation_failed', 'Configuration was not activated; the previous runtime config remains effective.'); }
        return { source_revision: source.revision, applied: true };
      }
      const temp = `${configFile.absolute}.${randomUUID()}.runtime.tmp`;
      try {
        await writeFile(temp, input.content, { flag: 'wx', mode: configFile.mode });
        await chmod(temp, configFile.mode);
        const latest = await readFile(configFile.absolute, 'utf8');
        if (latest !== configFile.content) throw new StudioDraftError(409, 'source_changed', 'Project config changed outside Studio. Reload Studio before applying configuration.');
        if (!guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed. Reload Studio before applying configuration.');
        await rename(temp, configFile.absolute);
        try { activate(); }
        catch {
          const restore = `${configFile.absolute}.${randomUUID()}.restore`;
          await writeFile(restore, configFile.content, { flag: 'wx', mode: configFile.mode });
          await chmod(restore, configFile.mode);
          await rename(restore, configFile.absolute);
          throw new StudioDraftError(500, 'activation_failed', 'Configuration was not activated; the previous project config was restored.');
        }
      } finally { await rm(temp, { force: true }).catch(() => {}); }
      const updated = await this.source();
      return { source_revision: updated.revision, applied: true };
    });
  }

  /** Serialize coordination-file edits with this project's drafts and config publications. */
  async applyCoordinationFile(input: {
    base_revision: string;
    configured_path: string;
    expected_content: string | null;
    content: string;
    enable_config_path?: string;
    enable_config_content?: string;
    guard: () => boolean;
    validate: (config_text: string) => Promise<void> | void;
  }) {
    return this.serial(async () => {
      const source = await this.source(), draft = await this.saved();
      if (source.revision !== input.base_revision) throw new StudioDraftError(409, 'source_changed', 'Project YAML changed while coordination rules were being edited. Refresh before applying.');
      if (draft?.base_revision !== undefined) throw new StudioDraftError(409, 'draft_exists', 'Save or discard the open Studio draft before applying coordination rules.');
      if (!input.guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed. Refresh Studio before applying coordination rules.');
      const configFile = source.files.get('config');
      if (!configFile) throw new StudioDraftError(409, 'missing_config', 'Project config is not available.');
      const coordinationTarget = await assertNoSymlinkPath(this.projectRoot, path.resolve(this.projectRoot, input.configured_path), true);
      let previousCoordination: string | null = null, coordinationMode = 0o600;
      try {
        const info = await lstat(coordinationTarget);
        if (!info.isFile() || info.isSymbolicLink()) throw new StudioDraftError(409, 'unsafe_source', 'Coordination YAML must be a regular project-local file.');
        if (info.size > MAX_FILE_BYTES) throw new StudioDraftError(413, 'file_too_large', 'Coordination YAML exceeds the Studio draft limit.');
        previousCoordination = await readFile(coordinationTarget, 'utf8'); coordinationMode = info.mode & 0o777;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (previousCoordination !== input.expected_content) throw new StudioDraftError(409, 'coordination_changed', 'Coordination rules changed outside Studio. Refresh before applying.');
      if (Buffer.byteLength(input.content, 'utf8') > MAX_FILE_BYTES) throw new StudioDraftError(413, 'file_too_large', 'Coordination YAML exceeds the Studio draft limit.');
      await input.validate(configFile.content);
      let configContent: string | undefined;
      if (input.enable_config_path !== undefined || input.enable_config_content !== undefined) {
        if (typeof input.enable_config_path !== 'string' || !input.enable_config_content) throw new StudioDraftError(400, 'invalid_request', 'Enabling the coordination path requires a validated project config.');
        configContent = input.enable_config_content;
        const candidate = new Map(source.files);
        candidate.set('config', { ...configFile, content: configContent });
        const validation = await this.validate(candidate, source.files);
        if (!validation.valid) throw new StudioDraftError(422, 'validation_failed', 'Coordination path is not safe in the project config.', validation.diagnostics);
        if (await assertNoSymlinkPath(this.projectRoot, path.resolve(this.projectRoot, input.enable_config_path), true) !== coordinationTarget) throw new StudioDraftError(400, 'invalid_request', 'The configured coordination path must match the project-local file being saved.');
      }
      const transactionId = randomUUID();
      const coordinationTemp = coordinationTarget + '.' + transactionId + '.tmp';
      const configTemp = configFile.absolute + '.' + transactionId + '.tmp';
      const coordinationRestore = coordinationTarget + '.' + transactionId + '.restore';
      let coordinationCommitted = false, configCommitted = false;
      try {
        await mkdir(path.dirname(coordinationTarget), { recursive: true, mode: 0o755 });
        await assertNoSymlinkPath(this.projectRoot, coordinationTarget, true);
        await writeFile(coordinationTemp, input.content, { flag: 'wx', mode: coordinationMode });
        await chmod(coordinationTemp, coordinationMode);
        if (configContent !== undefined) {
          await writeFile(configTemp, configContent, { flag: 'wx', mode: configFile.mode });
          await chmod(configTemp, configFile.mode);
        }
        const latestSource = await this.source(false);
        const latestFile = await lstat(coordinationTarget).catch(error => (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : Promise.reject(error));
        const latestContent = latestFile?.isFile() ? await readFile(coordinationTarget, 'utf8') : null;
        if (latestSource.revision !== source.revision || latestContent !== input.expected_content) throw new StudioDraftError(409, 'source_changed', 'Project or coordination files changed while publishing. Nothing was applied.', { source_revision: latestSource.revision });
        if (!input.guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed while coordination settings were being prepared.');
        await rename(coordinationTemp, coordinationTarget); coordinationCommitted = true;
        if (configContent !== undefined) {
          if (!input.guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed before the coordination path could be saved.');
          if (await readFile(configFile.absolute, 'utf8') !== configFile.content) throw new StudioDraftError(409, 'source_changed', 'Project config changed outside Studio while coordination rules were being published.');
          await rename(configTemp, configFile.absolute); configCommitted = true;
        }
        const updatedFiles = new Map(source.files);
        if (configContent !== undefined) updatedFiles.set('config', { ...configFile, content: configContent });
        return { source_revision: sourceRevision(updatedFiles), coordination_revision: createHash('sha256').update(input.configured_path + '\0' + input.content).digest('hex'), config_updated: configContent !== undefined };
      } catch (error) {
        if (coordinationCommitted && !configCommitted) {
          try {
            if (previousCoordination === null) await rm(coordinationTarget, { force: true });
            else { await writeFile(coordinationRestore, previousCoordination, { flag: 'wx', mode: coordinationMode }); await chmod(coordinationRestore, coordinationMode); await rename(coordinationRestore, coordinationTarget); }
          } catch { throw new StudioDraftError(500, 'coordination_rollback_failed', 'Coordination publishing failed and automatic rollback could not complete. Stop UMB and restore the project files from backup before restarting.'); }
        }
        if (error instanceof StudioDraftError) throw error;
        throw new StudioDraftError(500, 'coordination_apply_failed', 'Coordination settings were not applied.');
      } finally {
        await rm(coordinationTemp, { force: true }).catch(() => {});
        await rm(configTemp, { force: true }).catch(() => {});
        await rm(coordinationRestore, { force: true }).catch(() => {});
      }
    });
  }

  /** Recover before CLI startup loads/reconciles a possibly interrupted multi-file publish. */
  recoverBeforeStartup(): Promise<boolean> { return this.serial(() => this.recoverInterrupted()); }

  /** Read the current on-disk config and draft state without returning other project files. */
  async runtimeSource() {
    return this.serial(async () => {
      const source = await this.source(), draft = await this.saved();
      const config = source.files.get('config');
      if (!config) throw new StudioDraftError(409, 'missing_config', 'Project config is not available.');
      return { source_revision: source.revision, config_text: config.content, draft_blocking: Boolean(draft) };
    });
  }

  async get() {
    return this.serial(async () => {
      const source = await this.source(), draft = await this.saved();
      const stale = !!draft && draft.base_revision !== source.revision;
      const changes = draft?.changes ?? [];
      const files = this.merged(source.files, stale ? [] : changes);
      return {
        source_revision: source.revision, draft_revision: this.draftRevision(draft), stale,
        source_paths: [...source.files.keys()].sort(),
        files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([pathname, file]) => ({
          path: pathname, content: file.content, is_draft: changes.some(change => change.path === pathname),
        })),
        deletions: changes.filter(change => change.content === null).map(change => change.path),
        workflow_deletions: changes.flatMap(change => {
          const original = change.content === null ? source.files.get(change.path) : undefined;
          const workflow = original ? workflowIdentity(original.content, change.path) : undefined;
          return workflow ? [{ path: change.path, ...workflow }] : [];
        }),
        validation: await this.validate(files, source.files, changes.some(change => change.path.startsWith('knowledge/'))),
        config_apply: changes.some(change => change.path === 'config') ? 'restart_required' : 'unchanged',
        knowledge_apply: changes.some(change => change.path.startsWith('knowledge/')) ? 'pending_publish' : 'unchanged',
      };
    });
  }

  /** Return validation/revision metadata without putting YAML values on the Studio summary surface. */
  async status() {
    return this.serial(async () => {
      const source = await this.source(), draft = await this.saved();
      const stale = !!draft && draft.base_revision !== source.revision;
      const changes = draft?.changes ?? [];
      const files = this.merged(source.files, stale ? [] : changes);
      return {
        source_revision: source.revision, draft_revision: this.draftRevision(draft), stale,
        validation: await this.validate(files, source.files, changes.some(change => change.path.startsWith('knowledge/'))),
        config_apply: changes.some(change => change.path === 'config') ? 'restart_required' : 'unchanged',
        knowledge_apply: changes.some(change => change.path.startsWith('knowledge/')) ? 'pending_publish' : 'unchanged',
      };
    });
  }

  async save(input: unknown, guard?: () => boolean) {
    return this.serial(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new StudioDraftError(400, 'invalid_request', 'Draft update is invalid.');
      const body = input as Record<string, unknown>;
      if (typeof body.base_revision !== 'string' || !(body.draft_revision === null || typeof body.draft_revision === 'string') || !Array.isArray(body.changes)) {
        throw new StudioDraftError(400, 'invalid_request', 'Draft revision or file list is invalid.');
      }
      if (body.changes.length > MAX_FILES) throw new StudioDraftError(413, 'too_many_files', `A Studio draft may contain at most ${MAX_FILES} files.`);
      const source = await this.source(), existing = await this.saved();
      if (source.revision !== body.base_revision || (existing && existing.base_revision !== source.revision)) {
        throw new StudioDraftError(409, 'source_changed', 'Project files changed since this draft began. Reload before editing.', { source_revision: source.revision });
      }
      if (this.draftRevision(existing) !== body.draft_revision) throw new StudioDraftError(409, 'draft_changed', 'This draft was updated in another Studio window. Reload before saving.', { draft_revision: this.draftRevision(existing) });
      const changes: Change[] = [];
      const seen = new Set<string>(); let total = 0;
      for (const raw of body.changes) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new StudioDraftError(400, 'invalid_request', 'Draft file entry is invalid.');
        const entry = raw as Record<string, unknown>, pathname = logicalPath(entry.path), content = entry.content;
        if (seen.has(pathname)) throw new StudioDraftError(400, 'duplicate_path', 'A file can appear only once in a draft.'); seen.add(pathname);
        if (pathname === 'config' && content === null) throw new StudioDraftError(400, 'required_file', 'Project config cannot be deleted.');
        if (content !== null && typeof content !== 'string') throw new StudioDraftError(400, 'invalid_request', 'Draft content must be text or a knowledge-file deletion.');
        if (typeof content === 'string') {
          const bytes = Buffer.byteLength(content, 'utf8'); if (bytes > fileLimit(pathname)) throw new StudioDraftError(413, 'file_too_large', 'Draft file exceeds the Studio size limit.');
          total += bytes;
        }
        if (Object.keys(entry).some(key => !['path', 'content'].includes(key))) throw new StudioDraftError(400, 'invalid_request', 'Draft file entry contains unsupported fields.');
        if (!source.files.has(pathname) && pathname === 'config') throw new StudioDraftError(400, 'invalid_path', 'Project config was not found.');
        if (!source.files.has(pathname) && content === null) throw new StudioDraftError(400, 'missing_file', 'Only an existing knowledge file can be deleted.');
        if ((source.files.get(pathname)?.content ?? null) !== content) changes.push({ path: pathname, content: content as string | null });
      }
      if (total > MAX_TOTAL_BYTES) throw new StudioDraftError(413, 'draft_too_large', 'Draft files exceed the 64 MiB total limit.');
      if (Object.keys(body).some(key => !['base_revision', 'draft_revision', 'changes', 'project_id'].includes(key))) throw new StudioDraftError(400, 'invalid_request', 'Draft update contains unsupported fields.');
      const draft = changes.length ? { schema_version: DRAFT_SCHEMA as 1, base_revision: source.revision, changes: changes.sort((a, b) => a.path.localeCompare(b.path)) } : null;
      if(guard&&!guard())throw new StudioDraftError(409,'project_changed','The selected project changed while this draft was being prepared. Reload Studio before importing.');
      await this.persist(draft);
      const candidate = this.merged(source.files, draft?.changes ?? []);
      return { source_revision: source.revision, draft_revision: this.draftRevision(draft), stale: false, changes: draft?.changes.length ?? 0, validation: await this.validate(candidate, source.files, (draft?.changes ?? []).some(change => change.path.startsWith('knowledge/'))) };
    });
  }

  /** Stage a specific workflow's deletion, or restore its published copy before publish. */
  async changeWorkflowDeletion(input: { action: 'delete' | 'restore'; path: string; workflow_id: string; base_revision: string; draft_revision: string | null }, guard: () => boolean) {
    return this.serial(async () => {
      const source = await this.source(), prior = await this.saved();
      if (source.revision !== input.base_revision || (prior && prior.base_revision !== source.revision)) {
        throw new StudioDraftError(409, 'source_changed', 'Project files changed. Reload Studio before changing this workflow.');
      }
      if (this.draftRevision(prior) !== input.draft_revision) throw new StudioDraftError(409, 'draft_changed', 'This draft changed in another window. Reload Studio before trying again.');
      const pathname = logicalPath(input.path);
      if (!pathname.startsWith('knowledge/')) throw new StudioDraftError(400, 'invalid_path', 'Choose a project workflow.');
      const changes = new Map((prior?.changes ?? []).map(change => [change.path, change.content]));
      const published = source.files.get(pathname);
      const effective = changes.has(pathname) ? changes.get(pathname) : published?.content;
      const target = input.action === 'restore' ? (changes.get(pathname) === null ? published?.content : undefined) : effective;
      if (!target || workflowIdentity(target, pathname)?.id !== input.workflow_id) {
        throw new StudioDraftError(409, 'workflow_changed', 'That workflow is no longer available in the requested state. Reload Studio.');
      }
      if (input.action === 'delete' && published && workflowIdentity(published.content, pathname)?.id !== input.workflow_id) {
        throw new StudioDraftError(409, 'workflow_changed', 'This draft replaces a different published record. Restore or publish that edit before deleting the workflow.');
      }
      if (input.action === 'delete' && published) changes.set(pathname, null);
      else changes.delete(pathname);
      const groupSource=source.files.get(FLOW_GROUPS_PATH)?.content;
      const groupContent=changes.has(FLOW_GROUPS_PATH)?changes.get(FLOW_GROUPS_PATH):groupSource;
      if(groupContent){
        const groups=validateFlowGroups(parse(groupContent,{uniqueKeys:true,maxAliasCount:25}));
        const original=groupSource?validateFlowGroups(parse(groupSource,{uniqueKeys:true,maxAliasCount:25})):null;
        const priorGroup=original&&Object.hasOwn(original.memberships,input.workflow_id)?original.memberships[input.workflow_id]:undefined;
        const targetGroup=input.action==='restore'&&priorGroup&&groups.groups.some(group=>group.id===priorGroup)?priorGroup:null;
        const updated=assignFlowGroup(groups,input.workflow_id,targetGroup);
        if(original&&JSON.stringify(updated)===JSON.stringify(original))changes.delete(FLOW_GROUPS_PATH);
        else changes.set(FLOW_GROUPS_PATH,stringify(updated,{lineWidth:0}));
      }
      const next = [...changes].map(([path, content]) => ({ path, content })).sort((a, b) => a.path.localeCompare(b.path));
      const validation = await this.validate(this.merged(source.files, next), source.files, true);
      if (input.action === 'delete' && !validation.valid) {
        const issue = validation.diagnostics[0];
        throw new StudioDraftError(422, 'workflow_deletion_invalid', issue?.path === 'config.coordination'
          ? issue.message
          : `This deletion would leave invalid project knowledge. Remove any references to this workflow and resolve diagnostics in ${issue?.path ?? 'Project knowledge'} first.`, validation.diagnostics);
      }
      if (!guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed. No workflow was modified.');
      // Recheck the source after validating so a concurrent external edit cannot stage a stale deletion.
      if ((await this.source()).revision !== source.revision) throw new StudioDraftError(409, 'source_changed', 'Project files changed while checking the deletion. Reload Studio.');
      if (!guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed. No workflow was modified.');
      await this.persist(next.length ? { schema_version: DRAFT_SCHEMA, base_revision: source.revision, changes: next } : null);
      return { staged: input.action === 'delete' && Boolean(published), restored: input.action === 'restore' };
    });
  }

  /** Validate a proposed set of draft changes without persisting any of them. */
  async previewChanges(input: unknown) {
    return this.serial(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new StudioDraftError(400, 'invalid_request', 'Draft preview is invalid.');
      const body=input as Record<string,unknown>;
      if(Object.keys(body).some(key=>!['base_revision','draft_revision','changes'].includes(key))||typeof body.base_revision!=='string'||!(body.draft_revision===null||typeof body.draft_revision==='string')||!Array.isArray(body.changes)||body.changes.length>MAX_FILES)throw new StudioDraftError(400,'invalid_request','Draft preview revision or file list is invalid.');
      const source=await this.source(),existing=await this.saved();
      if(source.revision!==body.base_revision||(existing&&existing.base_revision!==source.revision))throw new StudioDraftError(409,'source_changed','Project files changed since this draft began. Reload before importing.',{source_revision:source.revision});
      if(this.draftRevision(existing)!==body.draft_revision)throw new StudioDraftError(409,'draft_changed','This draft was updated in another Studio window. Reload before importing.',{draft_revision:this.draftRevision(existing)});
      const proposed=new Map<string,string|null>();let total=0;
      for(const raw of body.changes){
        if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new StudioDraftError(400,'invalid_request','Draft preview file entry is invalid.');
        const entry=raw as Record<string,unknown>,pathname=logicalPath(entry.path),content=entry.content;
        if(Object.keys(entry).some(key=>!['path','content'].includes(key))||proposed.has(pathname)||!(content===null||typeof content==='string'))throw new StudioDraftError(400,'invalid_request','Draft preview contains an invalid or duplicate file.');
        if(pathname==='config'&&content===null)throw new StudioDraftError(400,'required_file','Project config cannot be deleted.');
        if(!source.files.has(pathname)&&content===null)throw new StudioDraftError(400,'missing_file','Only an existing knowledge file can be removed.');
        if(typeof content==='string'){const size=Buffer.byteLength(content,'utf8');if(size>fileLimit(pathname))throw new StudioDraftError(413,'file_too_large','Draft file exceeds the Studio size limit.');total+=size;}
        proposed.set(pathname,content);
      }
      if(total>MAX_TOTAL_BYTES)throw new StudioDraftError(413,'draft_too_large','Draft files exceed the 64 MiB total limit.');
      const changes=new Map((existing?.changes??[]).map(change=>[change.path,change.content]));
      for(const [pathname,content] of proposed){if((source.files.get(pathname)?.content??null)===content)changes.delete(pathname);else changes.set(pathname,content);}
      const merged=[...changes].map(([path,content])=>({path,content}));
      const validation=await this.validate(this.merged(source.files,merged),source.files,merged.some(change=>change.path.startsWith('knowledge/')));
      return {source_revision:source.revision,draft_revision:this.draftRevision(existing),stale:false,validation};
    });
  }

  async validateDraft(draftRevision: unknown) {
    return this.serial(async () => {
      const source = await this.source(), draft = await this.saved();
      if (!draft) throw new StudioDraftError(404, 'no_draft', 'There is no saved draft to validate.');
      if (draft.base_revision !== source.revision) throw new StudioDraftError(409, 'source_changed', 'Project files changed since this draft began. Reload before publishing.', { source_revision: source.revision });
      if (this.draftRevision(draft) !== draftRevision) throw new StudioDraftError(409, 'draft_changed', 'Draft changed since it was loaded. Reload before validating.');
      return { source_revision: source.revision, draft_revision: this.draftRevision(draft), ...(await this.validate(this.merged(source.files, draft.changes), source.files, draft.changes.some(change => change.path.startsWith('knowledge/')))) };
    });
  }

  async publish(input: unknown, guard?: () => boolean) {
    return this.serial(async () => {
      await this.recoverInterrupted();
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new StudioDraftError(400, 'invalid_request', 'Publish request is invalid.');
      const body = input as Record<string, unknown>, source = await this.source(), draft = await this.saved();
      if (!draft) throw new StudioDraftError(404, 'no_draft', 'There is no saved draft to publish.');
      if (Object.keys(body).some(key => !['base_revision', 'draft_revision', 'project_id'].includes(key))) throw new StudioDraftError(400, 'invalid_request', 'Publish request contains unsupported fields.');
      if (body.base_revision !== source.revision || draft.base_revision !== source.revision) throw new StudioDraftError(409, 'source_changed', 'Project files changed since this draft began. Reload before publishing.', { source_revision: source.revision });
      if (body.draft_revision !== this.draftRevision(draft)) throw new StudioDraftError(409, 'draft_changed', 'Draft changed since it was loaded. Reload before publishing.');
      if (draft.changes.some(change => change.content === null && !source.files.has(change.path))) throw new StudioDraftError(500, 'draft_corrupt', 'Saved Studio draft contains a deletion for a missing source file.');
      const knowledgeChanges = draft.changes.some(change => change.path.startsWith('knowledge/'));
      const configChanged = draft.changes.some(change => change.path === 'config');
      const reviewed = this.merged(source.files, draft.changes);
      const validation = await this.validate(reviewed, source.files, knowledgeChanges);
      if (!validation.valid) throw new StudioDraftError(422, 'validation_failed', 'Draft has validation errors and was not published.', validation.diagnostics);
      const changes = draft.changes.flatMap((change): Change[] => {
        if (!change.path.startsWith('knowledge/') || change.content === null || isWorkflowJson(change.path)) return [change];
        const workflow = workflowIdentity(change.content, change.path);
        if (!workflow) return [change];
        const target = `knowledge/workflows/${workflow.id}.json`;
        if (source.files.has(target) || reviewed.has(target)) {
          throw new StudioDraftError(409, 'workflow_path_conflict', `Cannot convert workflow ${workflow.id}: ${target} already exists.`);
        }
        const content = formatWorkflowJson(parseKnowledgeSource(change.path, change.content));
        if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new StudioDraftError(413, 'file_too_large', `JSON workflow ${workflow.id} exceeds the Studio file limit.`);
        return [...(source.files.has(change.path) ? [{ path: change.path, content: null }] : []), { path: target, content }];
      });
      if (changes.length > MAX_FILES) throw new StudioDraftError(413, 'too_many_files', 'Publish fewer workflow changes at a time.');
      const candidate = this.merged(source.files, changes);
      if ([...candidate.values()].reduce((bytes, file) => bytes + Buffer.byteLength(file.content, 'utf8'), 0) > MAX_TOTAL_BYTES) {
        throw new StudioDraftError(413, 'source_too_large', 'The resulting project exceeds the Studio total file size limit.');
      }
      const finalValidation = await this.validate(candidate, source.files, knowledgeChanges);
      if (!finalValidation.valid) throw new StudioDraftError(422, 'validation_failed', 'The resulting project did not validate and was not published.', finalValidation.diagnostics);
      if (guard && !guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed while this draft was being prepared. Reload Studio before publishing.');
      if (knowledgeChanges && !this.options.activateKnowledge) throw new StudioDraftError(503, 'activation_unavailable', 'Knowledge changes cannot be activated safely in this UMB session.');
      const staged = new Map<string, { target: string; temp?: string; backup?: string }>();
      const transactionId = randomUUID();
      const rootReal = await realpath(this.projectRoot), configTarget = await this.targetFor('config');
      const knowledgeRootTarget = await assertNoSymlinkPath(this.projectRoot, path.resolve(this.options.knowledgeRoot));
      const manifest: TransactionManifest = {
        schema_version: 1, transaction_id: transactionId,
        project_root_realpath: rootReal,
        config_target: path.relative(rootReal, configTarget).split(path.sep).join('/'),
        knowledge_root: path.relative(rootReal, knowledgeRootTarget).split(path.sep).join('/'),
        changes: changes.map(change => ({
          path: change.path,
          existed: source.files.has(change.path),
          old_hash: source.files.has(change.path) ? createHash('sha256').update(source.files.get(change.path)!.content).digest('hex') : null,
          new_hash: change.content === null ? null : createHash('sha256').update(change.content).digest('hex'),
          old_mode: source.files.get(change.path)?.mode ?? null,
          new_mode: change.content === null ? null : source.files.get(change.path)?.mode ?? 0o600,
        })),
      };
      let transactionRecorded = false;
      let manifestPath: string | undefined;
      let manifestTemp: string | undefined;
      try {
        const latest = await this.source();
        if (latest.revision !== source.revision) throw new StudioDraftError(409, 'source_changed', 'Project files changed while publishing. Nothing was applied.', { source_revision: latest.revision });
        manifestPath = await this.transactionPath();
        manifestTemp = `${manifestPath}.${transactionId}.tmp`;
        const journal = JSON.stringify(manifest);
        if (Buffer.byteLength(journal, 'utf8') > MAX_JOURNAL_BYTES) throw new StudioDraftError(413, 'journal_too_large', 'Publish recovery record exceeds the Studio limit.');
        await writeFile(manifestTemp, journal, { flag: 'wx', mode: 0o600 });
        await rename(manifestTemp, manifestPath);
        manifestTemp = undefined;
        transactionRecorded = true;
        this.recovered = false;
        for (const change of changes) {
          if (guard && !guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed while this draft was being prepared. Reload Studio before publishing.');
          const safeTarget = await this.targetFor(change.path);
          await mkdir(path.dirname(safeTarget), { recursive: true, mode: 0o755 });
          await this.targetFor(change.path);
          const prior = source.files.get(change.path);
          const record: { target: string; temp?: string; backup?: string } = { target: safeTarget };
          staged.set(change.path, record);
          if (prior) {
            record.backup = `${safeTarget}.${transactionId}.bak`;
            await writeFile(record.backup, prior.content, { flag: 'wx', mode: 0o600 });
          }
          if (change.content !== null) {
            record.temp = `${safeTarget}.${transactionId}.tmp`;
            const desiredMode = prior?.mode ?? 0o600;
            await writeFile(record.temp, change.content, { flag: 'wx', mode: desiredMode });
            await chmod(record.temp, desiredMode);
          }
        }
        const beforeCommit = await this.source(false);
        if (beforeCommit.revision !== source.revision) throw new StudioDraftError(409, 'source_changed', 'Project files changed while publishing. Nothing was applied.', { source_revision: beforeCommit.revision });
        for (const change of changes) {
          if (guard && !guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed while this draft was being applied.');
          const record = staged.get(change.path)!;
          const current = await this.readTarget(change.path);
          const original = source.files.get(change.path);
          if ((current?.content ?? null) !== (original?.content ?? null) || (current?.mode ?? null) !== (original?.mode ?? null)) throw new StudioDraftError(409, 'source_changed', 'Project files changed while publishing. Nothing was applied.', { source_revision: await this.source(false).then(value => value.revision) });
          await this.replaceTarget(change, record);
        }
        if (knowledgeChanges) { if (guard && !guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed before knowledge activation.'); await this.options.activateKnowledge!(); }
        if (guard && !guard()) throw new StudioDraftError(409, 'project_changed', 'The selected project changed before the publish was committed.');
        // Removing the journal is the disk commit point. If the process stops before it,
        // startup recovery still has the draft; after it, a leftover draft is stale and harmless.
        await rm(manifestPath!, { force: true });
        this.recovered = true;
        // Config changes are published to disk, but their runtime apply point belongs to the config-reload ticket.
        await this.persist(null).catch(() => { /* A leftover draft is safe: its old base revision will be stale. */ });
        for (const record of staged.values()) {
          if (record.backup) await rm(record.backup, { force: true }).catch(() => {});
          if (record.temp) await rm(record.temp, { force: true }).catch(() => {});
        }
        return {
          published: true, base_revision: source.revision, published_revision: sourceRevision(candidate),
          config_apply: configChanged ? 'restart_required' : 'unchanged',
          knowledge_apply: knowledgeChanges ? 'live_current_project_root' : 'unchanged', files: changes.length,
        };
      } catch (error) {
        if (manifestTemp) await rm(manifestTemp, { force: true }).catch(() => {});
        let rollbackError: unknown;
        if (transactionRecorded) {
          try { await this.recoverInterrupted(); }
          catch (recoveryError) { rollbackError = recoveryError; }
        }
        if (rollbackError) throw rollbackError;
        for (const record of staged.values()) {
          if (record.temp) await rm(record.temp, { force: true }).catch(() => {});
          if (record.backup && !transactionRecorded) await rm(record.backup, { force: true }).catch(() => {});
        }
        if (error instanceof StudioDraftError) throw error;
        throw new StudioDraftError(500, 'publish_failed', 'Publishing failed; UMB restored the previous files and active knowledge.');
      }
    });
  }

  discard() { return this.serial(async () => { await this.recoverInterrupted(); await this.persist(null); return { discarded: true }; }); }

  private async readTarget(logical: string): Promise<{ content: string; mode: number } | null> {
    const target = await this.targetFor(logical);
    try {
      const entry = await lstat(target);
      if (!entry.isFile() || entry.isSymbolicLink()) throw new StudioDraftError(409, 'unsafe_source', 'Draft target must be a regular local file.');
      return { content: await readFile(target, 'utf8'), mode: entry.mode & 0o777 };
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }

  private async replaceTarget(change: Change, record: { target: string; temp?: string }): Promise<void> {
    if (change.content === null) await rm(record.target, { force: true });
    else await rename(record.temp!, record.target);
  }
}

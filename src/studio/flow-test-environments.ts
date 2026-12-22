import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import type { Config } from '../config/config.js';

const STORE_RELATIVE = path.join('.umb', 'studio-flow-test-environments.json');
const MAX_STORE_BYTES = 16 * 1024;

export class FlowTestEnvironmentError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost') return true;
  const ipVersion = isIP(host);
  if (ipVersion === 4) return Number(host.split('.')[0]) === 127;
  return ipVersion === 6 && host === '::1';
}

function hasSafePath(value: string): boolean {
  if (value.includes('\\') || /[\u0000-\u0020\u007f]/.test(value)) return false;
  const authorityEnd = value.indexOf('://') + 3;
  const pathStart = value.indexOf('/', authorityEnd);
  if (pathStart < 0) return true;
  const rawPath = value.slice(pathStart).split(/[?#]/, 1)[0] ?? '';
  try {
    return rawPath.split('/').every(segment => {
      let decoded = segment;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const next = decodeURIComponent(decoded);
        if (next === '.' || next === '..' || next.includes('/') || next.includes('\\')) return false;
        if (next === decoded) return true;
        decoded = next;
      }
      return !/%[0-9a-f]{2}/i.test(decoded);
    });
  } catch {
    return false;
  }
}

function isSafeBaseUrl(value: string): boolean {
  if (!hasSafePath(value)) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    return url.protocol !== 'http:' || isLoopback(url.hostname);
  } catch {
    return false;
  }
}

export const flowTestEnvironmentSchema = z.object({
  id: z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
  base_url: z.string().min(1).max(2048).url().refine(
    isSafeBaseUrl,
    'Use an HTTPS URL or loopback HTTP without credentials, query, fragment, or unsafe paths',
  ),
  classification: z.enum(['local', 'test']),
  safe_test_data: z.literal(true),
}).strict().superRefine((environment, ctx) => {
  if (/^(prod|production|live|stage|staging)(?:[-_].*)?$/i.test(environment.id)) {
    ctx.addIssue({ code: 'custom', path: ['id'], message: 'Production and staging environments are not permitted for flow testing' });
  }
});

export type FlowTestEnvironment = z.infer<typeof flowTestEnvironmentSchema>;

export const flowTestEnvironmentListSchema = z.array(flowTestEnvironmentSchema).max(20)
  .superRefine((environments, ctx) => {
    const ids = new Set<string>();
    for (const [index, environment] of environments.entries()) {
      if (ids.has(environment.id)) {
        ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'Test environment IDs must be unique' });
      }
      ids.add(environment.id);
    }
  });

const storedSchema = z.object({
  schema_version: z.literal(1),
  revision_nonce: z.string().uuid(),
  environments: flowTestEnvironmentListSchema,
}).strict();

export type FlowTestEnvironmentSnapshot = {
  revision: string;
  environments: FlowTestEnvironment[];
};

export type ResolvedFlowTestEnvironment = {
  id: string;
  classification: 'local' | 'test';
  origin: string;
  configurationRevision: string;
  signature: string;
};

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const queues = new Map<string, Promise<void>>();

async function serialize<T>(projectRoot: string, work: () => Promise<T>): Promise<T> {
  const key = await realpath(projectRoot);
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.then(() => gate);
  queues.set(key, queued);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (queues.get(key) === queued) queues.delete(key);
  }
}

/** Fixed, project-owned target. Walk existing components and reject every symlink. */
async function storageTarget(projectRoot: string, createDirectory: boolean): Promise<string> {
  const root = await realpath(projectRoot);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new FlowTestEnvironmentError('unsafe_storage', 'Project storage is not a regular directory.', 500);
  }

  const directory = path.join(root, '.umb');
  if (createDirectory) {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }

  let current = root;
  for (const [index, segment] of ['.umb', 'studio-flow-test-environments.json'].entries()) {
    current = path.join(current, segment);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        throw new FlowTestEnvironmentError('unsafe_storage', 'Flow test settings cannot follow symbolic links.', 500);
      }
      const isFile = index === 1;
      if (isFile ? !stat.isFile() || stat.size > MAX_STORE_BYTES : !stat.isDirectory()) {
        throw new FlowTestEnvironmentError('unsafe_storage', 'Flow test settings must be a small regular project file.', 500);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return path.join(root, STORE_RELATIVE);
    }
  }
  return current;
}

async function readUnlocked(projectRoot: string): Promise<FlowTestEnvironmentSnapshot> {
  const target = await storageTarget(projectRoot, false);
  let text: string;
  try {
    text = await readFile(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: digest(''), environments: [] };
    throw error;
  }

  if (Buffer.byteLength(text, 'utf8') > MAX_STORE_BYTES) {
    throw new FlowTestEnvironmentError('invalid_store', 'Flow test settings exceed the size limit.', 500);
  }
  try {
    const stored = storedSchema.parse(JSON.parse(text));
    return { revision: digest(text), environments: stored.environments };
  } catch {
    throw new FlowTestEnvironmentError('invalid_store', 'Flow test settings are invalid. Remove or repair the project-local settings file.', 500);
  }
}

export class FlowTestEnvironmentStore {
  constructor(private readonly projectRoot: string) {}

  read(): Promise<FlowTestEnvironmentSnapshot> {
    return serialize(this.projectRoot, () => readUnlocked(this.projectRoot));
  }

  replace(
    expectedRevision: string,
    environments: unknown,
    guard: () => boolean,
  ): Promise<FlowTestEnvironmentSnapshot & { changed: boolean }> {
    return serialize(this.projectRoot, async () => {
      if (!/^[a-f0-9]{64}$/.test(expectedRevision)) {
        throw new FlowTestEnvironmentError('invalid_revision', 'Refresh the test environment list before saving.');
      }

      let parsed: FlowTestEnvironment[];
      try { parsed = flowTestEnvironmentListSchema.parse(environments); }
      catch {
        throw new FlowTestEnvironmentError('invalid_environments', 'Use unique Local/Test environments and confirm safe test data.');
      }

      const target = await storageTarget(this.projectRoot, true);
      const before = await readUnlocked(this.projectRoot);
      if (before.revision !== expectedRevision) {
        throw new FlowTestEnvironmentError('revision_conflict', 'Test environments changed in another Studio window. Refresh before saving.', 409);
      }
      if (!guard()) {
        throw new FlowTestEnvironmentError('project_changed', 'The selected project changed. Refresh Studio before saving.', 409);
      }
      if (JSON.stringify(before.environments) === JSON.stringify(parsed)) {
        return { ...before, changed: false };
      }

      const content = `${JSON.stringify({ schema_version: 1, revision_nonce: randomUUID(), environments: parsed }, null, 2)}\n`;
      if (Buffer.byteLength(content, 'utf8') > MAX_STORE_BYTES) {
        throw new FlowTestEnvironmentError('invalid_environments', 'Flow test settings exceed the size limit.');
      }

      const priorText = before.revision === digest('') ? undefined : await readFile(target, 'utf8');
      const stat = priorText === undefined ? undefined : await lstat(target);
      const temp = `${target}.${randomUUID()}.studio.tmp`;
      try {
        await writeFile(temp, content, { flag: 'wx', mode: stat ? stat.mode & 0o777 : 0o600 });
        await chmod(temp, stat ? stat.mode & 0o777 : 0o600);

        const checkedTarget = await storageTarget(this.projectRoot, false);
        const currentText = await readFile(checkedTarget, 'utf8').catch(error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw error;
        });
        if (checkedTarget !== target || currentText !== priorText) {
          throw new FlowTestEnvironmentError('revision_conflict', 'Test environments changed outside Studio. Refresh before saving.', 409);
        }
        if (!guard()) {
          throw new FlowTestEnvironmentError('project_changed', 'The selected project changed. Refresh Studio before saving.', 409);
        }
        await rename(temp, target);
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }

      return { revision: digest(content), environments: parsed, changed: true };
    });
  }
}

function originAllowed(config: Pick<Config, 'project' | 'browser'>, environment: FlowTestEnvironment): string {
  const url = new URL(environment.base_url);
  const allowed = new Set([
    new URL(config.project.base_url).origin,
    ...config.browser.allowed_origins.map(value => new URL(value).origin),
  ]);
  if (!allowed.has(url.origin)) {
    throw new FlowTestEnvironmentError(
      'origin_not_allowed',
      `Environment “${environment.id}” must use the selected project base origin or an active browser allowed origin.`,
      422,
    );
  }
  return url.origin;
}

export function validateFlowTestEnvironmentOrigins(
  config: Pick<Config, 'project' | 'browser' | 'qa'>,
  environments: FlowTestEnvironment[],
): void {
  const qaIds = new Set((config.qa?.execution.environments ?? []).map(environment => environment.id));
  for (const environment of environments) {
    if (qaIds.has(environment.id)) {
      throw new FlowTestEnvironmentError(
        'duplicate_environment_id',
        `Environment ID “${environment.id}” already belongs to QA configuration. Reuse that entry or choose another ID.`,
        422,
      );
    }
    originAllowed(config, environment);
  }
}

export function resolveFlowTestEnvironment(
  config: Pick<Config, 'project' | 'browser' | 'qa'>,
  stored: FlowTestEnvironmentSnapshot,
  environmentId: string,
): ResolvedFlowTestEnvironment {
  const standalone = stored.environments.filter(environment => environment.id === environmentId);
  const legacy = (config.qa?.execution.environments ?? [])
    .filter(environment => environment.id === environmentId
      && (environment.classification === 'local' || environment.classification === 'test')
      && environment.safe_test_data === true);
  const matches = [...standalone, ...legacy];
  if (standalone.length && (config.qa?.execution.environments ?? []).some(environment => environment.id === environmentId)) {
    throw new FlowTestEnvironmentError('ambiguous_environment', 'This environment ID is already reserved in QA settings.', 409);
  }
  if (matches.length !== 1) {
    throw new FlowTestEnvironmentError(
      matches.length ? 'ambiguous_environment' : 'environment_not_configured',
      matches.length
        ? 'This environment ID is duplicated. Resolve the duplicate in project settings.'
        : 'Add a Local/Test environment and explicitly confirm it uses safe test data.',
      409,
    );
  }

  const parsed = flowTestEnvironmentSchema.safeParse(matches[0]);
  if (!parsed.success) throw new FlowTestEnvironmentError('environment_not_safe', 'Choose a credential-free Local/Test environment with safe test data.', 409);
  const environment = parsed.data;
  if (environment.classification !== 'local' && environment.classification !== 'test') {
    throw new FlowTestEnvironmentError('environment_not_safe', 'Choose a Local/Test environment with safe test data.', 409);
  }
  if (environment.safe_test_data !== true) {
    throw new FlowTestEnvironmentError('environment_not_safe', 'Confirm that the environment uses safe test data.', 409);
  }

  const origin = originAllowed(config, environment);
  const signature = digest(JSON.stringify([
    environment.id, environment.base_url, environment.classification, environment.safe_test_data,
  ]));
  return {
    id: environment.id,
    classification: environment.classification,
    origin,
    configurationRevision: stored.revision,
    signature,
  };
}

export function eligibleFlowTestEnvironments(
  config: Pick<Config, 'project' | 'browser' | 'qa'>,
  stored: FlowTestEnvironmentSnapshot,
): ResolvedFlowTestEnvironment[] {
  const ids = new Set([
    ...stored.environments.map(environment => environment.id),
    ...(config.qa?.execution.environments ?? [])
      .filter(environment => environment.classification === 'local' || environment.classification === 'test')
      .map(environment => environment.id),
  ]);
  const result: ResolvedFlowTestEnvironment[] = [];
  for (const id of ids) {
    try { result.push(resolveFlowTestEnvironment(config, stored, id)); }
    catch { /* Invalid or duplicate entries are not selectable. */ }
  }
  return result;
}

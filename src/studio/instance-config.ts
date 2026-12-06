import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { parseInstanceManifestYaml, safePath, type InstanceManifest } from '../config/config.js';

const MAX_MANIFEST_BYTES = 256 * 1024;
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const manifestQueues = new Map<string, Promise<void>>();

async function serializeManifestWrite<T>(filename: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(filename), prior = manifestQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queued = prior.then(() => gate);
  manifestQueues.set(key, queued);
  await prior;
  try { return await work(); }
  finally { release(); if (manifestQueues.get(key) === queued) manifestQueues.delete(key); }
}

export type InstanceManifestSnapshot = {
  source_revision: string;
  manifest: InstanceManifest;
  text: string;
};

function revision(text: string): string { return createHash('sha256').update(text).digest('hex'); }

async function safeManifestTarget(filename: string): Promise<{ root: string; target: string }> {
  const absolute = path.resolve(filename), root = path.dirname(absolute);
  let target: string;
  try { target = await safePath(root, path.basename(absolute), false); }
  catch (error) { throw new Error('Could not safely resolve the instance manifest: ' + (error instanceof Error ? error.message : String(error))); }
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_MANIFEST_BYTES) throw new Error('Instance manifest must be a regular local YAML file under 256 KiB.');
  return { root, target };
}

/** Reads only the selected local manifest. It never reads env vars or contacts configured services. */
export async function readInstanceManifest(filename: string): Promise<InstanceManifestSnapshot> {
  const { target } = await safeManifestTarget(filename);
  const text = await readFile(target, 'utf8');
  return { source_revision: revision(text), manifest: parseInstanceManifestYaml(text), text };
}

/** Shared manifest form edits only listener controls and the subset of already-loaded projects. */
export function applyInstanceManifestEditsToYaml(text: string, edits: unknown, expectedProjectPaths: string[]): { manifest: InstanceManifest; content: string } {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) throw new Error('Instance settings must be an object.');
  const allowed = new Set(['server.host', 'server.port', 'server.auth.mode', 'server.auth.token_env', 'max_browser_contexts']);
  const entries = Object.entries(edits as Record<string, unknown>);
  if (entries.some(([key]) => !allowed.has(key) && key !== 'projects')) throw new Error('Only shared listener, browser-capacity, and registered project-membership fields are editable here.');
  const before = parseInstanceManifestYaml(text);
  const next = structuredClone(before) as InstanceManifest;
  for (const [key, value] of entries) {
    if (key === 'max_browser_contexts') next.max_browser_contexts = value as number;
    else if (key === 'server.host') next.server.host = value as string;
    else if (key === 'server.port') next.server.port = value as number;
    else if (key === 'server.auth.mode') next.server.auth.mode = value as 'token' | 'none';
    else if (key === 'server.auth.token_env') next.server.auth.token_env = value as string;
    else if (key === 'projects') {
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string') || new Set(value).size !== value.length || value.length < 1 || value.some(item => !expectedProjectPaths.includes(item as string))) throw new Error('Only one or more already registered projects may be selected.');
      next.projects = value as string[];
    }
  }
  const manifest = parseInstanceManifestYaml(stringify(next));
  if (!manifest.projects.length || manifest.projects.length > expectedProjectPaths.length || manifest.projects.some(item => !expectedProjectPaths.includes(item))) throw new Error('The manifest can only keep or remove projects already registered in this running instance.');
  if (!loopbackHosts.has(manifest.server.host)) throw new Error('Studio and the instance listener must remain bound to loopback.');
  const document = parseDocument(text, { uniqueKeys: true, version: '1.2' });
  if (document.errors.length) throw new Error('Instance manifest YAML could not be parsed.');
  for (const [key, value] of entries) document.setIn(key.split('.'), value);
  const content = document.toString();
  return { manifest: parseInstanceManifestYaml(content), content };
}

/** Revision-guarded local publication. Active sessions/leases are untouched; restart is required. */
async function publishInstanceManifestUnlocked(input: {
  filename: string;
  source_revision: string;
  content: string;
  expectedProjectPaths: string[];
  guard: () => boolean;
}): Promise<{ source_revision: string }> {
  if (Buffer.byteLength(input.content, 'utf8') > MAX_MANIFEST_BYTES) throw new Error('Instance manifest exceeds the 256 KiB limit.');
  const { manifest } = applyInstanceManifestEditsToYaml(input.content, {}, input.expectedProjectPaths);
  if (!loopbackHosts.has(manifest.server.host)) throw new Error('Studio and the instance listener must remain bound to loopback.');
  const { target } = await safeManifestTarget(input.filename);
  const prior = await readFile(target, 'utf8');
  if (revision(prior) !== input.source_revision) throw new Error('Instance manifest changed outside Studio. Refresh before applying.');
  if (!input.guard()) throw new Error('Instance selection changed. Refresh Studio before applying.');
  const info = await lstat(target), temp = target + '.' + randomUUID() + '.studio.tmp';
  try {
    await writeFile(temp, input.content, { flag: 'wx', mode: info.mode & 0o777 });
    await chmod(temp, info.mode & 0o777);
    const latest = await readFile(target, 'utf8');
    if (latest !== prior) throw new Error('Instance manifest changed outside Studio. Refresh before applying.');
    if (!input.guard()) throw new Error('Instance selection changed. Refresh Studio before applying.');
    await rename(temp, target);
  } finally { await rm(temp, { force: true }).catch(() => {}); }
  return { source_revision: revision(input.content) };
}

export async function publishInstanceManifest(input: {
  filename: string;
  source_revision: string;
  content: string;
  expectedProjectPaths: string[];
  guard: () => boolean;
}): Promise<{ source_revision: string }> {
  return serializeManifestWrite(input.filename, () => publishInstanceManifestUnlocked(input));
}

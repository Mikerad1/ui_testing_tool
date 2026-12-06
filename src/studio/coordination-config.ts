import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { parse, parseDocument, stringify } from 'yaml';
import { parseConfigYaml, safePath, type Config } from '../config/config.js';
import type { Store } from '../memory/store.js';
import { coordinationReferenceCatalog, parseCoordinationRules, validateCoordinationDocument, type ParsedRules } from '../security/coordination.js';

export const DEFAULT_COORDINATION_PATH = './umb-coordination.yaml';
const MAX_COORDINATION_BYTES = 256 * 1024;
const emptyRules = { version: 1 as const, resources: [] as string[], screens: {}, actions: {}, workflows: {}, scopes: {} };
export type CoordinationProject = { config: Config; projectRoot: string; store: Store };
export type CoordinationSnapshot = { path: string; configured: boolean; source_revision: string; rules_revision: string; rules: ParsedRules; references: ReturnType<typeof coordinationReferenceCatalog>; file_content: string | null };

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
async function targetFor(projectRoot: string, configuredPath: string): Promise<string> {
  try { return await safePath(projectRoot, configuredPath, true); }
  catch (error) { throw new Error('Coordination file must remain inside the selected project without symbolic links: ' + (error instanceof Error ? error.message : String(error))); }
}
async function currentFile(projectRoot: string, configuredPath: string): Promise<{ target: string; content: string | null; mode: number }> {
  const target = await targetFor(projectRoot, configuredPath);
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Coordination file must be a regular project-local file.');
    if (info.size > MAX_COORDINATION_BYTES) throw new Error('Coordination YAML exceeds the 256 KiB Studio limit.');
    return { target, content: await readFile(target, 'utf8'), mode: info.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { target, content: null, mode: 0o600 };
    throw error;
  }
}
function parseCoordinationYaml(text: string): ParsedRules {
  return parseCoordinationRules(parse(text, { uniqueKeys: true, version: '1.2' }));
}

/** Load the one coordination file declared by this selected project's config. */
export async function readCoordinationConfig(project: CoordinationProject, configText: string, sourceRevision: string): Promise<CoordinationSnapshot> {
  const config = parseConfigYaml(configText);
  const configured = Boolean(config.coordination?.path);
  const filePath = config.coordination?.path ?? DEFAULT_COORDINATION_PATH;
  const file = await currentFile(project.projectRoot, filePath);
  const rules = file.content === null ? parseCoordinationRules(emptyRules) : parseCoordinationYaml(file.content);
  validateCoordinationDocument({ ...project, config }, rules);
  return {
    path: filePath, configured, source_revision: sourceRevision,
    rules_revision: hash(filePath + '\0' + (file.content ?? '<missing>')),
    rules, references: coordinationReferenceCatalog(project.store), file_content: file.content,
  };
}

/** Preserve document-level and unchanged rule comments while writing validated typed form values. */
export function applyCoordinationRulesToYaml(source: string | null, value: unknown): { rules: ParsedRules; content: string } {
  const rules = parseCoordinationRules(value);
  if (source === null) return { rules, content: stringify(rules) };
  const document = parseDocument(source, { uniqueKeys: true, version: '1.2' });
  if (document.errors.length) throw new Error('Coordination YAML could not be parsed.');
  for (const key of ['version', 'resources', 'screens', 'actions', 'workflows', 'scopes']) {
    if (key in rules) document.setIn([key], (rules as unknown as Record<string, unknown>)[key]);
  }
  const content = document.toString();
  return { rules: parseCoordinationYaml(content), content };
}


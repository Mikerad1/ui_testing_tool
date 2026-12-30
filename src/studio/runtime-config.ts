import { parseConfigYaml, type Config } from '../config/config.js';
import { parseDocument, stringify } from 'yaml';

export type RuntimeApplyPoint = 'live' | 'next_run' | 'listener_restart' | 'process_restart';

export type RuntimeSetting = {
  path: string;
  apply_point: RuntimeApplyPoint;
  action: string;
  effective: unknown;
  configured: unknown;
  pending: boolean;
  editable: boolean;
};

const descriptions: Array<{ path: string; apply_point: RuntimeApplyPoint; action: string; editable?: boolean }> = [
  { path: 'version', apply_point: 'process_restart', action: 'Restart UMB to load this version.' },
  { path: 'project.id', apply_point: 'process_restart', action: 'Project identity is fixed for this process.' },
  { path: 'project.name', apply_point: 'live', action: 'Applies to Studio and new project listings.', editable: true },
  { path: 'project.base_url', apply_point: 'process_restart', action: 'Restart UMB; existing browser contexts keep their original navigation base.', editable: true },
  { path: 'repositories', apply_point: 'next_run', action: 'New sessions use this project repository mapping; sessions already started keep their captured repository snapshot.', editable: true },
  { path: 'mcp_servers', apply_point: 'next_run', action: 'New Codex sessions receive explicitly enabled project MCP servers. A paused session rechecks local approval before resume; live sessions keep their captured configuration. Codex user/global settings are not read or changed.', editable: true },
  { path: 'server.host', apply_point: 'listener_restart', action: 'Restart UMB to bind the listener to this address.', editable: true },
  { path: 'server.port', apply_point: 'listener_restart', action: 'Restart UMB to bind the listener on this port.', editable: true },
  { path: 'server.auth.mode', apply_point: 'listener_restart', action: 'Restart UMB to change listener authentication.', editable: true },
  { path: 'server.auth.token_env', apply_point: 'listener_restart', action: 'Restart UMB to load the configured token source.', editable: true },
  { path: 'browser.engine', apply_point: 'process_restart', action: 'Restart UMB to recreate the browser with this engine.', editable: true },
  { path: 'browser.headless', apply_point: 'process_restart', action: 'Restart UMB to recreate the browser with this mode.', editable: true },
  { path: 'browser.ignore_https_errors', apply_point: 'process_restart', action: 'Restart UMB to recreate the browser context with this TLS policy.', editable: true },
  { path: 'browser.viewport.width', apply_point: 'process_restart', action: 'Restart UMB to recreate browser contexts at this width.', editable: true },
  { path: 'browser.viewport.height', apply_point: 'process_restart', action: 'Restart UMB to recreate browser contexts at this height.', editable: true },
  { path: 'browser.allowed_origins', apply_point: 'process_restart', action: 'Restart UMB to apply this origin allowlist to every browser context.', editable: true },
  { path: 'browser.diagnostics.console_errors', apply_point: 'live', action: 'Applies to the next browser diagnostic event.', editable: true },
  { path: 'browser.diagnostics.page_errors', apply_point: 'live', action: 'Applies to the next browser diagnostic event.', editable: true },
  { path: 'browser.diagnostics.failed_requests', apply_point: 'live', action: 'Applies to the next browser diagnostic event.', editable: true },
  { path: 'browser.diagnostics.http_errors', apply_point: 'live', action: 'Applies to the next browser diagnostic event.', editable: true },
  { path: 'browser.diagnostics.capacity', apply_point: 'live', action: 'Applies immediately; older entries are trimmed and counted as dropped.', editable: true },
  { path: 'browser.snapshot.redact_selectors', apply_point: 'process_restart', action: 'Restart UMB to reset snapshot cursors and consistently apply redaction to every page snapshot.', editable: true },
  { path: 'application_auth.mode', apply_point: 'next_run', action: 'Used by the next sign-in or workflow run; active runs keep their captured workflow.', editable: true },
  { path: 'application_auth.workflow_id', apply_point: 'next_run', action: 'Used by the next sign-in or workflow run; active runs keep their captured workflow.', editable: true },
  { path: 'coordination.path', apply_point: 'process_restart', action: 'Restart UMB to load coordination state from this path.' },
  { path: 'artifacts.directory', apply_point: 'process_restart', action: 'Restart UMB before using this artifact directory.', editable: true },
  { path: 'artifacts.max_file_bytes', apply_point: 'process_restart', action: 'Restart UMB to apply artifact retention policy.', editable: true },
  { path: 'artifacts.max_total_bytes', apply_point: 'process_restart', action: 'Restart UMB to apply artifact retention policy.', editable: true },
  { path: 'artifacts.max_count', apply_point: 'process_restart', action: 'Restart UMB to apply artifact retention policy.', editable: true },
  { path: 'artifacts.max_age_days', apply_point: 'process_restart', action: 'Restart UMB to apply artifact retention policy.', editable: true },
  { path: 'security.high_risk', apply_point: 'next_run', action: 'New runs use this policy; active runs retain existing approvals and honor added restrictions at the next action.', editable: true },
  { path: 'memory.database', apply_point: 'process_restart', action: 'Restart UMB to open the configured database.', editable: true },
  { path: 'memory.environment', apply_point: 'process_restart', action: 'Restart UMB to load the configured memory environment.', editable: true },
  { path: 'memory.python_executable', apply_point: 'process_restart', action: 'Restart UMB to load the configured Python runtime.', editable: true },
  { path: 'memory.patterns_file', apply_point: 'process_restart', action: 'Restart UMB to load memory patterns from this path.', editable: true },
  { path: 'memory.persistent_learning_writes', apply_point: 'live', action: 'Applies to the next learning-write request.', editable: true },
  { path: 'memory.trust_yaml_seeds', apply_point: 'live', action: 'Applies to the next memory read.', editable: true },
  { path: 'knowledge.path', apply_point: 'process_restart', action: 'Restart UMB to load knowledge from the configured directory.', editable: true },
  { path: 'qa', apply_point: 'process_restart', action: 'Restart UMB to rebuild QA providers, limits, and execution policy.', editable: true },
];

function valueAt(root: unknown, dottedPath: string): unknown {
  return dottedPath.replace(/\[(\d+)\]/g, '.$1').split('.').reduce<unknown>((value, key) => value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined, root);
}

function redact(path: string, value: unknown): unknown {
  // Environment variable identifiers are configuration, not resolved values. Showing the
  // identifier lets an operator edit the reference without ever reading process.env.
  if (path === 'server.auth.token_env') return typeof value === 'string' ? value : null;
  if (/(?:^|\.)(?:[A-Za-z0-9]*_env|credential_env|token_env)(?:\]|$)/i.test(path)) return value === undefined ? null : 'Environment variable reference configured';
  if (path === 'qa') return value === undefined ? null : 'Configured QA policy; details are listed below';
  if (typeof value === 'string' && /^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
    try {
      const url = new URL(value), hadQuery = Boolean(url.search), hadFragment = Boolean(url.hash);
      url.username = ''; url.password = ''; url.search = ''; url.hash = '';
      return `${url.href}${hadQuery ? '?[hidden]' : ''}${hadFragment ? '#[hidden]' : ''}`;
    } catch { return 'Configured URL hidden'; }
  }
  if (Array.isArray(value)) return value.map((item, index) => redact(`${path}[${index}]`, item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redact(`${path}.${key}`, item)]));
  return value === undefined ? null : value;
}

function collectQaSettings(value: unknown, prefix = 'qa'): string[] {
  if (Array.isArray(value)) {
    if (!value.length || !value.every(item => item && typeof item === 'object')) return [prefix];
    return value.flatMap((item, index) => collectQaSettings(item, `${prefix}[${index}]`));
  }
  if (!value || typeof value !== 'object') return [prefix];
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length) return [prefix];
  return entries.flatMap(([key, item]) => collectQaSettings(item, `${prefix}.${key}`));
}

export function parseRuntimeConfig(text: string): Config {
  return parseConfigYaml(text);
}

/** A complete, redacted setting inventory; values come from config only, never process.env. */
export function runtimeSettingInventory(effective: Config, configured: Config): RuntimeSetting[] {
  const list = [...descriptions];
  const interactiveNeedsRestart = configured.application_auth?.mode === 'interactive' && effective.browser.headless === true;
  for (const key of collectQaSettings(configured.qa)) {
    if (!list.some(item => item.path === key || item.path.startsWith(`${key}.`))) {
      list.push({ path: key, apply_point: 'process_restart', action: 'Restart UMB to rebuild QA configuration.' });
    }
  }
  return list.map(item => {
    const rawEffective = valueAt(effective, item.path), rawConfigured = valueAt(configured, item.path);
    const effectiveValue = redact(item.path, rawEffective);
    const configuredValue = redact(item.path, rawConfigured);
    return {
      path: item.path,
      apply_point: interactiveNeedsRestart && item.path.startsWith('application_auth.') ? 'process_restart' : item.apply_point,
      action: interactiveNeedsRestart && item.path.startsWith('application_auth.') ? 'Restart UMB with a headed browser before enabling interactive authentication.' : item.action,
      effective: effectiveValue,
      configured: configuredValue,
      pending: JSON.stringify(rawEffective) !== JSON.stringify(rawConfigured),
      editable: item.editable === true,
    };
  });
}

export function compatibleRuntimeConfig(effective: Config, configured: Config): Config {
  // Build the project-local runtime projection synchronously. Keep listener settings and
  // restart/context-bound settings out of the live object, so active contexts cannot be rebound.
  const next = structuredClone(effective) as Config;
  next.project.name = configured.project.name;
  if (configured.repositories === undefined) delete next.repositories;
  else next.repositories = structuredClone(configured.repositories);
  if (configured.mcp_servers === undefined) delete next.mcp_servers;
  else next.mcp_servers = structuredClone(configured.mcp_servers);
  next.browser.diagnostics = structuredClone(configured.browser.diagnostics);
  next.memory.persistent_learning_writes = configured.memory.persistent_learning_writes;
  next.memory.trust_yaml_seeds = configured.memory.trust_yaml_seeds;
  if (configured.application_auth === undefined) delete next.application_auth;
  else next.application_auth = structuredClone(configured.application_auth);
  if (configured.security === undefined) delete next.security;
  else next.security = structuredClone(configured.security);
  return next;
}

export function applyCompatibleRuntimeConfig(effective: Config, configured: Config): void {
  const next = compatibleRuntimeConfig(effective, configured);
  replaceRuntimeConfig(effective, next);
}

/** Restore/replace a runtime object in place so BrowserControllers keep the same reference. */
export function replaceRuntimeConfig(effective: Config, next: Config): void {
  for (const key of Object.keys(effective) as Array<keyof Config>) delete (effective as any)[key];
  Object.assign(effective, structuredClone(next));
}

const clearablePaths = new Set(['application_auth', 'application_auth.workflow_id', 'artifacts', 'security', 'repositories', 'memory.environment', 'memory.python_executable', 'memory.patterns_file']);

export function applyRuntimeEdits(config: Config, edits: unknown, clearPaths: unknown = []): Config {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) throw new Error('Configuration edits must be an object.');
  const allowed = new Set(descriptions.filter(item => item.editable).map(item => item.path));
  const entries = Object.entries(edits as Record<string, unknown>);
  if (entries.some(([key]) => !allowed.has(key))) throw new Error('Only explicitly editable form fields can be changed here.');
  if (!Array.isArray(clearPaths) || clearPaths.some(path => typeof path !== 'string' || !clearablePaths.has(path))) throw new Error('Only supported optional fields can be cleared.');
  const clearing = new Set(clearPaths as string[]);
  if (clearing.size !== (clearPaths as unknown[]).length || entries.some(([key]) => [...clearing].some(path => key === path || key.startsWith(`${path}.`)))) throw new Error('A field cannot be changed and cleared at the same time.');
  const next = structuredClone(config) as Config;
  for (const path of clearing) {
    if (path === 'application_auth') delete next.application_auth;
    else if (path === 'artifacts') delete next.artifacts;
    else if (path === 'security') delete next.security;
    else if (path === 'repositories') delete next.repositories;
    else if (path.startsWith('memory.')) delete (next.memory as unknown as Record<string, unknown>)[path.slice('memory.'.length)];
  }
  // Parent objects are optional in YAML. Create them only for explicitly allowlisted form
  // leaves, then let the canonical schema validate the complete candidate.
  const ordered = [...entries].sort(([a], [b]) => a === 'application_auth.mode' ? -1 : b === 'application_auth.mode' ? 1 : a.localeCompare(b));
  for (const [key, value] of ordered) {
    const path = key.split('.');
    let target = next as unknown as Record<string, any>;
    for (const part of path.slice(0, -1)) {
      if (!target[part] || typeof target[part] !== 'object') target[part] = {};
      target = target[part] as Record<string, any>;
    }
    target[path.at(-1)!] = value;
  }
  return parseConfigYaml(stringify(next));
}

/** Removing/changing any existing approval rule requires an explicit operator confirmation. */
export function removesSecurityApproval(configured: Config, candidate: Config): boolean {
  const before = configured.security?.high_risk ?? [], after = new Set((candidate.security?.high_risk ?? []).map(rule => JSON.stringify(rule)));
  return before.some(rule => !after.has(JSON.stringify(rule)));
}

/** A review confirmation is required before applying any edit that broadens access or disables a guard. */
export function weakensRuntimeSecurity(configured: Config, candidate: Config): boolean {
  if (removesSecurityApproval(configured, candidate)) return true;
  if (configured.server.auth.mode !== 'none' && candidate.server.auth.mode === 'none') return true;
  if (!configured.browser.ignore_https_errors && candidate.browser.ignore_https_errors) return true;
  const origins = new Set(configured.browser.allowed_origins);
  if (candidate.browser.allowed_origins.some(origin => !origins.has(origin))) return true;
  return new URL(configured.project.base_url).protocol === 'https:' && new URL(candidate.project.base_url).protocol === 'http:';
}

/** Require explicit review when QA edits expand an external source or execution scope. */
export function broadensQaAccess(before: Config['qa'], after: Config['qa']): boolean {
  const current = before, next = after;
  if (!next) return false;
  if (next.enabled && !current?.enabled) return true;
  const previousSources = current?.sources, nextSources = next.sources;
  if (nextSources) {
    if (nextSources.allowed_providers.some(provider => !previousSources?.allowed_providers.includes(provider))) return true;
    const previousMappings = new Map((previousSources?.project_repository_mappings ?? []).map(mapping => [mapping.project_id, new Set(mapping.repositories.map(repository => `${repository.provider}:${repository.project_id}:${repository.repository}`))]));
    if (nextSources.project_repository_mappings.some(mapping => mapping.repositories.some(repository => !previousMappings.get(mapping.project_id)?.has(`${repository.provider}:${repository.project_id}:${repository.repository}`)))) return true;
    if (current?.enabled && previousSources && nextSources.providers.some(provider => {
      const prior = previousSources.providers.find(candidate => candidate.id === provider.id);
      return !prior || prior.endpoint !== provider.endpoint || prior.credential_env !== provider.credential_env;
    })) return true;
  }
  const oldBoard = current?.github_projects, board = next.github_projects;
  if (board && (!oldBoard || oldBoard.owner.toLowerCase() !== board.owner.toLowerCase() || oldBoard.owner_type !== board.owner_type
    || oldBoard.number !== board.number || (board.report_credential_env && board.report_credential_env !== oldBoard.report_credential_env) || board.repositories.some(repo => !oldBoard.repositories.some(old => old.toLowerCase() === repo.toLowerCase())))) return true;
  if (next.model) {
    const sharingEnabled = next.model.external_data_policy?.allow_source_data === true;
    if (sharingEnabled && current?.model?.external_data_policy?.allow_source_data !== true) return true;
    if (current?.model && sharingEnabled && (current.model.endpoint !== next.model.endpoint || current.model.credential_env !== next.model.credential_env)) return true;
  }
  if (next.xray?.enabled && (!current?.xray?.enabled || current.xray.endpoint !== next.xray.endpoint || current.xray.client_id_env !== next.xray.client_id_env || current.xray.api_key_env !== next.xray.api_key_env)) return true;
  const priorEnvironments = new Map((current?.execution.environments ?? []).map(environment => [environment.id, environment.base_url]));
  if (next.execution.environments.some(environment => priorEnvironments.get(environment.id) !== environment.base_url)) return true;
  return false;
}

/** Apply UI edits to the YAML document while retaining comments and unrelated formatting. */
export function applyRuntimeEditsToYaml(content: string, edits: unknown, clearPaths: unknown = []): { config: Config; content: string } {
  const config = parseRuntimeConfig(content), candidate = applyRuntimeEdits(config, edits, clearPaths);
  const entries = Object.entries(edits as Record<string, unknown>);
  const clearing = clearPaths as string[];
  if (!entries.length && !clearing.length) return { config: candidate, content };
  const document = parseDocument(content, { uniqueKeys: true, version: '1.2' });
  if (document.errors.length) throw new Error('Configuration YAML could not be parsed.');
  for (const [key, value] of entries) document.setIn(key.split('.'), value);
  for (const key of clearing) document.deleteIn(key.split('.'));
  const updated = document.toString();
  return { config: parseRuntimeConfig(updated), content: updated };
}

export function serializeRuntimeConfig(config: Config): string { return stringify(config); }

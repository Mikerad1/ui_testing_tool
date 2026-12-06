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
  { path: 'project.name', apply_point: 'live', action: 'Applies to Studio and new project listings.' },
  { path: 'project.base_url', apply_point: 'process_restart', action: 'Restart UMB; existing browser contexts keep their original navigation base.' },
  { path: 'server.host', apply_point: 'listener_restart', action: 'Restart UMB to bind the listener to this address.' },
  { path: 'server.port', apply_point: 'listener_restart', action: 'Restart UMB to bind the listener on this port.' },
  { path: 'server.auth.mode', apply_point: 'listener_restart', action: 'Restart UMB to change listener authentication.' },
  { path: 'server.auth.token_env', apply_point: 'listener_restart', action: 'Restart UMB to load the configured token source.' },
  { path: 'browser.engine', apply_point: 'process_restart', action: 'Restart UMB to recreate the browser with this engine.' },
  { path: 'browser.headless', apply_point: 'process_restart', action: 'Restart UMB to recreate the browser with this mode.' },
  { path: 'browser.ignore_https_errors', apply_point: 'process_restart', action: 'Restart UMB to recreate the browser context with this TLS policy.' },
  { path: 'browser.viewport.width', apply_point: 'process_restart', action: 'Restart UMB to recreate browser contexts at this width.' },
  { path: 'browser.viewport.height', apply_point: 'process_restart', action: 'Restart UMB to recreate browser contexts at this height.' },
  { path: 'browser.allowed_origins', apply_point: 'process_restart', action: 'Restart UMB to apply this origin allowlist to every browser context.' },
  { path: 'browser.diagnostics.console_errors', apply_point: 'live', action: 'Applies to the next browser diagnostic event.', editable: true },
  { path: 'browser.diagnostics.page_errors', apply_point: 'live', action: 'Applies to the next browser diagnostic event.', editable: true },
  { path: 'browser.diagnostics.failed_requests', apply_point: 'live', action: 'Applies to the next browser diagnostic event.', editable: true },
  { path: 'browser.diagnostics.http_errors', apply_point: 'live', action: 'Applies to the next browser diagnostic event.', editable: true },
  { path: 'browser.diagnostics.capacity', apply_point: 'live', action: 'Applies immediately; older entries are trimmed and counted as dropped.', editable: true },
  { path: 'browser.snapshot.redact_selectors', apply_point: 'process_restart', action: 'Restart UMB to reset snapshot cursors and consistently apply redaction to every page snapshot.' },
  { path: 'application_auth.mode', apply_point: 'next_run', action: 'Used by the next sign-in or workflow run; active runs keep their captured workflow.' },
  { path: 'application_auth.workflow_id', apply_point: 'next_run', action: 'Used by the next sign-in or workflow run; active runs keep their captured workflow.' },
  { path: 'coordination.path', apply_point: 'process_restart', action: 'Restart UMB to load coordination state from this path.' },
  { path: 'artifacts.directory', apply_point: 'process_restart', action: 'Restart UMB before using this artifact directory.' },
  { path: 'artifacts.max_file_bytes', apply_point: 'process_restart', action: 'Restart UMB to apply artifact retention policy.' },
  { path: 'artifacts.max_total_bytes', apply_point: 'process_restart', action: 'Restart UMB to apply artifact retention policy.' },
  { path: 'artifacts.max_count', apply_point: 'process_restart', action: 'Restart UMB to apply artifact retention policy.' },
  { path: 'artifacts.max_age_days', apply_point: 'process_restart', action: 'Restart UMB to apply artifact retention policy.' },
  { path: 'security.high_risk', apply_point: 'next_run', action: 'New runs use this policy; active runs retain existing approvals and honor added restrictions at the next action.' },
  { path: 'memory.database', apply_point: 'process_restart', action: 'Restart UMB to open the configured database.' },
  { path: 'memory.environment', apply_point: 'process_restart', action: 'Restart UMB to load the configured memory environment.' },
  { path: 'memory.python_executable', apply_point: 'process_restart', action: 'Restart UMB to load the configured Python runtime.' },
  { path: 'memory.patterns_file', apply_point: 'process_restart', action: 'Restart UMB to load memory patterns from this path.' },
  { path: 'memory.persistent_learning_writes', apply_point: 'live', action: 'Applies to the next learning-write request.', editable: true },
  { path: 'memory.trust_yaml_seeds', apply_point: 'live', action: 'Applies to the next memory read.', editable: true },
  { path: 'knowledge.path', apply_point: 'process_restart', action: 'Restart UMB to load knowledge from the configured directory.' },
  { path: 'qa', apply_point: 'process_restart', action: 'Restart UMB to rebuild QA providers, limits, and execution policy.' },
];

function valueAt(root: unknown, dottedPath: string): unknown {
  return dottedPath.replace(/\[(\d+)\]/g, '.$1').split('.').reduce<unknown>((value, key) => value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined, root);
}

function redact(path: string, value: unknown): unknown {
  if (/(?:^|\.)(?:[A-Za-z0-9]*_env|credential_env|token_env)(?:\]|$)/i.test(path)) return value === undefined ? null : 'Environment variable reference hidden';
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

export function applyRuntimeEdits(config: Config, edits: unknown): Config {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) throw new Error('Configuration edits must be an object.');
  const allowed = new Set(descriptions.filter(item => item.editable).map(item => item.path));
  const entries = Object.entries(edits as Record<string, unknown>);
  if (entries.some(([key]) => !allowed.has(key))) throw new Error('Only explicitly editable live settings can be changed here.');
  const next = structuredClone(config) as Config;
  for (const [key, value] of entries) {
    const path = key.split('.');
    let target = next as unknown as Record<string, any>;
    for (const part of path.slice(0, -1)) target = target[part] as Record<string, any>;
    target[path.at(-1)!] = value;
  }
  return parseConfigYaml(stringify(next));
}

/** Apply UI edits to the YAML document while retaining comments and unrelated formatting. */
export function applyRuntimeEditsToYaml(content: string, edits: unknown): { config: Config; content: string } {
  const config = parseRuntimeConfig(content), candidate = applyRuntimeEdits(config, edits);
  const entries = Object.entries(edits as Record<string, unknown>);
  if (!entries.length) return { config: candidate, content };
  const document = parseDocument(content, { uniqueKeys: true, version: '1.2' });
  if (document.errors.length) throw new Error('Configuration YAML could not be parsed.');
  for (const [key, value] of entries) document.setIn(key.split('.'), value);
  const updated = document.toString();
  return { config: parseRuntimeConfig(updated), content: updated };
}

export function serializeRuntimeConfig(config: Config): string { return stringify(config); }

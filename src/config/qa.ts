import { isIP } from 'node:net';
import { z } from 'zod';

const envName = z.string().min(1).max(128).regex(/^[A-Z][A-Z0-9_]*$/);
const identifier = z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const providerId = z.enum(['jira', 'azure_devops', 'github']);
const externalId = z.string().min(1).max(200).refine(value =>
  value === value.trim()
  && !/[\\\u0000-\u001f\u007f]/.test(value)
  && !value.split('/').some(part => part === '.' || part === '..'),
  'Expected a safe external project or repository identifier',
);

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

function parseEndpoint(value: string): URL | undefined {
  if (!hasSafePath(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return undefined;
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.protocol === 'http:' && !isLoopback(url.hostname)) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

const endpoint = z.string().min(1).max(2048).url().refine(value => Boolean(parseEndpoint(value)),
  'Use an HTTPS endpoint, or HTTP on loopback for local services; credentials, query, fragment, and unsafe paths are not allowed',
);
const sourceEndpoint = z.string().min(1).max(2048).url().refine(value => {
  const url = parseEndpoint(value);
  return Boolean(url && url.protocol === 'https:');
}, 'Source provider endpoints must use HTTPS without credentials, query, fragment, or unsafe paths');

const acceptanceCriteriaFieldIds = z.array(z.string().regex(/^customfield_[1-9][0-9]*$/))
  .min(1)
  .max(20)
  .refine(fields => new Set(fields).size === fields.length, 'Acceptance-criteria field IDs must be unique');

const providerConfig = z.discriminatedUnion('id', [
  z.object({
    id: z.literal('jira'),
    endpoint: sourceEndpoint,
    credential_env: envName.optional(),
    acceptance_criteria_field_ids: acceptanceCriteriaFieldIds.optional(),
  }).strict(),
  z.object({
    id: z.enum(['azure_devops', 'github']),
    endpoint: sourceEndpoint,
    credential_env: envName.optional(),
  }).strict(),
]);

export const githubRepositoryName = z.string().max(95).regex(/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_][a-z0-9._-]{0,93}$/i)
  .refine(value => !value.split('/')[1]?.toLowerCase().endsWith('.git'), 'Use owner/repository, without .git');
export const githubProjectsConfigSchema = z.object({
  owner: z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}$/i),
  owner_type: z.enum(['organization', 'user']),
  number: z.number().int().min(1).max(2_147_483_647),
  report_credential_env: envName.optional(),
  repositories: z.array(githubRepositoryName).min(1).max(25)
    .refine(items => new Set(items.map(item => item.toLowerCase())).size === items.length, 'Repository names must be unique'),
}).strict();
export type GitHubProjectsConfig = z.infer<typeof githubProjectsConfigSchema>;

const repositoryProviderId = z.enum(['azure_devops', 'github']);
const repositoryMapping = z.object({
  provider: repositoryProviderId,
  project_id: externalId,
  repository: externalId,
}).strict();

const projectRepositoryMapping = z.object({
  project_id: externalId,
  repositories: z.array(repositoryMapping).min(1).max(100),
}).strict();

const safeExecutionEnvironment = z.object({
  id: identifier,
  base_url: endpoint,
  classification: z.enum(['local', 'test', 'staging']),
  safe_test_data: z.literal(true),
}).strict().superRefine((environment, ctx) => {
  if (/^(prod|production|live)(?:[-_].*)?$/i.test(environment.id)) {
    ctx.addIssue({ code: 'custom', path: ['id'], message: 'Production environments are not permitted for QA execution' });
  }
});

const qaSchema = z.object({
  enabled: z.boolean().default(false),
  sources: z.object({
    allowed_providers: z.array(providerId).min(1).max(3),
    providers: z.array(providerConfig).min(1).max(3),
    project_repository_mappings: z.array(projectRepositoryMapping).max(100).default([]),
  }).strict().optional(),
  github_projects: githubProjectsConfigSchema.optional(),
  limits: z.object({
    max_active_runs: z.number().int().min(1).max(64).default(4),
    per_run_deadline_ms: z.number().int().min(1000).max(900000).default(120000),
    max_result_page_size: z.number().int().min(1).max(100).default(20),
    max_result_page_bytes: z.number().int().min(1024).max(262144).default(65536),
    max_context_tokens: z.number().int().min(1).max(1_000_000).default(16_384),
    reserved_output_tokens: z.number().int().min(1).max(1_000_000).default(2_000),
    max_input_tokens_per_run: z.number().int().min(1).max(1_000_000).default(16_384),
  }).strict().default({}),
  retention_days: z.number().int().min(1).max(3650).default(30),
  model: z.object({
    endpoint,
    credential_env: envName.optional(),
    external_data_policy: z.object({ allow_source_data: z.literal(true) }).strict().optional(),
  }).strict().optional(),
  xray: z.object({
    enabled: z.boolean().default(false),
    endpoint: sourceEndpoint.default('https://xray.cloud.getxray.app'),
    client_id_env: envName.optional(),
    api_key_env: envName.optional(),
  }).strict().optional(),
  execution: z.object({
    environments: z.array(safeExecutionEnvironment).max(20).default([]),
  }).strict().default({}),
}).strict().superRefine((qa, ctx) => {
  const sources = qa.sources;
  if (qa.enabled && !sources) {
    ctx.addIssue({ code: 'custom', path: ['sources'], message: 'Enabled QA requires explicit provider and project/repository allowlists' });
  }
  if (qa.enabled && sources && !sources.allowed_providers.includes('jira') && !qa.github_projects) {
    ctx.addIssue({ code: 'custom', path: ['sources', 'allowed_providers'], message: 'Configure Jira or GitHub Projects for ticket-driven QA' });
  }
  if (sources) {
    const allowed = new Set(sources.allowed_providers);
    if (allowed.size !== sources.allowed_providers.length) {
      ctx.addIssue({ code: 'custom', path: ['sources', 'allowed_providers'], message: 'Provider allowlist entries must be unique' });
    }
    const providers = new Set<string>();
    for (const [index, provider] of sources.providers.entries()) {
      if (!allowed.has(provider.id)) {
        ctx.addIssue({ code: 'custom', path: ['sources', 'providers', index, 'id'], message: 'Provider configuration must be explicitly allowlisted' });
      }
      if (providers.has(provider.id)) {
        ctx.addIssue({ code: 'custom', path: ['sources', 'providers', index, 'id'], message: 'Provider configurations must be unique' });
      }
      providers.add(provider.id);
    }
    for (const [index, provider] of sources.allowed_providers.entries()) {
      if (!providers.has(provider)) {
        ctx.addIssue({ code: 'custom', path: ['sources', 'allowed_providers', index], message: 'Every allowlisted provider must have an endpoint configuration' });
      }
    }
    const mappings = new Set<string>();
    for (const [index, mapping] of sources.project_repository_mappings.entries()) {
      if (!allowed.has('jira') || !providers.has('jira')) {
        ctx.addIssue({ code: 'custom', path: ['sources', 'project_repository_mappings', index], message: 'Project/repository mappings require a configured, allowlisted Jira provider' });
      }
      const key = mapping.project_id;
      if (mappings.has(key)) {
        ctx.addIssue({ code: 'custom', path: ['sources', 'project_repository_mappings', index], message: 'Provider project mappings must be unique' });
      }
      mappings.add(key);
      const repositories = new Set<string>();
      for (const [repositoryIndex, repository] of mapping.repositories.entries()) {
        if (!allowed.has(repository.provider) || !providers.has(repository.provider)) {
          ctx.addIssue({ code: 'custom', path: ['sources', 'project_repository_mappings', index, 'repositories', repositoryIndex, 'provider'], message: 'Repository provider must be configured and explicitly allowlisted' });
        }
        const repositoryKey = `${repository.provider}:${repository.project_id}:${repository.repository}`;
        if (repositories.has(repositoryKey)) {
          ctx.addIssue({ code: 'custom', path: ['sources', 'project_repository_mappings', index, 'repositories', repositoryIndex], message: 'Repository mappings must be unique within a project' });
        }
        repositories.add(repositoryKey);
      }
    }
  }
  if (qa.github_projects) {
    const provider = sources?.providers.find(item => item.id === 'github');
    if (!provider?.credential_env || !sources?.allowed_providers.includes('github') || parseEndpoint(provider.endpoint)?.href !== 'https://api.github.com/') {
      ctx.addIssue({ code: 'custom', path: ['github_projects'], message: 'GitHub Projects requires an allowlisted https://api.github.com provider with credential_env' });
    }
  }
  if (qa.github_projects?.report_credential_env && qa.github_projects.report_credential_env === sources?.providers.find(provider => provider.id === 'github')?.credential_env) {
    ctx.addIssue({ code: 'custom', path: ['github_projects', 'report_credential_env'], message: 'Use a separate environment variable for the GitHub Issues write credential' });
  }
  if (qa.enabled && sources?.allowed_providers.includes('jira') && !sources.project_repository_mappings.length && !qa.github_projects) {
    ctx.addIssue({ code: 'custom', path: ['sources', 'project_repository_mappings'], message: 'Jira QA needs at least one repository mapping' });
  }
  if (qa.xray?.enabled && !sources?.allowed_providers.includes('jira')) {
    ctx.addIssue({ code: 'custom', path: ['xray'], message: 'Xray can only be enabled with a Jira provider' });
  }
  if (qa.model) {
    const modelEndpoint = parseEndpoint(qa.model.endpoint);
    if (modelEndpoint && !isLoopback(modelEndpoint.hostname) && !qa.model.external_data_policy?.allow_source_data) {
      ctx.addIssue({ code: 'custom', path: ['model', 'external_data_policy'], message: 'Remote models require explicit permission to send QA source data' });
    }
  }
  if (qa.xray?.enabled && (!qa.xray.client_id_env || !qa.xray.api_key_env)) {
    ctx.addIssue({ code: 'custom', path: ['xray'], message: 'Enabled Xray Cloud support requires separate client_id_env and api_key_env credentials' });
  }
  if (qa.xray?.enabled) {
    const xrayEndpoint = parseEndpoint(qa.xray.endpoint);
    if (xrayEndpoint?.hostname.toLowerCase() !== 'xray.cloud.getxray.app') {
      ctx.addIssue({ code: 'custom', path: ['xray', 'endpoint'], message: 'Only the Xray Cloud global REST endpoint is currently supported' });
    }
  }
  if (qa.limits.reserved_output_tokens >= qa.limits.max_context_tokens) {
    ctx.addIssue({ code: 'custom', path: ['limits', 'reserved_output_tokens'], message: 'Reserved output tokens must be smaller than the model context limit' });
  }
  const environmentIds = qa.execution.environments.map(environment => environment.id);
  if (new Set(environmentIds).size !== environmentIds.length) {
    ctx.addIssue({ code: 'custom', path: ['execution', 'environments'], message: 'Execution environment IDs must be unique' });
  }
});

export type QaConfig = z.infer<typeof qaSchema>;
export type QaExecutionEnvironment = QaConfig['execution']['environments'][number];
export const qaConfigSchema = qaSchema;

export type QaSourceRequirement = {
  jira_project_key: string;
  azure_devops_work_item_id_required: boolean;
};

/** Requirements are keyed by Jira project, not by the containing UMB project. */
export function qaSourceRequirements(qa: QaConfig | undefined): QaSourceRequirement[] {
  if (!qa?.enabled || !qa.sources) return [];
  return qa.sources.project_repository_mappings.map(mapping => ({
    jira_project_key: mapping.project_id,
    azure_devops_work_item_id_required: qa.sources!.allowed_providers.includes('azure_devops')
      && mapping.repositories.some(repository => repository.provider === 'azure_devops'),
  }));
}

export function requiresAzureDevOpsWorkItemId(qa: QaConfig | undefined, jiraProjectKey: string): boolean {
  if (!qa?.enabled || !qa.sources?.allowed_providers.includes('azure_devops')) return false;
  const mapping = qa.sources.project_repository_mappings.find(candidate =>
    candidate.project_id.toLowerCase() === jiraProjectKey.toLowerCase());
  return Boolean(mapping?.repositories.some(repository => repository.provider === 'azure_devops'));
}

export function requireQaExecutionEnvironment(qa: QaConfig | undefined, environmentId: string): QaExecutionEnvironment {
  if (!qa?.enabled) throw new Error('QA is not enabled for this project');
  const environment = qa.execution.environments.find(candidate => candidate.id === environmentId);
  if (!environment) throw new Error('QA execution environment is not configured and permitted');
  return environment;
}

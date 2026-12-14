import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { sanitizeDiagnosticText } from '../browser/diagnostics.js';
import type { QaProjectIdentity } from '../qa/contracts/index.js';
import { forgeRunScope } from '../qa/forge-generation.js';
import type { JiraProviderConfig } from '../qa/jira/rest.js';
import { QaPersistenceError, type QaPersistence } from '../qa/persistence.js';
import type { JiraTestDestination, JiraTestPreview, JiraTestPublishResult, JiraTestWriteFields } from './qa-jira-publish-contract.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
const typeId = z.string().regex(/^[0-9]{1,20}$/u);
const base = { project_id: id, run_id: id, revision: z.string().min(1).max(256) };
export const JiraTestPublicationRequest = z.discriminatedUnion('action', [
  z.object({ ...base, action: z.literal('destinations') }).strict(),
  z.object({ ...base, action: z.literal('preview'), issue_type_id: typeId }).strict(),
  z.object({ ...base, action: z.literal('publish'), issue_type_id: typeId, offset: z.number().int().min(0).max(99).default(0), confirmed: z.literal(true),
    approval_token: z.string().regex(/^\d{13}\.[a-f0-9]{64}$/u) }).strict(),
]);
type PublicationRequest = z.infer<typeof JiraTestPublicationRequest>;

const issueType = z.object({ id: typeId, name: z.string().min(1).max(120), subtask: z.boolean().default(false) });
const page = z.object({ startAt: z.coerce.number().int().nonnegative(), total: z.coerce.number().int().nonnegative().max(500) });
const field = z.object({ fieldId: z.string().min(1).max(128), name: z.string().min(1).max(150), required: z.boolean(),
  hasDefaultValue: z.boolean().optional(), operations: z.array(z.string()).optional() });
const keyPattern = /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,11}$/u;
const fail = (message: string): never => { throw new QaPersistenceError('invalid_state', message); };
function digest(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

async function read<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return fail('Jira did not return usable metadata or publication status. Check project permissions and try again.');
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 1_000_000) return fail('Jira returned more data than Studio can safely read.');
      parts.push(next.value);
    }
    return schema.parse(JSON.parse(Buffer.concat(parts).toString('utf8')));
  } catch {
    return fail('Jira returned an incomplete or unsupported response. No unconfirmed issue will be created again.');
  } finally { await reader.cancel().catch(() => undefined); }
}

export async function studioJiraTestPublication(opts: {
  store: QaPersistence; identity: QaProjectIdentity; input: PublicationRequest; provider: JiraProviderConfig;
  sessionKey: string; xrayEnabled?: boolean; fetcher?: typeof fetch;
  environment?: Readonly<Record<string, string | undefined>>; stillSelected: () => boolean;
}): Promise<JiraTestDestination | JiraTestPreview | JiraTestPublishResult> {
  const { store, identity, input, provider, sessionKey, stillSelected } = opts;
  const exact = () => {
    if (!stillSelected()) throw new QaPersistenceError('project_changed', 'The selected project changed. Reopen QA runs.');
    const run = store.getRun(identity, input.run_id);
    const scope = forgeRunScope(run);
    const receipt = scope ? store.getForgeContext(scope) : undefined;
    const decision = store.getLatestDecision(identity, input.run_id);
    if (!scope || receipt?.status !== 'ready' || run.cancel_requested || !decision || decision.decision !== 'approve_and_execute'
      || run.scenario_set_revision !== input.revision || decision.scenario_set_revision !== input.revision) {
      throw new QaPersistenceError('stale_revision', 'Approve the current scenario revision before opening Publish.');
    }
    const selected = run.scenarios.filter(s => decision.selected_scenario_ids.includes(s.scenario_id));
    if (!selected.length || selected.length !== decision.selected_scenario_ids.length) return fail('The approved scenario selection is incomplete.');
    return { source: scope.jira_issue_key, sourceUrl: receipt.context.jira.url, selected, decision };
  };
  const current = exact();
  const decisionHash = digest(current.decision);
  const ensureApproval = () => {
    if (digest(exact().decision) !== decisionHash) throw new QaPersistenceError('stale_revision', 'The reviewed selection changed. Preview the new approval before publishing.');
  };
  const endpoint = new URL(provider.endpoint);
  if (endpoint.protocol !== 'https:' || !/^[a-z0-9-]+\.atlassian\.net$/u.test(endpoint.hostname) ||
    endpoint.port || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    endpoint.origin !== new URL(current.sourceUrl).origin) return fail('Configure the Jira provider for the same Jira Cloud site as the Forge source.');
  if (!keyPattern.test(current.source)) return fail('The source Jira issue key is invalid.');
  const project = current.source.split('-')[0]!;
  const destination = endpoint.origin + '/' + project;
  const env = opts.environment ?? process.env;
  const email = env.JIRA_EMAIL;
  const token = env[provider.credential_env ?? 'JIRA_API_TOKEN'];
  if (!email || !token || /[\r\n]/u.test(email + token)) return fail('Configure the Jira provider credentials with Browse Projects and Create Issues permissions.');
  const sensitive = [email, token, ...Object.entries(env).filter(([name]) => /^(?:UMB_FORGE_.*|JIRA_|XRAY_).*?(?:TOKEN|SECRET|PASSWORD|KEY)$/u.test(name)).map(([, value]) => value)]
    .filter((value): value is string => Boolean(value)).sort((a, b) => b.length - a.length);
  const safe = (value: string, limit: number) => sanitizeDiagnosticText(sensitive.reduce((s, secret) => s.split(secret).join('[REDACTED]'), value), limit);
  const request = async (resource: string, body?: unknown) => {
    ensureApproval();
    const url = new URL('/rest/api/3/' + resource, endpoint);
    try {
      return await (opts.fetcher ?? fetch)(url, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
        headers: { Authorization: 'Basic ' + Buffer.from(email + ':' + token).toString('base64'), Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(6_000) });
    } catch {
      return fail('Jira did not confirm the request. If a creation was attempted, check Jira before proceeding.');
    }
  };
  async function metadata<T>(resource: string, name: 'issueTypes' | 'fields', item: z.ZodType<T>) {
    const list: T[] = [];
    const schema = page.and(z.object({ [name]: z.array(item).max(100) }));
    let total: number | undefined;
    for (let i = 0; i < 12; i++) {
      const data = await read(await request(resource + '?maxResults=50&startAt=' + list.length), schema);
      const values = data[name] as T[];
      if (data.startAt !== list.length || (total !== undefined && data.total !== total) ||
          list.length + values.length > data.total || (list.length < data.total && !values.length)) return fail('Jira metadata changed while loading. Try again.');
      list.push(...values);
      total = data.total;
      if (list.length === total) return list;
    }
    return fail('Jira metadata spans too many pages to verify safely.');
  }
  const projectPath = 'issue/createmeta/' + project + '/issuetypes';
  const types = (await metadata(projectPath, 'issueTypes', issueType)).filter(type => !type.subtask)
    .map(type => ({ id: type.id, name: safe(type.name, 120) }));
  if (input.action === 'destinations') return { site: endpoint.origin, project, source_issue: current.source, issue_types: types, xray_enabled: opts.xrayEnabled === true };
  const type = types.find(type => type.id === input.issue_type_id);
  if (!type) return fail('Choose an available Jira issue type. Subtasks require a parent and are not supported.');
  const fields = await metadata(projectPath + '/' + type.id, 'fields', field);
  const generated = ['project', 'issuetype', 'summary', 'description', 'labels'];
  const missing = generated.slice(2).filter(id => !fields.some(f => f.fieldId === id && (!f.operations || f.operations.includes('set'))));
  if (missing.length) return fail('This issue type cannot accept ' + missing.join(', ') + '. Choose another type or enable those fields on its Jira create screen.');
  const required = fields.filter(f => f.required && !f.hasDefaultValue && !generated.includes(f.fieldId));
  if (required.length) return fail('This issue type needs additional Jira fields: ' + required.slice(0, 5).map(f => safe(f.name, 100)).join(', ') + '. Choose another type or set defaults in Jira.');

  const issues = current.selected.map(s => {
    const marker = 'umb-qa-' + digest([identity, destination, input.run_id, s.scenario_id]);
    const sourceLine = 'Source Jira issue: ' + current.source;
    const lines = [safe(s.description, 5000), sourceLine,
      'Scenario: ' + safe(s.scenario_id, 128), 'Requirements: ' + safe(s.requirement_ids.join(', '), 5000),
      ...s.steps.map(step => (step.keyword ?? 'and').toUpperCase() + ' ' + safe(step.instruction, 2000))].filter(Boolean);
    const fields: JiraTestWriteFields = { project: { key: project }, issuetype: { id: type.id },
      summary: safe(s.title, 255), description: { type: 'doc', version: 1, content: lines.flatMap(line => line.split(/\r?\n/u).filter(Boolean)).map(text => ({ type: 'paragraph',
        content: [{ type: 'text', text, ...(text === sourceLine ? { marks: [{ type: 'link', attrs: {
          href: endpoint.origin + '/browse/' + current.source } }] } : {}) }],
      })) }, labels: [marker] };
    return { scenario_id: s.scenario_id, fields };
  });
  if (Buffer.byteLength(JSON.stringify(issues)) > 1_000_000) return fail('The approved selection is too large to preview. Review and approve a smaller selection.');
  const signature = (expires: string) => createHmac('sha256', sessionKey).update(JSON.stringify([
    'jira-test-publication-v1', expires, identity, destination, input.run_id, input.revision, current.decision, issues,
  ])).digest('hex');
  if (input.action === 'preview') {
    ensureApproval();
    const expires = String(Date.now() + 10 * 60_000);
    return { approval_token: expires + '.' + signature(expires), site: endpoint.origin, project,
      issue_type_id: type.id, issue_type_name: type.name, source_issue: current.source, revision: input.revision,
      issues: issues.map(issue => {
        const prior = store.jiraTestIssue(identity, input.run_id, destination, issue.scenario_id);
        return { ...issue, state: prior?.issue_key ? 'created' : prior ? 'check_jira' : 'ready', ...(prior?.issue_key ? { issue_key: prior.issue_key } : {}) };
      }),
    };
  }

  const [expires, tag] = input.approval_token.split('.') as [string, string];
  if (Number(expires) < Date.now() || !timingSafeEqual(Buffer.from(tag, 'hex'), Buffer.from(signature(expires), 'hex'))) {
    throw new QaPersistenceError('stale_revision', 'The Jira preview changed or expired. Preview the exact fields again before approving.');
  }
  const results: JiraTestPublishResult['issues'] = [];
  let requests = 0;
  let next_offset: number | undefined;
  for (let index = input.offset; index < issues.length; index++) {
    const item = issues[index]!;
    ensureApproval();
    const scenario_id = item.scenario_id;
    const { fields } = item;
    const [marker] = fields.labels as [string];
    const lookup = () => store.jiraTestIssue(identity, input.run_id, destination, scenario_id);
    const settle = (typeId: string, key: string | null) => store.settleJiraTestIssue(identity, input.run_id, destination, scenario_id, typeId, key);
    const prior = lookup();
    if (prior?.issue_key) {
      results.push({ scenario_id, state: 'created', issue_key: prior.issue_key });
      continue;
    }
    if (requests >= 5) { next_offset = index; break; }
    requests++;
    // Search with an exact marker before writing and after an uncertain result. Search may lag:
    // the durable claim, not absence in search, protects retries after any attempted creation.
    let found: string | undefined;
    try {
      const result = await read(await request('search/jql', { jql: `project = "${project}" AND labels = "${marker}"`,
        fields: ['labels'], maxResults: 2 }), z.object({ issues: z.array(z.object({ key: z.string(), fields: z.object({ labels: z.array(z.string()) }) })).max(2),
          nextPageToken: z.string().optional(), isLast: z.boolean().optional() }));
      if (result.nextPageToken || result.isLast === false || result.issues.length > 1 ||
        result.issues.some(issue => !keyPattern.test(issue.key) || !issue.key.startsWith(project + '-') || !issue.fields.labels.includes(marker))) throw new Error('Unexpected search result');
      found = result.issues[0]?.key;
    } catch {
      results.push({ scenario_id, state: prior ? 'check_jira' : 'rejected', message: 'Could not verify the Jira marker. No create request was sent for this scenario.' });
      continue;
    }
    ensureApproval();
    if (found) {
      if (!prior) store.claimJiraTestIssue(identity, input.run_id, destination, scenario_id, type.id);
      settle(lookup()?.issue_type_id ?? type.id, found);
      results.push({ scenario_id, state: 'created', issue_key: found });
      continue;
    }
    if (prior || !store.claimJiraTestIssue(identity, input.run_id, destination, scenario_id, type.id)) {
      results.push({ scenario_id, state: 'check_jira', message: 'A prior attempt has no confirmed issue key yet. Check Jira using the preview label; Studio will not create a duplicate.' });
      continue;
    }
    try {
      const response = await request('issue', { fields });
      if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        settle(type.id, null);
        results.push({ scenario_id, state: 'rejected', message: `Jira did not create this issue (HTTP ${response.status}). Check the create screen and permissions, then retry.` });
        continue;
      }
      const result = await read(response, z.object({ key: z.string().regex(keyPattern) }));
      if (!result.key.startsWith(project + '-')) throw new Error('Jira returned a different project');
      settle(type.id, result.key);
      results.push({ scenario_id, state: 'created', issue_key: result.key });
    } catch {
      results.push({ scenario_id, state: 'check_jira', message: 'Jira did not confirm creation. Retry to look up the marker; Studio will not send another create request.' });
    }
  }
  return { issues: results, ...(next_offset !== undefined ? { next_offset } : {}) };
}

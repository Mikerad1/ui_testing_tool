export type XrayFeatureScenario = { scenario_id: string; summary: string; feature: string };
export type XrayTestIssue = { scenario_id: string; issue_key?: string; existing_issue_keys?: string[] };
export type XrayCreateResult = {
  status: 'completed' | 'duplicates_found' | 'ambiguous' | 'failed';
  test_issues: XrayTestIssue[];
  summary: string;
};

const issueKeyPattern = /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/;
const maxResponseChars = 2_000_000;
const graphQlMutation = `mutation CreateCucumberTest($gherkin: String!, $jira: JSON!) {
  createTest(testType: { name: "Cucumber" }, gherkin: $gherkin, jira: $jira) {
    test { issueId jira(fields: ["key"]) }
    warnings
  }
}`;

type JiraMetadata = {
  teamField?: string;
  sprintField?: string;
  teamValue?: unknown;
  teamValueAvailable: boolean;
  warnings: string[];
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function issueKey(value: unknown): string | undefined {
  return typeof value === 'string' && issueKeyPattern.test(value) ? value : undefined;
}

function boundedSummary(value: string): string {
  if (value.length <= 500) return value;
  let clipped = value.slice(0, 499);
  if (/[\uD800-\uDBFF]$/u.test(clipped)) clipped = clipped.slice(0, -1);
  return `${clipped}…`;
}

function jiraApiUrl(endpoint: string, path: string, query?: Record<string, string>): URL {
  const url = new URL(endpoint);
  const prefix = url.pathname.replace(/\/+$/, '');
  url.pathname = `${prefix}/rest/api/3/${path}`;
  url.search = '';
  url.hash = '';
  for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
  return url;
}

function validateJiraEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new TypeError('Jira endpoint must be an HTTPS URL without credentials, query, or fragment.');
  }
  return url;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > maxResponseChars) throw new Error('Provider response exceeded the safe size limit.');
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

function exactMatches(payload: unknown, summary: string): string[] {
  const issues = asRecord(payload)?.issues;
  if (!Array.isArray(issues)) throw new Error('Jira duplicate search returned an invalid response.');
  const keys = new Set<string>();
  for (const raw of issues.slice(0, 100)) {
    const issue = asRecord(raw);
    const fields = asRecord(issue?.fields);
    const type = asRecord(fields?.issuetype);
    if (fields?.summary !== summary || (typeof type?.name === 'string' && type.name.toLowerCase() !== 'test')) continue;
    const key = issueKey(issue?.key);
    if (key) keys.add(key);
  }
  return [...keys].sort();
}

function jiraQuotedText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function createIssueKey(payload: unknown): string | undefined {
  const result = asRecord(asRecord(payload)?.data)?.createTest;
  const test = asRecord(asRecord(result)?.test);
  const jira = test?.jira;
  if (typeof jira === 'string') {
    try { return issueKey(asRecord(JSON.parse(jira) as unknown)?.key); } catch { return undefined; }
  }
  return issueKey(asRecord(jira)?.key);
}

/** Creates one Xray Cucumber Test per scenario after a Jira duplicate preflight. */
export class XrayCloudPublisher {
  private readonly jiraEndpoint: URL;

  constructor(private readonly input: {
    endpoint: string;
    jira_endpoint: string;
    jira_email?: string;
    jira_token?: string;
    client_id?: string;
    api_key?: string;
    fetcher?: typeof fetch;
  }) {
    this.jiraEndpoint = validateJiraEndpoint(input.jira_endpoint);
  }

  async createTests(projectKey: string, sourceIssueKey: string, scenarios: readonly XrayFeatureScenario[]): Promise<XrayCreateResult> {
    if (!this.input.jira_email || !this.input.jira_token) {
      return { status: 'failed', test_issues: [], summary: 'Jira email or API token is not configured for Xray Test creation.' };
    }
    if (!this.input.client_id || !this.input.api_key) {
      return { status: 'failed', test_issues: [], summary: 'Xray Cloud client ID or API key is not configured.' };
    }
    const xrayBase = new URL(this.input.endpoint);
    if (xrayBase.protocol !== 'https:' || xrayBase.hostname !== 'xray.cloud.getxray.app' || xrayBase.username || xrayBase.password) {
      return { status: 'failed', test_issues: [], summary: 'Configured Xray endpoint is not an approved Xray Cloud origin.' };
    }
    if (!/^[A-Z][A-Z0-9_]{0,19}$/i.test(projectKey) || !issueKeyPattern.test(sourceIssueKey) || scenarios.length < 1 || scenarios.length > 100) {
      return { status: 'failed', test_issues: [], summary: 'Xray Test creation input is invalid.' };
    }
    const fetcher = this.input.fetcher ?? globalThis.fetch;
    const jiraHeaders = {
      authorization: `Basic ${Buffer.from(`${this.input.jira_email}:${this.input.jira_token}`, 'utf8').toString('base64')}`,
      accept: 'application/json',
      'content-type': 'application/json',
    };

    const duplicates: XrayTestIssue[] = [];
    try {
      for (const scenario of scenarios) {
        const phrase = jiraQuotedText(scenario.summary);
        const jql = `project = "${jiraQuotedText(projectKey)}" AND issuetype = Test AND summary ~ "\\"${phrase}\\""`;
        const response = await fetcher(jiraApiUrl(this.jiraEndpoint.href, 'search/jql'), {
          method: 'POST', headers: jiraHeaders,
          body: JSON.stringify({ jql, maxResults: 100, fields: ['summary', 'issuetype'] }),
          redirect: 'manual', signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) return { status: 'failed', test_issues: [], summary: `Jira duplicate search failed with HTTP ${response.status}; no Xray Tests were created.` };
        const found = exactMatches(await readJson(response), scenario.summary);
        if (found.length) duplicates.push({ scenario_id: scenario.scenario_id, existing_issue_keys: found });
      }
    } catch {
      return { status: 'failed', test_issues: [], summary: 'Jira duplicate search could not be completed; no Xray Tests were created.' };
    }
    if (duplicates.length) {
      return {
        status: 'duplicates_found', test_issues: duplicates,
        summary: boundedSummary(`Matching Jira Test summaries already exist (${duplicates.flatMap(item => item.existing_issue_keys ?? []).join(', ')}); no Xray Tests were created.`),
      };
    }

    const metadata = await this.readJiraMetadata(sourceIssueKey, jiraHeaders, fetcher);
    let xrayToken: string;
    try {
      const response = await fetcher(new URL('/api/v2/authenticate', xrayBase), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: this.input.client_id, client_secret: this.input.api_key }),
        redirect: 'manual', signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) return { status: 'failed', test_issues: [], summary: `Xray Cloud authentication failed with HTTP ${response.status}.` };
      const body = await readJson(response);
      xrayToken = typeof body === 'string' ? body : typeof asRecord(body)?.token === 'string' ? asRecord(body)!.token as string : '';
      if (!xrayToken || xrayToken.length > 20_000) return { status: 'failed', test_issues: [], summary: 'Xray Cloud authentication response did not contain a valid token.' };
    } catch {
      return { status: 'failed', test_issues: [], summary: 'Xray Cloud authentication could not be completed.' };
    }

    const created: XrayTestIssue[] = [];
    const followUpFailures = [...metadata.warnings];
    for (const scenario of scenarios) {
      let testKey: string | undefined;
      try {
        const fields: Record<string, unknown> = { summary: scenario.summary, project: { key: projectKey } };
        const response = await fetcher(new URL('/api/v2/graphql', xrayBase), {
          method: 'POST',
          headers: { authorization: `Bearer ${xrayToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ query: graphQlMutation, variables: { gherkin: scenario.feature, jira: { fields } } }),
          redirect: 'manual', signal: AbortSignal.timeout(60_000),
        });
        const payload = await readJson(response);
        testKey = createIssueKey(payload);
        if (!response.ok || !testKey) {
          const status = created.length === 0 && (response.status === 400 || response.status === 401 || response.status === 403) ? 'failed' : 'ambiguous';
          return {
            status,
            test_issues: created,
            summary: status === 'failed'
              ? `Xray GraphQL Test creation failed with HTTP ${response.status}; no Test was confirmed.`
              : `Xray GraphQL Test creation outcome is unknown for scenario ${scenario.scenario_id}; this selection will not be replayed automatically. ${created.length} Test(s) were confirmed.`,
          };
        }
      } catch {
        return {
          status: 'ambiguous', test_issues: created,
          summary: `Xray GraphQL Test creation outcome is unknown for scenario ${scenario.scenario_id}; this selection will not be replayed automatically. ${created.length} Test(s) were confirmed.`,
        };
      }

      created.push({ scenario_id: scenario.scenario_id, issue_key: testKey });
      if (metadata.teamField || metadata.sprintField) {
        const fields: Record<string, unknown> = {};
        if (metadata.teamField && metadata.teamValueAvailable) fields[metadata.teamField] = metadata.teamValue ?? null;
        if (metadata.sprintField) fields[metadata.sprintField] = null;
        if (Object.keys(fields).length) {
          try {
            const response = await fetcher(jiraApiUrl(this.jiraEndpoint.href, `issue/${encodeURIComponent(testKey)}`), {
              method: 'PUT', headers: jiraHeaders, body: JSON.stringify({ fields }),
              redirect: 'manual', signal: AbortSignal.timeout(30_000),
            });
            if (!response.ok) followUpFailures.push(`Team/Sprint update failed for ${testKey} (HTTP ${response.status})`);
          } catch {
            followUpFailures.push(`Team/Sprint update outcome is unknown for ${testKey}`);
          }
        }
      }
      try {
        const response = await fetcher(jiraApiUrl(this.jiraEndpoint.href, 'issueLink'), {
          method: 'POST', headers: jiraHeaders,
          body: JSON.stringify({ inwardIssue: { key: sourceIssueKey }, outwardIssue: { key: testKey }, type: { id: '11000' } }),
          redirect: 'manual', signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) followUpFailures.push(`"is tested by" link failed for ${testKey} (HTTP ${response.status})`);
      } catch {
        followUpFailures.push(`"is tested by" link outcome is unknown for ${testKey}`);
      }
    }

    const summary = `Created ${created.length} Cucumber Test(s) in project ${projectKey}.${followUpFailures.length ? ` Follow-up issues: ${followUpFailures.join('; ')}.` : ' Team was copied, Sprint was cleared, and the source issue was linked as "is tested by".'}`;
    return { status: 'completed', test_issues: created, summary: boundedSummary(summary) };
  }

  private async readJiraMetadata(sourceIssueKey: string, headers: Record<string, string>, fetcher: typeof fetch): Promise<JiraMetadata> {
    const result: JiraMetadata = { teamValueAvailable: false, warnings: [] };
    try {
      const response = await fetcher(jiraApiUrl(this.jiraEndpoint.href, 'field'), {
        method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error('field lookup failed');
      const fields = await readJson(response);
      if (!Array.isArray(fields)) throw new Error('field lookup invalid');
      const matching = (name: string): string | undefined => {
        const matches = fields.map(asRecord).filter((field): field is Record<string, unknown> => Boolean(field)
          && typeof field!.id === 'string' && typeof field!.name === 'string' && (field!.name as string).toLowerCase() === name.toLowerCase());
        return matches.length === 1 ? matches[0]!.id as string : undefined;
      };
      result.teamField = matching('Team');
      result.sprintField = matching('Sprint');
      if (!result.teamField) result.warnings.push('Team could not be copied because Jira did not expose one unique Team field');
      if (!result.sprintField) result.warnings.push('Sprint could not be cleared because Jira did not expose one unique Sprint field');
    } catch {
      result.warnings.push('Team and Sprint fields could not be resolved from Jira');
      return result;
    }
    if (result.teamField) {
      try {
        const response = await fetcher(jiraApiUrl(this.jiraEndpoint.href, `issue/${encodeURIComponent(sourceIssueKey)}`, { fields: result.teamField }), {
          method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error('source issue lookup failed');
        const issue = asRecord(await readJson(response));
        const fields = asRecord(issue?.fields);
        if (!fields || !(result.teamField in fields)) throw new Error('Team value unavailable');
        result.teamValue = fields[result.teamField];
        result.teamValueAvailable = true;
      } catch {
        result.warnings.push('Team could not be copied from the source Jira issue');
      }
    }
    return result;
  }
}

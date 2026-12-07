import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { GithubProjectRunSourceSchema } from '../qa/contracts/index.js';
import type { QaPersistence } from '../qa/persistence.js';

const issueKey = z.string().regex(/^[A-Z][A-Z0-9_]{0,79}-[1-9][0-9]{0,18}$/);
const xrayPayload = z.object({
  response_status: z.enum(['created', 'duplicates_found', 'ambiguous', 'failed']).optional(),
  test_issues: z.array(z.object({
    scenario_id: z.string().max(128),
    issue_key: issueKey.optional(),
    existing_issue_keys: z.array(issueKey).max(100).optional(),
  })).max(100),
});

function httpsUrl(raw?: string): URL | undefined {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch { /* Invalid stored locator: render no link. */ }
}

export function studioQaHistoryDetail(
  data: ReturnType<QaPersistence['getStudioHistoryRun']>, jiraEndpoint: string | undefined, sessionSalt: Buffer,
) {
  const jira = httpsUrl(jiraEndpoint);
  const issue = (key: string) => ({
    key, ...(jira && issueKey.safeParse(key).success ? { url: new URL('/browse/' + key, jira.origin).href } : {}),
  });
  const pullRequests = new Map<string, { label: string; url: string; status: 'merged' }>();
  for (const source of data.sources) {
    if (source.source_type !== 'implementation' || !/^(github-pr|ado):/.test(source.source_id)) continue;
    const url = httpsUrl(source.locator);
    const match = url && /\/(?:pull|pullrequest)\/([1-9][0-9]*)\/?$/i.exec(url.pathname);
    if (!url || !match) continue;
    url.search = '';
    url.hash = '';
    const repository = url.pathname.split('/').at(-3) ?? '';
    pullRequests.set(url.href, { label: repository + ' #' + match[1], url: url.href, status: 'merged' });
  }
  const xray = data.xray_imports.map(entry => {
    const parsed = xrayPayload.safeParse(entry.result_json ? JSON.parse(entry.result_json) : undefined);
    return {
      status: parsed.success ? parsed.data.response_status ?? entry.status : entry.status,
      updated_at: entry.updated_at,
      tests: parsed.success ? parsed.data.test_issues.flatMap(test =>
        [...new Set([...(test.issue_key ? [test.issue_key] : []), ...(test.existing_issue_keys ?? [])])]
          .map(key => ({ ...issue(key), scenario_id: test.scenario_id }))) : [],
    };
  });
  const parsedBoard = GithubProjectRunSourceSchema.safeParse(data.github_project_issue);
  const board = parsedBoard.success ? parsedBoard.data : undefined;
  return {
    jira_status_available: Boolean(jira) && !board,
    github_board_url: board ? `https://github.com/${board.board_owner_type === 'organization' ? 'orgs' : 'users'}/${board.board_owner}/projects/${board.board_number}` : undefined,
    stories: board ? [{ key: `${board.repository}#${board.number}`, url: `https://github.com/${board.repository}/issues/${board.number}` }] : data.issue_keys.map(issue), work_item_id: data.work_item_id,
    pull_requests: [...pullRequests.values()], xray: board ? [] : xray,
    attempts: data.attempts.map(({ owner_id, ...attempt }) => ({
      ...attempt, ...(owner_id ? { session_ref: createHmac('sha256', sessionSalt).update(owner_id).digest('hex').slice(0, 12) } : {}),
    })),
  };
}

export async function readStudioJiraStatuses(
  detail: ReturnType<typeof studioQaHistoryDetail>, offset: number, readStatus: (key: string) => Promise<string | null>,
) {
  const keys = [...new Set([...detail.stories, ...detail.xray.flatMap(batch => batch.tests)].map(issue => issue.key))]
    .filter(key => issueKey.safeParse(key).success);
  const batch = keys.slice(offset, offset + 20);
  const statuses: Array<{ key: string; status: string | null }> = [];
  for (let index = 0; index < batch.length; index += 4) {
    statuses.push(...await Promise.all(batch.slice(index, index + 4).map(async key => ({
      key, status: await readStatus(key).catch(() => null),
    }))));
  }
  return { statuses, has_more: offset + batch.length < keys.length };
}

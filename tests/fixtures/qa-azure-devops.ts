export const revisions = {
  base: '1111111111111111111111111111111111111111',
  source: '2222222222222222222222222222222222222222',
  squash: '3333333333333333333333333333333333333333',
  other: '4444444444444444444444444444444444444444',
};

type PullRequestFixtureOptions = {
  id: number;
  title: string;
  status?: 'active' | 'abandoned' | 'completed';
  description?: string;
  sourceRefName?: string;
  mergeStatus?: string;
  mergeRevision?: string;
  sourceRevision?: string;
  targetRevision?: string;
  commits?: Array<{ commitId: string; comment: string }>;
};

export function pullRequestFixture(options: PullRequestFixtureOptions) {
  const status = options.status ?? 'completed';
  return {
    pullRequestId: options.id,
    title: options.title,
    description: options.description ?? '',
    status,
    sourceRefName: options.sourceRefName ?? 'refs/heads/feature/DEMO-42-checkout',
    targetRefName: 'refs/heads/main',
    mergeStatus: options.mergeStatus ?? (status === 'completed' ? 'succeeded' : 'notSet'),
    lastMergeCommit: options.mergeRevision === undefined
      ? status === 'completed' ? { commitId: revisions.squash } : undefined
      : options.mergeRevision ? { commitId: options.mergeRevision } : undefined,
    lastMergeSourceCommit: { commitId: options.sourceRevision ?? revisions.source },
    lastMergeTargetCommit: { commitId: options.targetRevision ?? revisions.base },
    commits: options.commits ?? [{ commitId: revisions.source, comment: 'Implement DEMO-42 support' }],
  };
}

export const qaAzureDevOpsFixtures = {
  squashMerge: pullRequestFixture({
    id: 101,
    title: 'DEMO-42: checkout flow',
    description: 'Includes a bounded DEMO-42 change summary.',
    mergeRevision: revisions.squash,
  }),
  secondRepositoryMerge: pullRequestFixture({ id: 7, title: 'DEMO-42: update notifications', mergeRevision: revisions.other }),
  openAlternative: pullRequestFixture({ id: 102, title: 'DEMO-42: pending checkout', status: 'active' }),
  abandonedAlternative: pullRequestFixture({ id: 103, title: 'DEMO-42: abandoned checkout', status: 'abandoned' }),
  unverifiedCompleted: pullRequestFixture({ id: 104, title: 'DEMO-42: uncertain merge', mergeStatus: 'notSet' }),
  partialKeyCollision: pullRequestFixture({
    id: 105,
    title: 'DEMO-420: unrelated task',
    sourceRefName: 'refs/heads/xDEMO-42-work',
    commits: [{ commitId: revisions.source, comment: 'Unrelated work' }],
  }),
  squashChangeEntries: [
    { changeType: 'edit', item: { path: '/src/checkout.ts' } },
    { changeType: 'rename', originalPath: '/src/old-name.ts', item: { path: '/src/new-name.ts' } },
    { changeType: 'delete', item: { path: '/src/removed.ts' } },
    { changeType: 'add', item: { path: '/assets/logo.png' } },
  ],
  comments: [
    { id: 1, comments: [{ id: 1, content: 'Please keep this comparison bounded.', commentType: 'text', publishedDate: '2026-12-03T10:00:00Z' }] },
  ],
};
